import { monitorEventLoopDelay, PerformanceObserver } from "perf_hooks";
import { logger } from "./logger.js";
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
	logger.warn(`memstats - rss=${mb(mem.rss)} heapUsed=${mb(mem.heapUsed)} heapTotal=${mb(mem.heapTotal)} external=${mb(mem.external)} arrayBuffers=${mb(mem.arrayBuffers)} ${lag} | ${parts.join(" ")}`);
};

const startDiagnostics = (): void => {
	const seconds = Number(getConfig(null, ["logger", "memoryLogSeconds"]));
	const every = Number.isFinite(seconds) && seconds >= 0 ? seconds : 300;
	if (every == 0) return;

	loopDelay.enable();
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

export { registerGauge, startDiagnostics, logMemoryStats, startStallWatch };
