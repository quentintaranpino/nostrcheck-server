/**
 * Help bubbles: a button that opens a short text next to it, over the page.
 * The browser opens and closes them (popover); this only puts them in place.
 * Markup: components/bubble.ejs.
 */
const GAP = 8;

const place = (bubble: HTMLElement): void => {
	const opener = document.querySelector<HTMLElement>(`[popovertarget="${CSS.escape(bubble.id)}"]`);
	if (!opener) return;
	const at = opener.getBoundingClientRect();
	const wide = document.documentElement.clientWidth;
	const left = Math.max(GAP, Math.min(at.left - GAP, wide - bubble.offsetWidth - GAP));
	const above = at.bottom + GAP + bubble.offsetHeight > window.innerHeight && at.top > bubble.offsetHeight + GAP;
	bubble.style.left = `${left + window.scrollX}px`;
	bubble.style.top = `${(above ? at.top - bubble.offsetHeight - GAP : at.bottom + GAP) + window.scrollY}px`;
	bubble.dataset.placed = '';
};

const initBubbles = (): void => {
	// "toggle" doesn't bubble: it is caught on its way down.
	document.addEventListener('toggle', event => {
		const bubble = event.target;
		if (!(bubble instanceof HTMLElement) || !bubble.matches('[data-bubble]')) return;
		if ((event as ToggleEvent).newState == 'open') place(bubble);
		else delete bubble.dataset.placed;
	}, true);
	window.addEventListener('resize', () => {
		for (const bubble of document.querySelectorAll<HTMLElement>('[data-bubble][data-placed]')) place(bubble);
	});
};

export { initBubbles };
