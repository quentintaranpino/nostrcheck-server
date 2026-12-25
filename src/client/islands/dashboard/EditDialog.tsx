import { useEffect, useRef, useState } from 'preact/hooks';
import { useDialog } from '../../lib/admin-hooks.js';
import { getJson } from '../../lib/dash-api.js';
import { text } from '../../lib/dash-format.js';
import type { Row } from '../../lib/dash-format.js';
import type { DashColumn, DashTable } from '../../../lib/frontend/dashboard.js';
import { Cell } from './Cell.js';

type EditDialogProps = {
	table: DashTable;
	// The row being edited, or null to add one.
	row: Row | null;
	busy: boolean;
	error: string;
	// Only what changed: field -> new value. A switch goes as 1 or 0.
	onSave: (changes: Record<string, string | number>) => void;
	onCancel: () => void;
	// Under its row in the table, not in a dialog.
	inline?: boolean;
};

type Option = { value: string; label: string };

const isSwitch = (column: DashColumn): boolean => column.kind == 'flag' || column.kind == 'accepted';
const isLong = (column: DashColumn): boolean => column.field == 'comments' || column.field == 'content' || column.field == 'tags' || column.field == 'reason';

// Domains of the server, for the fields that have to be one of them.
const loadDomains = async (): Promise<string[]> => {
	const data = await getJson<{ availableDomains?: Record<string, unknown> }>('/api/v2/domains');
	return Object.keys(data.availableDomains || {});
};

// Every user that can be the origin of an invite.
const loadUsers = async (): Promise<Option[]> => {
	const users: Option[] = [];
	for (const domain of await loadDomains()) {
		try {
			const data = await getJson<Record<string, { id: unknown; username: unknown }[]>>(`/api/v2/domains/${encodeURIComponent(domain)}/users`);
			for (const user of data[domain] || []) users.push({ value: text(user.id), label: `${text(user.username)} (${domain})` });
		} catch {
			// A domain that doesn't answer leaves its users out of the list.
		}
	}
	return users;
};

/**
 * The form to add a row or to change one: first what can be changed, then the
 * rest of the row to read. Saving sends only what changed. A row is changed in
 * the table itself (`inline`), where the rest of it is already in sight.
 */
const EditDialog = ({ table, row, busy, error, onSave, onCancel, inline = false }: EditDialogProps) => {
	const dialog = useDialog();
	const form = useRef<HTMLFormElement>(null);
	const adding = row == null;
	const columns = table.columns.filter(column => column.editable);
	const facts = adding ? [] : table.columns.filter(column => !column.editable && column.kind != 'object');
	// What is added starts working: a switch left off by mistake made users that couldn't log in.
	const initial = (column: DashColumn): string => isSwitch(column) ? (Number(adding ? column.field == 'active' : row?.[column.field]) == 1 ? '1' : '0') : text(row?.[column.field]);
	const [values, setValues] = useState<Record<string, string>>(() => Object.fromEntries(columns.map(column => [column.field, initial(column)])));
	const [options, setOptions] = useState<Record<string, Option[]>>({});

	useEffect(() => {
		if (!inline) return;
		form.current?.scrollIntoView({ block: 'nearest' });
		form.current?.querySelector<HTMLElement>('[data-autofocus]')?.focus({ preventScroll: true });
	}, []);

	useEffect(() => {
		// Fields that are a choice among what the server has.
		if (table.id == 'registeredData') {
			loadDomains()
				.then(domains => {
					setOptions(current => ({ ...current, domain: domains.map(domain => ({ value: domain, label: domain })) }));
					if (adding && domains.length > 0) setValues(current => ({ ...current, domain: current.domain || domains[0] }));
				})
				.catch(() => undefined);
		}
		if (table.id == 'invitesData') {
			loadUsers()
				.then(users => {
					setOptions(current => ({ ...current, originid: users }));
					if (adding && users.length > 0) setValues(current => ({ ...current, originid: current.originid || users[0].value }));
				})
				.catch(() => undefined);
		}
	}, []);

	const set = (field: string, value: string): void => {
		setValues(current => ({ ...current, [field]: value }));
		// A user is one key in two spellings: typing either fills the other.
		if (table.id != 'registeredData' || (field != 'pubkey' && field != 'hex')) return;
		import('nostr-tools/nip19')
			.then(nip19 => {
				let other = '';
				try {
					if (field == 'pubkey' && value.length == 63) other = String(nip19.decode(value).data);
					if (field == 'hex' && /^[0-9a-f]{64}$/i.test(value)) other = nip19.npubEncode(value.toLowerCase());
				} catch {
					other = '';
				}
				setValues(current => ({ ...current, [field == 'pubkey' ? 'hex' : 'pubkey']: other }));
			})
			.catch(() => undefined);
	};

	const changes = (): Record<string, string | number> => {
		const out: Record<string, string | number> = {};
		for (const column of columns) {
			const value = values[column.field];
			if (isSwitch(column)) {
				if (adding || value != initial(column)) out[column.field] = Number(value);
			} else if (value != initial(column)) {
				out[column.field] = value;
			}
		}
		return out;
	};

	const pending = Object.keys(changes()).length;
	// Required means required to add, and not to be emptied afterwards.
	const missing = columns.filter(column => column.required && values[column.field].trim() == '').map(column => column.label.toLowerCase());
	const hint = missing.length > 0 ? `Still to fill in: ${missing.join(', ')}` : pending == 0 && !adding ? 'Nothing changed yet' : '';

	const submit = (e: Event): void => {
		e.preventDefault();
		if (!busy && pending > 0 && missing.length == 0) onSave(changes());
	};

	const fields = (
		<div class="nc-dash-form">
			{columns.map((column, index) => {
				const id = `dash-edit-${column.field}`;
				const focus = index == 0 ? '' : undefined;
				const value = values[column.field];
				if (isSwitch(column)) {
					return (
						<div class="nc-dash-form-row" key={column.field}>
							<label for={id}>{column.label}</label>
							<span class="nc-set-switch">
								<input type="checkbox" role="switch" class="nc-switch" id={id} checked={value == '1'} data-autofocus={focus} onChange={e => set(column.field, e.currentTarget.checked ? '1' : '0')} />
								<span class="nc-set-switch-text" aria-hidden="true" data-on="Yes" data-off="No"></span>
							</span>
						</div>
					);
				}
				const choices = options[column.field];
				return (
					<div class="nc-dash-form-row" key={column.field}>
						<label for={id}>{column.label}{adding && !column.required && <span class="nc-field-opt"> (optional)</span>}</label>
						{choices
							? (
								<select class="nc-input nc-select" id={id} value={value} data-autofocus={focus} onChange={e => set(column.field, e.currentTarget.value)}>
									{!choices.some(choice => choice.value == value) && <option value={value}>{value == '' ? 'Pick one' : value}</option>}
									{choices.map(choice => <option key={choice.value} value={choice.value}>{choice.label}</option>)}
								</select>
							)
							: isLong(column)
								? <textarea class="nc-input nc-set-textarea" id={id} rows={4} value={value} data-autofocus={focus} onInput={e => set(column.field, e.currentTarget.value)} />
								: <input class="nc-input" type="text" id={id} value={value} data-autofocus={focus} aria-required={column.required} spellcheck={false} onInput={e => set(column.field, e.currentTarget.value)} />}
					</div>
				);
			})}
		</div>
	);
	const said = <p class="nc-dash-hint" role="status" data-state={error != '' ? 'bad' : ''}>{error != '' ? error : hint}</p>;
	const cancel = <button type="button" class="nc-button nc-button-small" disabled={busy} onClick={onCancel}>Cancel</button>;
	const send = <button type="submit" class="nc-button nc-button-small nc-button-primary" disabled={busy || pending == 0 || missing.length > 0}>{busy ? 'Saving…' : adding ? `Add ${table.object}` : 'Save'}</button>;

	if (inline) {
		return (
			<form class="nc-dt-edit" ref={form} onSubmit={submit} autocomplete="off" aria-label={`Edit ${table.object} ${text(row?.id)}`} onKeyDown={e => { if (e.key == 'Escape' && !busy) { e.stopPropagation(); onCancel(); } }}>
				{fields}
				<div class="nc-dt-edit-end">{send}{cancel}{said}</div>
			</form>
		);
	}

	return (
		<dialog class="nc-dialog nc-dash-dialog" ref={dialog} aria-labelledby="dash-edit-title" onCancel={e => { e.preventDefault(); if (!busy) onCancel(); }}>
			<form onSubmit={submit} autocomplete="off">
				<div class="nc-dialog-head">
					<h2 id="dash-edit-title">{adding ? `Add ${table.object}` : `Edit ${table.object} ${text(row?.id)}`}</h2>
				</div>
				<div class="nc-dialog-body">
					{fields}
					{facts.length > 0 && row && (
						<dl class="nc-dash-facts">
							{facts.map(column => (
								<div class="nc-dash-form-row" key={column.field}>
									<dt>{column.label}</dt>
									<dd>{text(row[column.field]) == '' && column.kind != 'sats' ? <span class="nc-dt-none">—</span> : <Cell column={column} row={row} objects={null} />}</dd>
								</div>
							))}
						</dl>
					)}
					{said}
					<div class="nc-dash-dialog-actions">
						{cancel}
						{send}
					</div>
				</div>
			</form>
		</dialog>
	);
};

export { EditDialog };
