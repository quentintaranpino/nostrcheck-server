import type { CardReason } from '../../../lib/frontend/doubts.js';

/** Why somebody is in doubt: who reported it, and one of its notes as it wrote it. */
const Reasons = ({ why }: { why: CardReason[] }) => (
	<ul class="nc-people-why">
		{why.map(reason => (
			<li key={reason.text}>
				{reason.text}
				{reason.by.length > 0 && <span class="nc-people-by">{reason.by.map(person => <a key={person.href} href={person.href} target="_blank" rel="noopener">{person.name}</a>)}</span>}
				{reason.quote != '' && <blockquote>{reason.quote}</blockquote>}
			</li>
		))}
	</ul>
);

export { Reasons };
