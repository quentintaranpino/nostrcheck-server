/**
 * Small DOM helpers shared by the client modules (viewer, note viewer).
 */

const el = <K extends keyof HTMLElementTagNameMap>(name: K, className = '', text = ''): HTMLElementTagNameMap[K] => {
	const node = document.createElement(name);
	if (className) node.className = className;
	if (text) node.textContent = text;
	return node;
};

// The sprite's hashed URL, read off an icon the layout already renders.
const spriteUrl = (): string => document.querySelector('svg.nc-icon use')?.getAttribute('href')?.split('#')[0] || '';

const icon = (name: string): SVGSVGElement => {
	const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
	svg.setAttribute('class', 'nc-icon');
	svg.setAttribute('aria-hidden', 'true');
	const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
	use.setAttribute('href', `${spriteUrl()}#${name}`);
	svg.append(use);
	return svg;
};

const iconButton = (className: string, label: string, name: string, text = ''): HTMLButtonElement => {
	const button = el('button', className);
	button.type = 'button';
	button.append(icon(name));
	if (text) button.append(el('span', '', text));
	else button.setAttribute('aria-label', label);
	return button;
};

// "3 hours ago", in the visitor's language.
const relative = (seconds: number): string => {
	const diff = seconds - Date.now() / 1000;
	const steps: [Intl.RelativeTimeFormatUnit, number][] = [['year', 31536000], ['month', 2592000], ['week', 604800], ['day', 86400], ['hour', 3600], ['minute', 60]];
	const format = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
	for (const [unit, size] of steps) if (Math.abs(diff) >= size) return format.format(Math.round(diff / size), unit);
	return format.format(0, 'minute');
};

export { el, icon, iconButton, relative, spriteUrl };
