import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { bytes } from '../../lib/dash-format.js';
import { fileUrl, kindOf } from '../../lib/mod-queue.js';
import type { ModField, ModRow } from '../../lib/mod-queue.js';

type ViewerProps = {
	row: ModRow;
	// "3 / 60+": where the file is in what the grid has loaded.
	position: string;
	first: boolean;
	last: boolean;
	busy: boolean;
	// What the last action answered, read inside the dialog.
	notice: { ok: boolean; message: string } | null;
	// A question is open on top: the keys belong to it.
	paused: boolean;
	onStep: (delta: number) => void;
	onToggle: (field: ModField) => void;
	onBan: () => void;
	onRecategorize: () => void;
	onClose: () => void;
	// What the page that opens it adds under the state of the file.
	children?: ComponentChildren;
};

// Shown as text, never as a page: a file of the queue can hold anything.
const TEXT_LIMIT = 200000;
const isText = (mimetype: string): boolean => mimetype.startsWith('text/') || /json|xml|yaml|yml|javascript/.test(mimetype);

const TextPreview = ({ url }: { url: string }) => {
	const [body, setBody] = useState<string | null>(null);
	useEffect(() => {
		let alive = true;
		fetch(url, { credentials: 'include' })
			.then(response => response.ok ? response.text() : Promise.reject(new Error(String(response.status))))
			.then(content => { if (alive) setBody(content.length > TEXT_LIMIT ? `${content.slice(0, TEXT_LIMIT)}\n…` : content); })
			.catch(() => { if (alive) setBody('The file could not be read.'); });
		return () => { alive = false; };
	}, [url]);
	return <pre class="nc-mod-text">{body == null ? 'Reading…' : body}</pre>;
};

const Preview = ({ row }: { row: ModRow }) => {
	const kind = kindOf(row.mimetype);
	const media = useRef<HTMLVideoElement & HTMLAudioElement>(null);
	const url = fileUrl(row);
	const [broken, setBroken] = useState(false);

	// Stepping to the next file has to abort the transfer of this one.
	useEffect(() => {
		const element = media.current;
		return () => {
			if (!element) return;
			try { element.pause(); element.removeAttribute('src'); element.load(); } catch { /* nothing buffered */ }
		};
	}, []);

	if (broken) return <div class="nc-mod-fallback"><strong>{row.mimetype || 'unknown'}</strong><span>The file could not be loaded.</span></div>;
	if (kind == 'image') return <img src={url} alt="" onError={() => setBroken(true)} />;
	if (kind == 'video') return <video ref={media} src={url} controls autoplay loop playsInline onError={() => setBroken(true)}></video>;
	if (kind == 'audio') return <audio ref={media} src={url} controls></audio>;
	if (isText(row.mimetype)) return <TextPreview url={url} />;
	return (
		<div class="nc-mod-fallback">
			<strong>{row.mimetype || 'unknown'}</strong>
			<span>{bytes(row.filesize)} · no preview for this type</span>
		</div>
	);
};

/**
 * One file at a time, with the keyboard: arrows step through the queue, Space
 * marks checked, N NSFW, V visibility, A active, B bans. A native <dialog>.
 */
const Viewer = ({ row, position, first, last, busy, notice, paused, onStep, onToggle, onBan, onRecategorize, onClose, children }: ViewerProps) => {
	const dialog = useRef<HTMLDialogElement>(null);
	const live = useRef({ paused, busy, onStep, onToggle, onBan });
	live.current = { paused, busy, onStep, onToggle, onBan };

	useEffect(() => {
		if (dialog.current && !dialog.current.open) dialog.current.showModal();
		const onKey = (event: KeyboardEvent): void => {
			const now = live.current;
			const target = event.target as HTMLElement | null;
			if (now.paused || event.ctrlKey || event.metaKey || event.altKey) return;
			if (target && (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.isContentEditable)) return;
			const key = event.key.toLowerCase();
			const field: ModField | null = event.code == 'Space' ? 'checked' : key == 'v' ? 'visibility' : key == 'n' ? 'nsfw' : key == 'a' ? 'active' : null;
			if (event.key == 'ArrowUp' || event.key == 'ArrowDown') {
				event.preventDefault();
				now.onStep(event.key == 'ArrowUp' ? -1 : 1);
			} else if (field != null) {
				event.preventDefault();
				if (!now.busy) now.onToggle(field);
			} else if (key == 'b') {
				event.preventDefault();
				if (!now.busy) now.onBan();
			}
		};
		document.addEventListener('keydown', onKey);
		return () => document.removeEventListener('keydown', onKey);
	}, []);

	const toggle = (field: ModField, label: string, key: string, title: string) => (
		<button type="button" class="nc-button nc-button-small" aria-pressed={row[field] == 1} disabled={busy} title={title} onClick={() => onToggle(field)}>{label}<kbd>{key}</kbd></button>
	);

	return (
		<dialog class="nc-dialog nc-mod-viewer" ref={dialog} aria-labelledby="mod-viewer-title" onCancel={e => { e.preventDefault(); if (!paused) onClose(); }}>
			<div class="nc-mod-stage"><Preview key={row.id} row={row} /></div>
			<div class="nc-mod-side">
				<div class="nc-mod-nav">
					<h2 id="mod-viewer-title">File {row.id}</h2>
					<span>{position}</span>
					<button type="button" class="nc-button nc-button-small" disabled={first} onClick={() => onStep(-1)}>Previous<kbd>↑</kbd></button>
					<button type="button" class="nc-button nc-button-small" disabled={last} onClick={() => onStep(1)}>Next<kbd>↓</kbd></button>
					<button type="button" class="nc-button nc-button-small" onClick={onClose}>Close<kbd>Esc</kbd></button>
				</div>
				<div class="nc-mod-switches">
					{toggle('checked', 'Checked', 'Space', 'Reviewed: the file can be listed')}
					{toggle('nsfw', 'NSFW', 'N', 'Checked and kept out of the public listings. Still reachable by direct URL.')}
					{toggle('visibility', 'Visible', 'V', 'Whether the uploader shows it on listings')}
					{toggle('active', 'Active', 'A', 'An inactive file answers not found')}
					{row.banned == 1
						? <button type="button" class="nc-button nc-button-small" disabled={busy} onClick={onRecategorize}>Change category</button>
						: <button type="button" class="nc-button nc-button-small nc-button-danger" disabled={busy} title="Asks for the category and a reason" onClick={onBan}>Ban<kbd>B</kbd></button>}
				</div>
				<p class="nc-dash-hint" role="status" data-state={notice ? (notice.ok ? 'ok' : 'bad') : ''}>{notice ? notice.message : row.banned == 1 ? `Banned${row.bancategory != '' ? ` · ${row.bancategory}` : ''}` : ''}</p>
				{children}
				<dl class="nc-mod-facts">
					<dt>Uploader</dt><dd>{row.username != '' && <span>{row.username}</span>}<code>{row.pubkey}</code></dd>
					<dt>Hash</dt><dd><code>{row.original_hash || '—'}</code></dd>
					<dt>File</dt><dd><a href={fileUrl(row)} target="_blank" rel="noopener noreferrer">{row.filename}</a></dd>
					<dt>Type</dt><dd>{row.mimetype || '—'}</dd>
					<dt>Size</dt><dd>{bytes(row.filesize)}{row.dimensions != '' ? ` · ${row.dimensions}` : ''}</dd>
					<dt>Uploaded</dt><dd>{row.date || '—'}</dd>
					{row.notification && <><dt>Notification</dt><dd>{row.notification.status}{row.notification.lasterror ? ` · ${row.notification.lasterror}` : ''}</dd></>}
				</dl>
			</div>
		</dialog>
	);
};

export { Viewer };
