/** Which files of a gallery have to be in the page for where the scroll is. */
interface RowsInput {
	count: number;
	cols: number;
	// Height of a row, gap included.
	step: number;
	// Where the gallery starts, from the top of the screen: negative once scrolled.
	top: number;
	// Height of the screen.
	screen: number;
}

interface Rows {
	rows: number;
	// First row and files to draw: [from, to).
	fromRow: number;
	from: number;
	to: number;
	// Rows on screen: [seenFrom, seenTo).
	seenFrom: number;
	seenTo: number;
	// Under three screens of files left.
	nearEnd: boolean;
}

/** A screen of rows ahead and half a screen behind, inside the list. */
const rowsToDraw = ({ count, cols, step, top, screen }: RowsInput): Rows => {
	const rows = Math.ceil(count / cols);
	const perScreen = Math.max(1, Math.ceil(screen / step));
	const seenFrom = Math.min(Math.max(0, rows - 1), Math.max(0, Math.floor(-top / step)));
	const seenTo = Math.min(rows, Math.max(0, Math.ceil((screen - top) / step)));
	const fromRow = Math.max(0, seenFrom - Math.ceil(perScreen / 2));
	const toRow = Math.min(rows, Math.max(seenTo, seenFrom + 1) + perScreen);
	return { rows, fromRow, from: fromRow * cols, to: Math.min(count, toRow * cols), seenFrom, seenTo, nearEnd: rows - seenTo < perScreen * 3 };
};

export { rowsToDraw };
