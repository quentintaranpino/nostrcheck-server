/**
 * Home mesh: hovering or focusing a legend row singles out its strand, so
 * the colour and the service read as one thing.
 */
const initMesh = (): void => {
	const mesh = document.querySelector<HTMLElement>('[data-mesh]');
	if (!mesh) return;
	const strands = mesh.querySelectorAll<SVGPathElement>('.nc-mesh-strands path');

	// Wide screens see the drawing centred on the page column, bleeding to both
	// edges of the window. A phone shows the key and the servers it reaches.
	const svg = mesh.querySelector<SVGSVGElement>('svg');
	if (svg) {
		const wide = svg.getAttribute('viewBox') || '';
		const keyX = Number(svg.dataset.keyX) || 0;
		const h = Number(svg.dataset.h) || 480;
		const narrow = matchMedia('(max-width: 760px)');
		const fit = (): void => {
			if (narrow.matches) {
				svg.setAttribute('viewBox', `${keyX - h * 0.625} 0 ${h * 1.25} ${h}`);
				svg.setAttribute('preserveAspectRatio', 'xMidYMid slice');
			} else {
				svg.setAttribute('viewBox', wide);
				svg.setAttribute('preserveAspectRatio', 'xMidYMid slice');
			}
		};
		fit();
		narrow.addEventListener('change', fit);
	}

	const focus = (line: string): void => {
		if (line) mesh.dataset.focus = line;
		else delete mesh.dataset.focus;
		for (const path of strands) path.classList.toggle('is-active', line != '' && path.dataset.line == line);
	};

	for (const row of mesh.querySelectorAll<HTMLAnchorElement>('.nc-mesh-legend a[data-line]')) {
		const line = row.dataset.line || '';
		row.addEventListener('pointerenter', () => focus(line));
		row.addEventListener('pointerleave', () => focus(''));
		row.addEventListener('focus', () => focus(line));
		row.addEventListener('blur', () => focus(''));
	}
};

export { initMesh };
