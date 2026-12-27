import { monitorEventLoopDelay, PerformanceObserver } from "perf_hooks";
import { logger, logMeasure, logRepeated } from "./logger.js";
import { getConfig } from "./config/core.js";

/**
 * Memory and event loop diagnostics.
 *
 * Modules register gauges (a name and a function returning a number: usually the
 * size of a Map or Set they keep for the process' life). Every
 * logger.memoryLogSeconds (default 300, 0 = off) one line is logged with
 * the process memory, the event loop delay since the last line and every gauge,
 * so a slow leak shows as the gauge that keeps growing. The first 20 minutes
 * after boot log every 30 seconds, to see the relay load and its effect on the
 * event loop.
 */

const gauges = new Map<string, () => number>();

const registerGauge = (name: string, read: () => number): void => {
	gauges.set(name, read);
};

// A gauge read every second that reports its peak since the last line: for
// values that spike between two lines (a full libuv pool lasts seconds).
const PEAK_EVERY = 1000;

const registerPeakGauge = (name: string, read: () => number): void => {
	let peak = 0;
	setInterval(() => {
		try { peak = Math.max(peak, read()); } catch { /* keeps the last peak */ }
	}, PEAK_EVERY).unref();
	registerGauge(name, () => {
		const value = peak;
		peak = 0;
		return value;
	});
};

// Requests that hold or wait for a libuv pool thread right now: fs calls and
// dns.lookup. Above the pool size (pool.size) the rest are queued, and every
// file read waits behind them. Node doesn't list crypto, zlib or sharp work:
// sharp reports its own (sharp.queue, sharp.active).
const POOL_REQUEST = /^FSReq|^GetAddrInfoReqWrap$|^GetNameInfoReqWrap$/;

const poolRequests = (): number => {
	let count = 0;
	for (const type of process.getActiveResourcesInfo()) {
		if (POOL_REQUEST.test(type)) count++;
	}
	return count;
};

const mb = (bytes: number): string => `${Math.round(bytes / 1048576)}MB`;

const loopDelay = monitorEventLoopDelay({ resolution: 20 });

const logMemoryStats = (): void => {
	const mem = process.memoryUsage();
	const lag = `loopP99=${Math.round(loopDelay.percentile(99) / 1e6)}ms loopMax=${Math.round(loopDelay.max / 1e6)}ms`;
	loopDelay.reset();
	const parts: string[] = [];
	for (const [name, read] of gauges) {
		try { parts.push(`${name}=${Math.round(read())}`); } catch { parts.push(`${name}=?`); }
	}
	logMeasure(`memstats - rss=${mb(mem.rss)} heapUsed=${mb(mem.heapUsed)} heapTotal=${mb(mem.heapTotal)} external=${mb(mem.external)} arrayBuffers=${mb(mem.arrayBuffers)} ${lag} | ${parts.join(" ")}`);
};

const startDiagnostics = (): void => {
	const seconds = Number(getConfig(null, ["logger", "memoryLogSeconds"]));
	const every = Number.isFinite(seconds) && seconds >= 0 ? seconds : 300;
	if (every == 0) return;

	loopDelay.enable();
	registerPeakGauge("pool.requests", poolRequests);
	registerGauge("pool.size", () => Number(process.env.UV_THREADPOOL_SIZE) || 4);
	const boot = setInterval(logMemoryStats, 30000);
	boot.unref();
	setTimeout(() => {
		clearInterval(boot);
		setInterval(logMemoryStats, every * 1000).unref();
	}, 20 * 60 * 1000).unref();
};

// Stall watch. loopMax says how long the worst block of an interval was, not
// when it happened or who was running. A 200 ms tick that arrives a second late
// logs the block with the requests that were open when it started, and a GC
// observer tells a long collection apart from our own code.
const STALL_TICK = 200;
const STALL_LOG_MS = 1000;
const GC_LOG_MS = 300;

const startStallWatch = (describeOpen: (since: number) => string): void => {
	let last = Date.now();
	setInterval(() => {
		const now = Date.now();
		const blocked = now - last - STALL_TICK;
		last = now;
		if (blocked < STALL_LOG_MS) return;
		let open = "";
		try { open = describeOpen(now - blocked); } catch { open = "?"; }
		logger.warn(`stall - event loop blocked ${blocked}ms | open: ${open || "none"}`);
	}, STALL_TICK).unref();

	try {
		const gcWatch = new PerformanceObserver(list => {
			for (const entry of list.getEntries()) {
				if (entry.duration >= GC_LOG_MS) logger.warn(`stall - garbage collection took ${Math.round(entry.duration)}ms`);
			}
		});
		gcWatch.observe({ entryTypes: ["gc"] });
	} catch (error) {
		logger.warn(`startStallWatch - GC observer not available: ${error}`);
	}
};

// Probes. A request can hang with a healthy event loop: waiting on the libuv
// pool (fs, sharp, crypto), on Redis, or on the DB. Each probe runs every few
// seconds and reports the slowest answer of the memstats interval, or how long
// it has been waiting if it never answered. The one that climbs is the culprit.
const PROBE_EVERY = 5000;

const startProbe = (name: string, probe: () => Promise<unknown>): void => {
	let worst = 0;
	let startedAt = 0;
	registerGauge(`probe.${name}Ms`, () => {
		const waiting = startedAt > 0 ? Date.now() - startedAt : 0;
		const value = Math.max(worst, waiting);
		worst = 0;
		return value;
	});
	setInterval(() => {
		if (startedAt > 0) return; // previous one still out
		startedAt = Date.now();
		probe().catch(() => undefined).finally(() => {
			worst = Math.max(worst, Date.now() - startedAt);
			startedAt = 0;
		});
	}, PROBE_EVERY).unref();
};

// Requests open for longer than this get named in the log, every 15 s while
// they last: the paths are what tells a stuck dependency apart.
const HANG_LOG_MS = 30000;

const startHangWatch = (describeOpen: (olderThan: number) => string): void => {
	setInterval(() => {
		let open = "";
		try { open = describeOpen(Date.now() - HANG_LOG_MS); } catch { open = "?"; }
		if (!open) return;
		const message = `hang - requests open over ${HANG_LOG_MS / 1000}s: ${open}`;
		logMeasure(message);
		logRepeated("warn", "hang", message);
	}, 15000).unref();
};

export { registerGauge, registerPeakGauge, startDiagnostics, logMemoryStats, startStallWatch, startProbe, startHangWatch };
