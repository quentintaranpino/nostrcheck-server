/**
 * The text of a Nostr note as nodes, shared by the note viewer and the note
 * lists: live links, mentions, hashtags, pictures and videos.
 */
import { decode, npubEncode } from 'nostr-tools/nip19';
import { el } from './dom.js';
import { loadProfiles } from './profiles.js';

const IMAGE = /\.(?:jpe?g|png|webp|gif|avif)(?:\?\S*)?$/i;
const VIDEO = /\.(?:mp4|webm|mov)(?:\?\S*)?$/i;
const TOKEN = /(https?:\/\/[^\s<>"]+|nostr:(?:npub|nprofile|note|nevent|naddr)1[02-9ac-hj-np-z]+|#[\p{L}\p{N}_]+)/gu;

const safe = <T>(fn: () => T, fallback: T): T => { try { return fn(); } catch { return fallback; } };
const npubOf = (hex: string): string => safe(() => npubEncode(hex), '');
const shortNpub = (hex: string): string => { const n = npubOf(hex); return n ? `${n.slice(0, 12)}…${n.slice(-6)}` : hex.slice(0, 12); };

// The text as nodes: pictures and videos become media, links stay links,
// mentions point at the profile, hashtags are marked. Text is never HTML. Without
// showMedia the pictures and videos stay links too.
const renderBody = (content: string, showMedia = true): DocumentFragment => {
	const out = document.createDocumentFragment();
	const media: HTMLElement[] = [];
	let last = 0;
	// A picture moves under the text: the blank lines around its link go with it.
	let moved = false;
	const write = (text: string): void => {
		if (moved && out.lastChild instanceof Text) {
			const before = out.lastChild.data;
			const gap = (before.match(/\s*$/)?.[0] || '') + (text.match(/^\s*/)?.[0] || '');
			out.lastChild.data = before.trimEnd();
			const lines = Math.min(2, gap.split('\n').length - 1);
			text = (lines ? '\n'.repeat(lines) : ' ') + text.trimStart();
		}
		moved = false;
		out.append(text);
	};
	for (const match of content.matchAll(TOKEN)) {
		const token = match[0];
		const at = match.index || 0;
		if (at > last) write(content.slice(last, at));
		last = at + token.length;
		if (token.startsWith('http')) {
			const url = token.replace(/[),.;:!?]+$/, '');
			last -= token.length - url.length;
			if (showMedia && IMAGE.test(url)) {
				const link = el('a', 'nc-nv-pic');
				link.href = url; link.target = '_blank'; link.rel = 'noopener noreferrer';
				const img = el('img');
				img.src = url; img.alt = ''; img.loading = 'lazy'; img.decoding = 'async'; img.referrerPolicy = 'no-referrer';
				link.append(img);
				media.push(link);
				moved = true;
				continue;
			}
			if (showMedia && VIDEO.test(url)) {
				const video = el('video', 'nc-nv-video');
				video.src = url; video.controls = true; video.preload = 'metadata';
				media.push(video);
				moved = true;
				continue;
			}
			const link = el('a', '', url.replace(/^https?:\/\/(www\.)?/, '').slice(0, 60) + (url.length > 68 ? '…' : ''));
			link.href = url; link.target = '_blank'; link.rel = 'noopener noreferrer nofollow';
			out.append(link);
			continue;
		}
		if (token.startsWith('nostr:')) {
			const bech = token.slice(6);
			const decoded = safe(() => decode(bech), null);
			const link = el('a', 'nc-nv-mention');
			if (decoded && (decoded.type == 'npub' || decoded.type == 'nprofile')) {
				const hex = decoded.type == 'npub' ? decoded.data : decoded.data.pubkey;
				link.href = `/u/${hex}`;
				link.textContent = '@' + shortNpub(hex);
				link.dataset.mention = hex;
			} else {
				link.href = `/n/${bech}`;
				link.textContent = bech.slice(0, 14) + '…';
			}
			out.append(link);
			continue;
		}
		out.append(el('span', 'nc-nv-tag', token));
	}
	if (last < content.length) write(content.slice(last));
	// The line breaks that led to a picture now lead nowhere.
	if (out.lastChild instanceof Text) out.lastChild.data = out.lastChild.data.trimEnd();
	if (media.length) {
		const strip = el('div', 'nc-nv-media');
		strip.append(...media);
		out.append(strip);
	}
	return out;
};

const hasMedia = (content: string): boolean =>
	(content.match(TOKEN) || []).map(token => token.replace(/[),.;:!?]+$/, '')).some(url => url.startsWith('http') && (IMAGE.test(url) || VIDEO.test(url)));

// Mentions start as a short npub; the name replaces it when a relay has it.
const fillMentions = (root: ParentNode): void => {
	const links = [...root.querySelectorAll<HTMLElement>('[data-mention]')];
	loadProfiles(links.map(link => link.dataset.mention || ''), (hex, profile) => {
		if (!profile.name) return;
		for (const link of links) if (link.dataset.mention == hex) { link.textContent = '@' + profile.name; link.classList.add('has-name'); }
	});
};

export { fillMentions, hasMedia, npubOf, renderBody, safe, shortNpub };
