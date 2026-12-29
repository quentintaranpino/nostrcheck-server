import { useEffect, useRef, useState } from 'preact/hooks';
import { getJson } from '../../lib/dash-api.js';

type PeopleInputProps = {
	id: string;
	value: string;
	placeholder?: string;
	focus?: '';
	/** What the error under it is called. */
	describedBy?: string;
	invalid?: boolean;
	onChange: (value: string) => void;
};

/**
 * A name of the server, suggested as it is typed. What is written by hand is
 * as good as what is picked: the server has the last word.
 */
const PeopleInput = ({ id, value, placeholder, focus, describedBy, invalid, onChange }: PeopleInputProps) => {
	const [people, setPeople] = useState<string[]>([]);
	const [active, setActive] = useState(-1);
	const timer = useRef(0);
	// Only the answer to the last thing typed counts.
	const turn = useRef(0);
	const open = people.length > 0;

	const close = (): void => { window.clearTimeout(timer.current); turn.current++; setPeople([]); setActive(-1); };
	useEffect(() => close, []);

	const typed = (text: string): void => {
		onChange(text);
		window.clearTimeout(timer.current);
		const mine = ++turn.current;
		// Neither a key, nor a hash, nor a link is the start of a name.
		if (text.trim() == '' || /^npub1|[a-f0-9]{32}|\//i.test(text)) { close(); return; }
		timer.current = window.setTimeout(() => {
			getJson<{ people?: string[] }>(`/api/v2/admin/people?q=${encodeURIComponent(text.trim())}`)
				.then(answer => {
					if (mine != turn.current) return;
					const found = answer.people || [];
					setPeople(found.length == 1 && found[0] == text.trim() ? [] : found);
					setActive(-1);
				})
				.catch(() => { if (mine == turn.current) close(); });
		}, 200);
	};
	const pick = (person: string): void => { onChange(person); close(); };

	const onKey = (e: KeyboardEvent): void => {
		if (!open) return;
		if (e.key == 'ArrowDown') { e.preventDefault(); setActive((active + 1) % people.length); }
		else if (e.key == 'ArrowUp') { e.preventDefault(); setActive(active <= 0 ? people.length - 1 : active - 1); }
		else if (e.key == 'Enter' && active >= 0) { e.preventDefault(); pick(people[active]); }
		// Escape closes the list first, not the form.
		else if (e.key == 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
	};

	return (
		<div class="nc-suggest">
			<input class="nc-input" type="text" id={id} value={value} placeholder={placeholder} data-autofocus={focus} spellcheck={false} autocapitalize="none" autocomplete="off" aria-invalid={invalid} aria-describedby={describedBy}
				role="combobox" aria-autocomplete="list" aria-expanded={open} aria-controls={`${id}-list`} aria-activedescendant={active >= 0 ? `${id}-${active}` : undefined}
				onInput={e => typed(e.currentTarget.value)} onKeyDown={onKey} onBlur={close} />
			<ul class="nc-suggest-list" id={`${id}-list`} role="listbox" aria-label="People of this server" hidden={!open}>
				{people.map((person, index) => {
					const at = person.lastIndexOf('@');
					// On press, before the field loses the focus and the list goes.
					return (
						<li key={person} id={`${id}-${index}`} role="option" aria-selected={index == active} onPointerDown={e => { e.preventDefault(); pick(person); }}>
							{person.slice(0, at)}<span>{person.slice(at)}</span>
						</li>
					);
				})}
			</ul>
		</div>
	);
};

export { PeopleInput };
