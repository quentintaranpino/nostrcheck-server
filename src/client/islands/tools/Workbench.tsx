import type { ComponentChildren } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import * as nip19 from 'nostr-tools/nip19';
import { spriteUrl } from '../../lib/dom.js';
import { checkEvent } from '../../lib/event-check.js';
import { fileSize } from '../../lib/file-facts.js';
import { hashFile } from '../../lib/hash-file.js';
import { detectAndConvert } from '../../lib/keyconvert.js';
import { CopyRow } from './CopyRow.js';

type Pair = { nsec: string; npub: string };
type Picked = { name: string; size: number; percent: number; hash: string; error: string };

const NAMES: Record<string, string> = {
	npub: 'Public key', nsec: 'Secret key', note: 'Event id', hex: 'Hex, a key or an event id',
	nevent: 'Link to an event', nprofile: 'Link to a profile', naddr: 'Link to an article or a list',
};
const KINDS: Record<number, string> = { 0: 'Profile', 1: 'Note', 3: 'Follow list', 4: 'Private message', 6: 'Repost', 7: 'Reaction', 1063: 'File', 1984: 'Report', 10002: 'Relay list', 10063: 'Media servers', 24242: 'Blossom authorization', 27235: 'HTTP authorization', 30023: 'Article' };

const Icon = ({ name }: { name: string }) => <svg class="nc-icon" aria-hidden="true"><use href={`${spriteUrl()}#${name}`} /></svg>;

// What the box holds, in words, and everything that comes out of it.
const Result = ({ title, tone, children }: { title: string; tone?: 'ok' | 'bad'; children?: ComponentChildren }) => (
	<section class="nc-tool-result" aria-label="Result">
		<h2 data-tone={tone}>{tone && <Icon name={tone == 'ok' ? 'check-circle' : 'alert'} />}{title}</h2>
		{children}
	</section>
);

const EventResult = ({ raw }: { raw: string }) => {
	const check = useMemo(() => checkEvent(raw), [raw]);
	if (check.state == 'unreadable') return <Result title="Not an event yet"><p class="nc-tool-text">{check.message}</p></Result>;
	const good = check.intact && check.signed;
	const why = good ? 'Its author signed it and nothing has changed since.'
		: !check.intact ? 'It was changed after it was signed: its id is not the one of these contents.'
		: 'The signature is not from the author it names.';
	const date = Number.isFinite(check.created) ? new Date(check.created * 1000).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' }) : '';
	let npub = '';
	try { npub = nip19.npubEncode(check.pubkey); } catch { /* malformed key */ }
	return (
		<Result title={good ? 'Valid event' : 'Not valid'} tone={good ? 'ok' : 'bad'}>
			<p class="nc-tool-text">{why}</p>
			<p class="nc-tool-text">{[KINDS[check.kind] ? `${KINDS[check.kind]} (kind ${check.kind})` : `Kind ${check.kind}`, date].filter(Boolean).join(' · ')}</p>
			<ol class="nc-tool-out">
				{npub && <CopyRow label="Author" value={npub} />}
				{!check.intact && check.expectedId && <CopyRow label="The id it should have" value={check.expectedId} />}
			</ol>
		</Result>
	);
};

const KeyResult = ({ raw }: { raw: string }) => {
	const found = useMemo(() => detectAndConvert(raw), [raw]);
	if (found.type == 'unknown') return <Result title="Not recognised"><p class="nc-tool-text">Check that nothing is missing at the start or the end.</p></Result>;
	return (
		<Result title={NAMES[found.type]}>
			{found.warning && <p class="nc-tool-warn" role="alert">{found.warning}</p>}
			<ol class="nc-tool-out">{found.rows.map(row => <CopyRow key={row.label + row.value} label={row.label} value={row.value} />)}</ol>
			{found.pubkey && <p class="nc-tool-text"><a href={`/u/${found.pubkey}`}>See their profile</a></p>}
		</Result>
	);
};

/**
 * The tools page: one box for everything. It takes a key, an event or a file and
 * says what it is; a new keypair is a button. All of it stays in the browser.
 */
const Workbench = () => {
	const [raw, setRaw] = useState('');
	const [pair, setPair] = useState<Pair | null>(null);
	const [picked, setPicked] = useState<Picked | null>(null);
	const [over, setOver] = useState(false);
	const box = useRef<HTMLTextAreaElement>(null);
	const file = useRef<HTMLInputElement>(null);
	// The file being read: another one picked meanwhile takes its place.
	const turn = useRef(0);

	const clear = (): void => { turn.current++; setRaw(''); setPair(null); setPicked(null); };
	const type = (text: string): void => { turn.current++; setPair(null); setPicked(null); setRaw(text); };

	const generate = (): void => {
		clear();
		const secret = generateSecretKey();
		setPair({ nsec: nip19.nsecEncode(secret), npub: nip19.npubEncode(getPublicKey(secret)) });
	};

	const take = async (chosen: File | undefined): Promise<void> => {
		if (!chosen) return;
		clear();
		const mine = turn.current;
		const base: Picked = { name: chosen.name, size: chosen.size, percent: 0, hash: '', error: '' };
		setPicked(base);
		try {
			const hash = await hashFile(chosen, percent => { if (mine == turn.current) setPicked({ ...base, percent }); });
			if (mine == turn.current) setPicked({ ...base, percent: 100, hash });
		} catch (e) {
			if (mine == turn.current) setPicked({ ...base, error: e instanceof Error ? e.message : 'The file could not be read.' });
		}
	};

	const exampleKey = (): void => type(nip19.npubEncode(getPublicKey(generateSecretKey())));
	const exampleEvent = (): void => type(JSON.stringify(finalizeEvent({ kind: 1, created_at: Math.floor(Date.now() / 1000), tags: [], content: 'Change a letter here and see' }, generateSecretKey()), null, 2));

	// The addresses of the old tabs: /tools#generate and the rest.
	useEffect(() => {
		const fromHash = (): boolean => { if (location.hash != '#generate') return false; generate(); return true; };
		addEventListener('hashchange', fromHash);
		if (!fromHash() && (window.matchMedia('(hover: hover)').matches) box.current?.focus({ preventScroll: true });
		return () => removeEventListener('hashchange', fromHash);
	}, []);

	const text = raw.trim();
	const isEvent = /^[[{]/.test(text);
	const empty = text == '' && !pair && !picked;

	return (
		<div class="nc-tool">
			<div class="nc-tool-box" data-over={over ? '' : undefined}
				onDragOver={e => { e.preventDefault(); setOver(true); }}
				onDragLeave={e => { if (!(e.relatedTarget instanceof Node) || !e.currentTarget.contains(e.relatedTarget)) setOver(false); }}
				onDrop={e => { e.preventDefault(); setOver(false); const dropped = e.dataTransfer?.files[0]; if (dropped) take(dropped); else type(e.dataTransfer?.getData('text') || ''); }}>
				<label class="nc-sr" for="tool-input">A key, an event or a link</label>
				<textarea id="tool-input" ref={box} value={raw} rows={isEvent ? 12 : 3} placeholder="Paste a key, an event or a link, or drop a file" onInput={e => type(e.currentTarget.value)} autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck={false} />
				<div class="nc-tool-bar">
					<button type="button" class="nc-button nc-button-small" onClick={() => file.current?.click()}><Icon name="file" />Choose a file</button>
					<button type="button" class="nc-button nc-button-small" onClick={generate}><Icon name="key" />New keypair</button>
					{!empty && <button type="button" class="nc-linkbutton nc-tool-clear" onClick={() => { clear(); box.current?.focus(); }}>Clear</button>}
				</div>
				<input ref={file} type="file" hidden onChange={e => { take(e.currentTarget.files?.[0]); e.currentTarget.value = ''; }} />
			</div>

			<div aria-live="polite">
				{pair && (
					<Result title="Your new keys">
						<p class="nc-tool-warn" role="alert">Save the secret key somewhere safe before you leave. It isn't stored anywhere: close this page and it's gone.</p>
						<ol class="nc-tool-out">
							<CopyRow label="Secret key, only for you" value={pair.nsec} tone="danger" />
							<CopyRow label="Public key, to share" value={pair.npub} />
						</ol>
					</Result>
				)}
				{picked && (
					<Result title={picked.name}>
						<p class="nc-tool-text">{fileSize(picked.size)}{picked.hash == '' && picked.error == '' ? ` · reading, ${picked.percent}%` : ''}</p>
						{picked.error != '' && <p class="nc-tool-warn" role="alert">{picked.error}</p>}
						{picked.hash != '' && <ol class="nc-tool-out"><CopyRow label="Its sha256, the id it has on every Blossom server" value={picked.hash} /></ol>}
					</Result>
				)}
				{text != '' && (isEvent ? <EventResult raw={text} /> : <KeyResult raw={text} />)}
			</div>

			{empty && (
				<dl class="nc-tool-takes">
					<div><dt><Icon name="key" />Keys and links</dt><dd>npub, nsec, note, nevent, nprofile, naddr or hex: converts it to all its other forms.</dd><dd><button type="button" class="nc-linkbutton" onClick={exampleKey}>See an example<span class="nc-sr"> of a key</span></button></dd></div>
					<div><dt><Icon name="check-circle" />Events</dt><dd>The JSON of an event: checks that its author signed it and that nobody changed it.</dd><dd><button type="button" class="nc-linkbutton" onClick={exampleEvent}>See an example<span class="nc-sr"> of an event</span></button></dd></div>
					<div><dt><Icon name="file" />Files</dt><dd>Any file: works out its sha256, which is its id in Blossom.</dd><dd></dd></div>
				</dl>
			)}
		</div>
	);
};

export { Workbench };
