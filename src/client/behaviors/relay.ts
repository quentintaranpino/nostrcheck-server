/**
 * Relay page (/relay). The server renders the first notes and the counters;
 * this keeps them going:
 *  - older notes load as the list scrolls (cursor: the last row's id),
 *  - the two counters refresh every 15 seconds and flash when they go up.
 * Rows built here match components/relay-note.ejs, so the note viewer opens
 * them the same way (data-note-item + data-event, delegated on the list).
 */
import { robotNode } from '../lib/dom.js';
import { waiting } from '../lib/skeleton.js';
import { fillProfiles } from './profile-fill.js';

interface RelayNote { id: number | string; event_id: string; pubkey: string; created_at: number; content: string; kind: number; tags: string | string[][] }

const PAGE = 30;
const POLL_MS = 15000;
const IMG = /https?:\/\/\S+\.(?:jpe?g|png|webp|gif|avif)(?:\?\S*)?/gi;
const VID = /https?:\/\/\S+\.(?:mp4|webm|mov)(?:\?\S*)?/gi;

const el = <K extends keyof HTMLElementTagNameMap>(name: K, className = '', text = ''): HTMLElementTagNameMap[K] => {
	const node = document.createElement(name);
	if (className) node.className = className;
	if (text) node.textContent = text;
	return node;
};

const ago = (created: number): string => {
	const s = Math.max(0, Math.floor(Date.now() / 1000) - created);
	return s < 60 ? 'now' : s < 3600 ? Math.floor(s / 60) + ' min' : s < 86400 ? Math.floor(s / 3600) + ' h' : Math.floor(s / 86400) + ' d';
};

const tagsOf = (tags: RelayNote['tags']): string[][] => {
	if (Array.isArray(tags)) return tags;
	try { const parsed = JSON.parse(tags || '[]'); return Array.isArray(parsed) ? parsed : []; } catch { return []; }
};

// Same shaping as the server partial: pictures apart, other links to their
// host, nostr: references shortened.
const shape = (raw: string): { text: string, pics: string[], video: string } => {
	const pics = (raw.match(IMG) || []).slice(0, 4);
	const video = pics.length ? '' : (raw.match(VID) || [])[0] || '';
	const text = raw.replace(IMG, ' ').replace(VID, link => link == video ? ' ' : link)
		.replace(/https?:\/\/([^/\s]+)\S*/g, (_m, host: string) => host.replace(/^www\./, '') + '/…')
		// nostr: references to people and events read as a short id.
		.replace(/nostr:((?:npub|note|nevent|nprofile|naddr)1[0-9a-z]+)/g, (_m, id: string) => id.slice(0, 10) + '…' + id.slice(-4))
		.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
	return { text, pics, video };
};

const renderNote = (note: RelayNote): HTMLLIElement => {
	const pk = String(note.pubkey || '');
	const created = Number(note.created_at) || 0;
	const { text, pics, video } = shape(String(note.content || ''));

	const li = el('li', 'nc-feed-note');
	li.dataset.noteItem = '';
	li.dataset.id = String(note.id);
	li.dataset.event = JSON.stringify(note);
	// behaviors/profile-fill.ts puts the author's name and picture in.
	li.dataset.hex = pk;
	li.dataset.profile = 'missing';

	const avatar = el('span', 'nc-feed-avatar nc-person-avatar');
	avatar.append(robotNode(pk));
	avatar.setAttribute('aria-hidden', 'true');

	const body = el('div', 'nc-feed-body');
	const meta = el('p', 'nc-feed-meta');
	const author = el('a', 'nc-feed-author', `${pk.slice(0, 10)}…${pk.slice(-4)}`);
	author.dataset.field = 'name';
	author.href = `/u/${pk}`;
	const dot = el('span', '', '·');
	dot.setAttribute('aria-hidden', 'true');
	const time = el('time', '', ago(created));
	time.dateTime = new Date(created * 1000).toISOString();
	const open = el('button', 'nc-note-open');
	open.type = 'button';
	open.dataset.noteOpen = '';
	open.setAttribute('aria-label', `Open this note, ${time.textContent}`);
	open.append(time);
	meta.append(author, dot, open);
	if (note.kind == 30023) meta.append(el('span', 'nc-feed-kind', 'Article'));
	body.append(meta);

	if (note.kind == 30023) {
		const title = (tagsOf(note.tags).find(t => t[0] == 'title') || [])[1];
		if (title) body.append(el('p', 'nc-feed-title', title));
	}
	if (text) body.append(el('p', 'nc-feed-text', text.slice(0, 600)));
	if (pics.length) {
		const box = el('div', 'nc-feed-pics');
		box.dataset.count = String(pics.length);
		for (const src of pics) {
			const img = el('img');
			img.src = src;
			img.alt = '';
			img.loading = 'lazy';
			img.decoding = 'async';
			img.referrerPolicy = 'no-referrer';
			box.append(img);
		}
		body.append(box);
	} else if (video) {
		const player = el('video', 'nc-feed-video');
		player.src = video;
		player.controls = true;
		player.preload = 'metadata';
		player.playsInline = true;
		body.append(player);
	}

	li.append(avatar, body);
	return li;
};

const initFeed = (feed: HTMLElement): void => {
	const sentinel = document.querySelector<HTMLElement>('[data-relay-sentinel]');
	const status = document.querySelector<HTMLElement>('[data-relay-status]');
	let loading = false;
	let exhausted = false;
	let failed = false;

	const more = async (): Promise<void> => {
		if (loading || exhausted || failed) return;
		const rows = feed.querySelectorAll<HTMLElement>('[data-note-item]');
		const before = rows[rows.length - 1]?.dataset.id;
		if (!before) { exhausted = true; return; }

		loading = true;
		const arrived = waiting(feed, 'post', 3, { state: status, text: 'Loading older notes…' });
		try {
			const response = await fetch(`/api/v2/relay/notes?before=${encodeURIComponent(before)}&limit=${PAGE}&sort=${feed.dataset.relayFeed}`);
			if (!response.ok) throw new Error(`HTTP ${response.status}`);
			const data = await response.json();
			const notes: RelayNote[] = data && Array.isArray(data.notes) ? data.notes : [];
			arrived();
			if (notes.length == 0) {
				exhausted = true;
				if (status) status.textContent = feed.dataset.relayFeed == 'active' ? 'Those are the ones people talk about today.' : 'That is everything from the last 30 days.';
				return;
			}
			const fragment = document.createDocumentFragment();
			const added = notes.map(renderNote);
			fragment.append(...added);
			feed.append(fragment);
			fillProfiles(added);
			if (status) status.textContent = '';
		} catch {
			arrived();
			failed = true;
			if (status) {
				const retry = el('button', 'nc-button nc-button-small', 'Try again');
				retry.type = 'button';
				retry.addEventListener('click', () => { failed = false; more(); });
				status.replaceChildren('Could not load older notes. ', retry);
			}
		} finally {
			loading = false;
		}
	};

	if (sentinel) {
		new IntersectionObserver(entries => {
			if (entries.some(entry => entry.isIntersecting)) more();
		}, { rootMargin: '400px' }).observe(sentinel);
	}

	// Pictures that fail to load leave no empty box behind.
	feed.addEventListener('error', event => {
		if (event.target instanceof HTMLImageElement) event.target.remove();
	}, true);
};

const initCounters = (): void => {
	const cells = {
		total: document.querySelector<HTMLElement>('[data-relay-kpi="total"]'),
		recent: document.querySelector<HTMLElement>('[data-relay-kpi="recent"]'),
	};
	const previous = {
		total: Number((cells.total?.textContent || '0').replace(/\D/g, '')) || 0,
		recent: Number((cells.recent?.textContent || '0').replace(/\D/g, '')) || 0,
	};

	const set = (key: 'total' | 'recent', value: number): void => {
		const cell = cells[key];
		if (!cell || value == previous[key]) return;
		cell.textContent = value.toLocaleString('en');
		if (value > previous[key]) {
			cell.dataset.bumped = '';
			window.setTimeout(() => delete cell.dataset.bumped, 800);
		}
		previous[key] = value;
	};

	const bars = document.querySelectorAll<HTMLElement>('[data-relay-hours] > span');
	const drawHours = (hours: number[]): void => {
		if (hours.length != bars.length) return;
		const top = Math.max(1, ...hours);
		hours.forEach((events, i) => {
			bars[i].style.setProperty('--part', (events / top).toFixed(3));
			bars[i].title = `${i == hours.length - 1 ? 'This hour' : `${hours.length - 1 - i} h ago`}: ${events.toLocaleString('en')}`;
		});
	};

	const refresh = async (): Promise<void> => {
		if (document.hidden) return;
		try {
			const response = await fetch('/api/v2/relay/stats');
			const data = await response.json();
			if (!data || data.status != 'success') return;
			set('total', Number(data.total) || 0);
			set('recent', Number(data.recent) || 0);
			drawHours(Array.isArray(data.hours) ? data.hours.map(Number) : []);
		} catch { /* next tick tries again */ }
	};

	window.setInterval(refresh, POLL_MS);
};

const initRelay = (): void => {
	const feed = document.querySelector<HTMLElement>('[data-relay-feed]');
	if (feed) initFeed(feed);
	initCounters();
};

export { initRelay, renderNote };
export type { RelayNote };
