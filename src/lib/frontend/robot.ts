// The default avatar: a small robot drawn from the pubkey, so the same person
// gets the same robot on every page and on every instance. One source for
// both sides: EJS calls it as `robot()` and the client bundle imports this
// file. Keep it free of imports and of anything Node or DOM.
//
// The drawing is flat SVG on a 64 grid, made to survive a circle crop and a
// 20px render. No gradients, clip paths or ids: many robots share a page.

interface RobotPalette {
	bg: string;
	body: string;
	shade: string;
	// The face: a dark screen with lit eyes, or a light one on a dark robot.
	screen: string;
	glow: string;
	accents: string[];
}

const DEEP = "#160a2e";
const NIGHT = "#2c1660";
const MID = "#4a2b8e";
const VIOLET = "#7c4ddb";
const BRAND = "#a575ff";
const LILAC = "#c9adff";
const MIST = "#e4d6ff";
const PAPER = "#f3ecff";
const PINK = "#ff66b2";
const ROSE = "#ff8fc7";
const BLUSH = "#ffd6ea";
const AMBER = "#ffcf7a";
const TEAL = "#7fdcd2";

// Every pair here was looked at on the contact sheet; add one, look again.
const PALETTES: RobotPalette[] = [
	{ bg: MID, body: LILAC, shade: BRAND, screen: DEEP, glow: ROSE, accents: [PINK, AMBER, TEAL] },
	{ bg: BRAND, body: PAPER, shade: MIST, screen: NIGHT, glow: TEAL, accents: [PINK, AMBER, NIGHT] },
	{ bg: PINK, body: PAPER, shade: BLUSH, screen: NIGHT, glow: AMBER, accents: [NIGHT, AMBER, MID] },
	{ bg: MIST, body: VIOLET, shade: MID, screen: DEEP, glow: ROSE, accents: [PINK, AMBER, TEAL] },
	{ bg: NIGHT, body: PINK, shade: "#c93a86", screen: DEEP, glow: BLUSH, accents: [AMBER, TEAL, LILAC] },
	{ bg: NIGHT, body: BRAND, shade: VIOLET, screen: DEEP, glow: TEAL, accents: [PINK, AMBER, TEAL] },
	{ bg: "#9db8ff", body: NIGHT, shade: MID, screen: PAPER, glow: NIGHT, accents: [PINK, AMBER, PAPER] },
	{ bg: AMBER, body: MID, shade: NIGHT, screen: PAPER, glow: MID, accents: [PINK, PAPER, TEAL] },
	{ bg: TEAL, body: MID, shade: NIGHT, screen: PAPER, glow: MID, accents: [PINK, AMBER, PAPER] },
	{ bg: MID, body: ROSE, shade: PINK, screen: NIGHT, glow: PAPER, accents: [AMBER, TEAL, PAPER] },
	{ bg: BLUSH, body: BRAND, shade: VIOLET, screen: NIGHT, glow: BLUSH, accents: [PINK, AMBER, MID] },
	{ bg: BRAND, body: NIGHT, shade: DEEP, screen: MIST, glow: MID, accents: [PINK, AMBER, TEAL] },
];

// Heads all cover the face box (x 19-45, y 19-40) so any face fits any head.
const HEADS: string[] = [
	`<rect x="14" y="13" width="36" height="30" rx="9"/>`,
	`<rect x="12" y="14" width="40" height="29" rx="14"/>`,
	`<path d="M14 26a18 13 0 0 1 36 0v11a6 6 0 0 1-6 6H20a6 6 0 0 1-6-6z"/>`,
	`<path d="M16 13h32a4 4 0 0 1 4 4.6l-2.6 20a6 6 0 0 1-6 5.4H20.6a6 6 0 0 1-6-5.4L12 17.6a4 4 0 0 1 4-4.6z"/>`,
	`<path d="M22 13h20a6 6 0 0 1 6 5l3 20a4.4 4.4 0 0 1-4.4 5H17.4a4.4 4.4 0 0 1-4.4-5l3-20a6 6 0 0 1 6-5z"/>`,
	`<path d="M22 14.5h20l6.5 6.5v14L42 41.5H22L15.5 35V21z" stroke-width="3" stroke-linejoin="round"/>`,
	`<ellipse cx="32" cy="28" rx="18.5" ry="15.5"/>`,
];

const mirror = (part: string): string => `${part}<g transform="matrix(-1 0 0 1 64 0)">${part}</g>`;

// Drawn behind the head. {s} is the shade, {a} the accent.
const EARS: string[] = [
	``,
	mirror(`<circle cx="12.5" cy="28" r="4.2" fill="{s}"/><circle cx="11.6" cy="28" r="1.7" fill="{a}"/>`),
	mirror(`<rect x="8" y="21.5" width="9" height="13" rx="3.2" fill="{s}"/>`),
	mirror(`<rect x="7" y="26.6" width="9" height="2.8" fill="{s}"/><circle cx="7" cy="28" r="2.8" fill="{a}"/>`),
	mirror(`<path d="M15 21.5 7.5 25.5 15 33.5z" fill="{s}" stroke="{s}" stroke-width="2" stroke-linejoin="round"/>`),
];

// The plume and the check are the house parts: the ostrich and the name.
const ANTENNAE: string[] = [
	`<rect x="31" y="6" width="2" height="10" fill="{s}"/><circle cx="32" cy="6" r="3.3" fill="{a}"/>`,
	`<path d="M27 16 24.5 7.5M37 16l2.5-8.5" stroke="{s}" stroke-width="2" stroke-linecap="round"/><circle cx="24.3" cy="6.6" r="2.6" fill="{a}"/><circle cx="39.7" cy="6.6" r="2.6" fill="{a}"/>`,
	`<rect x="31" y="9" width="2" height="7" fill="{s}"/><circle cx="32" cy="6.2" r="3" fill="none" stroke="{a}" stroke-width="2.2"/>`,
	`<path d="M34.2 2.2 27.6 9.8h3.6l-1.4 5.6 6.6-7.6h-3.6z" fill="{a}" stroke="{a}" stroke-width="1" stroke-linejoin="round"/>`,
	`<path d="M32 16V5.5M31 16Q26.5 12 25.5 6.5M33 16q4.5-4 5.5-9.5" fill="none" stroke="{a}" stroke-width="2.6" stroke-linecap="round"/>`,
	`<path d="M26.5 14.5a5.5 5.5 0 0 1 11 0z" fill="{a}"/>`,
	`<rect x="31" y="10.5" width="2" height="6" fill="{s}"/><path d="M27.6 6.2l2.8 2.8 5.4-6" fill="none" stroke="{a}" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>`,
	`<rect x="24.5" y="9.5" width="15" height="6" rx="2.5" fill="{s}"/>`,
];

// Eyes on the shared screen, in the glow colour.
const SCREEN_EYES: string[] = [
	`<circle cx="26" cy="27" r="3.7"/><circle cx="38" cy="27" r="3.7"/>`,
	`<path d="M22.4 28.6q3.6-5.6 7.2 0M34.4 28.6q3.6-5.6 7.2 0" fill="none" stroke="{g}" stroke-width="2.6" stroke-linecap="round"/>`,
	`<rect x="23.4" y="22.6" width="5.2" height="8.6" rx="2.6"/><rect x="35.4" y="22.6" width="5.2" height="8.6" rx="2.6"/>`,
	`<rect x="22.8" y="23.8" width="6.4" height="6.4" rx="1.2"/><rect x="34.8" y="23.8" width="6.4" height="6.4" rx="1.2"/>`,
	`<circle cx="26" cy="27" r="3.7"/><path d="M34.4 28.6q3.6-5.6 7.2 0" fill="none" stroke="{g}" stroke-width="2.6" stroke-linecap="round"/>`,
	`<path d="M21.8 25.4h8.4a4.2 4.2 0 0 1-8.4 0zM33.8 25.4h8.4a4.2 4.2 0 0 1-8.4 0z"/>`,
];

// Mouths around (32, y); {c} is the stroke/fill, {a} the accent.
const MOUTHS: ((y: number) => string)[] = [
	y => `<path d="M27.4 ${y}q4.6 4.4 9.2 0" fill="none" stroke="{c}" stroke-width="2.2" stroke-linecap="round"/>`,
	y => `<path d="M28 ${y + 1}h8" stroke="{c}" stroke-width="2.2" stroke-linecap="round"/>`,
	y => `<circle cx="32" cy="${y + 1}" r="2.1" fill="{c}"/>`,
	y => `<path d="M27.5 ${y - 1}v4M32 ${y - 1}v4M36.5 ${y - 1}v4" stroke="{c}" stroke-width="2" stroke-linecap="round"/>`,
	y => `<path d="M27 ${y - 0.6}h10a5 4.6 0 0 1-10 0z" fill="{c}"/>`,
	y => `<path d="M28.8 ${y - 0.8}h6.4L32 ${y + 3.4}z" fill="{a}" stroke="{a}" stroke-width="1.4" stroke-linejoin="round"/>`,
	y => `<path d="M27.6 ${y}q2.2 3.4 4.4 0q2.2 3.4 4.4 0" fill="none" stroke="{c}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>`,
];

const NECKS: string[] = [
	`<rect x="27" y="40" width="10" height="13" fill="{s}"/>`,
	`<rect x="27" y="40" width="10" height="13" fill="{s}"/><path d="M27 46.5h10M27 49.5h10" stroke="{b}" stroke-width="1.2"/>`,
	`<rect x="29" y="40" width="6" height="13" fill="{s}"/>`,
];

const CHESTS: string[] = [
	``,
	`<circle cx="32" cy="57.5" r="2.4" fill="{a}"/>`,
	`<rect x="26.5" y="56.2" width="11" height="2.6" rx="1.3" fill="{k}"/>`,
	`<circle cx="26.5" cy="57.5" r="1.5" fill="{a}"/><circle cx="32" cy="57.5" r="1.5" fill="{k}"/><circle cx="37.5" cy="57.5" r="1.5" fill="{a}"/>`,
];

const TILTS: number[] = [0, -4, 0, 4];
const GRILLE = 3;
// Most eyes over a grille read as a skull or a grimace, and so does any grille
// on a light screen. Those get the smile; the grille keeps the faces it suits.
const GRILLE_FACES: number[] = [2, SCREEN_EYES.length];

// A pubkey is already uniform: its bytes are the dice. Anything else (a
// username, an npub) is stretched into bytes with FNV-1a and a xorshift.
const seedBytes = (seed: string): number[] => {
	const bytes: number[] = [];
	if (/^[0-9a-f]{64}$/i.test(seed)) {
		for (let i = 0; i < 32; i += 2) bytes.push(parseInt(seed.slice(i, i + 2), 16));
		return bytes;
	}
	let h = 0x811c9dc5;
	for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 0x01000193);
	for (let i = 0; i < 16; i++) {
		h ^= h << 13; h ^= h >>> 17; h ^= h << 5;
		bytes.push((h >>> 8) & 0xff);
	}
	return bytes;
};

const pick = <T>(list: T[], byte: number): T => list[byte % list.length];

const paint = (part: string, colours: { [key: string]: string }): string => part.replace(/\{(\w)\}/g, (_m, key) => colours[key]);

/**
 * Draws the robot for a person.
 * @param seed - The pubkey in hex. Any other string (a name, an npub) works too and gets its own robot.
 * @returns An <svg> string, decorative (aria-hidden): the name is always next to it.
 */
const robot = (seed: string): string => {
	const b = seedBytes(String(seed || ""));
	const p = pick(PALETTES, b[0]);
	const colours = { s: p.shade, a: pick(p.accents, b[1]), b: p.body, k: p.screen, g: p.glow, c: p.glow };
	const face = b[3] % (SCREEN_EYES.length + 3);
	const look = (b[10] % 3) - 1;
	let mouth = b[4] % MOUTHS.length;
	if (mouth == GRILLE && (!GRILLE_FACES.includes(face) || p.screen == PAPER || p.screen == MIST)) mouth = 0;

	let eyes = "";
	let mouthY = 34.2;
	if (face < SCREEN_EYES.length) {
		eyes = `<rect x="19" y="19" width="26" height="21" rx="6.5" fill="{k}"/><g fill="{g}">${SCREEN_EYES[face]}</g>`;
	} else {
		// No screen: the mouth sits on the head, in the screen's colour.
		colours.c = p.screen;
		mouthY = 36.4;
		const cheeks = b[11] % 2 == 0 ? `<circle cx="20" cy="35.5" r="2.2" fill="${PINK}" opacity="0.55"/><circle cx="44" cy="35.5" r="2.2" fill="${PINK}" opacity="0.55"/>` : ``;
		if (face == SCREEN_EYES.length) eyes = `<rect x="17.5" y="20.5" width="29" height="11" rx="5.5" fill="{k}"/><circle cx="${26 + look}" cy="26" r="2.9" fill="{g}"/><circle cx="${38 + look}" cy="26" r="2.9" fill="{g}"/>`;
		if (face == SCREEN_EYES.length + 1) eyes = `<circle cx="24.6" cy="26.5" r="6.8" fill="{k}"/><circle cx="39.4" cy="26.5" r="6.8" fill="{k}"/><circle cx="${24.6 + look * 1.6}" cy="27" r="3.3" fill="{g}"/><circle cx="${39.4 + look * 1.6}" cy="27" r="3.3" fill="{g}"/>`;
		if (face == SCREEN_EYES.length + 2) eyes = `<circle cx="32" cy="25.5" r="8.6" fill="{k}"/><circle cx="${32 + look * 2}" cy="26" r="4.4" fill="{g}"/>`;
		eyes += cheeks;
	}

	const head = `<g transform="rotate(${pick(TILTS, b[9])} 32 46)">` +
		pick(ANTENNAE, b[5]) + pick(EARS, b[6]) +
		`<g fill="{b}" stroke="{b}" stroke-width="0">${pick(HEADS, b[2])}</g>` +
		eyes + MOUTHS[mouth](mouthY) +
		`</g>`;

	return `<svg class="nc-robot" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" aria-hidden="true" focusable="false">` +
		`<rect width="64" height="64" fill="${p.bg}"/>` +
		paint(pick(NECKS, b[7]) + `<path d="M9 64a23 13 0 0 1 46 0z" fill="{b}"/>` + pick(CHESTS, b[8]) + head, colours) +
		`</svg>`;
};

export { robot };
