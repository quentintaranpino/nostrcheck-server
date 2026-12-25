/**
 * Hex colours to hue, saturation and brightness and back, for the picker.
 */

// Hue 0 to 360; saturation and brightness 0 to 1.
interface Hsv { h: number; s: number; v: number }

/**
 * A colour as #rrggbb.
 * @param text - What was typed: with or without #, three digits or six.
 * @returns The colour in lowercase, or "" when it isn't one.
 */
const fullHex = (text: string): string => {
	const digits = /^\s*#?([0-9a-f]{3}|[0-9a-f]{6})\s*$/i.exec(text)?.[1].toLowerCase();
	if (!digits) return '';
	return `#${digits.length == 3 ? [...digits].map(digit => digit + digit).join('') : digits}`;
};

const hexToHsv = (hex: string): Hsv => {
	const [r, g, b] = [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16) / 255);
	const max = Math.max(r, g, b), range = max - Math.min(r, g, b);
	const h = range == 0 ? 0 : max == r ? ((g - b) / range + 6) % 6 : max == g ? (b - r) / range + 2 : (r - g) / range + 4;
	return { h: h * 60, s: max == 0 ? 0 : range / max, v: max };
};

const hsvToHex = ({ h, s, v }: Hsv): string => {
	const channel = (n: number): string => {
		const k = (n + h / 60) % 6;
		return Math.round((v - v * s * Math.max(0, Math.min(k, 4 - k, 1))) * 255).toString(16).padStart(2, '0');
	};
	return `#${channel(5)}${channel(3)}${channel(1)}`;
};

export { fullHex, hexToHsv, hsvToHex };
export type { Hsv };
