/**
 * A size in bytes as "812 B", "20 KB", "3.1 MB", "1.25 GB". One way of writing it
 * for the pages of the server and the browser.
 * @param bytes - The size. Without one there is no text.
 */
const sizeText = (bytes: number): string => {
	if (!Number.isFinite(bytes) || bytes < 0) return "";
	const units = ["B", "KB", "MB", "GB", "TB"];
	const decimals = [0, 0, 1, 2, 2];
	const rounded = (value: number, unit: number): number => Number(value.toFixed(decimals[unit]));
	let value = bytes;
	let unit = 0;
	// Rounded first: almost one MB is "1 MB", not "1024 KB".
	while (rounded(value, unit) >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit++;
	}
	return `${rounded(value, unit)} ${units[unit]}`;
};

export { sizeText };
