// The server's end of a plugin: one worker thread per plugin file, started when
// it is first needed, killed when it stops answering and started again on the
// next call. Nothing of the plugin runs in this thread.
import path from "path";
import { Worker } from "worker_threads";
import type { PluginEnv } from "../../interfaces/plugins.js";

// Not compiled: the same file in development, in production and in the tests.
const RUNTIME = path.resolve("./src/lib/plugins/runtime.js");

const LOAD_MS = 20000;
// A worker that is only waiting answers a ping at once. One in a loop never does.
const PONG_MS = 1000;
const LIMITS = { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16, codeRangeSizeMb: 16, stackSizeMb: 4 };

type PluginService = (method: string, args: unknown[]) => Promise<unknown>;
type PluginLog = (level: string, text: string) => void;

class PluginTimeout extends Error {}

// After a moment of a busy server the timers go off before the messages that
// were already there are read. This looks at them first: the plugin wasn't late.
const GRACE_MS = 50;
interface Deadline { cancel: () => void }
const deadline = (ms: number, late: () => void): Deadline => {
	let timer = setTimeout(() => { timer = setTimeout(late, GRACE_MS); }, ms);
	return { cancel: () => clearTimeout(timer) };
};

interface Call {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	timer: Deadline;
}

class PluginWorker {
	private worker: Worker | null = null;
	private starting: Promise<unknown> | null = null;
	// A file that can't be loaded isn't tried again on every call: until the next reload.
	private failed: Error | null = null;
	private calls = new Map<number, Call>();
	private sequence = 0;
	private ping: Deadline | null = null;
	// Times it was killed or died by itself.
	restarts = 0;

	constructor(private readonly file: string, private readonly service: PluginService, private readonly log: PluginLog) {}

	/**
	 * Starts the worker if it isn't running.
	 * @returns What the plugin says about itself, unchecked.
	 */
	start(): Promise<unknown> {
		if (this.failed) return Promise.reject(this.failed);
		if (this.starting) return this.starting;

		this.starting = new Promise<unknown>((resolve, reject) => {
			let worker: Worker;
			try {
				worker = new Worker(RUNTIME, {
					workerData: { file: this.file },
					// Nothing of the server's environment, arguments or flags.
					env: {}, argv: [], execArgv: [],
					stdout: true, stderr: true,
					resourceLimits: LIMITS,
					name: `plugin ${path.basename(this.file)}`,
				});
			} catch (error) {
				this.starting = null;
				return reject(error instanceof Error ? error : new Error(String(error)));
			}
			this.worker = worker;
			worker.unref();

			const fail = (error: Error): void => {
				this.failed = error;
				reject(error);
				this.drop(worker);
			};
			const timer = deadline(LOAD_MS, () => fail(new Error("It took too long to load")));

			worker.on("message", (message) => {
				if (message?.t == "ready") { timer.cancel(); resolve(message.manifest); }
				else if (message?.t == "failed") { timer.cancel(); fail(new Error(String(message.error))); }
				else this.onMessage(worker, message);
			});
			worker.on("error", (error) => this.log("error", `stopped by an error: ${error?.message || error}`));
			worker.on("exit", () => {
				timer.cancel();
				reject(new Error("It stopped while loading"));
				if (this.worker === worker) this.restarts++;
				this.gone(worker);
			});
			worker.stdout.on("data", (chunk) => this.log("info", String(chunk).trim()));
			worker.stderr.on("data", (chunk) => this.log("warn", String(chunk).trim()));
		});
		// Whoever calls start() hears about it: this is so nobody else has to.
		this.starting.catch(() => undefined);
		return this.starting;
	}

	/**
	 * Runs a hook of the plugin.
	 * @param hook - Its name.
	 * @param data - What happened.
	 * @param env - The domain and the plugin's settings there.
	 * @param dry - A test from the settings page.
	 * @param timeout - Milliseconds it can take.
	 * @returns What the hook returned. Rejects on an error, on no answer in time and when the worker dies.
	 */
	async call(hook: string, data: unknown, env: PluginEnv, dry: boolean, timeout: number): Promise<unknown> {
		await this.start();
		const worker = this.worker;
		if (!worker) throw new Error("It is not running");

		return new Promise<unknown>((resolve, reject) => {
			const id = ++this.sequence;
			const timer = deadline(timeout, () => {
				this.calls.delete(id);
				reject(new PluginTimeout(`No answer in ${timeout} ms`));
				this.check(worker);
			});
			this.calls.set(id, { resolve, reject, timer });
			try {
				worker.postMessage({ t: "call", id, hook, data, env, dry });
			} catch (error) {
				timer.cancel();
				this.calls.delete(id);
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}

	/** Stops the worker. The next call starts it again. */
	async stop(): Promise<void> {
		const worker = this.worker;
		if (!worker) return;
		this.gone(worker);
		await worker.terminate().catch(() => undefined);
	}

	get running(): boolean {
		return this.worker != null;
	}

	// A call ran out of time. Waiting on something outside is no reason to kill the
	// calls running beside it; not answering a ping is: the thread is stuck.
	private check(worker: Worker): void {
		if (this.ping || this.worker !== worker) return;
		this.ping = deadline(PONG_MS, () => {
			this.ping = null;
			if (this.worker !== worker) return;
			this.log("warn", "not answering, stopped. It starts again on the next call");
			this.restarts++;
			this.drop(worker);
		});
		try { worker.postMessage({ t: "ping", id: 0 }); } catch { /* the timer takes care */ }
	}

	private drop(worker: Worker): void {
		this.gone(worker);
		worker.terminate().catch(() => undefined);
	}

	// The worker is no longer the one in use: whatever waited on it is told.
	private gone(worker: Worker): void {
		if (this.worker !== worker) return;
		this.worker = null;
		this.starting = null;
		if (this.ping) { this.ping.cancel(); this.ping = null; }
		for (const call of this.calls.values()) {
			call.timer.cancel();
			call.reject(new Error("The plugin stopped before answering"));
		}
		this.calls.clear();
	}

	private onMessage(worker: Worker, message: any): void {
		if (message?.t == "done") {
			const call = this.calls.get(message.id);
			if (!call) return;
			this.calls.delete(message.id);
			call.timer.cancel();
			if (message.ok) call.resolve(message.value);
			else call.reject(new Error(String(message.error)));
		} else if (message?.t == "pong") {
			if (this.ping) { this.ping.cancel(); this.ping = null; }
		} else if (message?.t == "log") {
			this.log(String(message.level), String(message.text));
		} else if (message?.t == "rpc") {
			const answer = (reply: object): void => {
				try { if (this.worker === worker) worker.postMessage({ t: "res", id: message.id, ...reply }); } catch { /* gone meanwhile */ }
			};
			Promise.resolve()
				.then(() => this.service(String(message.method), Array.isArray(message.args) ? message.args : []))
				.then(value => answer({ ok: true, value }), error => answer({ ok: false, error: String(error?.message || error).slice(0, 500) }));
		}
	}
}

export { PluginWorker, PluginTimeout };
export type { PluginService, PluginLog };
