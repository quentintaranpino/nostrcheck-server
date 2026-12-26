/**
 * Which videos of the grid play. Only the ones in view, at most four at a time
 * and the closest to the middle of the screen first; one that leaves the view
 * drops its source, so a long session does not keep every file it scrolled past.
 */

// Each one is a download: with more, none of them gets enough to play smoothly.
const MAX_PLAYING = 4;
// Above this a paused video also lets go of what it buffered.
const DETACH_BYTES = 25 * 1024 * 1024;

interface Videos {
	watch: (video: HTMLVideoElement) => void;
	unwatch: (video: HTMLVideoElement) => void;
	reconcile: () => void;
	stopAll: () => void;
	setAutoplay: (on: boolean) => void;
	setSpeed: (speed: number) => void;
	speed: () => number;
	destroy: () => void;
}

/**
 * Starts the bookkeeping of the videos of one grid.
 * @param autoplay - Whether videos in view play on their own.
 * @param speed - Playback rate.
 */
const createVideos = (autoplay: boolean, speed: number): Videos => {

	const inView = new Set<HTMLVideoElement>();
	const playing = new Set<HTMLVideoElement>();

	const attach = (video: HTMLVideoElement): void => {
		// A still of it, small: there is something to look at before the video comes.
		if (!video.poster && video.dataset.poster) video.poster = video.dataset.poster;
		if (video.isConnected && !video.getAttribute('src')) video.setAttribute('src', video.dataset.src || '');
	};

	const start = (video: HTMLVideoElement): void => {
		if (!video.isConnected) return;
		attach(video);
		playing.add(video);
		video.playbackRate = speed;
		video.play().catch(() => { /* the browser refused: the poster stays */ });
	};

	// Dropping src and calling load() is what aborts the transfer; pausing alone keeps it.
	const stop = (video: HTMLVideoElement, release: boolean): void => {
		playing.delete(video);
		try {
			video.pause();
			if ((release || Number(video.dataset.filesize) > DETACH_BYTES) && video.getAttribute('src')) {
				video.removeAttribute('src');
				video.load();
			}
		} catch { /* already gone */ }
	};

	const stopAll = (): void => {
		for (const video of [...playing]) stop(video, true);
	};

	const reconcile = (): void => {
		for (const video of [...inView]) if (!video.isConnected) inView.delete(video);
		if (!autoplay || document.hidden) {
			stopAll();
			if (!document.hidden) for (const video of inView) attach(video);
			return;
		}
		const centre = window.innerHeight / 2;
		const ranked = [...inView]
			.map(video => { const rect = video.getBoundingClientRect(); return { video, distance: Math.abs(rect.top + rect.height / 2 - centre) }; })
			.sort((a, b) => a.distance - b.distance);
		const winners = new Set(ranked.slice(0, MAX_PLAYING).map(item => item.video));
		for (const video of [...playing]) if (!winners.has(video)) stop(video, false);
		for (const item of ranked) {
			// The rest wait with their still, without downloading anything.
			if (!winners.has(item.video)) { if (!item.video.poster && item.video.dataset.poster) item.video.poster = item.video.dataset.poster; }
			else if (!playing.has(item.video)) start(item.video);
		}
	};

	const observer = new IntersectionObserver(entries => {
		for (const entry of entries) {
			const video = entry.target as HTMLVideoElement;
			if (entry.isIntersecting) {
				inView.add(video);
			} else {
				inView.delete(video);
				stop(video, true);
			}
		}
		reconcile();
	}, { threshold: 0.1, rootMargin: '120px 0px 400px 0px' });

	const onVisibility = (): void => { if (document.hidden) stopAll(); else reconcile(); };
	document.addEventListener('visibilitychange', onVisibility);

	return {
		watch: video => observer.observe(video),
		unwatch: video => { observer.unobserve(video); inView.delete(video); stop(video, true); },
		reconcile,
		stopAll,
		setAutoplay: value => { autoplay = value; reconcile(); },
		setSpeed: value => { speed = value; for (const video of playing) video.playbackRate = value; },
		speed: () => speed,
		destroy: () => { stopAll(); observer.disconnect(); document.removeEventListener('visibilitychange', onVisibility); },
	};
};

export { createVideos };
export type { Videos };
