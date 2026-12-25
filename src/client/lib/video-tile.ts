/**
 * A video in a grid of files: a still frame, asked for when it comes into view,
 * that plays without sound while the pointer is over it. Sound and controls are
 * in the viewer it opens.
 */
import { el } from './dom.js';
import { reducedMotion } from './thumb.js';

let seen: IntersectionObserver | null = null;

// Only the ones in view ask for their first frame.
const watch = (video: HTMLVideoElement): void => {
	seen = seen || new IntersectionObserver(entries => {
		for (const entry of entries) {
			if (!entry.isIntersecting) continue;
			const shown = entry.target as HTMLVideoElement;
			seen?.unobserve(shown);
			if (shown.dataset.src) shown.src = `${shown.dataset.src}#t=0.1`;
		}
	}, { rootMargin: '200px' });
	seen.observe(video);
};

/**
 * Makes one.
 * @param url - Where the video is.
 * @param host - What the pointer has to be over to play it.
 * @param onError - The browser can't show it.
 */
const videoTile = (url: string, host: HTMLElement, onError: () => void): HTMLVideoElement => {
	const video = el('video');
	video.dataset.src = url;
	video.preload = 'metadata';
	video.muted = true;
	video.loop = true;
	video.playsInline = true;
	video.tabIndex = -1;
	video.addEventListener('error', onError);
	host.addEventListener('pointerenter', event => {
		if (event.pointerType == 'mouse' && !reducedMotion() && video.src) video.play().catch(() => undefined);
	});
	host.addEventListener('pointerleave', () => {
		if (video.paused) return;
		video.pause();
		video.currentTime = 0.1;
	});
	watch(video);
	return video;
};

export { videoTile };
