/**
 * A play button for a sound in a grid of files. One plays at a time, and it
 * stops when its tile leaves the page. The rest is in the viewer.
 */
import { iconButton } from './dom.js';

let player: HTMLAudioElement | null = null;
let current: HTMLButtonElement | null = null;

const show = (button: HTMLButtonElement, playing: boolean): void => {
	const use = button.querySelector('use');
	use?.setAttribute('href', (use.getAttribute('href') || '').replace(/#.*$/, playing ? '#pause' : '#play'));
	button.setAttribute('aria-pressed', String(playing));
	button.toggleAttribute('data-playing', playing);
};

const stop = (): void => {
	player?.pause();
	if (current) show(current, false);
};

/**
 * @param url - Where the sound is.
 * @param label - What it plays, for a screen reader.
 */
const audioButton = (url: string, label: string): HTMLButtonElement => {
	const button = iconButton('nc-af-play', label, 'play');
	button.setAttribute('aria-pressed', 'false');
	button.addEventListener('click', event => {
		event.stopPropagation();
		if (!player) {
			player = new Audio();
			player.addEventListener('ended', () => { stop(); current?.style.setProperty('--played', '0%'); });
			player.addEventListener('error', () => { stop(); if (current) current.disabled = true; });
			player.addEventListener('timeupdate', () => {
				if (!current?.isConnected) { stop(); return; }
				if (player && player.duration > 0) current.style.setProperty('--played', `${player.currentTime / player.duration * 100}%`);
			});
		}
		if (current == button && !player.paused) { stop(); return; }
		if (current != button) {
			stop();
			current?.style.setProperty('--played', '0%');
			current = button;
			player.src = url;
		}
		show(button, true);
		player.play().catch(() => show(button, false));
	});
	return button;
};

export { audioButton };
