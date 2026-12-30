/**
 * A text with format in the settings: buttons that write the marks, pictures, and how it will look
 * as it is written. data-markdown is the setting that says how it goes.
 */
import { el } from '../lib/dom.js';
import { signer } from '../lib/nostr.js';
import { uploadPicture } from '../lib/upload-picture.js';
import { MARKDOWN, blockHtml } from '../../lib/frontend/customblock.js';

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
	const shown = el('div', 'nc-md-look nc-prose nc-custom');
	shown.setAttribute('aria-label', 'Preview');
	shown.setAttribute('role', 'region');

	const told = (): void => { area.focus(); area.dispatchEvent(new Event('input', { bubbles: true })); };
	// Around what is selected, or around a sample that stays selected.
	const write = (before: string, after: string, sample: string): void => {
		const { selectionStart: from, selectionEnd: to, value } = area;
		const text = value.slice(from, to) || sample;
		area.setRangeText(before + text + after, from, to);
		area.setSelectionRange(from + before.length, from + before.length + text.length);
		told();
	};

	const buttons = MARKS.map(mark => {
		const button = el('button', '', mark.label);
		button.type = 'button';
		button.title = mark.name;
		button.setAttribute('aria-label', mark.name);
		button.addEventListener('click', () => {
			if (mark.around) { write(mark.around[0], mark.around[1], mark.sample); return; }
			const { selectionStart: from, selectionEnd: to, value } = area;
			const start = value.lastIndexOf('\n', from - 1) + 1;
			area.setRangeText((value.slice(start, to) || mark.sample).split('\n').map(line => mark.line + line).join('\n'), start, to, 'end');
			told();
		});
		return button;
	});

	// A picture goes up to this server and its link is written where the cursor is.
	const file = el('input');
	file.type = 'file';
	file.accept = 'image/*';
	file.hidden = true;
	const state = el('p', 'nc-md-state');
	state.setAttribute('role', 'status');
	const picture = el('button', '', 'Picture');
	picture.type = 'button';
	picture.addEventListener('click', () => {
		if (signer()) file.click();
		else { write('![', '](https://)', 'What it shows'); state.textContent = 'Write its address. To upload one from here you need a Nostr browser extension.'; }
	});
	file.addEventListener('change', async () => {
		const chosen = file.files?.[0];
		file.value = '';
		if (!chosen) return;
		picture.disabled = true;
		state.textContent = 'Uploading…';
		try {
			const url = await uploadPicture(chosen, '');
			const at = area.selectionEnd;
			area.setSelectionRange(at, at);
			write('\n\n![', `](${url})\n\n`, chosen.name.replace(/\.[^.]+$/, '').replace(/[[\]]/g, ''));
			state.textContent = 'Uploaded.';
		} catch (error) {
			state.textContent = error instanceof Error ? error.message : 'Upload failed';
		} finally { picture.disabled = false; }
	});

	const layout = (): string => document.querySelector<HTMLInputElement>(`input[name="${CSS.escape(area.dataset.markdown || '')}"]:checked`)?.value || 'one';
	let turn = 0;
	const draw = async (): Promise<void> => {
		const mine = ++turn;
		// Only whoever looks at it needs the reader.
		const { default: MarkdownIt } = await import('markdown-it');
		if (mine != turn) return;
		shown.replaceChildren(...new DOMParser().parseFromString(blockHtml(new MarkdownIt(MARKDOWN), area.value, layout()), 'text/html').body.childNodes);
	};
	let later = 0;
	const soon = (): void => { clearTimeout(later); later = window.setTimeout(draw, 200); };
	area.addEventListener('input', soon);
	document.addEventListener('change', event => { if (event.target instanceof HTMLInputElement && event.target.name == area.dataset.markdown) soon(); });
	new IntersectionObserver((seen, watch) => { if (seen.some(entry => entry.isIntersecting)) { watch.disconnect(); draw(); } }).observe(area);

	for (const button of [...buttons, picture]) button.disabled = area.disabled;
	bar.append(...buttons, picture, file);
	const both = el('div', 'nc-md');
	const writing = el('div', 'nc-md-write');
	area.before(both);
	writing.append(bar, area, state);
	both.append(writing, shown);
};

const initMarkdown = (root: ParentNode): void => {
	for (const area of root.querySelectorAll<HTMLTextAreaElement>('textarea[data-markdown]')) attach(area);
};

export { initMarkdown };
