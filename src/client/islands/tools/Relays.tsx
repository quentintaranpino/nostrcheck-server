import type { ComponentChildren } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { kindName } from '../../../lib/frontend/event-kinds.js';
import type { NostrEvent } from '../../lib/nostr.js';
import { askRelay, lookAtRelay, relayUrl, sendEvent } from '../../lib/relay-tools.js';
import type { Answer, RelayCard } from '../../lib/relay-tools.js';

const KNOWN = ['wss://relay.damus.io', 'wss://relay.primal.net', 'wss://nos.lol', 'wss://relay.ditto.pub', 'wss://purplepag.es'];
// The one typed last stays for the next question.
let last = '';

type AskProps = { relay: string; button: string; busy: boolean; onAsk: (url: string) => void; children?: ComponentChildren };

/** Which relay to ask, and the button that does it: nothing leaves the page before. */
const AskRelay = ({ relay, button, busy, onAsk, children }: AskProps) => {
	const [url, setUrl] = useState(last || relay || KNOWN[0]);
	const good = relayUrl(url);
	return (
		<form class="nc-tool-ask" onSubmit={e => { e.preventDefault(); if (good && !busy) { last = url; onAsk(good); } }}>
			<label class="nc-sr" for="tool-relay">Relay</label>
			<input id="tool-relay" class="nc-input nc-mono" type="text" list="tool-relays" value={url} aria-invalid={good == ''} onInput={e => setUrl(e.currentTarget.value)} autocomplete="off" autocapitalize="off" spellcheck={false} />
			<datalist id="tool-relays">{[...new Set([relay, ...KNOWN])].filter(Boolean).map(r => <option key={r} value={r} />)}</datalist>
			<button type="submit" class="nc-button nc-button-primary" disabled={good == '' || busy}>{busy ? 'Asking…' : button}</button>
			{children}
		</form>
	);
};

const when = (seconds: number): string => new Date(seconds * 1000).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });

/** What a relay sent: one line for each event, with its JSON inside. */
const EventList = ({ answer, onOpen }: { answer: Answer; onOpen: (event: NostrEvent) => void }) => {
	const { events, ms, end, reason } = answer;
	const said = end == 'unreachable' ? 'The relay could not be reached.' : end == 'closed' ? `The relay refused${reason ? `: ${reason}` : '.'}` : end == 'timeout' ? 'It stopped answering before the end.' : '';
	return (
		<>
			{said != '' && <p class="nc-tool-warn" role="alert">{said}</p>}
			{end != 'unreachable' && <p class="nc-tool-text">{events.length.toLocaleString('en')} {events.length == 1 ? 'event' : 'events'} in {ms.toLocaleString('en')} ms</p>}
			<ol class="nc-tool-events">
				{events.map(event => (
					<li key={event.id}>
						<details>
							<summary><span>{kindName(event.kind)}</span><span>{event.content.trim().slice(0, 90) || `${event.tags.length} tags`}</span><time>{when(event.created_at)}</time></summary>
							<pre>{JSON.stringify(event, null, 2)}</pre>
							<button type="button" class="nc-linkbutton" onClick={() => onOpen(event)}>Check this event</button>
						</details>
					</li>
				))}
			</ol>
		</>
	);
};

/** Runs a filter on a relay. Also how a pasted id or key is looked up. */
const Query = ({ filter, relay, button, onOpen }: { filter: Record<string, unknown>; relay: string; button: string; onOpen: (event: NostrEvent) => void }) => {
	const [answer, setAnswer] = useState<Answer | null>(null);
	const [count, setCount] = useState(-1);
	const key = JSON.stringify(filter);
	useEffect(() => { setAnswer(null); setCount(-1); }, [key]);
	const ask = async (url: string): Promise<void> => {
		setAnswer(null);
		setCount(0);
		const got = await askRelay(url, { ...filter, limit: Math.min(200, Number(filter.limit) || 50) }, setCount);
		setAnswer(got);
		setCount(-1);
	};
	return (
		<>
			<AskRelay relay={relay} button={button} busy={count >= 0} onAsk={ask} />
			{count > 0 && <p class="nc-tool-text">{count} so far…</p>}
			{answer && <EventList answer={answer} onOpen={onOpen} />}
		</>
	);
};

const Send = ({ event, relay }: { event: NostrEvent; relay: string }) => {
	const [said, setSaid] = useState<{ ok: boolean, said: string } | null>(null);
	const [busy, setBusy] = useState(false);
	const send = async (url: string): Promise<void> => { setBusy(true); setSaid(null); setSaid(await sendEvent(url, event)); setBusy(false); };
	return (
		<>
			<AskRelay relay={relay} button="Send it" busy={busy} onAsk={send} />
			{said && <p class={said.ok ? 'nc-tool-text' : 'nc-tool-warn'} role="status">{said.ok ? 'The relay has it.' : 'The relay did not take it.'} {said.said}</p>}
		</>
	);
};

const Relay = ({ url }: { url: string }) => {
	const [card, setCard] = useState<RelayCard | null | 'busy'>(null);
	const [asked, setAsked] = useState('');
	const look = async (): Promise<void> => { setAsked(url); setCard('busy'); setCard(await lookAtRelay(url)); };
	const shown = asked == url ? card : null;
	return (
		<>
			{shown != 'busy' && !(shown && asked) && <div class="nc-tool-ask"><button type="button" class="nc-button nc-button-primary" onClick={look}>{asked == url ? 'Try again' : 'Look at this relay'}</button></div>}
			{shown == 'busy' && <p class="nc-tool-text">Opening it…</p>}
			{asked == url && shown == null && <p class="nc-tool-warn" role="alert">It doesn't open from this browser. It may be down, or the address may be wrong.</p>}
			{shown && shown != 'busy' && (
				<>
					<p class="nc-tool-text">{shown.description || 'It says nothing about itself.'}</p>
					<dl class="nc-tool-facts">
						<div><dt>Answers in</dt><dd>{shown.ms.toLocaleString('en')} ms</dd></div>
						{shown.software && <div><dt>Software</dt><dd>{shown.software.split('/').pop()?.replace(/\.git$/, '')} {shown.version}</dd></div>}
						{shown.limits.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
						{shown.contact && <div><dt>Contact</dt><dd>{shown.contact}</dd></div>}
					</dl>
					{shown.nips.length > 0 && <p class="nc-tool-nips" aria-label="NIPs it supports">{shown.nips.map(n => <a key={n} href={`https://github.com/nostr-protocol/nips/blob/master/${String(n).padStart(2, '0')}.md`} target="_blank" rel="noopener">{n}</a>)}</p>}
				</>
			)}
		</>
	);
};

export { Query, Relay, Send };
