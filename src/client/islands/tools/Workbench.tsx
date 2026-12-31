import type { ComponentChildren } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import * as nip19 from 'nostr-tools/nip19';
import { spriteUrl } from '../../lib/dom.js';
import { checkEvent } from '../../lib/event-check.js';
import { hashFile } from '../../lib/hash-file.js';
import { giveKey } from '../../lib/key-handoff.js';
import { detectAndConvert } from '../../lib/keyconvert.js';
import { kindName } from '../../../lib/frontend/event-kinds.js';
import { isAddress, keyOfAddress } from '../../lib/nip05.js';
import { readFilter, relayUrl } from '../../lib/relay-tools.js';
import type { NostrEvent } from '../../lib/nostr.js';
import { CopyRow } from './CopyRow.js';
import { Query, Relay, Send } from './Relays.js';
import { sizeText } from '../../../lib/frontend/size.js';

type Pair = { nsec: string; npub: string };
type Picked = { name: string; size: number; percent: number; hash: string; error: string };

const NAMES: Record<string, string> = {
	npub: 'Public key', nsec: 'Secret key', note: 'Event id', hex: 'Hex, a key or an event id',
	nevent: 'Link to an event', nprofile: 'Link to a profile', naddr: 'Link to an article or a list',
};

const Icon = ({ name }: { name: string }) => <svg class="nc-icon" aria-hidden="true"><use href={`${spriteUrl()}#${name}`} /></svg>;

// What the box holds, in words, and everything that comes out of it.
const Result = ({ title, tone, children }: { title: string; tone?: 'ok' | 'bad'; children?: ComponentChildren }) => (
	<section class="nc-tool-result" aria-label="Result">
		<h2 data-tone={tone}>{tone && <Icon name={tone == 'ok' ? 'check-circle' : 'alert'} />}{title}</h2>
		{children}
	</section>
);

const EventResult = ({ raw, relay }: { raw: string; relay: string }) => {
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
			<p class="nc-tool-text">{[kindName(check.kind), date].filter(Boolean).join(' · ')}</p>
			<ol class="nc-tool-out">
				{npub && <CopyRow label="Author" value={npub} />}
				{!check.intact && check.expectedId && <CopyRow label="The id it should have" value={check.expectedId} />}
			</ol>
			{good && check.event && <><h3>Send it to a relay</h3><Send event={check.event as unknown as NostrEvent} relay={relay} /></>}
		</Result>
	);
};

// What to ask a relay for a pasted id or key. Never for a secret one.
const lookupOf = (raw: string): { what: string, filter: Record<string, unknown> } | null => {
	const input = raw.trim();
	if (/^[0-9a-f]{64}$/i.test(input)) return { what: 'Look for the event with this id', filter: { ids: [input.toLowerCase()] } };
	try {
		const code = /(?:note|nevent|naddr|npub|nprofile)1[a-z0-9]+/i.exec(input)?.[0];
		if (!code || /nsec1/i.test(input)) return null;
		const found = nip19.decode(code.toLowerCase());
		if (found.type == 'note') return { what: 'Look for this event', filter: { ids: [found.data] } };
		if (found.type == 'nevent') return { what: 'Look for this event', filter: { ids: [found.data.id] } };
		if (found.type == 'naddr') return { what: 'Look for it', filter: { kinds: [found.data.kind], authors: [found.data.pubkey], '#d': [found.data.identifier] } };
		return { what: 'Their latest events', filter: { authors: [found.type == 'npub' ? found.data : (found.data as { pubkey: string }).pubkey], limit: 20 } };
	} catch { return null; }
};

const AddressResult = ({ address, relay, onOpen }: { address: string; relay: string; onOpen: (event: NostrEvent) => void }) => {
	const [key, setKey] = useState<string | null>(null);
	const [asked, setAsked] = useState('');
	const ask = async (): Promise<void> => { setAsked(address); setKey(null); setKey(await keyOfAddress(address)); };
	if (asked == address && key) return <KeyResult raw={nip19.npubEncode(key)} relay={relay} onOpen={onOpen} />;
	return (
		<Result title="Nostr address">
			<p class="nc-tool-text">{asked != address ? `Asks ${address.split('@')[1]} which key it points at.` : key == null ? 'Asking…' : 'That domain does not know the name, or did not answer.'}</p>
			<div class="nc-tool-ask"><button type="button" class="nc-button nc-button-primary" disabled={asked == address && key == null} onClick={ask}>Find the key</button></div>
		</Result>
	);
};

const KeyResult = ({ raw, relay, onOpen }: { raw: string; relay: string; onOpen: (event: NostrEvent) => void }) => {
	const found = useMemo(() => detectAndConvert(raw), [raw]);
	const lookup = useMemo(() => lookupOf(raw), [raw]);
	if (found.type == 'unknown') return <Result title="Not recognised"><p class="nc-tool-text">Check that nothing is missing at the start or the end.</p></Result>;
	return (
		<Result title={NAMES[found.type]}>
			{found.warning && <p class="nc-tool-warn" role="alert">{found.warning}</p>}
			<ol class="nc-tool-out">{found.rows.map(row => <CopyRow key={row.label + row.value} label={row.label} value={row.value} />)}</ol>
			{found.pubkey && <p class="nc-tool-text"><a href={`/u/${found.pubkey}`}>See their profile</a></p>}
			{lookup && <><h3>{lookup.what}</h3><Query filter={lookup.filter} relay={relay} button="Look for it" onOpen={onOpen} /></>}
		</Result>
	);
};

/**
 * The tools page: one box for everything on the left, what comes out of it on the
 * right. Relays are only asked with a button. With `keys` it is the converter: the
 * same box, showing only what it does with a key.
 */
const Workbench = ({ relay, register, keys }: { relay: string; register: boolean; keys: boolean }) => {
	const [blocked, setBlocked] = useState(false);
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

	const open = (event: NostrEvent): void => { type(JSON.stringify(event, null, 2)); box.current?.scrollIntoView({ block: 'center' }); };
	const exampleFilter = (): void => type(JSON.stringify({ kinds: [1], limit: 10 }));
	const exampleKey = (): void => type(nip19.npubEncode(getPublicKey(generateSecretKey())));
	const exampleHex = (): void => type(getPublicKey(generateSecretKey()));
	const exampleEvent = (): void => type(JSON.stringify(finalizeEvent({ kind: 1, created_at: Math.floor(Date.now() / 1000), tags: [], content: 'Change a letter here and see' }, generateSecretKey()), null, 2));

	// The addresses of the old tabs: /tools#generate and the rest.
	useEffect(() => {
		const fromHash = (): boolean => { if (location.hash != '#generate') return false; generate(); return true; };
		addEventListener('hashchange', fromHash);
		if (!fromHash() && window.matchMedia('(hover: hover)').matches) box.current?.focus({ preventScroll: true });
		return () => removeEventListener('hashchange', fromHash);
	}, []);

	const text = raw.trim();
	const filter = useMemo(() => readFilter(text), [text]);
	const url = relayUrl(text);
	const isEvent = !filter && /^[[{]/.test(text);
	const empty = text == '' && !pair && !picked;

	return (
		<div class="nc-tool">
			<div class="nc-tool-box" data-over={over ? '' : undefined}
				onDragOver={e => { e.preventDefault(); setOver(true); }}
				onDragLeave={e => { if (!(e.relatedTarget instanceof Node) || !e.currentTarget.contains(e.relatedTarget)) setOver(false); }}
				onDrop={e => { e.preventDefault(); setOver(false); const dropped = e.dataTransfer?.files[0]; if (dropped) take(dropped); else type(e.dataTransfer?.getData('text') || ''); }}>
				<label class="nc-sr" for="tool-input">{keys ? 'A key' : 'A key, an event, a filter, a link or a relay'}</label>
				<textarea id="tool-input" ref={box} value={raw} rows={isEvent ? 16 : 5} placeholder="Paste a key: npub, nsec or hex" onInput={e => type(e.currentTarget.value)} autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck={false} />
				<div class="nc-tool-bar">
					{!keys && <button type="button" class="nc-button nc-button-small" onClick={() => file.current?.click()}><Icon name="file" />Choose a file</button>}
					<button type="button" class="nc-button nc-button-small" onClick={generate}><Icon name="key" />New keypair</button>
					{!empty && <button type="button" class="nc-linkbutton nc-tool-clear" onClick={() => { clear(); box.current?.focus(); }}>Clear</button>}
				</div>
				<input ref={file} type="file" hidden onChange={e => { take(e.currentTarget.files?.[0]); e.currentTarget.value = ''; }} />
			</div>

			<div class="nc-tool-side" aria-live="polite">
				{pair && (
					<Result title="Your new keys">
						<p class="nc-tool-warn" role="alert">Save the secret key somewhere safe before you leave. It isn't stored anywhere: close this page and it's gone.</p>
						<ol class="nc-tool-out">
							<CopyRow label="Secret key, only for you" value={pair.nsec} tone="danger" />
							<CopyRow label="Public key, to share" value={pair.npub} />
						</ol>
						{register && (
							<>
								<button type="button" class="nc-button nc-button-primary nc-tool-register" onClick={() => setBlocked(!giveKey(pair.nsec))}>Register an address with this key</button>
								<p class="nc-tool-text">{blocked ? 'The browser did not open the page. Allow new tabs for this site and try again.' : 'It opens in another tab, and the key goes there without leaving your browser.'}</p>
							</>
						)}
					</Result>
				)}
				{picked && (
					<Result title={picked.name}>
						<p class="nc-tool-text">{sizeText(picked.size)}{picked.hash == '' && picked.error == '' ? ` · reading, ${picked.percent}%` : ''}</p>
						{picked.error != '' && <p class="nc-tool-warn" role="alert">{picked.error}</p>}
						{picked.hash != '' && <ol class="nc-tool-out"><CopyRow label="Its sha256, the id it has on every Blossom server" value={picked.hash} /></ol>}
					</Result>
				)}
				{url != '' && <Result title={url.replace(/^wss?:\/\//, '')}><Relay url={url} /></Result>}
				{filter && <Result title="A filter"><p class="nc-tool-text">Asks a relay for the events that fit, 200 at most.</p><Query filter={filter} relay={relay} button="Run it" onOpen={open} /></Result>}
				{text != '' && url == '' && !filter && (isEvent ? <EventResult raw={text} relay={relay} /> : isAddress(text) ? <AddressResult address={text} relay={relay} onOpen={open} /> : <KeyResult raw={text} relay={relay} onOpen={open} />)}

				{empty && keys && (
					<dl class="nc-tool-takes">
						<div><dt><Icon name="key" />npub</dt><dd>Gives its hex.</dd><dd><button type="button" class="nc-linkbutton" onClick={exampleKey}>Try one<span class="nc-sr"> npub</span></button></dd></div>
						<div><dt><Icon name="key" />hex</dt><dd>Gives its npub.</dd><dd><button type="button" class="nc-linkbutton" onClick={exampleHex}>Try one<span class="nc-sr"> hex key</span></button></dd></div>
						<div><dt><Icon name="key" />nsec</dt><dd>Gives its npub and both in hex.</dd><dd></dd></div>
						<div><dt><Icon name="at" />name@domain</dt><dd>The key behind a Nostr address.</dd><dd></dd></div>
					</dl>
				)}
				{empty && !keys && (
					<>
					<p class="nc-tool-text nc-tool-also">The box takes more than keys. A relay is only asked when you press its button.</p>
					<dl class="nc-tool-takes">
						<div><dt><Icon name="key" />Keys</dt><dd>npub to hex, hex to npub, nsec to its npub.</dd><dd><button type="button" class="nc-linkbutton" onClick={exampleKey}>Try one<span class="nc-sr"> key</span></button></dd></div>
						<div><dt><Icon name="link" />Links</dt><dd>note, nevent, nprofile or naddr: what they point at, and looks for it.</dd><dd></dd></div>
						<div><dt><Icon name="check-circle" />Events</dt><dd>Whether its author signed it and nobody changed it. Then you can send it.</dd><dd><button type="button" class="nc-linkbutton" onClick={exampleEvent}>Try one<span class="nc-sr"> event</span></button></dd></div>
						<div><dt><Icon name="search" />Filters</dt><dd>Asks a relay and shows the events it gives.</dd><dd><button type="button" class="nc-linkbutton" onClick={exampleFilter}>Try one<span class="nc-sr"> filter</span></button></dd></div>
						<div><dt><Icon name="relay" />Relays</dt><dd>Whether it answers, how fast, its limits and its NIPs.</dd><dd><button type="button" class="nc-linkbutton" onClick={() => type(relay || 'wss://relay.damus.io')}>Try one<span class="nc-sr"> relay</span></button></dd></div>
						<div><dt><Icon name="at" />Nostr addresses</dt><dd>name@domain: the key behind it.</dd><dd></dd></div>
						<div><dt><Icon name="file" />Files</dt><dd>Its sha256, the id it has in Blossom.</dd><dd></dd></div>
					</dl>
					</>
				)}
			</div>
		</div>
	);
};

export { Workbench };
