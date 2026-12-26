/**
 * The average colour of a picture, read from its blurhash: what a tile shows
 * until the picture is there. Shared by the server and the browser.
 */
const DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz#$%*+,-.:;=?@[]^_{|}~";

/**
 * @param blurhash - The stored blurhash.
 * @returns "#rrggbb", or "" when it isn't one.
 */
const blurColor = (blurhash: unknown): string => {
	const text = String(blurhash || "");
	if (text.length < 6) return "";
	let value = 0;
	for (const digit of text.slice(2, 6)) {
		const at = DIGITS.indexOf(digit);
		if (at == -1) return "";
		value = value * 83 + at;
	}
	return value > 0xffffff ? "" : `#${value.toString(16).padStart(6, "0")}`;
};

export { blurColor };
