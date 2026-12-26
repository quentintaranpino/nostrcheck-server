/**
 * How many columns a grid has, chosen with − and +. Without a choice the CSS
 * decides by the room there is. The choice is kept in the browser.
 */
interface Columns {
	// The ones on screen now.
	now: () => number;
	// One more or one less; what it ends up with.
	step: (delta: number) => number;
	apply: () => void;
}

const LEAST = 1;
const MOST = 12;

const countColumns = (grid: Element | null | undefined): number =>
	grid ? getComputedStyle(grid).gridTemplateColumns.split(' ').filter(track => parseFloat(track) > 0).length : 0;

/**
 * @param key - Where the choice is kept.
 * @param grid - The grid, which may be drawn again.
 * @param host - Takes the choice as --columns and [data-columns], for the CSS.
 */
const createColumns = (key: string, grid: () => Element | null, host: () => HTMLElement | null): Columns => {
	const small = (): boolean => matchMedia('(max-width: 760px)').matches;
	// A phone and a desktop don't want the same number.
	const slot = (): string => small() ? `${key}:small` : key;
	const read = (): number => { try { return Number(localStorage.getItem(slot())) || 0; } catch { return 0; } };
	const apply = (): void => {
		const chosen = read();
		const target = host();
		if (!target) return;
		if (chosen > 0) { target.style.setProperty('--columns', String(chosen)); target.dataset.columns = String(chosen); }
		else { target.style.removeProperty('--columns'); delete target.dataset.columns; }
	};
	matchMedia('(max-width: 760px)').addEventListener('change', apply);
	return {
		now: () => read() || countColumns(grid()),
		step: delta => {
			const next = Math.min(small() ? 5 : MOST, Math.max(LEAST, (read() || countColumns(grid()) || 4) + delta));
			try { localStorage.setItem(slot(), String(next)); } catch { /* only for now */ }
			apply();
			return next;
		},
		apply,
	};
};

export { createColumns };
export type { Columns };
