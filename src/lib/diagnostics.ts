import { monitorEventLoopDelay } from "perf_hooks";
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

export { registerGauge, startDiagnostics, logMemoryStats };
