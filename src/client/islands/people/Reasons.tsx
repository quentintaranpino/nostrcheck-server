import type { CardReason } from '../../../lib/frontend/doubts.js';

/** Why somebody is in doubt: who reported it, one of its notes as it wrote it, and what the AI model thinks. */
const Reasons = ({ why, opinion }: { why: CardReason[]; opinion: string }) => (
	<ul class="nc-people-why">
		{why.map(reason => (
			<li key={reason.text}>
				{reason.text}
				{reason.by.length > 0 && <span class="nc-people-by">{reason.by.map(person => <a key={person.href} href={person.href} target="_blank" rel="noopener">{person.name}</a>)}</span>}
				{reason.quote != '' && <blockquote>{reason.quote}</blockquote>}
			</li>
		))}
		{opinion != '' && <li class="nc-people-opinion">{opinion}</li>}
	</ul>
);

export { Reasons };
