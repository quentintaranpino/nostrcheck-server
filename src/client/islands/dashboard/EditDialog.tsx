import { useEffect, useRef, useState } from 'preact/hooks';
import { getJson } from '../../lib/dash-api.js';
import { text } from '../../lib/dash-format.js';
import type { Row } from '../../lib/dash-format.js';
import type { DashColumn, DashTable } from '../../../lib/frontend/dashboard.js';

type EditDialogProps = {
	table: DashTable;
	// The row being edited, or null to add one.
	row: Row | null;
	busy: boolean;
	error: string;
	// Only what changed: field -> new value. A switch goes as 1 or 0.
	onSave: (changes: Record<string, string | number>) => void;
	onCancel: () => void;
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
 * The form to add a row or to change one. Every column is listed; the ones
 * the server doesn't let change are read only. Saving sends only what changed.
 */
const EditDialog = ({ table, row, busy, error, onSave, onCancel }: EditDialogProps) => {
	const dialog = useRef<HTMLDialogElement>(null);
	const adding = row == null;
	const columns = adding ? table.columns.filter(column => column.editable) : table.columns;
	const initial = (column: DashColumn): string => isSwitch(column) ? (Number(row?.[column.field]) == 1 ? '1' : '0') : text(row?.[column.field]);
	const [values, setValues] = useState<Record<string, string>>(() => Object.fromEntries(columns.map(column => [column.field, initial(column)])));
	const [options, setOptions] = useState<Record<string, Option[]>>({});

	useEffect(() => {
		if (dialog.current && !dialog.current.open) dialog.current.showModal();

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
			if (!column.editable) continue;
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

	const submit = (e: Event): void => {
		e.preventDefault();
		if (!busy && pending > 0) onSave(changes());
	};

	return (
		<dialog class="nc-dialog nc-dash-dialog" ref={dialog} aria-labelledby="dash-edit-title" onCancel={e => { e.preventDefault(); if (!busy) onCancel(); }}>
			<form onSubmit={submit} autocomplete="off">
				<div class="nc-dialog-head">
					<h2 id="dash-edit-title">{adding ? `Add ${table.object}` : `Edit ${table.object} ${text(row?.id)}`}</h2>
				</div>
				<div class="nc-dialog-body">
					<div class="nc-dash-form">
						{columns.map(column => {
							const id = `dash-edit-${column.field}`;
							const locked = !column.editable;
							const value = values[column.field];
							if (isSwitch(column)) {
								return (
									<div class="nc-dash-form-row" key={column.field}>
										<label for={id}>{column.label}</label>
										<span class="nc-set-switch">
											<input type="checkbox" role="switch" class="nc-switch" id={id} checked={value == '1'} disabled={locked} onChange={e => set(column.field, e.currentTarget.checked ? '1' : '0')} />
											<span class="nc-set-switch-text" aria-hidden="true" data-on="Yes" data-off="No"></span>
										</span>
									</div>
								);
							}
							const choices = options[column.field];
							return (
								<div class="nc-dash-form-row" key={column.field}>
									<label for={id}>{column.label}</label>
									{choices && !locked
										? (
											<select class="nc-input nc-select" id={id} value={value} onChange={e => set(column.field, e.currentTarget.value)}>
												{!choices.some(choice => choice.value == value) && <option value={value}>{value == '' ? 'Pick one' : value}</option>}
												{choices.map(choice => <option key={choice.value} value={choice.value}>{choice.label}</option>)}
											</select>
										)
										: isLong(column)
											? <textarea class="nc-input nc-set-textarea" id={id} rows={4} value={value} readOnly={locked} onInput={e => set(column.field, e.currentTarget.value)} />
											: <input class="nc-input" type="text" id={id} value={value} readOnly={locked} spellcheck={false} onInput={e => set(column.field, e.currentTarget.value)} />}
								</div>
							);
						})}
					</div>
					<p class="nc-dash-hint" role="status" data-state={error != '' ? 'bad' : ''}>{error != '' ? error : pending == 0 ? (adding ? 'Fill in the fields' : 'Nothing changed yet') : ''}</p>
					<div class="nc-dash-dialog-actions">
						<button type="button" class="nc-button nc-button-small" disabled={busy} onClick={onCancel}>Cancel</button>
						<button type="submit" class="nc-button nc-button-small nc-button-primary" disabled={busy || pending == 0}>{busy ? 'Saving…' : adding ? `Add ${table.object}` : 'Save'}</button>
					</div>
				</div>
			</form>
		</dialog>
	);
};

export { EditDialog };
