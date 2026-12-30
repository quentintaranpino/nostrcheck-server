/**
 * A text with format in the settings: buttons that write the marks, and how it will look.
 */
import { el } from '../lib/dom.js';
import { MARKDOWN } from '../../lib/frontend/hometext.js';

// What goes around the selection, or before each of its lines.
const MARKS: { label: string; name: string; around?: [string, string]; line?: string; sample: string }[] = [
	{ label: 'Title', name: 'Title', line: '## ', sample: 'Title' },
	{ label: 'B', name: 'Bold', around: ['**', '**'], sample: 'text' },
	{ label: 'I', name: 'Italic', around: ['*', '*'], sample: 'text' },
	{ label: 'Link', name: 'Link', around: ['[', '](https://)'], sample: 'text' },
	{ label: 'List', name: 'List', line: '- ', sample: 'one' },
];

const attach = (area: HTMLTextAreaElement): void => {
	const bar = el('div', 'nc-md-bar');
	bar.setAttribute('role', 'toolbar');
	bar.setAttribute('aria-label', 'Format');
	const shown = el('div', 'nc-md-look nc-prose');
	shown.hidden = true;

	const buttons = MARKS.map(mark => {
		const button = el('button', '', mark.label);
		button.type = 'button';
		button.title = mark.name;
		button.setAttribute('aria-label', mark.name);
		button.addEventListener('click', () => {
			const { selectionStart: from, selectionEnd: to, value } = area;
			const text = value.slice(from, to) || mark.sample;
			if (mark.around) {
				area.setRangeText(mark.around[0] + text + mark.around[1], from, to);
				area.setSelectionRange(from + mark.around[0].length, from + mark.around[0].length + text.length);
			} else {
				const start = value.lastIndexOf('\n', from - 1) + 1;
				const lines = (value.slice(start, to) || mark.sample).split('\n').map(line => mark.line + line).join('\n');
				area.setRangeText(lines, start, to, 'end');
			}
			area.focus();
			area.dispatchEvent(new Event('input', { bubbles: true }));
		});
		return button;
	});

	const look = el('button', 'nc-md-see', 'Preview');
	look.type = 'button';
	look.setAttribute('aria-pressed', 'false');
	look.addEventListener('click', async () => {
		const open = shown.hidden;
		if (open) {
			// Only whoever looks at it needs the reader.
			const { default: MarkdownIt } = await import('markdown-it');
			shown.replaceChildren(...new DOMParser().parseFromString(new MarkdownIt(MARKDOWN).render(area.value), 'text/html').body.childNodes);
		}
		shown.hidden = !open;
		area.hidden = open;
		for (const button of buttons) button.disabled = open;
		look.setAttribute('aria-pressed', String(open));
		look.textContent = open ? 'Write' : 'Preview';
	});

	for (const button of [...buttons, look]) button.disabled = area.disabled && button != look;
	bar.append(...buttons, look);
	area.before(bar);
	area.after(shown);
};

const initMarkdown = (root: ParentNode): void => {
	for (const area of root.querySelectorAll<HTMLTextAreaElement>('textarea[data-markdown]')) attach(area);
};

export { initMarkdown };
