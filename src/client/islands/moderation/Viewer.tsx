import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { useDialog } from '../../lib/admin-hooks.js';
import { sizeText } from '../../../lib/frontend/size.js';
import { docKindOf, mountPreview } from '../../lib/file-preview.js';
import type { DocKind } from '../../lib/file-preview.js';
import { fileUrl, kindOf, noPicture, stateWords, videoUrl } from '../../lib/mod-queue.js';
import type { ModField, ModRow } from '../../lib/mod-queue.js';
import { usePreparing } from './preparing.js';

type ViewerProps = {
	row: ModRow;
	// "3 / 60+": where the file is in what the grid has loaded.
	position: string;
	first: boolean;
	last: boolean;
	// One file and nothing to step through.
	single?: boolean;
	// Kept out of sight until asked for. A file banned as CSAM always is.
	cover?: boolean;
	busy: boolean;
	// What the last action answered, read inside the dialog.
	notice: { ok: boolean; message: string } | null;
	// A question is open on top: the keys belong to it.
	paused: boolean;
	onStep: (delta: number) => void;
	onToggle: (field: ModField) => void;
	// Without it the page has its own way to ban the file.
	onBan?: () => void;
	onRecategorize: () => void;
	onClose: () => void;
	// What the page that opens it adds under the state of the file.
	children?: ComponentChildren;
};

// Text, PDF, fonts and 3D models: drawn by the module the public viewer uses too.
const DocPreview = ({ url, kind }: { url: string; kind: DocKind }) => {
	const host = useRef<HTMLDivElement>(null);
	useEffect(() => host.current ? mountPreview(host.current, url, kind) : undefined, [url, kind]);
	return <div class="nc-fp" ref={host}></div>;
};

const Preview = ({ row, cover }: { row: ModRow; cover: boolean }) => {
	const kind = kindOf(row.mimetype, row.filename);
	const media = useRef<HTMLVideoElement & HTMLAudioElement>(null);
	const url = fileUrl(row);
	const [broken, setBroken] = useState(false);
	const [covered, setCovered] = useState(cover);
	const [playable, setPlayable] = useState(false);
	const [blind, setBlind] = useState(false);
	const preparing = usePreparing(kind == 'video' && !covered && !playable && !broken);

	// Stepping to the next file has to abort the transfer of this one.
	useEffect(() => {
		const element = media.current;
		return () => {
			if (!element) return;
			try { element.pause(); element.removeAttribute('src'); element.load(); } catch { /* nothing buffered */ }
		};
	}, [covered, blind]);

	if (covered && !broken) return (
		<div class="nc-mod-covered">
			{kind == 'image' && <img src={url} alt="" onError={() => setBroken(true)} />}
			<button type="button" class="nc-button" onClick={() => setCovered(false)}>Show the file</button>
		</div>
	);
	if (broken) return <div class="nc-mod-fallback"><strong>{row.mimetype || 'unknown'}</strong><span>The file could not be loaded.</span></div>;
	if (kind == 'image') return <img src={url} alt="" onError={() => setBroken(true)} />;
	if (kind == 'video' && blind) return <div class="nc-mod-fallback"><strong>{row.mimetype}</strong><span>{noPicture(row)}</span><audio ref={media} src={url} controls autoplay></audio></div>;
	if (kind == 'video') return <><video ref={media} src={videoUrl(row)} controls autoplay loop playsInline onLoadedMetadata={e => { if (e.currentTarget.videoWidth == 0) setBlind(true); }} onLoadedData={() => setPlayable(true)} onError={() => setBroken(true)}></video>{preparing && <span class="nc-mod-preparing">Preparing the video…</span>}</>;
	if (kind == 'audio') return <audio ref={media} src={url} controls></audio>;
	const doc = docKindOf(row.mimetype, row.filename.split('.').pop()?.toLowerCase() || '');
	if (doc) return <DocPreview url={url} kind={doc} />;
	return (
		<div class="nc-mod-fallback">
			<strong>{row.mimetype || 'unknown'}</strong>
			<span>{sizeText(row.filesize)} · no preview for this type</span>
		</div>
	);
};

/**
 * One file at a time, with the keyboard: arrows step through the queue, Space
 * marks checked, N NSFW, V visibility, A active, B bans. A native <dialog>.
 */
const Viewer = ({ row, position, first, last, single = false, cover = false, busy, notice, paused, onStep, onToggle, onBan, onRecategorize, onClose, children }: ViewerProps) => {
	const dialog = useDialog();
	const live = useRef({ paused, busy, onStep, onToggle, onBan });
	live.current = { paused, busy, onStep, onToggle, onBan };

	useEffect(() => {
		const onKey = (event: KeyboardEvent): void => {
			const now = live.current;
			const target = event.target as HTMLElement | null;
			if (now.paused || event.ctrlKey || event.metaKey || event.altKey) return;
			const tick = target instanceof HTMLInputElement && target.type == 'checkbox';
			if (target && !tick && (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.isContentEditable)) return;
			if (tick && event.code == 'Space') return;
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
				if (!now.busy) now.onBan?.();
			}
		};
		document.addEventListener('keydown', onKey);
		return () => document.removeEventListener('keydown', onKey);
	}, []);

	const toggle = (field: ModField, label: string, key: string, title: string) => (
		<button type="button" class="nc-button nc-button-small" aria-pressed={row[field] == 1} disabled={busy} title={title} onClick={() => onToggle(field)}><span class="nc-mod-box" aria-hidden="true"></span>{label}<kbd>{key}</kbd></button>
	);

	// A click on the page behind closes it. Pressing inside and letting go outside, to select a text, doesn't.
	const pressed = useRef(false);
	const isOutside = (e: MouseEvent): boolean => {
		if (e.target != dialog.current || !dialog.current) return false;
		const box = dialog.current.getBoundingClientRect();
		return e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom;
	};

	return (
		<dialog class="nc-dialog nc-mod-viewer" ref={dialog} aria-labelledby="mod-viewer-title" onCancel={e => { e.preventDefault(); if (!paused) onClose(); }} onPointerDown={e => { pressed.current = isOutside(e); }} onClick={e => { if (pressed.current && isOutside(e) && !paused) onClose(); }}>
			<div class="nc-mod-stage"><Preview key={row.id} row={row} cover={cover || (row.banned == 1 && row.bancategory == 'CSAM')} /></div>
			<div class="nc-mod-side">
				<div class="nc-mod-nav">
					<h2 id="mod-viewer-title">File {row.id}</h2>
					<span>{single ? '' : position}</span>
					{!single && <button type="button" class="nc-button nc-button-small" disabled={first} onClick={() => onStep(-1)}>Previous<kbd>↑</kbd></button>}
					{!single && <button type="button" class="nc-button nc-button-small" data-autofocus={last ? undefined : ''} disabled={last} onClick={() => onStep(1)}>Next<kbd>↓</kbd></button>}
					<button type="button" class="nc-button nc-button-small" data-autofocus={single || last ? '' : undefined} onClick={onClose}>Close<kbd>Esc</kbd></button>
				</div>
				{row.reports && <div class="nc-mod-reported">
					<p><strong>Reported{row.reports.count == 1 ? '' : ` ${row.reports.count} times`} as {row.reports.types.join(', ')}</strong> <span>since {new Date(row.reports.since * 1000).toISOString().slice(0, 10)}</span></p>
					{row.reports.texts.length > 0 ? row.reports.texts.map(text => <blockquote key={text}>{text}</blockquote>) : <span>Without a comment.</span>}
				</div>}
				<p class="nc-mod-says">{stateWords(row)}{row.banned == 1 && row.bancategory != '' ? ` Category: ${row.bancategory}.` : ''}</p>
				{row.opinion != '' && <p class="nc-mod-says">The AI model says {row.opinion}</p>}
				<div class="nc-mod-switches">
					{toggle('checked', 'Checked', 'Space', 'Reviewed: the file can be listed')}
					{toggle('nsfw', 'NSFW', 'N', 'Checked and kept out of the public listings. Still reachable by direct URL.')}
					{toggle('visibility', 'Visible', 'V', 'Whether the uploader shows it on listings')}
					{toggle('active', 'Active', 'A', 'An inactive file answers not found')}
					{row.banned == 1
						? <button type="button" class="nc-button nc-button-small" disabled={busy} onClick={onRecategorize}>Change category</button>
						: onBan && <button type="button" class="nc-button nc-button-small nc-button-danger" disabled={busy} title="Asks for the category and a reason" onClick={onBan}>Ban<kbd>B</kbd></button>}
				</div>
				<p class="nc-dash-hint" role="status" data-state={notice ? (notice.ok ? 'ok' : 'bad') : ''}>{notice ? notice.message : ''}</p>
				{children}
				<dl class="nc-mod-facts">
					<dt>Uploader</dt><dd>{row.username != '' && <span>{row.username}</span>}<code>{row.pubkey}</code><span class="nc-mod-links"><a href={`/u/${row.pubkey}`} target="_blank" rel="noopener">Profile and notes</a><a href={`/dashboard/moderation?pubkey=${row.pubkey}`} target="_blank" rel="noopener">All their files</a></span></dd>
					<dt>Hash</dt><dd><code>{row.original_hash || '—'}</code></dd>
					<dt>File</dt><dd><a href={fileUrl(row)} target="_blank" rel="noopener noreferrer">{row.filename}</a></dd>
					<dt>Type</dt><dd>{row.mimetype || '—'}</dd>
					<dt>Size</dt><dd>{sizeText(row.filesize)}{row.dimensions != '' ? ` · ${row.dimensions}` : ''}</dd>
					<dt>Uploaded</dt><dd>{row.date || '—'}</dd>
					{row.notification && <><dt>Notification</dt><dd>{row.notification.status}{row.notification.lasterror ? ` · ${row.notification.lasterror}` : ''}</dd></>}
				</dl>
			</div>
		</dialog>
	);
};

export { Viewer };
