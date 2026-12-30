import { useState } from 'preact/hooks';
import type { DoubtCard } from '../../../lib/frontend/doubts.js';
import { useDialog } from '../../lib/admin-hooks.js';
import { Reasons } from './Reasons.js';

type GroupProps = {
	card: DoubtCard;
	// The ones ticked at first.
	ticked: number[];
	busy: boolean;
	// A question is open on top.
	paused: boolean;
	onDecide: (ids: number[], decision: 'fine' | 'off') => void;
	onClose: () => void;
};

/** Everyone in a group, each with what it has here. The buttons work on the ticked ones. */
const Group = ({ card, ticked, busy, paused, onDecide, onClose }: GroupProps) => {
	const dialog = useDialog();
	const [picked, setPicked] = useState(() => new Set(ticked));
	const all = card.members.length;
	const pick = (id: number): void => setPicked(now => {
		const next = new Set(now);
		if (!next.delete(id)) next.add(id);
		return next;
	});
	const ids = card.members.map(member => member.id).filter(id => picked.has(id));

	return (
		<dialog class="nc-dialog nc-people-dialog" ref={dialog} aria-labelledby="people-group-title" onCancel={e => { e.preventDefault(); if (!paused) onClose(); }}>
			<div class="nc-dialog-head">
				<h2 id="people-group-title">{card.name}{all > 1 ? ` and ${(all - 1).toLocaleString('en')} more` : ''}</h2>
				<button type="button" class="nc-btn" onClick={onClose}>Close</button>
			</div>
			<div class="nc-dialog-body">
				<Reasons why={card.why} opinion={card.opinion} />
				{ticked.length < all && <p class="nc-people-when">The ones with notes or files here are not ticked, somebody may be using them.</p>}
				<div class="nc-people-pick">
					<span>{ids.length.toLocaleString('en')} of {all.toLocaleString('en')} ticked</span>
					<button type="button" class="nc-linkbutton" data-autofocus onClick={() => setPicked(new Set(ids.length == all ? [] : card.members.map(member => member.id)))}>{ids.length == all ? 'Untick all' : 'Tick all'}</button>
				</div>
				<ul class="nc-people-members">
					{card.members.map(member => (
						<li key={member.id}>
							<label>
								<input type="checkbox" checked={picked.has(member.id)} onChange={() => pick(member.id)} />
								<span><strong>{member.address}</strong><span>{[member.at, member.uses, member.why].filter(text => text != '').join(' · ')}</span></span>
							</label>
							<a href={member.href} target="_blank" rel="noopener" aria-label={`Profile of ${member.address}`}>Profile</a>
						</li>
					))}
				</ul>
				<div class="nc-dash-dialog-actions">
					<button type="button" class="nc-button nc-button-small" disabled={busy || ids.length == 0} onClick={() => onDecide(ids, 'fine')}>{ids.length == 1 ? 'It is fine' : 'They are fine'}</button>
					<button type="button" class="nc-button nc-button-small nc-button-danger" disabled={busy || ids.length == 0} onClick={() => onDecide(ids, 'off')}>Switch off {ids.length.toLocaleString('en')}</button>
				</div>
			</div>
		</dialog>
	);
};

export { Group };
