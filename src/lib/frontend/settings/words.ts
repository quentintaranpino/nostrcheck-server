// What a value means, under its control: "about 62 years" for a number of days, the
// title as visitors get it. The server prints it and the browser keeps it up to date.
import { fillSnippets, unknownSnippets } from "./snippets.js";
import type { Reads } from "./types.js";

const UNITS: [string, number][] = [["year", 31536000], ["day", 86400], ["hour", 3600], ["minute", 60], ["second", 1]];

/**
 * A length of time in its largest unit.
 * @param seconds - How long.
 * @returns "1 hour", "about 1.5 days".
 */
const duration = (seconds: number): string => {
	const [name, size] = UNITS.find(([, length]) => seconds >= length) || UNITS[UNITS.length - 1];
	const count = seconds / size;
	const shown = Number(count.toFixed(1));
	return `${shown == count ? "" : "about "}${shown} ${name}${shown == 1 ? "" : "s"}`;
};

// A photo of 4:3 with that many pixels.
const picture = (megapixels: number): string => {
	const width = Math.sqrt(megapixels * 1000000 * 4 / 3);
	const side = (value: number): string => (Math.round(value / 100) * 100).toLocaleString("en-US");
	return `A photo of up to ${side(width)} x ${side(width * 3 / 4)} pixels`;
};

/**
 * A value in words.
 * @param reads - What the setting holds.
 * @param value - Its value as the control has it.
 * @param snippets - What each snippet becomes, by its path.
 * @returns The words, "" when they would say nothing new.
 */
const inWords = (reads: Reads | undefined, value: string, snippets: { [path: string]: string } = {}): string => {
	if (reads == "snippets") {
		if (!/{[^{}]+}/.test(value)) return "";
		const unknown = unknownSnippets(value);
		return unknown.length > 0 ? `${unknown.join(", ")} is not a snippet, it shows as it is written` : `Shows as: ${fillSnippets(value, snippets)}`;
	}
	const number = Number(value);
	if (!reads || value.trim() == "" || !Number.isFinite(number) || number <= 0) return "";
	if (reads == "megapixels") return picture(number);
	const seconds = number * { ms: 0.001, seconds: 1, days: 86400 }[reads];
	const least = { ms: 1, seconds: 60, days: 365 }[reads];
	return seconds >= (reads == "days" ? least * 86400 : least) ? duration(seconds) : "";
};

export { duration, inWords };
