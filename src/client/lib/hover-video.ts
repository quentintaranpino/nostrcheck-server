/**
 * Plays a video over its still picture while the mouse is on it, without sound.
 * One player for the whole page: nothing of a video is downloaded until then,
 * and it stops when the pointer leaves.
 */
import { el } from './dom.js';
import { reducedMotion } from './thumb.js';

const DELAY = 120;
let player: HTMLVideoElement | null = null;
let timer = 0;
let host: HTMLElement | null = null;

const stop = (): void => {
	window.clearTimeout(timer);
	host = null;
	if (!player) return;
	player.pause();
	player.remove();
	player.removeAttribute('src');
	player.load();
};

const build = (): HTMLVideoElement => {
	const video = el('video', 'nc-hover-video');
	video.muted = true;
	video.loop = true;
	video.playsInline = true;
	video.tabIndex = -1;
	video.setAttribute('aria-hidden', 'true');
	video.addEventListener('playing', () => video.classList.add('is-playing'));
	return video;
};

const start = (tile: HTMLElement, url: string): void => {
	stop();
	host = tile;
	timer = window.setTimeout(() => {
		if (!tile.isConnected || host != tile) return;
		player = player || build();
		player.classList.remove('is-playing');
		player.src = url;
		tile.insertBefore(player, tile.querySelector('.nc-gal-kind, .nc-file-kind'));
		player.play().catch(() => undefined);
	}, DELAY);
};

/**
 * @param root - What holds the tiles, now or later.
 * @param selector - Which ones are videos.
 * @param urlOf - Where the video of a tile is.
 */
const playOnHover = (root: HTMLElement, selector: string, urlOf: (tile: HTMLElement) => string): void => {
	if (reducedMotion()) return;
	root.addEventListener('pointerover', event => {
		if (event.pointerType != 'mouse') return;
		const tile = (event.target as Element).closest<HTMLElement>(selector);
		if (tile && tile != host) start(tile, urlOf(tile));
	});
	root.addEventListener('pointerout', event => {
		if (host && !host.contains(event.relatedTarget as Node | null)) stop();
	});
};

export { playOnHover };
