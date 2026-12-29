import type { ComponentChildren } from 'preact';
import { countryName } from '../../lib/country.js';
import { AUDIT_INCIDENTS, auditWord, clip, flagWord, shorten, text, toUtc, unixToLocal } from '../../lib/dash-format.js';
import type { Row } from '../../lib/dash-format.js';
import type { DashColumn } from '../../../lib/frontend/dashboard.js';
import { sizeText } from '../../../lib/frontend/size.js';

type CellProps = {
	column: DashColumn;
	row: Row;
	// Banned table: whether each ban's file is still on storage, by ban id.
	objects: Record<string, boolean> | null;
	onDeleteObject?: (row: Row) => void;
	// Opens the file the row is about in the viewer. Without it the cell only tells its name.
	onOpenFile?: (row: Row) => void;
};

const BAN_TYPES: Record<string, string> = { mediafiles: 'Media file', registered: 'User', pubkeys: 'Pubkey', ips: 'IP address', events: 'Event' };
const CATEGORY_TONE: Record<string, string> = { CSAM: 'danger', ILLEGAL: 'danger', VIOLENCE: 'warning' };
const DELIVERY_TONE: Record<string, string> = { sent: 'ok', pending: 'warning', failed: 'danger' };
const SEVERITY_TONE: Record<string, string> = { FATAL: 'danger', ERROR: 'danger', WARN: 'warning' };

const none = (title: string = ''): ComponentChildren => <span class="nc-dt-none" title={title}>—</span>;
const tag = (word: string, tone: string = '', title: string = ''): ComponentChildren => <span class="nc-tag" data-tone={tone} title={title}>{word}</span>;

/**
 * The name of a stored file as a button that opens it in the viewer, never the raw file.
 */
const fileButton = (value: string, row: Row, onOpenFile?: (row: Row) => void): ComponentChildren => {
	if (!onOpenFile) return <span class="nc-dt-key" title={value}>{shorten(value)}</span>;
	return <button type="button" class="nc-linkbutton nc-dt-key" title={value} onClick={() => onOpenFile(row)}>{shorten(value)}</button>;
};

/**
 * One cell of a dashboard table. A state is written as a word; a long key is
 * shortened with the whole value in its title.
 */
const Cell = ({ column, row, objects, onDeleteObject, onOpenFile }: CellProps) => {
	const raw = row[column.field];
	// Stored as the rest of the tag, ["spam"]: only the word matters.
	if (column.field == 'report_type_extra') return <span>{text(raw).replace(/[[\]"]/g, '').replace(/,/g, ', ')}</span>;
	const value = text(raw);

	switch (column.kind) {
		case 'flag': {
			const word = flagWord(raw);
			return <span class="nc-dt-flag" data-on={word == 'yes' ? '' : undefined}>{word}</span>;
		}
		case 'count':
			return <span class="nc-dt-num">{Number(raw || 0).toLocaleString('en')}</span>;
		case 'sats':
			return <span class="nc-dt-num">{Number(raw || 0).toLocaleString('en')} <span class="nc-dt-unit">sats</span></span>;
		case 'bytes': {
			const size = row.filebytes ?? raw;
			return text(size) == '' ? null : <span class="nc-dt-num" title={`${Number(size).toLocaleString('en')} bytes`}>{sizeText(Number(size))}</span>;
		}
		case 'country':
			return <>{text(value) == '' ? '—' : countryName(text(value))}</>;
		case 'pubkey':
			if (value == '') return null;
			return <a class="nc-dt-key" href={`https://njump.me/${encodeURIComponent(value)}`} target="_blank" rel="noopener noreferrer" title={value}>{shorten(value)}</a>;
		case 'profile':
			if (value == '' || !row.hex) return <span>{value}</span>;
			return <a href={`/u/${encodeURIComponent(text(row.hex))}`} target="_blank" rel="noopener" title="Public profile">{value}</a>;
		case 'blob':
			if (value == '') return null;
			return fileButton(value, row, row.blob_id ? onOpenFile : undefined);
		case 'bannedkey':
			return value == '' ? none('The record is gone') : fileButton(value, row, row.origintable == 'mediafiles' ? onOpenFile : undefined);
		case 'file':
			if (value == '' || !value.includes('.') || !row.pubkey || !onOpenFile) return <span class="nc-dt-key" title={value}>{shorten(value, 10, 10)}</span>;
			return <a class="nc-dt-key" href={`/api/v2/media/${encodeURIComponent(text(row.pubkey))}/${encodeURIComponent(value)}`} data-file={text(row.id)} title={value} onClick={e => { if (e.ctrlKey || e.metaKey || e.shiftKey) return; e.preventDefault(); onOpenFile(row); }}>{shorten(value, 10, 10)}</a>;
		case 'mono':
			return <span class="nc-dt-key" title={value.length > 17 ? value : ''}>{shorten(value)}</span>;
		case 'long':
			return value == '' ? null : <span title={value.length > 60 ? value : ''}>{clip(value, 300)}</span>;
		case 'time':
			return <span class="nc-dt-date">{unixToLocal(raw)}</span>;
		case 'utc':
			return value == '' ? none() : <span class="nc-dt-date" title={value}>{toUtc(raw)}</span>;
		case 'logdate':
			return <span class="nc-dt-date">{toUtc(raw, true)}</span>;
		case 'severity':
			return tag(value.toLowerCase(), SEVERITY_TONE[value] || '');
		case 'accepted':
			return Number(raw) == 1 ? tag('accepted', 'ok', 'Uploads of this type are accepted') : tag('disabled', '', 'Uploads of this type are rejected');
		case 'reportstate': {
			const when = text(row.state_date) != '' ? <> <span class="nc-dt-quiet">{text(row.state_date)}</span></> : null;
			if (value == 'todo') return tag('to handle', 'warning', 'The file is here and nobody has decided about it');
			if (value == 'banned') return <>{tag('file banned', 'ok', 'Handled: the file is banned')}{when}</>;
			if (value == 'nsfw') return tag('marked NSFW', 'ok', 'Handled: it was reported as nudity and the file is NSFW');
			if (value == 'dismissed') return <>{tag('dismissed', '', 'Handled: looked at, nothing was done to the file')}{when}</>;
			return tag('file not here', '', 'Nothing to handle: this server does not have the file');
		}
		case 'blobactive':
			if (raw == null) return tag('not hosted', '', 'This server does not have the file');
			if (Number(row.blob_banned) == 1) return tag('banned', 'danger');
			return <span class="nc-dt-flag" data-on={Number(raw) == 1 ? '' : undefined}>{Number(raw) == 1 ? 'active' : 'hidden'}</span>;
		case 'category':
			return value == '' ? none('Banned before categories existed; the comment has the original text') : tag(value, CATEGORY_TONE[value] || '');
		case 'banorigin':
			return value == 'cascade' ? tag('cascade', '', 'Banned because it uploaded a file banned as CSAM or SERVICE_ABUSE') : <span class="nc-dt-quiet">manual</span>;
		case 'bantype':
			return <span>{BAN_TYPES[value] || value}</span>;
		case 'reported':
			if (value == '') return <span class="nc-dt-quiet" title="Not reported to any authority yet">not reported</span>;
			return <span class="nc-dt-date" title={text(row.reportref) || 'No reference stored'}>{value}</span>;
		case 'object': {
			const present = objects ? objects[text(row.id)] : undefined;
			if (objects == null) return <span class="nc-dt-quiet">…</span>;
			if (present == undefined) return none('Not a media file: there is no stored object');
			if (!present) return <span class="nc-dt-quiet">deleted</span>;
			return <span class="nc-dt-object">stored{onDeleteObject && <> <button type="button" class="nc-linkbutton" onClick={() => onDeleteObject(row)}>Delete file</button></>}</span>;
		}
		case 'auditevent':
			return tag(value, AUDIT_INCIDENTS.includes(value) ? 'danger' : '');
		case 'actor':
			if (value == '' || value == 'system') return <span class="nc-dt-quiet">system</span>;
			return <span class="nc-dt-key" title={value}>{shorten(value, 8, 4)}</span>;
		case 'source':
			return <span class={value == 'admin' || value == 'user' ? '' : 'nc-dt-quiet'}>{value || 'system'}</span>;
		case 'change': {
			const before = auditWord(row.eventtype, raw);
			const after = auditWord(row.eventtype, row.new_value);
			if (before == '' && after == '') return none();
			return (
				<span class="nc-dt-change" title={`Stored: ${value} → ${text(row.new_value)}`}>
					<span class="nc-dt-quiet">{clip(before, 22) || 'empty'}</span>
					<span aria-hidden="true"> → </span><span class="nc-sr">changes to</span>
					<strong>{clip(after, 22) || 'empty'}</strong>
				</span>
			);
		}
		case 'record': {
			const hash = text(row.filehash);
			if (hash == '') return <span class="nc-dt-quiet">{value}</span>;
			return <span class="nc-dt-key" title={`${hash} (id ${value})`}>{shorten(hash, 8, 4)}</span>;
		}
		case 'notified':
			if (Number(raw) == 1) return <span title="A notice was created for this event">yes</span>;
			if (!AUDIT_INCIDENTS.includes(text(row.eventtype))) return none('This kind of event is recorded but never notified');
			return <span class="nc-dt-warn" title="Should have been notified and was not: delivery is off or it was a duplicate">not sent</span>;
		case 'delivery':
			return value == '' ? none('Audit only: this event never had to be notified') : tag(value, DELIVERY_TONE[value] || '');
		case 'error':
			return value == '' ? none() : <span class="nc-dt-bad" title={value}>{clip(value)}</span>;
		default:
			return <span>{value}</span>;
	}
};

export { Cell };
