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
 * The owner manages all of it on /account; here they only get a link there.
 */
import type { NoteItem } from '../lib/note-viewer.js';
import { el } from '../lib/dom.js';
import { DEFAULT_RELAYS, clean, newest, now, query, safeUrl, type Kind0, type NostrEvent } from '../lib/nostr.js';
import { fetchRelayList, mountRelayList } from '../lib/relay-list.js';

const PAGE = 20;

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
		const initial = avatar?.querySelector('.nc-person-initial');
		if (initial) initial.textContent = name.slice(0, 1).toUpperCase();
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
				if (media instanceof HTMLVideoElement) { media.muted = true; media.loop = true; media.autoplay = true; media.playsInline = true; }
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
			links.replaceChildren();
			const nip05 = clean(profile.nip05, 120);
			if (nip05 && !usernames.includes(nip05)) links.append(Object.assign(el('li'), { textContent: nip05 }));
			const website = safeUrl(profile.website) || (typeof profile.website == 'string' && /^[\w.-]+\.[a-z]{2,}(\/\S*)?$/i.test(profile.website.trim()) ? 'https://' + profile.website.trim() : '');
			if (website) {
				const li = el('li'); const a = el('a', '', website.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, ''));
				a.href = website; a.target = '_blank'; a.rel = 'noopener noreferrer nofollow me';
				li.append(a); links.append(li);
			}
			const lud16 = clean(profile.lud16, 120);
			if (lud16 && /^[^\s@]+@[^\s@]+$/.test(lud16)) {
				const li = el('li', 'nc-pf-ln'); const a = el('a', '', lud16);
				a.href = `lightning:${lud16}`;
				li.append(a); links.append(li);
			}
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

	const loadFollowing = async (): Promise<void> => {
		const event = await newest(readRelays(), 3, pubkey);
		const target = $('[data-pf-following]');
		if (target) target.textContent = event ? String(event.tags.filter(t => t[0] == 'p').length) : '0';
	};

	// The author's relay list, once: the relay count in the header and the notes' sources.
	const relayCount = $('[data-pf-relays]');
	const relayList = fetchRelayList(pubkey, readRelays());
	relayList.then(({ relays }) => { if (relayCount) relayCount.textContent = String(relays.length); });

	// ── QR of the npub ─────────────────────────────────────────────────
	const qrButton = $<HTMLButtonElement>('[data-pf-qr]');
	const qrDialog = $<HTMLDialogElement>('[data-pf-qr-dialog]');
	qrButton?.addEventListener('click', async () => {
		const box = $('[data-pf-qr-box]');
		if (!qrDialog || !box) return;
		if (!box.firstChild) {
			try {
				const mod = await import('qrcode');
				const QR = (mod as unknown as { default?: typeof mod }).default || mod;
				box.innerHTML = await QR.toString(npub, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
			} catch { box.textContent = 'QR code unavailable'; }
		}
		qrDialog.showModal();
	});

	// ── Tabs, addressable by hash (#nostrNotes, #hostedFiles, #userRelays) ──
	const tabs = [...root.querySelectorAll<HTMLButtonElement>('[data-pf-tab]')];
	const started = new Set<string>();
	const select = (id: string, focus = false): void => {
		const tab = tabs.find(t => t.dataset.pfTab == id) || tabs[0];
		if (!tab) return;
		for (const t of tabs) {
			const on = t == tab;
			t.setAttribute('aria-selected', on ? 'true' : 'false');
			t.tabIndex = on ? 0 : -1;
			const panel = document.getElementById(t.dataset.pfTab || '');
			if (panel) panel.hidden = !on;
		}
		if (focus) tab.focus();
		const key = tab.dataset.pfTab || '';
		if (!started.has(key)) { started.add(key); starters[key]?.(); }
	};
	for (const tab of tabs) {
		tab.addEventListener('click', () => { select(tab.dataset.pfTab || ''); history.replaceState(null, '', `#${tab.dataset.pfTab}`); });
		tab.addEventListener('keydown', event => {
			const i = tabs.indexOf(tab);
			const next = event.key == 'ArrowRight' ? tabs[(i + 1) % tabs.length] : event.key == 'ArrowLeft' ? tabs[(i - 1 + tabs.length) % tabs.length] : null;
			if (!next) return;
			event.preventDefault();
			select(next.dataset.pfTab || '', true);
		});
	}

	// ── Notes ──────────────────────────────────────────────────────────
	const IMG = /https?:\/\/\S+\.(?:jpe?g|png|webp|gif|avif)(?:\?\S*)?/gi;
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
			const pic = (text.match(IMG) || [])[0] || '';
			const body = text.replace(IMG, ' ').replace(/https?:\/\/([^/\s]+)\S*/g, (_m, host: string) => host.replace(/^www\./, '') + '/…')
				.replace(/nostr:(npub|nprofile|note|nevent|naddr)1[02-9ac-hj-np-z]+/g, m => m.slice(6, 18) + '…').replace(/\s+/g, ' ').trim();
			const li = el('li', 'nc-pf-note' + (pic ? ' has-pic' : ''));
			li.tabIndex = 0;
			li.dataset.noteItem = '';
			const data: NoteItem = { event_id: event.id, pubkey: event.pubkey, created_at: event.created_at, content: text, kind: event.kind, tags: event.tags, authorName: clean(profile.display_name, 64) || clean(profile.name, 64) || username, authorPicture: safeUrl(profile.picture) };
			li.dataset.event = JSON.stringify(data);
			if (pic) {
				const img = el('img', 'nc-pf-note-thumb');
				img.src = pic; img.alt = ''; img.loading = 'lazy'; img.decoding = 'async'; img.referrerPolicy = 'no-referrer';
				img.addEventListener('error', () => img.remove());
				li.append(img);
			}
			li.append(el('p', 'nc-pf-note-text' + (body ? '' : ' is-empty'), body || 'Picture'));
			const meta = el('p', 'nc-pf-note-meta');
			const time = el('time', '', new Date(event.created_at * 1000).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }));
			time.dateTime = new Date(event.created_at * 1000).toISOString();
			meta.append(time);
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
	loadFollowing();
	const fromHash = window.location.hash.slice(1);
	select(tabs.some(t => t.dataset.pfTab == fromHash) ? fromHash : 'nostrNotes');
	window.addEventListener('hashchange', () => { const id = window.location.hash.slice(1); if (tabs.some(t => t.dataset.pfTab == id)) select(id); });
};

export { initProfile };
