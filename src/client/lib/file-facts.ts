/**
 * How a file is labelled where its name is just a hash: its kind (from the
 * MIME type), dimensions, size and date. Shared by the account page and the
 * file manager.
 */

// "image/jpeg" -> "JPEG", "video/quicktime" -> "MOV", "audio/mpeg" -> "MP3".
const fileKind = (mime: string): string => {
	const [top, sub = ''] = mime.toLowerCase().split('/');
	const named: Record<string, string> = { quicktime: 'MOV', 'svg+xml': 'SVG', 'x-matroska': 'MKV', 'octet-stream': 'FILE' };
	if (named[sub]) return named[sub];
	if (top == 'audio' && sub == 'mpeg') return 'MP3';
	const clean = sub.replace(/^(x-|vnd\.)/, '').split(/[.+;-]/)[0];
	return (clean || top || 'file').toUpperCase().slice(0, 5);
};

const fileSize = (bytes: number): string => {
	if (bytes >= 1073741824) return (bytes / 1073741824).toFixed(2) + ' GB';
	if (bytes >= 1048576) return (bytes / 1048576).toFixed(1) + ' MB';
	return Math.max(1, Math.round(bytes / 1024)) + ' KB';
};

const fileDim = (dim: string): string => /^\d+x\d+$/.test(dim) && dim != '0x0' ? dim.replace('x', '×') : '';

const fileDate = (seconds: number): string => seconds ? new Date(seconds * 1000).toLocaleDateString(undefined, { dateStyle: 'medium' }) : '';

export { fileKind, fileSize, fileDim, fileDate };
