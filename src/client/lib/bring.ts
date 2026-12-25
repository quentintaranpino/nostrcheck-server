/**
 * What bringing notes and bringing files share: waiting without losing the
 * Stop button, and saying how many were left out and why.
 */

/** Ends the run. Its message is for the person. */
class Halt extends Error {}

const plural = (n: number, one: string, many: string): string => `${n.toLocaleString('en')} ${n == 1 ? one : many}`;

/** Waits by the clock: timers run late in a tab nobody is looking at. False when it was stopped meanwhile. */
const pause = async (seconds: number, signal: AbortSignal, tick?: (left: number) => void): Promise<boolean> => {
	const until = Date.now() + seconds * 1000;
	while (Date.now() < until && !signal.aborted) {
		tick?.(Math.ceil((until - Date.now()) / 1000));
		await new Promise(resolve => setTimeout(resolve, Math.min(1000, Math.max(1, until - Date.now()))));
	}
	return !signal.aborted;
};

/** The seconds a 429 or a 503 asks to wait. */
const retryAfter = (response: Response): number => Math.min(120, Number(response.headers.get('Retry-After')) || 30) + 1;

/** A signal that also fires after `ms`. */
const within = (ms: number, signal: AbortSignal): AbortSignal => {
	const both = new AbortController();
	const end = (): void => { clearTimeout(timer); both.abort(); };
	const timer = setTimeout(end, ms);
	if (signal.aborted) end();
	else signal.addEventListener('abort', end, { once: true });
	return both.signal;
};

const add = (reasons: Map<string, number>, reason: string, count = 1): void => { reasons.set(reason, (reasons.get(reason) || 0) + count); };

/** "Too big for this relay (3). Signed by another key (1)." */
const reasonText = (reasons: Map<string, number>): string =>
	[...reasons].sort((a, b) => b[1] - a[1]).map(([reason, count]) => `${reason.replace(/\.$/, '')} (${count.toLocaleString('en')}).`).join(' ');

export { Halt, add, pause, plural, reasonText, retryAfter, within };
