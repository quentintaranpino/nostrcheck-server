/**
 * Profile page (/profile and /u/:who). The server renders the key, the
 * addresses registered here and the file count; this fills the rest from
 * Nostr relays and runs the owner tools:
 *   header   - kind 0 (name, picture, banner, about, website, lud16), kind 3
 *              (following), the relay count, the owner's balance;
 *   notes    - kind 1, newest first, 20 at a time on scroll, opening in the
 *              shared note viewer (data-note-group);
 *   files    - owner: every file with show/hide, delete, open and report;
 *              anyone: the public gallery island for this key;
 *   relays   - kind 10002 / 10050 with NIP-11 info and reachability; the owner
 *              adds, removes, toggles read / write / inbox and publishes;
 *   settings - owner: edits kind 0 and publishes it merged over the newest one,
 *              plus the server's Lightning redirect.
 * Signing is the browser extension (NIP-07), or an nsec typed in the page.
 */
import { decode } from 'nostr-tools/nip19';
import type { NoteItem } from '../lib/note-viewer.js';

interface NostrEvent { id: string; pubkey: string; created_at: number; kind: number; tags: string[][]; content: string; sig?: string }
interface Filter { kinds: number[]; authors?: string[]; until?: number; limit?: number }
interface Relay { url: string; read: boolean; write: boolean; inbox: boolean; removed: boolean; name: string; description: string; nips: number[]; ping: number | null; online: boolean | null }
interface OwnFile { sha256: string; url: string; type: string; size: number; dim: string; uploaded: number; visibility: number; payment_request?: string; blurhash?: string }
interface Kind0 { name?: string; display_name?: string; picture?: string; banner?: string; about?: string; website?: string; lud16?: string; nip05?: string; [key: string]: unknown }

const DEFAULT_RELAYS = ['wss://relay.damus.io', 'wss://relay.primal.net', 'wss://nos.lol', 'wss://purplepag.es'];
const TIMEOUT_MS = 5000;
const PAGE = 20;

const el = <K extends keyof HTMLElementTagNameMap>(name: K, className = '', text = ''): HTMLElementTagNameMap[K] => {
	const node = document.createElement(name);
	if (className) node.className = className;
	if (text) node.textContent = text;
	return node;
};
const now = (): number => Math.floor(Date.now() / 1000);
const safeUrl = (value: unknown): string => typeof value == 'string' && /^https?:\/\/[^\s"'<>]+$/i.test(value.trim()) ? value.trim() : '';
const clean = (value: unknown, max: number): string => typeof value == 'string' ? value.trim().slice(0, max) : '';
const normRelay = (url: string): string => url.trim().replace(/\/+$/, '');
const formatSize = (bytes: number): string => bytes >= 1048576 ? (bytes / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(bytes / 1024)) + ' KB';

// ── Relay I/O: one socket per relay, closed on EOSE or timeout ─────────
const queryRelay = (url: string, filter: Filter): Promise<NostrEvent[]> => new Promise(resolve => {
	const found: NostrEvent[] = [];
	let socket: WebSocket;
	try { socket = new WebSocket(url); } catch { resolve(found); return; }
	const sub = 'pf' + Math.random().toString(36).slice(2, 8);
	const finish = (): void => { clearTimeout(timer); try { socket.close(); } catch { /* closed */ } resolve(found); };
	const timer = window.setTimeout(finish, TIMEOUT_MS);
	socket.addEventListener('open', () => socket.send(JSON.stringify(['REQ', sub, filter])));
	socket.addEventListener('error', finish);
	socket.addEventListener('message', message => {
		let data: unknown;
		try { data = JSON.parse(String(message.data)); } catch { return; }
		if (!Array.isArray(data) || data[1] != sub) return;
		if (data[0] == 'EOSE') { finish(); return; }
		if (data[0] == 'EVENT' && data[2] && typeof data[2] == 'object') found.push(data[2] as NostrEvent);
	});
});

// Every relay at once; events deduplicated by id.
const query = async (relays: string[], filter: Filter): Promise<NostrEvent[]> => {
	const all = await Promise.all([...new Set(relays)].map(url => queryRelay(url, filter)));
	const seen = new Map<string, NostrEvent>();
	for (const list of all) for (const event of list) if (event && event.id && !seen.has(event.id)) seen.set(event.id, event);
	return [...seen.values()].sort((a, b) => b.created_at - a.created_at);
};

const newest = async (relays: string[], kind: number, author: string): Promise<NostrEvent | null> =>
	(await query(relays, { kinds: [kind], authors: [author], limit: 1 }))[0] || null;

const publishTo = (url: string, event: NostrEvent): Promise<boolean> => new Promise(resolve => {
	let socket: WebSocket;
	try { socket = new WebSocket(url); } catch { resolve(false); return; }
	const finish = (ok: boolean): void => { clearTimeout(timer); try { socket.close(); } catch { /* closed */ } resolve(ok); };
	const timer = window.setTimeout(() => finish(false), TIMEOUT_MS);
	socket.addEventListener('open', () => socket.send(JSON.stringify(['EVENT', event])));
	socket.addEventListener('error', () => finish(false));
	socket.addEventListener('message', message => {
		try {
			const data = JSON.parse(String(message.data));
			if (Array.isArray(data) && data[0] == 'OK' && data[1] == event.id) finish(data[2] == true);
		} catch { /* not for us */ }
	});
});

// True when at least one relay accepted it.
const publish = async (relays: string[], event: NostrEvent): Promise<boolean> =>
	(await Promise.all([...new Set(relays)].map(url => publishTo(url, event)))).some(Boolean);

const reachable = (url: string): Promise<{ online: boolean, ping: number | null }> => new Promise(resolve => {
	const start = performance.now();
	let socket: WebSocket;
	try { socket = new WebSocket(url); } catch { resolve({ online: false, ping: null }); return; }
	const finish = (online: boolean): void => { clearTimeout(timer); try { socket.close(); } catch { /* closed */ } resolve({ online, ping: online ? Math.round(performance.now() - start) : null }); };
	const timer = window.setTimeout(() => finish(false), 3000);
	socket.addEventListener('open', () => finish(true));
	socket.addEventListener('error', () => finish(false));
});

const relayInfo = async (relay: Relay): Promise<void> => {
	try {
		const response = await fetch(relay.url.replace(/^wss:/, 'https:').replace(/^ws:/, 'http:'), { headers: { Accept: 'application/nostr+json' }, signal: AbortSignal.timeout(2500) });
		if (!response.ok) return;
		const data = await response.json();
		relay.name = clean(data.name, 80);
		relay.description = clean(data.description, 280);
		relay.nips = Array.isArray(data.supported_nips) ? data.supported_nips.filter((n: unknown) => typeof n == 'number').slice(0, 40) : [];
	} catch { /* no NIP-11 */ }
};

// ── Signing: the extension, or an nsec typed in the page ──────────────
const signEvent = async (template: { kind: number, tags: string[][], content: string }, pubkey: string, nsec: string): Promise<NostrEvent> => {
	const unsigned = { ...template, created_at: now(), pubkey };
	if (nsec) {
		const decoded = decode(nsec.trim());
		if (decoded.type != 'nsec') throw new Error('That is not an nsec key');
		const { finalizeEvent, getPublicKey } = await import('nostr-tools/pure');
		if (getPublicKey(decoded.data) != pubkey) throw new Error('That key belongs to another account');
		return finalizeEvent(unsigned, decoded.data) as NostrEvent;
	}
	if (!window.nostr) throw new Error('No Nostr browser extension found');
	const signed = await window.nostr.signEvent(unsigned) as NostrEvent;
	if (!signed || signed.pubkey != pubkey) throw new Error('The extension signed with another key');
	return signed;
};

const initProfile = (): void => {
	const root = document.querySelector<HTMLElement>('[data-profile]');
	if (!root) return;
	const pubkey = root.dataset.pubkey || '';
	if (!/^[a-f0-9]{64}$/.test(pubkey)) return;
	const npub = root.dataset.npub || '';
	const owner = root.dataset.owner == '1';
	const username = root.dataset.username || '';
	let usernames: string[] = [];
	try { usernames = JSON.parse(root.dataset.usernames || '[]'); } catch { usernames = []; }
	const serverRelay = root.dataset.relay || '';
	const readRelays = (): string[] => [...new Set([...(serverRelay ? [serverRelay] : []), ...DEFAULT_RELAYS])];
	const $ = <T extends Element = HTMLElement>(selector: string): T | null => root.querySelector<T>(selector);

	let profile: Kind0 = {};
	let relays: Relay[] = [];
	let relaysFromUser = false;
	// Write relays the user listed, else the defaults: where things get published.
	const writeRelays = (): string[] => {
		const own = relays.filter(r => !r.removed && r.write && relaysFromUser).map(r => r.url);
		return own.length ? [...new Set([...own, ...(serverRelay ? [serverRelay] : [])])] : readRelays();
	};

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
	const cacheKey = owner ? 'profileData' : 'publicData';
	try {
		const cached = JSON.parse(localStorage.getItem(cacheKey) || 'null');
		if (cached && typeof cached == 'object' && (owner || cached.pubkey == pubkey)) { profile = cached; renderHeader(); }
	} catch { /* no cache */ }

	const loadProfile = async (): Promise<void> => {
		const event = await newest(readRelays(), 0, pubkey);
		if (!event) return;
		try {
			const content = JSON.parse(event.content);
			if (!content || typeof content != 'object') return;
			profile = content;
			try { localStorage.setItem(cacheKey, JSON.stringify({ ...content, pubkey })); } catch { /* storage full or blocked */ }
			renderHeader();
			fillForm();
		} catch { /* not JSON */ }
	};

	const loadFollowing = async (): Promise<void> => {
		const event = await newest(readRelays(), 3, pubkey);
		const target = $('[data-pf-following]');
		if (target) target.textContent = event ? String(event.tags.filter(t => t[0] == 'p').length) : '0';
	};

	// Balance for the owner, while the tab is visible.
	if (root.dataset.payments == '1') {
		const row = $('[data-pf-balance-row]');
		const target = $('[data-pf-balance]');
		const tick = async (): Promise<void> => {
			if (document.hidden) return;
			try {
				const response = await fetch('/api/v2/payments/getBalance', { credentials: 'include' });
				const data = await response.json();
				const sats = Number(data.message);
				if (!Number.isFinite(sats) || !target || !row) return;
				row.hidden = false;
				target.textContent = `${sats.toLocaleString('en')} sats`;
				target.dataset.state = sats >= 0 ? 'ok' : 'owed';
			} catch { /* payments unreachable */ }
		};
		tick();
		window.setInterval(tick, 15000);
	}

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

	// ── Tabs, addressable by hash (#nostrNotes, #hostedFiles, …) ──────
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
	$('[data-pf-edit]')?.addEventListener('click', event => {
		event.preventDefault();
		select('userSettings');
		history.replaceState(null, '', '#userSettings');
		document.getElementById('userSettings')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
	});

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
			const replies = event.tags.some(t => t[0] == 'e');
			if (replies) meta.append(el('span', '', 'Reply'));
			li.append(meta);
			return li;
		};

		// Where the author writes (their relay list), plus the usual ones.
		let sources: string[] = [];
		const more = async (): Promise<void> => {
			if (loading || done) return;
			loading = true;
			if (!sources.length) {
				await loadRelays();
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

	// ── Files (owner manages, everyone else gets the gallery island) ──
	const startFiles = (): void => {
		if (!owner) return;
		const body = $('[data-pf-files]');
		const state = $('[data-pf-files-state]');
		const manage = $('[data-pf-manage]');
		const grid = $('[data-pf-grid]');
		if (!body || !state || !manage || !grid) return;

		let mounted = false;
		for (const button of root.querySelectorAll<HTMLButtonElement>('[data-pf-view]')) {
			button.addEventListener('click', async () => {
				const view = button.dataset.pfView;
				for (const b of root.querySelectorAll<HTMLButtonElement>('[data-pf-view]')) b.setAttribute('aria-pressed', b == button ? 'true' : 'false');
				manage.hidden = view != 'manage';
				grid.hidden = view != 'grid';
				if (view == 'grid' && !mounted) {
					mounted = true;
					const host = grid.querySelector<HTMLElement>('[data-pf-island]');
					if (!host) return;
					host.dataset.island = 'gallery';
					const { mountIslands } = await import('../islands/index.js');
					mountIslands();
				}
			});
		}

		const files: OwnFile[] = [];
		const openViewer = async (index: number): Promise<void> => {
			const { openViewer: open, extOf } = await import('../lib/viewer.js');
			open({ items: () => files.map(f => ({ url: f.url, mime: f.type, ext: extOf(f.url), sha256: f.sha256, size: f.size, dim: f.dim, pubkey, created: f.uploaded })) }, index);
		};

		const row = (file: OwnFile, index: number): HTMLTableRowElement => {
			const tr = el('tr');
			if (file.visibility != 1) tr.dataset.hidden = '';
			const thumb = el('td', 'nc-pf-thumb');
			const preview = el('button', 'nc-pf-thumb-btn');
			preview.type = 'button';
			preview.setAttribute('aria-label', 'Open file');
			if (/^image\//.test(file.type)) {
				const img = el('img'); img.src = file.url; img.alt = ''; img.loading = 'lazy'; img.decoding = 'async';
				img.addEventListener('error', () => img.remove());
				preview.append(img);
			} else preview.append(el('span', '', (file.type.split('/')[1] || 'file').slice(0, 4).toUpperCase()));
			preview.addEventListener('click', () => openViewer(index));
			thumb.append(preview);
			const name = el('td', 'nc-pf-fname');
			const link = el('a', 'nc-mono', file.sha256.slice(0, 10) + '…' + file.sha256.slice(-6));
			link.href = file.url; link.target = '_blank'; link.rel = 'noopener noreferrer';
			name.append(link);
			if (file.visibility != 1) name.append(el('span', 'nc-pf-badge', 'Hidden'));
			if (file.payment_request) {
				const pay = el('a', 'nc-pf-badge nc-pf-badge-pay', 'Unpaid');
				pay.href = `lightning:${file.payment_request}`;
				name.append(pay);
			}
			const type = el('td', 'nc-pf-col-hide', file.type.split('/')[1] || '—');
			const size = el('td', 'nc-pf-col-hide nc-pf-num', file.size ? formatSize(file.size) : '—');
			const date = el('td', 'nc-pf-col-hide nc-pf-num', file.uploaded ? new Date(file.uploaded * 1000).toLocaleDateString(undefined, { dateStyle: 'medium' }) : '—');
			const actions = el('td', 'nc-pf-actions-cell');
			const visibility = el('button', 'nc-pf-act', file.visibility == 1 ? 'Hide' : 'Show');
			visibility.type = 'button';
			visibility.title = file.visibility == 1 ? 'Hide from the public gallery' : 'Show in the public gallery';
			visibility.addEventListener('click', async () => {
				const next = file.visibility == 1 ? 0 : 1;
				visibility.disabled = true;
				try {
					const response = await fetch(`/api/v2/media/${file.sha256}/visibility/${next}`, { method: 'PUT', credentials: 'include', headers: { 'Content-Type': 'application/json' } });
					if (!response.ok) throw new Error(String(response.status));
					file.visibility = next;
					tr.replaceWith(row(file, index));
				} catch { visibility.textContent = 'Failed'; visibility.disabled = false; }
			});
			const del = el('button', 'nc-pf-act nc-pf-act-danger', 'Delete');
			del.type = 'button';
			del.addEventListener('click', async () => {
				// Two steps, in place: the first click asks.
				if (!del.dataset.confirm) {
					del.dataset.confirm = '1';
					del.textContent = 'Delete for good?';
					window.setTimeout(() => { if (del.isConnected) { delete del.dataset.confirm; del.textContent = 'Delete'; } }, 4000);
					return;
				}
				del.disabled = true;
				try {
					const response = await fetch(`/api/v2/media/${file.sha256}`, { method: 'DELETE', credentials: 'include' });
					if (!response.ok) throw new Error(String(response.status));
					files.splice(files.indexOf(file), 1);
					tr.remove();
					state.textContent = files.length ? `${files.length.toLocaleString('en')} ${files.length == 1 ? 'file' : 'files'}.` : 'No files yet.';
				} catch { del.textContent = 'Failed'; del.disabled = false; }
			});
			const report = el('button', 'nc-pf-act', 'Report');
			report.type = 'button';
			report.title = 'Open the file to report it';
			report.addEventListener('click', () => openViewer(index));
			actions.append(visibility, del, report);
			tr.append(thumb, name, type, size, date, actions);
			return tr;
		};

		(async () => {
			try {
				const response = await fetch(`/api/v2/media/list/${pubkey}`, { credentials: 'include' });
				const data = await response.json();
				if (!Array.isArray(data)) throw new Error('bad list');
				for (const f of data) {
					if (!f || typeof f.url != 'string') continue;
					files.push({ sha256: String(f.sha256 || ''), url: f.url, type: String(f.type || ''), size: Number(f.size) || 0, dim: String(f.dim || ''), uploaded: Number(f.uploaded) || 0, visibility: Number(f.visibility) == 1 ? 1 : 0, payment_request: String(f.payment_request || '') });
				}
				files.sort((a, b) => b.uploaded - a.uploaded);
				files.forEach((f, i) => body.append(row(f, i)));
				state.textContent = files.length ? `${files.length.toLocaleString('en')} ${files.length == 1 ? 'file' : 'files'}.` : 'No files yet.';
			} catch {
				state.textContent = 'Could not load your files.';
			}
		})();
	};

	// ── Relays ─────────────────────────────────────────────────────────
	const relayCount = $('[data-pf-relays]');
	let relaysLoaded: Promise<void> | null = null;
	const loadRelays = (): Promise<void> => relaysLoaded ||= (async () => {
		const events = await query(readRelays(), { kinds: [10002, 10050], authors: [pubkey], limit: 4 });
		const lists = [10002, 10050].map(kind => events.filter(e => e.kind == kind && e.pubkey == pubkey).sort((a, b) => b.created_at - a.created_at)[0]);
		const byUrl = new Map<string, Relay>();
		const add = (url: string): Relay => {
			const key = normRelay(url);
			let relay = byUrl.get(key);
			if (!relay) { relay = { url: key, read: false, write: false, inbox: false, removed: false, name: '', description: '', nips: [], ping: null, online: null }; byUrl.set(key, relay); }
			return relay;
		};
		for (const tag of lists[0]?.tags || []) {
			if (tag[0] != 'r' || !/^wss?:\/\//.test(tag[1] || '')) continue;
			const relay = add(tag[1]);
			if (tag[2] == 'read') relay.read = true;
			else if (tag[2] == 'write') relay.write = true;
			else { relay.read = true; relay.write = true; }
		}
		for (const tag of lists[1]?.tags || []) if (tag[0] == 'relay' && /^wss?:\/\//.test(tag[1] || '')) add(tag[1]).inbox = true;
		relays = [...byUrl.values()];
		relaysFromUser = relays.length > 0;
		if (relayCount) relayCount.textContent = String(relays.length);
	})();

	const startRelays = async (): Promise<void> => {
		const list = $('[data-pf-relay-list]');
		const state = $('[data-pf-relays-state]');
		if (!list || !state) return;
		await loadRelays();
		if (!relaysFromUser) {
			if (owner) {
				relays = DEFAULT_RELAYS.map(url => ({ url, read: true, write: true, inbox: false, removed: false, name: '', description: '', nips: [], ping: null, online: null }));
				state.textContent = 'No relay list published yet. These defaults are a start: edit them and save to publish your list.';
			} else state.textContent = 'This account has not published a relay list.';
		} else state.textContent = '';

		const card = (relay: Relay): HTMLLIElement => {
			const li = el('li', 'nc-pf-relay');
			if (relay.removed) li.dataset.removed = '';
			const head = el('div', 'nc-pf-relay-head');
			const dot = el('span', 'nc-pf-dot');
			dot.dataset.state = relay.online == null ? 'checking' : relay.online ? ((relay.ping || 0) < 500 ? 'fast' : 'slow') : 'down';
			dot.title = relay.online == null ? 'Checking' : relay.online ? `Online, ${relay.ping} ms` : 'Not reachable';
			const title = el('span', 'nc-pf-relay-name', relay.name || relay.url.replace(/^wss?:\/\//, ''));
			head.append(dot, title);
			if (relay.online) head.append(el('span', 'nc-pf-relay-ping', `${relay.ping} ms`));
			if (owner) {
				const remove = el('button', 'nc-pf-act' + (relay.removed ? '' : ' nc-pf-act-danger'), relay.removed ? 'Undo' : 'Remove');
				remove.type = 'button';
				remove.addEventListener('click', () => { relay.removed = !relay.removed; li.replaceWith(card(relay)); });
				head.append(remove);
			}
			li.append(head);
			const flags = el('div', 'nc-pf-relay-flags');
			for (const [key, label] of [['read', 'Read'], ['write', 'Write'], ['inbox', 'Inbox']] as const) {
				if (owner) {
					const toggle = el('button', 'nc-pf-flag', label);
					toggle.type = 'button';
					toggle.setAttribute('aria-pressed', relay[key] ? 'true' : 'false');
					toggle.disabled = relay.removed;
					toggle.addEventListener('click', () => { relay[key] = !relay[key]; toggle.setAttribute('aria-pressed', relay[key] ? 'true' : 'false'); });
					flags.append(toggle);
				} else if (relay[key]) flags.append(el('span', 'nc-pf-flag', label));
			}
			li.append(flags);
			if (relay.description) li.append(el('p', 'nc-pf-relay-desc', relay.description));
			const foot = el('div', 'nc-pf-relay-foot');
			const url = el('button', 'nc-pf-relay-url nc-mono', relay.url);
			url.type = 'button';
			url.title = 'Copy address';
			url.addEventListener('click', async () => { try { await navigator.clipboard.writeText(relay.url); url.textContent = 'Copied'; window.setTimeout(() => { url.textContent = relay.url; }, 1400); } catch { /* blocked */ } });
			foot.append(url);
			if (relay.nips.length) foot.append(el('span', 'nc-pf-relay-nips', `NIPs ${relay.nips.join(', ')}`));
			li.append(foot);
			return li;
		};

		const render = (): void => {
			list.replaceChildren(...relays.map(card));
			if (relayCount && relaysFromUser) relayCount.textContent = String(relays.filter(r => !r.removed).length);
		};
		render();
		const probe = async (): Promise<void> => {
			await Promise.all(relays.map(async relay => {
				const [status] = await Promise.all([reachable(relay.url), relay.name ? Promise.resolve() : relayInfo(relay)]);
				relay.online = status.online;
				relay.ping = status.ping;
			}));
			render();
		};
		probe();
		window.setInterval(() => { if (!document.hidden && !$('#userRelays')?.hidden) probe(); }, 30000);

		if (!owner) return;
		$<HTMLFormElement>('[data-pf-relay-add]')?.addEventListener('submit', async event => {
			event.preventDefault();
			const input = $<HTMLInputElement>('#pf-relay-url');
			if (!input) return;
			let value = input.value.trim();
			if (!value) return;
			if (!/^wss?:\/\//.test(value)) value = `wss://${value}`;
			try { new URL(value); } catch { input.setCustomValidity('Not a relay address'); input.reportValidity(); return; }
			input.setCustomValidity('');
			value = normRelay(value);
			if (relays.some(r => r.url == value)) { input.value = ''; return; }
			const relay: Relay = { url: value, read: true, write: true, inbox: false, removed: false, name: '', description: '', nips: [], ping: null, online: null };
			relays.unshift(relay);
			input.value = '';
			render();
			const [status] = await Promise.all([reachable(relay.url), relayInfo(relay)]);
			relay.online = status.online; relay.ping = status.ping;
			render();
		});

		const save = $<HTMLButtonElement>('[data-pf-relay-save]');
		const saveState = $('[data-pf-relay-save-state]');
		save?.addEventListener('click', async () => {
			if (!saveState) return;
			const keep = relays.filter(r => !r.removed);
			const app = keep.filter(r => r.read || r.write).map(r => r.read && r.write ? ['r', r.url] : ['r', r.url, r.read ? 'read' : 'write']);
			const inbox = keep.filter(r => r.inbox).map(r => ['relay', r.url]);
			if (app.length == 0) { saveState.textContent = 'Keep at least one relay to read from or write to.'; return; }
			save.disabled = true;
			saveState.textContent = 'Signing…';
			try {
				const nsec = $<HTMLInputElement>('#pf-nsec')?.value || '';
				if (!window.nostr && !nsec) { revealNsec(); throw new Error('Paste your nsec in Settings, or use a browser extension'); }
				const targets = [...new Set([...keep.filter(r => r.write).map(r => r.url), ...readRelays()])];
				const events = [await signEvent({ kind: 10002, tags: app, content: '' }, pubkey, nsec)];
				if (inbox.length) events.push(await signEvent({ kind: 10050, tags: inbox, content: '' }, pubkey, nsec));
				saveState.textContent = 'Publishing…';
				const results = await Promise.all(events.map(e => publish(targets, e)));
				if (!results.every(Boolean)) throw new Error('No relay accepted the list');
				relays = keep;
				relaysFromUser = true;
				render();
				saveState.textContent = 'Relay list published.';
			} catch (error) {
				saveState.textContent = error instanceof Error ? error.message : 'Could not publish';
			} finally { save.disabled = false; }
		});
	};

	// ── Settings (owner) ───────────────────────────────────────────────
	const form = $<HTMLFormElement>('[data-pf-form]');
	const FIELDS = ['name', 'display_name', 'picture', 'banner', 'nip05', 'lud16', 'website', 'about'] as const;
	const field = (name: string): HTMLInputElement | HTMLTextAreaElement | null => form?.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[name="${name}"]`) || null;
	const serverLud16 = root.dataset.serverLud16 || '';
	const lnRedirect = $<HTMLInputElement>('[data-pf-lnredirect]');
	let unsaved = false;
	const revealNsec = (): void => { const row = $('[data-pf-nsec-row]'); if (row) row.hidden = false; };

	const fillForm = (): void => {
		if (!form || unsaved) return;
		for (const name of FIELDS) {
			const input = field(name);
			if (!input) continue;
			const value = typeof profile[name] == 'string' ? String(profile[name]) : '';
			input.value = value;
			input.defaultValue = value;
		}
		if (lnRedirect) lnRedirect.checked = serverLud16 != '';
		if (serverLud16) { const lud = field('lud16'); if (lud) lud.value = serverLud16; }
		// No address yet: suggest the first one registered here.
		const nip05 = field('nip05');
		if (nip05 && !nip05.value && usernames.length) { nip05.value = usernames[0]; unsaved = true; setState('Your address here is filled in. Save to publish it.'); }
	};
	const setState = (text: string): void => { const state = $('[data-pf-save-state]'); if (state) state.textContent = text; };

	const startSettings = (): void => {
		if (!form) return;
		fillForm();
		if (!window.nostr) window.setTimeout(() => { if (!window.nostr) revealNsec(); }, 800);
		form.addEventListener('input', () => { unsaved = true; });
		window.addEventListener('beforeunload', event => { if (unsaved) event.preventDefault(); });

		// Picture and banner: upload over Blossom with the extension, then fill the field.
		const picker = $<HTMLInputElement>('[data-pf-file]');
		let target = '';
		for (const button of root.querySelectorAll<HTMLButtonElement>('[data-pf-upload]')) {
			button.addEventListener('click', () => { target = button.dataset.pfUpload || ''; picker?.click(); });
		}
		picker?.addEventListener('change', async () => {
			const file = picker.files?.[0];
			picker.value = '';
			const input = field(target);
			const button = root.querySelector<HTMLButtonElement>(`[data-pf-upload="${target}"]`);
			if (!file || !input || !button) return;
			if (!window.nostr) { setState('Uploading needs a Nostr browser extension. Or upload on the Upload page and paste the link.'); return; }
			button.disabled = true;
			button.textContent = 'Uploading…';
			try {
				const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
				const hash = Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
				const auth = await signEvent({ kind: 24242, tags: [['t', 'upload'], ['x', hash], ['expiration', String(now() + 3600)]], content: 'Blossom authorization event for file upload' }, pubkey, '');
				const response = await fetch('/api/v2/media/upload', { method: 'PUT', headers: { Authorization: `Nostr ${btoa(JSON.stringify(auth))}`, 'Content-Type': file.type || 'application/octet-stream' }, body: file });
				const data = await response.json().catch(() => ({}));
				if (response.status == 402) throw new Error('This file needs a payment: upload it on the Upload page');
				if (!response.ok) throw new Error(data.message || response.headers.get('X-Reason') || `Upload failed (${response.status})`);
				const tags: string[][] = data.nip94_event && Array.isArray(data.nip94_event.tags) ? data.nip94_event.tags : [];
				const url = (tags.find(t => t[0] == 'url') || [])[1] || data.url || '';
				if (!url) throw new Error('The server returned no link');
				input.value = url;
				unsaved = true;
				setState('Uploaded. Save to publish the change.');
			} catch (error) {
				setState(error instanceof Error ? error.message : 'Upload failed');
			} finally { button.disabled = false; button.textContent = 'Upload'; }
		});

		form.addEventListener('submit', async event => {
			event.preventDefault();
			const save = $<HTMLButtonElement>('[data-pf-save]');
			if (!save) return;
			const changed: Kind0 = {};
			for (const name of FIELDS) {
				const input = field(name);
				if (input && input.value != input.defaultValue) changed[name] = input.value.trim();
			}
			const redirectChanged = lnRedirect ? lnRedirect.checked != (serverLud16 != '') : false;
			if (Object.keys(changed).length == 0 && !redirectChanged) { setState('Nothing changed.'); return; }
			const lud16 = field('lud16')?.value.trim() || '';
			if (lnRedirect?.checked && !lud16) { setState('Set a Lightning address to turn on the redirect.'); return; }
			const nsec = $<HTMLInputElement>('#pf-nsec')?.value || '';
			if (!window.nostr && !nsec) { revealNsec(); setState('Paste your nsec, or use a Nostr browser extension.'); return; }

			save.disabled = true;
			try {
				// The server-side redirect: payments to your address here go to your Lightning address.
				if (lnRedirect && lud16 && (redirectChanged || (lnRedirect.checked && changed.lud16 != undefined))) {
					const response = await fetch(`/api/v2/lightningaddress/${lnRedirect.checked ? encodeURIComponent(lud16) : ''}`, { method: lnRedirect.checked ? 'PUT' : 'DELETE', credentials: 'include', headers: { 'Content-Type': 'application/json' } });
					const data = await response.json().catch(() => ({}));
					if (data.status != 'success') throw new Error(`Lightning redirect: ${data.message || 'not updated'}`);
				}
				// With the redirect on, clients see your address here as the Lightning address.
				if (lnRedirect?.checked) changed.lud16 = field('nip05')?.value.trim() || lud16;
				if (Object.keys(changed).length) {
					setState('Reading your current profile…');
					await loadRelays();
					const latest = await newest([...new Set([...writeRelays(), ...readRelays()])], 0, pubkey);
					let current: Kind0 = {};
					try { current = latest ? JSON.parse(latest.content) : {}; } catch { current = {}; }
					const content = { name: '', picture: null, banner: null, website: '', lud16: '', nip05: '', about: '', ...current, ...changed };
					setState('Signing…');
					const signed = await signEvent({ kind: 0, tags: [], content: JSON.stringify(content) }, pubkey, nsec);
					setState('Publishing…');
					if (!await publish(writeRelays(), signed)) throw new Error('No relay accepted the profile');
					profile = content as Kind0;
					try { localStorage.setItem('profileData', JSON.stringify({ ...content, pubkey })); } catch { /* blocked */ }
					renderHeader();
				}
				for (const name of FIELDS) { const input = field(name); if (input) input.defaultValue = input.value; }
				unsaved = false;
				setState('Profile saved and published.');
			} catch (error) {
				setState(error instanceof Error ? error.message : 'Could not save the profile');
			} finally { save.disabled = false; }
		});
	};

	const starters: Record<string, () => void> = {
		nostrNotes: startNotes,
		hostedFiles: startFiles,
		userRelays: () => { startRelays(); },
		userSettings: startSettings,
	};

	loadProfile();
	loadFollowing();
	loadRelays();
	const fromHash = window.location.hash.slice(1);
	select(tabs.some(t => t.dataset.pfTab == fromHash) ? fromHash : 'nostrNotes');
	window.addEventListener('hashchange', () => { const id = window.location.hash.slice(1); if (tabs.some(t => t.dataset.pfTab == id)) select(id); });
};

export { initProfile };
