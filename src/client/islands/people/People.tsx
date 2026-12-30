import { useState } from 'preact/hooks';
import type { DecidedCard, DoubtCard } from '../../../lib/frontend/doubts.js';
import { postJson } from '../../lib/dash-api.js';
import { toast } from '../../lib/toast.js';
import { AskDialog } from '../dashboard/AskDialog.js';
import { Group } from './Group.js';
import { Reasons } from './Reasons.js';

type PeopleProps = { first: DoubtCard[]; before: DecidedCard[] };

// What waits for a yes: one card, the ones picked in it and what to do with them.
type Wanted = { card: DoubtCard; ids: number[]; decision: 'fine' | 'off' };

const BATCH = 500;
const SAMPLE = 5;

const many = (count: number): string => `${count.toLocaleString('en')} ${count == 1 ? 'address' : 'addresses'}`;

// Somebody may be using it: not switched off with the rest unless it is ticked by hand.
const unused = (card: DoubtCard): number[] => card.group ? card.members.filter(member => member.uses == '').map(member => member.id) : card.members.map(member => member.id);

/**
 * The addresses in doubt, a card for each decision. A group opens to see everyone in it
 * and leave some out. Nothing here bans, and every decision can be undone.
 */
const People = ({ first, before }: PeopleProps) => {
	const [cards, setCards] = useState(first);
	const [decided, setDecided] = useState(before);
	const [open, setOpen] = useState<DoubtCard | null>(null);
	const [wanted, setWanted] = useState<Wanted | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState('');

	const send = async (ids: number[], decision: string, reason: string): Promise<{ done: number[]; message: string }> => {
		const done: number[] = [];
		for (let from = 0; from < ids.length; from += BATCH) {
			const answer = await postJson('/api/v2/admin/doubts/decide', { ids: ids.slice(from, from + BATCH), decision, reason });
			if (!answer.ok) return { done, message: answer.message };
			done.push(...answer.data.ids as number[]);
		}
		return { done, message: '' };
	};

	const decide = async ({ card, ids, decision }: Wanted, reason: string): Promise<void> => {
		setBusy(true);
		setError('');
		const { done, message } = await send(ids, decision, reason);
		setBusy(false);
		if (done.length > 0) {
			// Left out on purpose, they stay as a smaller group.
			setCards(now => now.flatMap(one => one.key != card.key ? [one] : one.members.length == done.length ? [] : [{ ...one, members: one.members.filter(member => !done.includes(member.id)) }]));
			setDecided(now => [{ key: `${card.key} ${done[0]}`, name: card.members.find(member => done.includes(member.id))?.address.split('@')[0] || card.name, ids: done, decision, why: reason, at: 'Today' }, ...now]);
			toast(`${many(done.length)} ${decision == 'off' ? 'switched off' : 'marked as fine'}`, { tone: 'ok' });
		}
		if (message != '') { setError(message); if (!wanted) toast(message, { tone: 'bad' }); return; }
		setWanted(null);
		setOpen(null);
	};

	const undo = async (one: DecidedCard): Promise<void> => {
		setBusy(true);
		const { done, message } = await send(one.ids, '', '');
		if (message != '') { setBusy(false); toast(message, { tone: 'bad' }); return; }
		toast(`${many(done.length)} back as before`, { tone: 'ok' });
		location.reload();
	};

	// One alone is one click, a group asks first.
	const ask = (card: DoubtCard, ids: number[], decision: 'fine' | 'off'): void => {
		setError('');
		if (decision == 'fine' && ids.length == 1) void decide({ card, ids, decision }, '');
		else setWanted({ card, ids, decision });
	};

	return (
		<div class="nc-people">
			{cards.length == 0 && <p class="nc-people-none" data-focus-home tabindex={-1}>Nobody to check. The server looks again once a day.</p>}
			{cards.length > 0 && (
				<ul class="nc-people-grid">
					{cards.map(card => {
						const off = unused(card);
						const used = card.members.length - off.length;
						return (
							<li key={card.key} class="nc-people-card">
								<div class="nc-people-head">
									<h2>{card.group ? card.name : <a href={card.members[0].href} target="_blank" rel="noopener">{card.members[0].address}</a>}</h2>
									{card.group && <span>{many(card.members.length)}</span>}
								</div>
								<Reasons why={card.why} opinion={card.opinion} />
								{card.group && card.members.length > 1 && <p class="nc-people-names">{card.members.slice(1, 1 + SAMPLE).map(member => member.address.split('@')[0]).join(', ')}{card.members.length > 1 + SAMPLE ? ` and ${(card.members.length - 1 - SAMPLE).toLocaleString('en')} more` : ''}</p>}
								<p class="nc-people-when">Registered {card.when}{card.group ? used > 0 ? `. ${used.toLocaleString('en')} ${used == 1 ? 'has' : 'have'} notes or files here` : '. None has notes or files here' : card.members[0].uses != '' ? `. It has ${card.members[0].uses} here` : ''}</p>
								<div class="nc-people-acts">
									<button type="button" class="nc-button nc-button-small" disabled={busy} onClick={() => ask(card, card.members.map(member => member.id), 'fine')} aria-label={`${card.name}, fine`}>{card.members.length == 1 ? 'It is fine' : 'They are fine'}</button>
									{card.group
										? <button type="button" class="nc-button nc-button-small nc-button-primary" onClick={() => setOpen(card)} aria-label={`Open ${card.name}`}>Open</button>
										: <button type="button" class="nc-button nc-button-small" disabled={busy} onClick={() => ask(card, off, 'off')} aria-label={`Switch off ${card.name}`}>Switch off</button>}
								</div>
							</li>
						);
					})}
				</ul>
			)}
			{decided.length > 0 && (
				<section class="nc-people-decided" aria-labelledby="people-decided">
					<h2 id="people-decided">Decided in the last 30 days</h2>
					<ul>
						{decided.map(one => (
							<li key={one.key}>
								<p><strong>{one.name}{one.ids.length > 1 ? ` and ${(one.ids.length - 1).toLocaleString('en')} more` : ''}</strong> {one.decision == 'off' ? 'Switched off' : 'Fine'}, {one.at}{one.why != '' && <span>{one.why}</span>}</p>
								<button type="button" class="nc-button nc-button-small" disabled={busy} onClick={() => void undo(one)} aria-label={`Undo ${one.name}`}>Undo</button>
							</li>
						))}
					</ul>
				</section>
			)}
			{open && <Group card={open} ticked={unused(open)} busy={busy} paused={wanted != null} onDecide={(ids, decision) => ask(open, ids, decision)} onClose={() => setOpen(null)} />}
			{wanted && (
				<AskDialog
					ask={wanted.decision == 'fine'
						? { title: `Are all ${wanted.ids.length.toLocaleString('en')} fine?`, body: 'They leave this list. If people you trust report one of them later, it comes back.', confirm: 'They are fine' }
						: {
							title: wanted.ids.length == 1 ? `Switch off ${wanted.card.members.find(member => member.id == wanted.ids[0])?.address}?` : `Switch off ${wanted.ids.length.toLocaleString('en')} of ${wanted.card.members.length.toLocaleString('en')}?`,
							body: `${wanted.ids.length == 1 ? 'The address stops working and its owner' : 'The addresses stop working and their owners'} can't sign in or delete files until you switch ${wanted.ids.length == 1 ? 'it' : 'them'} on again. Files stay, and nobody is banned. They see the reason when they try to sign in.`,
							confirm: wanted.ids.length == 1 ? 'Switch off' : `Switch off ${wanted.ids.length.toLocaleString('en')}`, danger: true,
							input: { label: 'Reason', placeholder: 'Registered in bulk by a robot', value: '', required: true },
						}}
					categories={[]} busy={busy} error={error}
					onConfirm={given => void decide(wanted, given.input.trim())}
					onCancel={() => setWanted(null)}
				/>
			)}
		</div>
	);
};

export { People };
