/**
 * Where every file of a gallery goes. The site chooses how (Settings > Appearance):
 *   rows    - each file in its shape, the ones of a row as high as each other;
 *   grid    - squares;
 *   columns - as wide as each other, each file as high as it needs.
 * With hours, a line of text above the files of each one.
 *
 * The files stay in their order. What the server draws is laid out by the CSS in the
 * same way (css/gallery.css), so the first ones don't move when the script starts.
 */
type Kind = 'rows' | 'grid' | 'columns';

interface Box { x: number; y: number; w: number; h: number }

// The line above some files: [from, to).
interface Head { y: number; from: number; to: number }

interface Shape {
	kind: Kind;
	// Of the gallery.
	width: number;
	// The lowest a row can be, or the narrowest a square or a column.
	size: number;
	gap: number;
	// Height of the line above the files of an hour.
	head: number;
}

interface Layout {
	// One per file. Each starts at the height of the one before, or lower.
	boxes: Box[];
	heads: Head[];
	height: number;
	// Height of the highest file.
	tallest: number;
}

interface View {
	// Files to draw: [from, to).
	from: number;
	to: number;
	// Files on screen: [seenFrom, seenTo).
	seenFrom: number;
	seenTo: number;
	// Under three screens of files left.
	nearEnd: boolean;
}

const clamp = (value: number, low: number, high: number): number => Math.min(high, Math.max(low, value));

/**
 * Width of a file over its height, as its thumbnail has it. The same as in components/gallery.ejs.
 * @param dim - "1920x1080"; anything else is a square.
 */
const ratioOf = (dim: string): number => {
	const [w, h] = dim.split('x').map(Number);
	return w > 0 && h > 0 ? Math.round(clamp(w / h, 0.5, 2) * 1000) / 1000 : 1;
};

/** The shape a file is shown in. In a row, a tall one would be a strip nobody can read. */
const shownRatio = (kind: Kind, ratio: number): number => kind == 'grid' ? 1 : kind == 'rows' ? Math.max(0.75, ratio) : ratio;

/** Number of the hour of a date, on the visitor's clock. */
const hourOf = (seconds: number): number => Math.floor((seconds - new Date(seconds * 1000).getTimezoneOffset() * 60) / 3600);

const columnsOf = ({ kind, width, size, gap }: Shape): number => Math.max(kind == 'columns' ? 2 : 1, Math.floor((width + gap) / (size + gap)));

// The files under each line: those of an hour, and of the ones before it while they don't fill a row.
const groupsOf = (ratios: number[], hours: number[], shape: Shape): [number, number][] => {
	const groups: [number, number][] = [];
	const count = columnsOf(shape) * (shape.kind == 'columns' ? 2 : 1);
	let from = 0;
	let wide = 0;
	for (let index = 0; index < ratios.length; index++) {
		const enough = shape.kind == 'rows' ? wide >= shape.width : index - from >= count;
		if (enough && hours[index] != hours[index - 1]) {
			groups.push([from, index]);
			from = index;
			wide = 0;
		}
		wide += shownRatio(shape.kind, ratios[index]) * shape.size + shape.gap;
	}
	if (from < ratios.length) groups.push([from, ratios.length]);
	return groups;
};

// Where each row starts: as many files as fit at the lowest, like flex-wrap. With whole,
// the last rows are shared out so that all of them reach the edge.
const breakRows = (shown: number[], from: number, to: number, { width, size, gap }: Shape, whole: boolean): number[] => {
	const starts: number[] = [];
	const heightOf = (a: number, b: number): number => {
		let sum = 0;
		for (let index = a; index < b; index++) sum += shown[index];
		return (width - (b - a - 1) * gap) / sum;
	};
	for (let start = from; start < to;) {
		starts.push(start);
		let end = start + 1;
		let sum = shown[start];
		while (end < to && (sum + shown[end]) * size + (end - start) * gap <= width) sum += shown[end++];
		start = end;
	}
	if (!whole || heightOf(starts[starts.length - 1], to) <= size * 1.25) return starts;
	const first = starts[Math.max(0, starts.length - 3)];
	const cost: number[] = [0];
	const back: number[] = [0];
	for (let end = first + 1; end <= to; end++) {
		cost[end - first] = Infinity;
		for (let start = end - 1; start >= first; start--) {
			const height = heightOf(start, end);
			const total = cost[start - first] + Math.log(height / size) ** 2;
			if (total < cost[end - first]) { cost[end - first] = total; back[end - first] = start; }
			if (height < size / 2) break;
		}
	}
	const tail: number[] = [];
	for (let end = to; end > first; end = back[end - first]) tail.unshift(back[end - first]);
	return [...starts.filter(start => start < first), ...tail];
};

/**
 * Puts the files in their place.
 * @param ratios - Of every file, in order.
 * @param hours - hourOf every file; null for no lines.
 * @param shape - How, and how big.
 */
const layFiles = (ratios: number[], hours: number[] | null, shape: Shape): Layout => {
	const { kind, width, size, gap } = shape;
	const boxes: Box[] = [];
	const heads: Head[] = [];
	const shown = ratios.map(ratio => shownRatio(kind, ratio));
	const across = columnsOf(shape);
	const column = (width - (across - 1) * gap) / across;
	const groups: [number, number][] = hours ? groupsOf(ratios, hours, shape) : ratios.length ? [[0, ratios.length]] : [];
	let y = 0;
	for (const [from, to] of groups) {
		// The last one goes on when more files come.
		const whole = to < ratios.length;
		if (hours) { heads.push({ y, from, to }); y += shape.head; }
		if (kind == 'columns') {
			const ends: number[] = new Array(across).fill(y);
			for (let index = from; index < to; index++) {
				const at = ends.indexOf(Math.min(...ends));
				const h = column / shown[index];
				boxes.push({ x: at * (column + gap), y: ends[at], w: column, h });
				ends[at] += h + gap;
			}
			y = Math.max(...ends);
		} else if (kind == 'grid') {
			for (let index = from; index < to; index++) {
				const place = index - from;
				boxes.push({ x: place % across * (column + gap), y: y + Math.floor(place / across) * (column + gap), w: column, h: column });
			}
			y += Math.ceil((to - from) / across) * (column + gap);
		} else {
			const starts = breakRows(shown, from, to, shape, whole);
			for (const [row, start] of starts.entries()) {
				const end = starts[row + 1] ?? to;
				let sum = 0;
				for (let index = start; index < end; index++) sum += shown[index];
				const full = (width - (end - start - 1) * gap) / sum;
				const h = whole || end < to ? full : Math.min(full, size * 1.25);
				let x = 0;
				for (let index = start; index < end; index++) {
					boxes.push({ x, y, w: shown[index] * h, h });
					x += shown[index] * h + gap;
				}
				y += h + gap;
			}
		}
	}
	return { boxes, heads, height: Math.max(0, y - gap), tallest: boxes.reduce((most, { h }) => Math.max(most, h), 0) };
};

/** The first of a list that starts at a height or lower. */
const firstAt = (list: { y: number }[], y: number): number => {
	let low = 0;
	let high = list.length;
	while (low < high) {
		const middle = (low + high) >> 1;
		if (list[middle].y >= y) high = middle;
		else low = middle + 1;
	}
	return low;
};

/**
 * What there is to draw: the screen, another one ahead and half of one behind.
 * @param top - Where the gallery starts, from the top of the screen: negative once scrolled.
 * @param screen - Height of the screen.
 */
const viewOf = ({ boxes, height, tallest }: Layout, top: number, screen: number): View => {
	if (boxes.length == 0) return { from: 0, to: 0, seenFrom: 0, seenTo: 0, nearEnd: true };
	// The first file that ends under a height.
	const under = (y: number): number => {
		let index = firstAt(boxes, y - tallest);
		while (index < boxes.length - 1 && boxes[index].y + boxes[index].h <= y) index++;
		return Math.min(index, boxes.length - 1);
	};
	const bottom = screen - top;
	const from = under(-top - screen / 2);
	return {
		from,
		to: Math.max(from + 1, firstAt(boxes, bottom + screen)),
		seenFrom: under(-top),
		seenTo: bottom <= 0 ? 0 : firstAt(boxes, bottom),
		nearEnd: height - bottom < screen * 3,
	};
};

/** The file over or under another one, or the same when there is none. */
const beside = (boxes: Box[], index: number, way: 1 | -1): number => {
	const here = boxes[index];
	const middle = here.x + here.w / 2;
	let last = index;
	for (let to = index + way; to >= 0 && to < boxes.length; to += way) {
		const { x, y, w, h } = boxes[to];
		if (way > 0 ? y < here.y + here.h : y + h > here.y) continue;
		// Past the next row there is nothing under this one: the closest.
		if (last != index && (way > 0 ? y > boxes[last].y + boxes[last].h : y + h < boxes[last].y)) break;
		if (middle >= x && middle <= x + w) return to;
		if (last == index || Math.abs(x + w / 2 - middle) < Math.abs(boxes[last].x + boxes[last].w / 2 - middle)) last = to;
	}
	return last;
};

export { beside, firstAt, hourOf, layFiles, ratioOf, shownRatio, viewOf };
export type { Kind, Layout, Shape };
