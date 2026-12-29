import { h } from 'preact';
import type { ComponentChildren, FunctionComponent } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { decode } from 'blurhash';
import { sizeText } from '../../../lib/frontend/size.js';
import { hasReports, fileUrl, isRetryable, kindOf, noPicture, videoUrl } from '../../lib/mod-queue.js';
import type { ModRow } from '../../lib/mod-queue.js';
import { usePreparing } from './preparing.js';
import type { Videos } from './videos.js';

// A video above this is not streamed in the grid: it opens in the viewer.
const BIG_BYTES = 120 * 1024 * 1024;

type TileAct = 'pick' | 'checked' | 'nsfw' | 'active' | 'ban' | 'delete' | 'open' | 'retry' | 'dismiss' | 'undo';

type TileProps = {
	row: ModRow;
	picked: boolean;
	busy: boolean;
	// Set when the file was processed here: what was done to it, in words.
	spent: string | null;
	videos: Videos;
	on: (id: number, act: TileAct, event: MouseEvent) => void;
};

/** The state of a file in one word, for the frame of its tile. */
const stateOf = (row: ModRow): string => row.banned == 1 ? 'banned' : row.nsfw == 1 ? 'nsfw' : row.checked == 1 ? 'checked' : 'pending';

/**
 * What hovering a tile says: name, type, who, when and how the notification went.
 * @param row - The file.
 */
const tooltip = (row: ModRow): string => {
	const lines = [row.filename, `${row.mimetype} · ${sizeText(row.filesize)}`, `${row.username != '' ? `${row.username} · ` : ''}${row.pubkey}`, row.date];
	if (row.notification) {
		lines.push(`notification: ${row.notification.status}${row.notification.attempts ? ` after ${row.notification.attempts} attempt(s)` : ''}`);
		if (row.notification.lasterror) lines.push(`last error: ${row.notification.lasterror}`);
	}
	return lines.filter(line => line != '').join('\n');
};

const Fallback = ({ row, note, children }: { row: ModRow; note?: string; children?: ComponentChildren }) => (
	<div class="nc-mod-fallback">
		<strong>{row.mimetype || 'unknown'}</strong>
		<span>{[row.dimensions, sizeText(row.filesize), note].filter(Boolean).join(' · ')}</span>
		{children}
	</div>
);

const Media = ({ row, videos, spent, on }: { row: ModRow; videos: Videos; spent: boolean; on: TileProps['on'] }) => {
	const kind = kindOf(row.mimetype, row.filename);
	const canvas = useRef<HTMLCanvasElement>(null);
	const video = useRef<HTMLVideoElement>(null);
	const [loaded, setLoaded] = useState(false);
	const [broken, setBroken] = useState(false);
	const [waiting, setWaiting] = useState(false);
	const [blind, setBlind] = useState(false);
	const preparing = usePreparing(waiting && !loaded && !broken);

	useEffect(() => {
		if (!canvas.current || row.blurhash == '') return;
		try {
			const context = canvas.current.getContext('2d');
			if (!context) return;
			const data = context.createImageData(32, 32);
			data.data.set(decode(row.blurhash, 32, 32));
			context.putImageData(data, 0, 0);
		} catch { /* a bad hash: the tile stays the surface colour */ }
	}, []);

	useEffect(() => {
		const element = video.current;
		if (!element) return;
		videos.watch(element);
		return () => videos.unwatch(element);
	}, [spent, broken, blind]);

	if (kind == 'image') {
		if (broken) return <Fallback row={row} note="the file could not be loaded" />;
		return (
			<>
				{row.blurhash != '' && !loaded && <canvas class="nc-mod-media" ref={canvas} width={32} height={32} aria-hidden="true"></canvas>}
				<img class="nc-mod-media" data-loaded={loaded ? '' : undefined} src={fileUrl(row)} alt="" loading="lazy" decoding="async" onLoad={() => setLoaded(true)} onError={() => setBroken(true)} />
			</>
		);
	}
	if (kind == 'video') {
		// A processed tile lets go of its video: nothing is watched under the panel.
		if (spent) return <Fallback row={row} />;
		if (broken) return <Fallback row={row} note="not a playable video" />;
		if (blind) return <Fallback row={row} note={noPicture(row)}><audio controls preload="none" src={fileUrl(row)}></audio></Fallback>;
		if (row.filesize > BIG_BYTES) return <Fallback row={row} note="too big for the grid"><button type="button" class="nc-button nc-button-small" onClick={e => on(row.id, 'open', e)}>Play in the viewer</button></Fallback>;
		return (
			<>
				<video class="nc-mod-media" data-loaded={loaded ? '' : undefined} ref={video} muted loop playsInline preload="metadata" data-src={videoUrl(row)} data-poster={`${fileUrl(row)}?w=400`} data-filesize={String(row.filesize)}
					onLoadStart={() => setWaiting(true)} onEmptied={() => setWaiting(false)}
					onLoadedData={() => setLoaded(true)}
					onLoadedMetadata={e => { e.currentTarget.playbackRate = videos.speed(); if (e.currentTarget.videoWidth == 0) setBlind(true); }}
					onError={e => { const code = e.currentTarget.error?.code; if ((code == 3 || code == 4) && e.currentTarget.getAttribute('src')) setBroken(true); }}></video>
				{preparing && <span class="nc-mod-preparing">Preparing the video…</span>}
			</>
		);
	}
	if (kind == 'audio') return <Fallback row={row}>{!spent && <audio controls preload="none" src={fileUrl(row)}></audio>}</Fallback>;
	return <Fallback row={row} />;
};

const TileView = ({ row, picked, busy, spent, videos, on }: TileProps) => {
	const act = (what: TileAct) => (event: MouseEvent): void => on(row.id, what, event);
	// The card selects; its buttons act. A click on a control is not a selection.
	const pick = (event: MouseEvent): void => {
		if (spent != null || (event.target as HTMLElement).closest('button, input, audio, a')) return;
		on(row.id, 'pick', event);
	};
	// Kept covered until asked for, one by one: a false positive has to be seen to be undone.
	const [uncovered, setUncovered] = useState(false);
	const covered = row.banned == 1 && row.bancategory == 'CSAM' && !uncovered;
	const big = kindOf(row.mimetype, row.filename) == 'video' && row.filesize > BIG_BYTES;
	return (
		<li class="nc-mod-tile" data-id={row.id} data-state={stateOf(row)} data-cover={covered ? '' : undefined} data-picked={picked ? '' : undefined} data-spent={spent != null ? '' : undefined} aria-busy={busy} title={tooltip(row)} onClick={pick}>
			<Media row={row} videos={videos} spent={spent != null} on={on} />
			{spent == null && <input type="checkbox" class="nc-mod-check" checked={picked} aria-label={`Select file ${row.id}`} onClick={act('pick')} />}
			{covered && spent == null && <button type="button" class="nc-mod-uncover" onClick={() => setUncovered(true)}>Show</button>}
			<p class="nc-mod-marks">
				{row.reports && hasReports(row) && <span data-tone="danger" title={row.reports.texts.join('\n') || 'Without a comment'}>{row.reports.count == 1 ? 'reported' : `${row.reports.count} reports`} · {row.reports.types.join(', ')}</span>}
				{row.banned == 1 && <span data-tone="danger">banned{row.bancategory != '' ? ` · ${row.bancategory}` : ''}</span>}
				{row.nsfw == 1 && <span data-tone="warning" title="Reviewed, kept out of every public listing. Still reachable by direct URL.">NSFW</span>}
				{row.nsfw != 1 && row.checked == 1 && <span data-tone="ok">checked</span>}
				{row.active != 1 && <span title="Inactive: the server answers not found for this file">off</span>}
				{row.visibility != 1 && <span title="Hidden by the uploader">hidden</span>}
				{big && <span title="Too big to stream in the grid, open it in the viewer">big</span>}
				{row.notification?.status == 'sent' && <span title="Notification sent">notified</span>}
				{row.notification?.status == 'pending' && <span title="Notification queued, not sent yet">notice queued</span>}
				{row.notification?.status == 'failed' && <span data-tone="danger" title="The notification failed: nobody was warned. Retry it from the card.">notice failed</span>}
			</p>
			{spent != null ? (
				<div class="nc-mod-spent">
					<strong>{spent}</strong>
					<span>{row.filename}</span>
					<button type="button" class="nc-button nc-button-small" disabled={busy} title="Put this file back the way it was" onClick={act('undo')}>Undo</button>
				</div>
			) : (
				<div class="nc-mod-acts">
					<button type="button" disabled={busy} aria-pressed={row.checked == 1} title={row.checked == 1 ? 'Unmark as checked' : 'Mark as checked'} onClick={act('checked')}>Checked</button>
					<button type="button" disabled={busy} aria-pressed={row.nsfw == 1} title={row.nsfw == 1 ? 'Undo NSFW: put the file back on the public listings' : 'Mark NSFW: checked and hidden from the public listings. Still reachable by direct URL.'} onClick={act('nsfw')}>NSFW</button>
					<button type="button" disabled={busy} aria-pressed={row.active == 1} title={row.active == 1 ? 'Deactivate the file' : 'Activate the file'} onClick={act('active')}>Active</button>
					<button type="button" disabled={busy || row.banned == 1} data-tone="danger" title="Ban the file" onClick={act('ban')}>Ban</button>
					<button type="button" disabled={busy} data-tone="danger" title="Delete the file and its record for good. Cannot be undone." onClick={act('delete')}>Delete</button>
					{row.reports && hasReports(row) && <button type="button" disabled={busy} title="Looked at, and the file stays: its reports are handled" onClick={act('dismiss')}>Dismiss report{row.reports.count == 1 ? '' : 's'}</button>}
					{isRetryable(row) && <button type="button" disabled={busy} title={row.notification?.lasterror ? `Queue the notification again (${row.notification.attempts} attempt(s), last error: ${row.notification.lasterror})` : 'Queue the notification again'} onClick={act('retry')}>Retry notice</button>}
					<button type="button" data-open title="Open the file in the viewer: moderate and step through with the keyboard" onClick={act('open')}>Open</button>
				</div>
			)}
		</li>
	);
};

// A grid holds hundreds of tiles: one redraws only when its own file, selection or state changed.
const Tile: FunctionComponent<TileProps> = function (this: { shouldComponentUpdate?: (next: TileProps) => boolean; props: TileProps }, props: TileProps) {
	this.shouldComponentUpdate = next => next.row != this.props.row || next.picked != this.props.picked || next.busy != this.props.busy || next.spent != this.props.spent;
	return h(TileView, props);
};

export { Tile, BIG_BYTES };
export type { TileAct };
