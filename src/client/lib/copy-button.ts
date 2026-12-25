import { iconButton } from './dom.js';

/**
 * The copy button of components/copy.ejs, for what a script adds to the page.
 * @param label - What it copies, for screen readers and the tooltip.
 * @param value - The text for the clipboard.
 */
const copyButton = (label: string, value: string, className = 'nc-copy'): HTMLButtonElement => {
	const button = iconButton(className, label, 'copy');
	button.title = label;
	button.dataset.copy = value;
	button.querySelector('use')?.setAttribute('data-copy-icon', '');
	return button;
};

export { copyButton };
