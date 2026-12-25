/**
 * Public profile (/u/:who, and /profile/:who). The server renders the key, the
 * addresses registered here and the file count; this fills the rest from
 * Nostr relays:
 *   header - kind 0 (name, picture, banner, about, website, lud16), kind 3
 *            (following) and the relay count;
 *   notes  - kind 1, newest first, 20 at a time on scroll, opening in the
 *            shared note viewer (data-note-group);
 *   files  - the public gallery island for this key;
 *   relays - kind 10002 / 10050 with NIP-11 info and reachability, read only.
 * A visitor can follow the key, signing with their extension (lib/follow.ts).
 * The owner manages all of it on /account; here they only get a link there.
 */
import type { NoteItem } from '../lib/note-viewer.js';
import { el, icon } from '../lib/dom.js';
import { fillMentions, renderBody } from '../lib/note-body.js';
import { COUNT_RELAYS, DEFAULT_RELAYS, clean, countFollowers, countFollowing, countNotes, newest, now, query, safeUrl, signer, type Kind0, type NostrEvent } from '../lib/nostr.js';
import { follows, readList, setFollow } from '../lib/follow.js';
import { wireTabs } from '../lib/tabs.js';
import { fetchRelayList, mountRelayList } from '../lib/relay-list.js';

const PAGE = 20;
const MAX_MEDIA = 4;

const initProfile = (): void => {
	const root = document.querySelector<HTMLElement>('[data-profile]');
	if (!root) return;
	const pubkey = root.dataset.pubkey || '';
	if (!/^[a-f0-9]{64}$/.test(pubkey)) return;
	const npub = root.dataset.npub || '';
	const username = root.dataset.username || '';
	let usernames: string[] = [];
	try { usernames = JSON.parse(root.dataset.usernames || '[]'); } catch { usernames = []; }
	const serverRelay = root.dataset.serverRelay || '';
	const readRelays = (): string[] => [...new Set([...(serverRelay ? [serverRelay] : []), ...DEFAULT_RELAYS])];
	const $ = <T extends Element = HTMLElement>(selector: string): T | null => root.querySelector<T>(selector);

	let profile: Kind0 = {};

	// ── Header ─────────────────────────────────────────────────────────
	const renderHeader = (): void => {
		const name = clean(profile.display_name, 64) || clean(profile.name, 64) || username || (npub.slice(0, 14) + '…');
		const nameEl = $('[data-pf-name]');
		if (nameEl) nameEl.textContent = name;
		const avatar = $('[data-pf-avatar]');
		const picture = safeUrl(profile.picture);
		if (avatar) {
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
		if (banner) {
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
			if (nip05 && !usernames.includes(nip05)) add('claimed', 'user', 'Nostr address', nip05);
			const website = safeUrl(profile.website) || (typeof profile.website == 'string' && /^[\w.-]+\.[a-z]{2,}(\/\S*)?$/i.test(profile.website.trim()) ? 'https://' + profile.website.trim() : '');
			if (website) add('web', 'link', 'Website', website.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, ''), website);
			const lud16 = clean(profile.lud16, 120);
			if (/^[^\s@]+@[^\s@]+$/.test(lud16)) add('pay', 'bolt', 'Lightning address', lud16, `lightning:${lud16}`);
			links.hidden = links.children.length == 0;
		}
	};

	// Cached copy first, so the header doesn't flash empty.
	try {
		const cached = JSON.parse(localStorage.getItem('publicData') || 'null');
		if (cached && typeof cached == 'object' && cached.pubkey == pubkey) { profile = cached; renderHeader(); }
	} catch { /* no cache */ }

	const loadProfile = async (): Promise<void> => {
		const event = await newest(readRelays(), 0, pubkey);
		if (!event) return;
		try {
			const content = JSON.parse(event.content);
			if (!content || typeof content != 'object') return;
			profile = content;
			try { localStorage.setItem('publicData', JSON.stringify({ ...content, pubkey })); } catch { /* storage full or blocked */ }
			renderHeader();
		} catch { /* not JSON */ }
	};

	// The author's relay list, once: the relay count in the header and the notes' sources.
	const relayCount = $('[data-pf-relays]');
	const relayList = fetchRelayList(pubkey, readRelays());
	relayList.then(({ relays }) => { if (relayCount) relayCount.textContent = String(relays.length); });
	const writeRelays = async (): Promise<string[]> => (await relayList).relays.filter(r => r.write).map(r => r.url).slice(0, 8);

	// No relay answered: a dash, which is not the same as zero.
	const showFigure = (selector: string, count: number | null): void => {
		const target = $(selector);
		if (!target) return;
		target.textContent = count == null ? '—' : count.toLocaleString('en');
		if (count == null) target.title = 'No relay answered'; else target.removeAttribute('title');
	};
	const loadFigures = async (): Promise<void> => {
		countFollowers(pubkey, count => showFigure('[data-pf-followers]', count));
		countFollowing(readRelays(), pubkey, async () => [...COUNT_RELAYS, ...await writeRelays()]).then(count => showFigure('[data-pf-following]', count));
		countNotes(pubkey, [...(serverRelay ? [serverRelay] : []), ...await writeRelays()], count => showFigure('[data-pf-note-count]', count));
	};

	// ── Follow ─────────────────────────────────────────────────────────
	const startFollow = (): void => {
		const button = $<HTMLButtonElement>('[data-pf-follow]');
		const note = $('[data-pf-follow-note]');
		const dialog = $<HTMLDialogElement>('[data-pf-start]');
		if (!button || !note || !dialog) return;
		let following = false;
		const paint = (): void => {
			button.textContent = following ? 'Unfollow' : 'Follow';
			button.classList.toggle('nc-button-primary', !following);
		};
		const confirmStart = (): Promise<boolean> => new Promise(resolve => {
			dialog.returnValue = '';
			dialog.addEventListener('close', () => resolve(dialog.returnValue == 'start'), { once: true });
			dialog.showModal();
		});
		button.hidden = false;
		// Signed in: whether they already follow. The extension is only asked on a click.
		const viewer = root.dataset.viewer || '';
		if (/^[a-f0-9]{64}$/.test(viewer)) {
			button.disabled = true;
			readList(viewer, serverRelay).then(({ event }) => { following = follows(event, pubkey); paint(); }).finally(() => { button.disabled = false; });
		}
		button.addEventListener('click', async () => {
			const extension = signer();
			if (!extension) { note.textContent = 'Following needs a Nostr browser extension, to sign the change with your key.'; return; }
			button.disabled = true;
			button.textContent = following ? 'Unfollowing…' : 'Following…';
			note.textContent = '';
			try {
				const key = await extension.getPublicKey();
				if (key == pubkey) note.textContent = 'This is your own profile.';
				else if (viewer && key != viewer) note.textContent = 'Your extension is using another key than the account you are signed in with.';
				else {
					const on = !following;
					const problem = await setFollow(key, pubkey, on, serverRelay, confirmStart);
					if (!problem) following = on;
					note.textContent = problem || (on ? 'You follow this account now.' : 'You no longer follow this account.');
				}
			} catch (error) {
				note.textContent = `Nothing was changed: ${error instanceof Error && error.message ? error.message : 'the extension did not sign'}.`;
			}
			button.disabled = false;
			paint();
			button.focus();
		});
	};

	// ── Tabs, addressable by hash (#nostrNotes, #hostedFiles, #userRelays) ──
	const tabs = [...root.querySelectorAll<HTMLButtonElement>('[data-pf-tab]')];
	const started = new Set<string>();
	const select = (id: string): void => {
		const tab = tabs.find(t => t.dataset.pfTab == id) || tabs[0];
		if (!tab) return;
		for (const t of tabs) {
			const on = t == tab;
			t.setAttribute('aria-selected', on ? 'true' : 'false');
			t.tabIndex = on ? 0 : -1;
			const panel = document.getElementById(t.dataset.pfTab || '');
			if (panel) panel.hidden = !on;
		}
		const key = tab.dataset.pfTab || '';
		if (!started.has(key)) { started.add(key); starters[key]?.(); }
	};
	wireTabs(tabs, tab => { select(tab.dataset.pfTab || ''); history.replaceState(null, '', `#${tab.dataset.pfTab}`); });

	// ── Notes ──────────────────────────────────────────────────────────
	const startNotes = (): void => {
		const list = $('[data-pf-notes]');
		const state = $('[data-pf-notes-state]');
		const sentinel = $('[data-pf-notes-more]');
		if (!list || !state || !sentinel) return;
		let until = now() + 60;
		let loading = false;
		let done = false;
		const seen = new Set<string>();

		const item = (event: NostrEvent): HTMLLIElement => {
			const text = String(event.content || '');
			const li = el('li', 'nc-pf-note');
			li.dataset.noteItem = '';
			const data: NoteItem = { event_id: event.id, pubkey: event.pubkey, created_at: event.created_at, content: text, kind: event.kind, tags: event.tags, authorName: clean(profile.display_name, 64) || clean(profile.name, 64) || username, authorPicture: safeUrl(profile.picture) };
			li.dataset.event = JSON.stringify(data);
			const body = el('div', 'nc-pf-note-text');
			body.append(renderBody(text.trim().replace(/\n{3,}/g, '\n\n')));
			const media = body.querySelector('.nc-nv-media');
			if (media) {
				// Here a picture opens the note, like the rest of it, and only the first ones show.
				const all = [...media.children];
				for (const extra of all.slice(MAX_MEDIA)) extra.remove();
				for (const link of media.querySelectorAll('a')) { const box = el('div', link.className); box.append(...link.childNodes); link.replaceWith(box); }
				for (const img of media.querySelectorAll('img')) img.addEventListener('error', () => img.parentElement?.remove());
				for (const video of media.querySelectorAll('video')) video.addEventListener('click', event => event.stopPropagation());
				if (all.length > MAX_MEDIA) media.append(el('span', 'nc-pf-note-more', `+${all.length - MAX_MEDIA}`));
				media.remove();
			}
			if (body.textContent?.trim()) li.append(body);
			if (media) li.append(media);
			fillMentions(li);
			const meta = el('p', 'nc-pf-note-meta');
			const time = el('time', '', new Date(event.created_at * 1000).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' }));
			time.dateTime = new Date(event.created_at * 1000).toISOString();
			const open = el('button', 'nc-note-open');
			open.type = 'button';
			open.dataset.noteOpen = '';
			open.setAttribute('aria-label', `Open this note, ${time.textContent}`);
			open.append(time);
			meta.append(open);
			if (event.tags.some(t => t[0] == 'e')) meta.append(el('span', '', 'Reply'));
			li.append(meta);
			return li;
		};

		// Where the author writes (their relay list), plus the usual ones.
		let sources: string[] = [];
		const more = async (): Promise<void> => {
			if (loading || done) return;
			loading = true;
			if (!sources.length) {
				const { relays } = await relayList;
				sources = [...new Set([...relays.filter(r => r.write).map(r => r.url).slice(0, 8), ...readRelays()])];
			}
			const events = (await query(sources, { kinds: [1], authors: [pubkey], until, limit: PAGE })).filter(e => e.pubkey == pubkey && !seen.has(e.id));
			if (events.length == 0) {
				done = true;
				state.textContent = seen.size ? 'No more notes.' : 'No notes found on these relays.';
				loading = false;
				return;
			}
			for (const event of events) { seen.add(event.id); list.append(item(event)); }
			until = events[events.length - 1].created_at - 1;
			state.textContent = '';
			loading = false;
			// Still on screen after a short page: keep going.
			if (sentinel.getBoundingClientRect().top < window.innerHeight + 400) more();
		};
		new IntersectionObserver(entries => { if (entries[0].isIntersecting) more(); }, { rootMargin: '800px' }).observe(sentinel);
		more();
	};

	// ── Relays (read only) ─────────────────────────────────────────────
	const startRelays = (): void => {
		const panel = document.getElementById('userRelays');
		if (panel) mountRelayList(panel, { pubkey, owner: false, readRelays });
	};

	const starters: Record<string, () => void> = {
		nostrNotes: startNotes,
		userRelays: startRelays,
	};

	loadProfile();
	loadFigures();
	startFollow();
	const fromHash = window.location.hash.slice(1);
	select(tabs.some(t => t.dataset.pfTab == fromHash) ? fromHash : 'nostrNotes');
	window.addEventListener('hashchange', () => { const id = window.location.hash.slice(1); if (tabs.some(t => t.dataset.pfTab == id)) select(id); });
};

export { initProfile };
