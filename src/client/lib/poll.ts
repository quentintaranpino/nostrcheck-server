/**
 * Runs a task on a timer, but only while its element is on screen and the
 * tab is in front, never on top of a run that hasn't finished, and less often
 * after a failure.
 * @param element - What has to be visible for the task to run.
 * @param interval - Milliseconds between runs.
 * @param task - The work. A rejection counts as a failure.
 * @returns A function that stops it.
 */
const pollVisible = (element: Element, interval: number, task: () => Promise<void>): (() => void) => {

	const MAX_SKIP = 10;
	let onScreen = true;
	let running = false;
	let failures = 0;
	let skip = 0;

	const observer = 'IntersectionObserver' in window ? new IntersectionObserver(entries => {
		for (const entry of entries) onScreen = entry.isIntersecting;
	}) : null;
	observer?.observe(element);

	const tick = async (): Promise<void> => {
		if (running || document.hidden || !onScreen) return;
		if (skip > 0) {
			skip--;
			return;
		}
		running = true;
		try {
			await task();
			failures = 0;
		} catch {
			failures++;
			skip = Math.min(failures, MAX_SKIP);
		}
		running = false;
	};

	const timer = setInterval(tick, Math.max(interval, 1000));

	return () => {
		clearInterval(timer);
		observer?.disconnect();
	};
};

export { pollVisible };
