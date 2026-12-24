/**
 * Documentation page: the contents list marks the section being read, and on
 * a narrow screen it starts folded so the reference comes first.
 */
const initDocs = (): void => {
	const details = document.querySelector<HTMLDetailsElement>('[data-docs-toc]');
	if (!details) return;
	const narrow = matchMedia('(max-width: 900px)');
	if (narrow.matches) details.open = false;
	details.dataset.ready = '';
	// Wide screens always show it; the summary is only a label there.
	narrow.addEventListener('change', () => { if (!narrow.matches) details.open = true; });

	const links = [...document.querySelectorAll<HTMLAnchorElement>('[data-docs-link]')];
	const sections = links
		.map(link => document.getElementById(link.dataset.docsLink || ''))
		.filter((section): section is HTMLElement => !!section);
	if (sections.length == 0) return;

	const mark = (id: string): void => {
		for (const link of links) link.setAttribute('aria-current', link.dataset.docsLink == id ? 'true' : 'false');
	};

	// The section whose top passed the upper third of the screen is the one
	// being read; at the very bottom it is the last one.
	const update = (): void => {
		const line = window.innerHeight / 3;
		let current = sections[0].id;
		for (const section of sections) if (section.getBoundingClientRect().top <= line) current = section.id;
		if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4) current = sections[sections.length - 1].id;
		mark(current);
	};
	let queued = false;
	window.addEventListener('scroll', () => {
		if (queued) return;
		queued = true;
		requestAnimationFrame(() => { queued = false; update(); });
	}, { passive: true });
	// Folded on a phone: picking a section closes the list again.
	for (const link of links) link.addEventListener('click', () => { if (narrow.matches) details.open = false; });
	update();
};

export { initDocs };
