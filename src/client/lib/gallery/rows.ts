/**
 * The rows of a gallery: every file keeps its shape, and the ones of a row are
 * as high as each other and fill the width. The files stay in their order.
 *
 * A row takes files while they fit at the height asked for, and grows to the
 * edge: what the browser does with .nc-gal-cell (css/gallery.css), so the files
 * drawn by the server don't move when the script starts.
 */
interface Box { x: number; w: number }

interface Row {
	// Its files: [from, to).
	from: number;
	to: number;
	y: number;
	h: number;
}

interface Layout {
	rows: Row[];
	// One per file.
	boxes: Box[];
	height: number;
}

interface RowsInput {
	rows: Row[];
	// Where the gallery starts, from the top of the screen: negative once scrolled.
	top: number;
	// Height of the screen.
	screen: number;
	// All of it, in pixels.
	height: number;
}

interface Rows {
	// Files to draw: [from, to).
	from: number;
	to: number;
	// Files on screen: [seenFrom, seenTo).
	seenFrom: number;
	seenTo: number;
	// Under three screens of files left.
	nearEnd: boolean;
}

// A strip or a column would leave no room for its neighbours: those are cropped to this.
const NARROWEST = 0.5;
const WIDEST = 2;

/**
 * Width of a file over its height, within limits. The same as in components/gallery.ejs.
 * @param dim - "1920x1080"; anything else is a square.
 */
const ratioOf = (dim: string): number => {
	const [w, h] = dim.split('x').map(Number);
	return w > 0 && h > 0 ? Math.round(Math.min(WIDEST, Math.max(NARROWEST, w / h)) * 1000) / 1000 : 1;
};

/**
 * Puts the files in rows.
 * @param ratios - Of every file, in order.
 * @param width - Of the gallery.
 * @param low - The lowest a row can be.
 * @param gap - Between files, and between rows.
 */
const layRows = (ratios: number[], width: number, low: number, gap: number): Layout => {
	const rows: Row[] = [];
	const boxes: Box[] = [];
	let y = 0;
	for (let from = 0; from < ratios.length;) {
		let to = from + 1;
		let sum = ratios[from];
		while (to < ratios.length && (sum + ratios[to]) * low + (to - from) * gap <= width) sum += ratios[to++];
		const full = (width - (to - from - 1) * gap) / sum;
		// The last one is not stretched to fill a row of its own.
		const h = to < ratios.length ? full : Math.min(full, low * 1.25);
		let x = 0;
		for (let index = from; index < to; index++) {
			const w = ratios[index] * h;
			boxes.push({ x, w });
			x += w + gap;
		}
		rows.push({ from, to, y, h });
		y += h + gap;
		from = to;
	}
	return { rows, boxes, height: Math.max(0, y - gap) };
};

/** The row at a height, or the closest one. */
const rowAt = (rows: Row[], y: number): number => {
	let low = 0;
	let high = rows.length - 1;
	while (low < high) {
		const middle = Math.ceil((low + high) / 2);
		if (rows[middle].y <= y) low = middle;
		else high = middle - 1;
	}
	return low;
};

/** A screen of rows ahead and half a screen behind, inside the list. */
const rowsToDraw = ({ rows, top, screen, height }: RowsInput): Rows => {
	if (rows.length == 0) return { from: 0, to: 0, seenFrom: 0, seenTo: 0, nearEnd: true };
	const at = (y: number): Row => rows[rowAt(rows, y)];
	const bottom = screen - top;
	return {
		from: at(-top - screen / 2).from,
		to: at(bottom + screen).to,
		seenFrom: at(-top).from,
		seenTo: bottom <= 0 ? 0 : at(bottom).to,
		nearEnd: height - bottom < screen * 3,
	};
};

export { layRows, ratioOf, rowAt, rowsToDraw };
export type { Layout };
