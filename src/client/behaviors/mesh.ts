/**
 * Home mesh: hovering or focusing a legend row singles out its strand, so
 * the colour and the service read as one thing.
 */
const initMesh = (): void => {
	const mesh = document.querySelector<HTMLElement>('[data-mesh]');
	if (!mesh) return;
	const strands = mesh.querySelectorAll<SVGPathElement>('.nc-mesh-strands path');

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
