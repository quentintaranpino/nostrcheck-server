/**
 * Any server-rendered person whose profile this relay doesn't have
 * (data-profile="missing" with data-hex) gets its name, picture and bio from
 * a few public relays: [data-field="name"], [data-field="about"],
 * and the picture over the robot in .nc-person-avatar.
 */
import { loadProfiles } from '../lib/profiles.js';
import type { Profile } from '../lib/profiles.js';

const applyProfile = (card: HTMLElement, profile: Profile): void => {
	const name = card.querySelector<HTMLElement>('[data-field="name"]');
	const about = card.querySelector<HTMLElement>('[data-field="about"]');
	if (name && profile.name) name.textContent = profile.name;
	if (about && profile.about) about.textContent = profile.about;
	const avatar = card.querySelector<HTMLElement>('.nc-person-avatar');
	if (avatar && profile.picture && !avatar.querySelector('img')) {
		const img = document.createElement('img');
		img.alt = '';
		img.loading = 'lazy';
		img.decoding = 'async';
		img.referrerPolicy = 'no-referrer';
		img.src = profile.picture;
		avatar.append(img);
	}
	card.removeAttribute('data-profile');
};

// Fills the given people (or every missing one under a root); for content a
// page adds later, like a feed loading older notes.
const fillProfiles = (cards: HTMLElement[]): void => {
	const missing = cards.filter(card => card.dataset.profile == 'missing' && card.dataset.hex);
	if (missing.length == 0) return;
	loadProfiles(missing.map(card => card.dataset.hex || ''), (hex, profile) => {
		for (const card of missing) if (card.dataset.hex == hex) applyProfile(card, profile);
	});
};

const initProfileFill = (): void => {
	// A picture that fails to load leaves the robot under it showing. error
	// doesn't bubble: listen in the capture phase for every avatar at once.
	document.addEventListener('error', event => {
		if (event.target instanceof HTMLImageElement && event.target.closest('.nc-person-avatar')) event.target.remove();
	}, true);
	// The ones that failed before this script ran never reach that listener.
	for (const img of document.querySelectorAll<HTMLImageElement>('.nc-person-avatar img')) {
		if (img.complete && img.naturalWidth == 0) img.remove();
	}
	fillProfiles([...document.querySelectorAll<HTMLElement>('[data-profile="missing"][data-hex]')]);
};

export { initProfileFill, fillProfiles };
