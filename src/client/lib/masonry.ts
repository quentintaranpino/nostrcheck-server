/**
 * Cards of different heights packed in columns, without changing their order in the page:
 * the grid has rows of one pixel and each card takes as many as it is tall.
 * The columns and the gap are the stylesheet's.
 */

/**
 * @param list - A grid with `grid-auto-rows: 1px` and no row gap.
 * @param gap - Pixels left under each card.
 */
const packCards = (list: HTMLElement, gap: number): void => {
	const sizes = new ResizeObserver(entries => {
		for (const { target } of entries) {
			const card = target as HTMLElement;
			const height = card.getBoundingClientRect().height;
			if (height > 0) card.style.gridRowEnd = `span ${Math.ceil(height + gap)}`;
		}
	});
	const watch = (nodes: Iterable<Node>): void => { for (const node of nodes) if (node instanceof HTMLElement) sizes.observe(node); };
	new MutationObserver(changes => {
		for (const change of changes) {
			for (const node of change.removedNodes) if (node instanceof HTMLElement) sizes.unobserve(node);
			watch(change.addedNodes);
		}
	}).observe(list, { childList: true });
	watch(list.children);
	list.dataset.packed = '';
};

export { packCards };
