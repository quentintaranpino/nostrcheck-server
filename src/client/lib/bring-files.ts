/**
 * Bringing a person's files here from other Blossom servers (/account/servers).
 * The browser asks each server for its list (BUD-12), this server says which
 * ones are missing and what fits, and then copies them itself, one by one
 * (BUD-04 PUT /mirror). Nothing is copied before the person sees how much there
 * is, and nothing that costs sats is ever brought. Running it again only brings
 * what is missing.
 *
 * Markup inside `root`: [data-bf-add] a form with one more server, [data-bf-look],
 * [data-bf-list] (a <ul> with a row per server), [data-bf-sum], [data-bf-start],
 * [data-bf-stop], [data-bf-progress] (a <progress>), [data-bf-count] and
 * [data-bf-state], the line that is read aloud.
 */
import { swapAccountSide } from './account-side.js';
import { Halt, add, pause, plural, reasonText, retryAfter, within } from './bring.js';
import { el } from './dom.js';
import { hostKey, isPublicHost, serverUrls } from './nostr-lists.js';
import { now, signEvent, signer } from './nostr.js';
import { readLatest } from './replaceable.js';
import { sizeText } from '../../lib/frontend/size.js';

const LIST_TIMEOUT_MS = 30000;
const LIST_PAGES = 500;
const ASK_AT_ONCE = 5000;
// Files one signature covers: more, and the header is over the 8 KB nginx takes.
const PER_SIGNATURE = 60;
const TOKEN_SECONDS = 2 * 3600;
// How long a file waits for the server's limit of uploads per minute.
const LIMITED_FOR_MS = 10 * 60 * 1000;

interface Remote { sha256: string; size: number; uploaded: number; urls: string[] }
interface Listed { files: Remote[]; problem: string }
interface Missing { files: { sha256: string, sats: number }[]; room: number | null; maxSize: number; perMinute: number }
interface Plan { bring: Remote[]; bytes: number; here: number; paid: { files: number, sats: number }; tooBig: number; noRoom: { files: number, bytes: number } }

type Sign = (tags: string[][], content: string) => Promise<string>;

// ── What the other servers have ─────────────────────────────
/**
 * Where to copy a file from. The address the list gives when it is one of that
 * file on the internet (this server counts a private one as an attack), or the
 * address every Blossom server has for it.
 */
const sourceUrl = (server: string, sha256: string, listed: unknown): string => {
	const usual = `${server}/${sha256}`;
	try {
		const url = new URL(String(listed));
		const named = /[a-f0-9]{64}/.exec(url.href.toLowerCase())?.[0] == sha256;
		const numeric = /^[\d.]+$|^\[/.test(url.hostname);
		return named && !numeric && /^https?:$/.test(url.protocol) && isPublicHost(url.host) ? url.href : usual;
	} catch { return usual; }
};

const readList = (data: unknown, server: string): Remote[] | null => {
	if (!Array.isArray(data)) return null;
	return data.flatMap(item => {
		const sha256 = String(item?.sha256 || '').toLowerCase();
		if (!/^[a-f0-9]{64}$/.test(sha256)) return [];
		return [{ sha256, size: Math.max(0, Number(item.size) || 0), uploaded: Number(item.uploaded) || 0, urls: [sourceUrl(server, sha256, item.url)] }];
	});
};

/**
 * Every file of a key on a server, following its pages. Servers without pages
 * give the same list twice, which ends it too.
 * @param auth - The signed permission to list, for the servers that ask for it or
 * hide part of the list without it.
 * @returns The files, and in `problem` why they couldn't be read (empty when they could).
 */
const listFiles = async (server: string, pubkey: string, auth: string, signal: AbortSignal): Promise<Listed> => {
	const files = new Map<string, Remote>();
	const get = (query: string, signed: boolean): Promise<Response> =>
		fetch(`${server}/list/${pubkey}${query}`, { credentials: 'omit', headers: signed ? { Authorization: `Nostr ${auth}` } : {}, signal: within(LIST_TIMEOUT_MS, signal) });
	const failed = (problem: string): Listed => ({ files: [...files.values()], problem });

	let signed = auth != '';
	let cursor = '';
	for (let page = 0; page < LIST_PAGES; page++) {
		const query = cursor ? `?cursor=${cursor}` : '';
		let response: Response | null = null;
		try { response = await get(query, signed); } catch { /* below */ }
		// Some refuse the permission itself, or don't let a browser send it.
		if (signed && page == 0 && !signal.aborted && (!response || [400, 401, 403].includes(response.status))) {
			let open: Response | null = null;
			try { open = await get(query, false); } catch { /* neither */ }
			if (open?.ok) { response = open; signed = false; }
			else response = response || open;
		}
		if (signal.aborted) return failed('Stopped');
		if (!response) {
			if (page > 0) return failed('It stopped answering half way');
			// A page can't tell a server that is down from one that refuses other sites, but this can.
			const alive = await fetch(server, { mode: 'no-cors', credentials: 'omit', signal: within(8000, signal) }).then(() => true, () => false);
			return failed(alive ? 'It does not let other websites read its list of files' : 'It did not answer');
		}
		if (!response.ok) {
			// An old server that doesn't know what a page is: what it gave is all it gives.
			if (page > 0 && response.status == 400) break;
			if (page > 0) return failed('It stopped answering half way');
			if (response.status == 401 || response.status == 403) return failed(`It refused to show your files${response.headers.get('X-Reason') ? `: ${response.headers.get('X-Reason')?.slice(0, 120)}` : ''}`);
			if ([404, 405, 501].includes(response.status)) return failed('It does not offer a list of files');
			return failed(`It answered with an error (${response.status})`);
		}
		const list = readList(await response.json().catch(() => null), server);
		if (!list) return failed(page > 0 ? 'It stopped answering half way' : 'It does not offer a list of files');
		const fresh = list.filter(file => !files.has(file.sha256));
		for (const file of fresh) files.set(file.sha256, file);
		if (fresh.length == 0) break;
		cursor = list[list.length - 1].sha256;
	}
	return failed('');
};

/** The lists of several servers as one: a file on two of them has two places to come from. */
const mergeFiles = (lists: Remote[][]): Remote[] => {
	const all = new Map<string, Remote>();
	for (const file of lists.flat()) {
		const known = all.get(file.sha256);
		if (!known) { all.set(file.sha256, { ...file, urls: [...file.urls] }); continue; }
		known.size = Math.max(known.size, file.size);
		known.uploaded = Math.max(known.uploaded, file.uploaded);
		known.urls = [...new Set([...known.urls, ...file.urls])];
	}
	return [...all.values()].sort((a, b) => b.uploaded - a.uploaded);
};

/** What to bring: missing here, free, not too big, and the newest ones first while they fit. */
const planFiles = (files: Remote[], missing: Missing): Plan => {
	const sats = new Map(missing.files.map(file => [file.sha256, file.sats]));
	const plan: Plan = { bring: [], bytes: 0, here: 0, paid: { files: 0, sats: 0 }, tooBig: 0, noRoom: { files: 0, bytes: 0 } };
	for (const file of files) {
		const cost = sats.get(file.sha256);
		if (cost == undefined) plan.here++;
		else if (file.size > missing.maxSize) plan.tooBig++;
		else if (cost > 0) { plan.paid.files++; plan.paid.sats += cost; }
		else if (missing.room != null && plan.bytes + file.size > missing.room) { plan.noRoom.files++; plan.noRoom.bytes += file.size; }
		else { plan.bring.push(file); plan.bytes += file.size; }
	}
	return plan;
};

// ── Copying ─────────────────────────────────────────────────
interface MirrorOptions {
	sign: Sign;
	signal: AbortSignal;
	onFile: (file: Remote, problem: string) => void;
	onWait?: (left: number) => void;
	retrySeconds?: number;
}

/**
 * Copies the files one by one. This server checks that what it downloads is the
 * file that was signed. Throws a Halt when there is no point in going on: no room
 * left, something to pay, not signed, no connection.
 */
const mirrorFiles = async (files: Remote[], { sign, signal, onFile, onWait, retrySeconds = 5 }: MirrorOptions): Promise<void> => {
	const permission = (group: Remote[]): Promise<string> =>
		sign([['t', 'upload'], ...group.map(file => ['x', file.sha256]), ['expiration', String(now() + TOKEN_SECONDS)], ['server', location.hostname]], `Bring ${plural(group.length, 'file', 'files')} from my other servers`);

	for (let at = 0; at < files.length; at += PER_SIGNATURE) {
		if (signal.aborted) return;
		const group = files.slice(at, at + PER_SIGNATURE);
		let auth = await permission(group);

		for (const [index, file] of group.entries()) {
			let problem = '';
			let renewed = false;
			let lost = 0;
			const limit = Date.now() + LIMITED_FOR_MS;
			for (let source = 0; source < file.urls.length;) {
				if (signal.aborted) return;
				let response: Response;
				try {
					response = await fetch('/api/v2/media/mirror', {
						method: 'PUT',
						credentials: 'omit',
						// Not in the spec: refuse the file instead of taking its price from the balance.
						headers: { 'Authorization': `Nostr ${auth}`, 'Content-Type': 'application/json', 'X-Upload-Free': '1' },
						body: JSON.stringify({ url: file.urls[source] }),
						signal,
					});
				} catch {
					if (signal.aborted) return;
					if (++lost > 3) throw new Halt('The connection with this server was lost.');
					await pause(retrySeconds * lost, signal);
					continue;
				}
				const reason = response.headers.get('X-Reason') || '';
				if (response.ok) { problem = ''; break; }
				if (response.status == 429 || (response.status == 503 && response.headers.has('Retry-After'))) {
					if (Date.now() > limit) throw new Halt('This server is taking no more files for now.');
					if (!await pause(retryAfter(response), signal, onWait)) return;
					continue;
				}
				if (response.status == 402) throw new Halt(`${reason || 'This server asks for a payment'}. Nothing was paid.`);
				if (response.status == 413 && /^storage full/i.test(reason)) throw new Halt(`${reason.replace(/\.$/, '')}.`);
				if (response.status == 401 && !renewed) {
					// Too old, or used by a request whose answer got lost.
					renewed = true;
					auth = await permission(group.slice(index));
					continue;
				}
				problem = response.status == 502 || response.status == 409 ? (response.status == 409 ? 'The other server gave a different file' : 'The other server did not give the file') : reason || `This server answered ${response.status}`;
				// Another server may have it whole.
				if (response.status != 502 && response.status != 409) break;
				source++;
			}
			onFile(file, problem);
		}
	}
};

// ── The page ────────────────────────────────────────────────
const askMissing = async (files: Remote[], signal: AbortSignal): Promise<Missing> => {
	const all: Missing = { files: [], room: null, maxSize: 0, perMinute: 0 };
	for (let i = 0; i < files.length; i += ASK_AT_ONCE) {
		const body = JSON.stringify({ files: files.slice(i, i + ASK_AT_ONCE).map(({ sha256, size }) => ({ sha256, size })) });
		const response = await fetch('/api/v2/account/files/missing', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body, signal });
		const data = await response.json().catch(() => ({}));
		if (response.status == 401) throw new Halt('Your session has ended. Sign in again to go on.');
		if (data.status != 'success') throw new Halt(data.message ? `${data.message}.` : `This server answered ${response.status}.`);
		Object.assign(all, data, { files: [...all.files, ...data.files] });
	}
	return all;
};

const planText = (plan: Plan, missing: Missing, found: number): string => {
	const { bring, bytes, here, paid, tooBig, noRoom } = plan;
	const minutes = missing.perMinute > 0 && bring.length > missing.perMinute ? Math.ceil(bring.length / missing.perMinute) : 0;
	return [
		`${plural(found, 'file', 'files')} on your other servers, ${here == found ? 'all of them already here' : `${here.toLocaleString('en')} already here`}.`,
		bring.length ? `${plural(bring.length, 'file', 'files')} to bring, ${sizeText(bytes)}.` : '',
		missing.room != null && here < found ? `You have ${missing.room >= 1048576 ? sizeText(missing.room) : 'no space'} free here.` : '',
		noRoom.files ? `${plural(noRoom.files, 'file does', 'files do')} not fit (${sizeText(noRoom.bytes)}).` : '',
		paid.files ? `${plural(paid.files, 'file costs', 'files cost')} ${paid.sats.toLocaleString('en')} sats here and stay out: this never pays for you.` : '',
		tooBig ? `${plural(tooBig, 'file is', 'files are')} over the ${sizeText(missing.maxSize)} this server takes.` : '',
		minutes ? `This server takes ${missing.perMinute} files a minute, so it needs about ${minutes < 90 ? `${minutes} minutes` : `${Math.round(minutes / 60)} hours`}.` : '',
		bring.length > PER_SIGNATURE ? `You will be asked to sign ${Math.ceil(bring.length / PER_SIGNATURE)} times, once for every ${PER_SIGNATURE} files.` : '',
	].filter(Boolean).join(' ');
};

const mountBringFiles = (root: HTMLElement, options: { pubkey: string, ours: string, readRelays: () => string[], nsec: () => string, needKey: () => void }): void => {
	const $ = <T extends HTMLElement = HTMLElement>(name: string): T | null => root.querySelector<T>(`[data-bf-${name}]`);
	const form = $<HTMLFormElement>('add'), look = $<HTMLButtonElement>('look'), list = $('list'), sum = $('sum'), start = $<HTMLButtonElement>('start'), stop = $<HTMLButtonElement>('stop'), progress = $<HTMLProgressElement>('progress'), count = $('count'), state = $('state');
	if (!look || !list || !sum || !start || !stop || !progress || !count || !state) return;

	const typed: string[] = [];
	let running: AbortController | null = null;
	let plan: Plan | null = null;

	const sign: Sign = async (tags, content) => {
		try { return btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(await signEvent({ kind: 24242, tags, content }, options.pubkey, options.nsec()))))); }
		catch (error) { throw new Halt(`Not signed: ${error instanceof Error ? error.message : 'the signer refused'}.`); }
	};
	const isOurs = (url: string): boolean => [hostKey(options.ours), hostKey(location.origin)].includes(hostKey(url));

	// One thing at a time, with its Stop button; whatever goes wrong ends as a sentence.
	const run = async (work: (signal: AbortSignal) => Promise<string>): Promise<void> => {
		if (running) return;
		if (!signer() && !options.nsec()) { options.needKey(); state.textContent = 'This needs your signer: a Nostr browser extension, or your nsec in the field above.'; return; }
		const control = running = new AbortController();
		look.disabled = start.disabled = true;
		stop.hidden = false;
		stop.focus();
		let ending: string;
		try { ending = await work(control.signal); }
		catch (error) { ending = control.signal.aborted ? '' : error instanceof Halt ? error.message : 'This server did not answer. Try again in a moment.'; }
		const focused = document.activeElement == stop;
		state.textContent = control.signal.aborted ? `Stopped. ${ending}`.trim() : ending;
		stop.hidden = progress.hidden = true;
		count.textContent = '';
		look.disabled = start.disabled = false;
		start.hidden = !plan?.bring.length;
		look.classList.toggle('nc-button-primary', start.hidden);
		if (focused) (start.hidden ? look : start).focus();
		running = null;
	};

	const search = (): Promise<void> => run(async signal => {
		plan = null;
		start.hidden = true;
		sum.textContent = '';
		list.replaceChildren();
		state.textContent = 'Looking for your servers…';
		const { events, sure } = await readLatest(options.pubkey, [10063], options.readRelays());
		const servers = new Map<string, string>();
		for (const url of [...typed, ...serverUrls(events.get(10063))]) try { if (!isOurs(url)) servers.set(hostKey(url), new URL(url).origin); } catch { /* not an address */ }
		if (signal.aborted) return '';
		if (servers.size == 0) return sure || events.has(10063) ? 'You have no other servers on your list. Write the address of one above.' : 'Your relays did not answer, so your list of servers is not known. Try again, or write the address of a server above.';

		const reachable = [...servers.values()].filter(url => isPublicHost(new URL(url).host));
		// One signature for all of them, and no use on any other server.
		const auth = reachable.length ? await sign([['t', 'list'], ['expiration', String(now() + 3600)], ...reachable.map(url => ['server', new URL(url).hostname])], 'See the list of my files') : '';
		state.textContent = `Reading ${plural(servers.size, 'server', 'servers')}…`;
		const lists = await Promise.all([...servers.values()].map(async server => {
			const row = el('li', 'nc-sl');
			const what = el('div', 'nc-sl-what');
			const says = el('span', '', 'Reading…');
			what.append(el('b', '', server.replace(/^https?:\/\//, '')), says);
			row.append(what);
			list.append(row);
			const listed: Listed = !isPublicHost(new URL(server).host) ? { files: [], problem: 'It is on your own network, this server can\'t copy from it' }
				: location.protocol == 'https:' && server.startsWith('http:') ? { files: [], problem: 'Its address is not secure (https), the browser can\'t read it' }
				: await listFiles(server, options.pubkey, auth, signal);
			const size = listed.files.reduce((total, file) => total + file.size, 0);
			says.textContent = [listed.files.length || !listed.problem ? `${plural(listed.files.length, 'file', 'files')}${size ? `, ${sizeText(size)}` : ''}` : '', listed.problem].filter(Boolean).join('. ') + (listed.problem ? '.' : '');
			return listed;
		}));
		if (signal.aborted) return '';
		const files = mergeFiles(lists.map(listed => listed.files));
		if (files.length == 0) return lists.every(listed => listed.problem) ? 'None of your servers could be read, see why above.' : 'You have no files on your other servers.';
		const missing = await askMissing(files, signal);
		plan = planFiles(files, missing);
		sum.textContent = planText(plan, missing, files.length);
		start.textContent = `Bring ${plural(plan.bring.length, 'file', 'files')}`;
		return plan.bring.length ? '' : 'There is nothing to bring.';
	});

	const bring = (): Promise<void> => run(async signal => {
		const files = plan?.bring || [];
		const total = files.length;
		const problems = new Map<string, number>();
		const done = new Set<Remote>();
		let tried = 0;
		progress.hidden = false;
		progress.max = total;
		progress.value = 0;
		const paint = (): void => { count.textContent = `${tried.toLocaleString('en')} of ${plural(total, 'file', 'files')}`; };
		paint();
		state.textContent = 'Bringing your files. Keep this page open.';
		let ending = '';
		try {
			await mirrorFiles(files, {
				sign, signal,
				onWait: left => { count.textContent = `${tried.toLocaleString('en')} of ${plural(total, 'file', 'files')}. This server takes a few files a minute, it goes on in ${left} s.`; },
				onFile: (file, problem) => {
					progress.value = ++tried;
					if (problem) add(problems, problem);
					else done.add(file);
					paint();
				},
			});
		} catch (error) {
			if (!(error instanceof Halt)) throw error;
			ending = error.message;
		}
		// What is left can be tried again with the same button.
		if (plan) {
			plan.bring = files.filter(file => !done.has(file));
			start.textContent = `Bring ${plural(plan.bring.length, 'more file', 'more files')}`;
		}
		sum.textContent = '';
		// The storage in the side menu, from a freshly rendered page.
		if (done.size) fetch(location.pathname, { credentials: 'include' }).then(async page => { if (page.ok) swapAccountSide(new DOMParser().parseFromString(await page.text(), 'text/html')); }).catch(() => undefined);
		return [
			`${plural(done.size, 'file', 'files')} brought.`,
			problems.size ? `${plural(tried - done.size, 'file', 'files')} could not be brought: ${reasonText(problems)}` : '',
			ending,
			done.size < total ? 'What is missing can be brought whenever you want.' : '',
		].filter(Boolean).join(' ');
	});

	look.addEventListener('click', search);
	start.addEventListener('click', bring);
	stop.addEventListener('click', () => running?.abort());
	form?.addEventListener('submit', event => {
		event.preventDefault();
		const input = form.querySelector('input');
		const value = input?.value.trim();
		if (!input || !value || running) return;
		let url: URL;
		try { url = new URL(/^https?:\/\//.test(value) ? value : `https://${value}`); } catch { input.setCustomValidity('Not a server address'); input.reportValidity(); return; }
		if (isOurs(url.origin)) { input.setCustomValidity('That is this server'); input.reportValidity(); return; }
		input.value = '';
		typed.unshift(url.origin);
		search();
	});
	form?.querySelector('input')?.addEventListener('input', event => (event.target as HTMLInputElement).setCustomValidity(''));
};

export { PER_SIGNATURE, listFiles, mergeFiles, mirrorFiles, mountBringFiles, planFiles, sourceUrl };
export type { Missing, Remote };
