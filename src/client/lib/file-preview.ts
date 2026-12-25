/**
 * What a file that is not an image, a video or a sound looks like: text, PDF,
 * a font or a 3D model. Shared by the public viewer and the one of the admin.
 * The bytes are read here and checked before they are shown, so a file that
 * is not what it says never reaches the browser as a page.
 */
import { el } from './dom.js';

type DocKind = 'text' | 'pdf' | 'font' | 'model';

const TEXT_LIMIT = 200000;
const SIZE_LIMIT = 64 * 1024 * 1024;
const TEXT_EXT = ['txt', 'md', 'json', 'yaml', 'yml', 'csv', 'xml', 'html', 'css', 'js', 'log', 'srt', 'vtt', 'toml', 'ini', 'hbs'];
const FONT_EXT = ['ttf', 'otf', 'woff', 'woff2'];
const FONT_SIZES = [48, 36, 24, 18, 14, 12];

/**
 * How a file can be previewed.
 * @param mime - Its declared type.
 * @param ext - The extension of its name, without the dot.
 * @returns The kind of preview, or null when there is none.
 */
const docKindOf = (mime: string, ext: string): DocKind | null => {
	const type = mime.toLowerCase().split(';')[0].trim();
	if (/^(image|video|audio)\//.test(type)) return null;
	if (type == 'application/pdf' || ext == 'pdf') return 'pdf';
	if (/^model\/(x\.)?stl/.test(type) || type == 'application/sla' || type == 'application/vnd.ms-pki.stl' || ext == 'stl') return 'model';
	if (/^(font\/|application\/(x-)?font)/.test(type) || type == 'application/vnd.ms-opentype' || FONT_EXT.includes(ext)) return 'font';
	if (/^text\//.test(type) || /^application\/(.+\+|x-)?(json|xml|yaml|yml|toml|javascript|sql|sh)$/.test(type) || TEXT_EXT.includes(ext)) return 'text';
	return null;
};

const download = async (url: string, signal: AbortSignal): Promise<Response> => {
	const response = await fetch(url, { credentials: 'same-origin', signal });
	if (!response.ok) throw new Error('The file could not be loaded.');
	return response;
};

// Only the start of a long text is asked for.
const readText = async (url: string, signal: AbortSignal): Promise<string> => {
	const reader = (await download(url, signal)).body?.getReader();
	if (!reader) return '';
	const decoder = new TextDecoder();
	let body = '';
	while (body.length <= TEXT_LIMIT) {
		const { done, value } = await reader.read();
		if (done) return body + decoder.decode();
		body += decoder.decode(value, { stream: true });
	}
	reader.cancel().catch(() => undefined);
	return `${body.slice(0, TEXT_LIMIT)}\n…`;
};

const readBytes = async (url: string, signal: AbortSignal): Promise<ArrayBuffer> => {
	const response = await download(url, signal);
	if (Number(response.headers.get('content-length')) > SIZE_LIMIT) throw new Error('Too big to preview.');
	return response.arrayBuffer();
};

/**
 * Draws the preview of a file.
 * @param host - Where it goes; emptied first.
 * @param url - Where the file is read from.
 * @param kind - From docKindOf.
 * @returns What stops it: aborts the transfer and frees what it holds.
 */
const mountPreview = (host: HTMLElement, url: string, kind: DocKind): (() => void) => {
	const abort = new AbortController();
	const undo: (() => void)[] = [() => abort.abort()];
	const note = el('p', 'nc-fp-note');
	const wait = el('div', 'nc-skel nc-fp-wait');
	wait.append(el('span', 'nc-sr', 'Loading the preview…'));
	host.replaceChildren(wait);

	const draw = async (): Promise<void> => {
		if (kind == 'text') {
			const body = await readText(url, abort.signal);
			host.replaceChildren(el('pre', 'nc-fp-text', body));
			return;
		}
		if (kind == 'pdf' && navigator.pdfViewerEnabled === false) throw new Error('This browser does not show PDF files here. Open the original.');
		const bytes = await readBytes(url, abort.signal);
		if (abort.signal.aborted) return;
		if (kind == 'pdf') {
			if (!new TextDecoder('latin1').decode(bytes.slice(0, 1024)).includes('%PDF-')) throw new Error('This is not a valid PDF file.');
			const source = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
			undo.push(() => URL.revokeObjectURL(source));
			const frame = el('iframe', 'nc-fp-pdf');
			frame.title = 'PDF preview';
			frame.src = source;
			host.replaceChildren(frame);
			return;
		}
		if (kind == 'font') {
			const family = `preview-${Math.random().toString(36).slice(2)}`;
			const face = new FontFace(family, bytes);
			try { await face.load(); } catch { throw new Error('This is not a valid font file.'); }
			if (abort.signal.aborted) return;
			document.fonts.add(face);
			undo.push(() => document.fonts.delete(face));
			const sheet = el('div', 'nc-fp-font');
			sheet.style.fontFamily = `"${family}"`;
			sheet.append(el('p', 'nc-fp-glyphs', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ abcdefghijklmnopqrstuvwxyz 0123456789 &@#%?!'));
			for (const size of FONT_SIZES) {
				const line = el('p', '', 'Stay humble and keep the nostr weird.');
				line.style.fontSize = `${size}px`;
				sheet.append(line);
			}
			host.replaceChildren(sheet);
			return;
		}
		const { parseStl, showModel } = await import('./stl.js');
		const triangles = parseStl(bytes);
		if (triangles == null) throw new Error('This is not a valid STL model.');
		if (abort.signal.aborted) return;
		const canvas = el('canvas', 'nc-fp-model');
		canvas.setAttribute('role', 'img');
		canvas.setAttribute('aria-label', '3D model. Drag to turn it, scroll to zoom.');
		host.replaceChildren(canvas, el('p', 'nc-fp-hint', `${(triangles.length / 9).toLocaleString('en')} triangles · drag to turn, scroll to zoom`));
		undo.push(showModel(canvas, triangles));
	};

	draw().catch(e => {
		if (abort.signal.aborted) return;
		note.textContent = e instanceof Error && e.name == 'Error' ? e.message : 'The file could not be loaded.';
		host.replaceChildren(note);
	});
	return () => { for (const step of undo.splice(0)) step(); };
};

export { docKindOf, mountPreview };
export type { DocKind };
