/**
 * What a Nostr profile (kind 0) puts in the head of a page: the picture over
 * the robot, the banner, the text about them and their links. On the public
 * profile and on the home of the account; each part is drawn where the page has
 * a place for it: [data-pf-avatar], [data-pf-banner], [data-pf-about], [data-pf-links].
 */
import { el, icon } from './dom.js';
import { clean, safeUrl, type Kind0 } from './nostr.js';

/**
 * @param root - The page.
 * @param profile - The content of the kind 0.
 * @param addresses - The addresses registered here, already in the links.
 * @param pictures - Whether to paint the picture and the banner too.
 */
const paintProfile = (root: HTMLElement, profile: Kind0, addresses: string[], pictures = true): void => {
	const $ = (selector: string): HTMLElement | null => root.querySelector<HTMLElement>(selector);
	const avatar = $('[data-pf-avatar]');
	const picture = safeUrl(profile.picture);
	if (avatar && pictures) {
		avatar.querySelector('img')?.remove();
		if (picture) {
			const img = el('img');
			img.alt = ''; img.referrerPolicy = 'no-referrer'; img.decoding = 'async'; img.src = picture;
			img.addEventListener('error', () => img.remove());
			avatar.append(img);
		}
	}
	const banner = $('[data-pf-banner]');
	const bannerUrl = safeUrl(profile.banner);
	if (banner && pictures) {
		banner.replaceChildren();
		banner.classList.toggle('has-media', !!bannerUrl);
		if (bannerUrl) {
			const video = /\.(mp4|webm|mov)(\?|$)/i.test(bannerUrl);
			const media = video ? el('video') : el('img');
			if (media instanceof HTMLVideoElement) { media.muted = true; media.loop = true; media.autoplay = !matchMedia('(prefers-reduced-motion: reduce)').matches; media.playsInline = true; }
			else { media.alt = ''; media.referrerPolicy = 'no-referrer'; }
			media.src = bannerUrl;
			media.addEventListener('error', () => { media.remove(); banner.classList.remove('has-media'); });
			banner.append(media);
		}
	}
	const about = $('[data-pf-about]');
	const aboutText = clean(profile.about, 1200);
	if (about) { about.textContent = aboutText; about.hidden = !aboutText; }
	const links = $('[data-pf-links]');
	if (links) {
		// The addresses registered here come from the server and stay.
		links.querySelectorAll('[data-filled]').forEach(node => node.remove());
		const add = (kind: string, symbol: string, label: string, text: string, href = ''): void => {
			const li = el('li', 'nc-pf-link');
			li.dataset.kind = kind; li.dataset.filled = ''; li.title = label;
			const value = href ? el('a') : el('span');
			value.append(el('span', 'nc-sr', `${label}: `), text);
			if (value instanceof HTMLAnchorElement) {
				value.href = href;
				if (/^https?:/.test(href)) { value.target = '_blank'; value.rel = 'noopener noreferrer nofollow me'; }
			}
			li.append(icon(symbol), value);
			links.append(li);
		};
		const nip05 = clean(profile.nip05, 120).replace(/^_@/, '');
		// Claimed in the profile, not checked by this server: no check mark.
		if (nip05 && !addresses.includes(nip05)) add('claimed', 'user', 'Nostr address', nip05);
		const website = safeUrl(profile.website) || (typeof profile.website == 'string' && /^[\w.-]+\.[a-z]{2,}(\/\S*)?$/i.test(profile.website.trim()) ? 'https://' + profile.website.trim() : '');
		if (website) add('web', 'link', 'Website', website.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, ''), website);
		const lud16 = clean(profile.lud16, 120);
		if (/^[^\s@]+@[^\s@]+$/.test(lud16)) add('pay', 'bolt', 'Lightning address', lud16, `lightning:${lud16}`);
		links.hidden = links.children.length == 0;
	}
};

export { paintProfile };
