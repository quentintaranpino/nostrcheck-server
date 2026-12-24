import { useEffect, useRef, useState } from 'preact/hooks';
import { refusal } from '../../lib/dash-api.js';
import { commit, form, paintRows, pendingChanges, pickedFile, resetToGlobal, revert, stageRestore } from '../../lib/settings-form.js';
import { countLabel, needsReload } from '../../lib/settings-values.js';
import type { Change } from '../../lib/settings-values.js';

type ChangesBarProps = { domain: string | null };
type Result = { state: 'saving' | 'ok' | 'bad'; message: string };
type Summary = { state: 'ok' | 'bad'; text: string };

const SETTINGS_URL = '/api/v2/admin/updatesettings';
const FILES_URL = '/api/v2/admin/updatesettingsfile';

// One request per change, the same two endpoints and bodies the settings
// page has always used.
const send = async (change: Change, domain: string | null): Promise<{ ok: boolean; message: string }> => {
	try {
		let response: Response;
		if (change.action == 'value' || change.action == 'inherit') {
			response = await fetch(SETTINGS_URL, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(change.action == 'inherit' ? { name: change.name, domain, inherit: true } : { name: change.name, value: change.value, domain }),
			});
		} else {
			const body = new FormData();
			body.append('name', change.name);
			if (domain) body.append('domain', domain);
			const file = pickedFile(change.name);
			if (change.action == 'restore') body.append(`${change.name}.default`, 'true');
			else if (file) body.append(change.name, file);
			response = await fetch(FILES_URL, { method: 'POST', body });
		}
		const data = await response.json().catch(() => ({}));
		const ok = response.ok && data.status == 'success';
		return { ok, message: ok ? 'Saved' : refusal(response.status, data.message ? String(data.message) : '') };
	} catch {
		return { ok: false, message: 'No answer from the server. Try again in a moment' };
	}
};

/**
 * The bar under a settings section: how many fields changed, a review of
 * each one with its old and new value, and the button that saves them.
 * Nothing is sent until Apply; leaving with changes pending asks first.
 */
const ChangesBar = ({ domain }: ChangesBarProps) => {
	const [changes, setChanges] = useState<Change[]>([]);
	const [open, setOpen] = useState(false);
	const [saving, setSaving] = useState(false);
	const [results, setResults] = useState<Record<string, Result>>({});
	const [summary, setSummary] = useState<Summary | null>(null);
	const apply = useRef<HTMLButtonElement>(null);
	const live = useRef({ changes, open, saving });
	live.current = { changes, open, saving };
	const failed = useRef(new Set<string>());

	const refresh = (): void => {
		const next = pendingChanges();
		for (const name of [...failed.current]) if (!next.some(change => change.name == name)) failed.current.delete(name);
		paintRows(failed.current);
		setChanges(next);
		if (next.length == 0) setOpen(false);
	};

	const run = async (): Promise<void> => {
		if (live.current.saving) return;
		const todo = pendingChanges();
		if (todo.length == 0 || todo.some(change => change.problem != '')) return;
		setSaving(true);
		setSummary(null);
		let saved = 0;
		let reload = false;
		const outcome: Record<string, Result> = {};
		for (const change of todo) {
			outcome[change.name] = { state: 'saving', message: 'Saving…' };
			setResults({ ...outcome });
			const answer = await send(change, domain);
			outcome[change.name] = { state: answer.ok ? 'ok' : 'bad', message: answer.message };
			setResults({ ...outcome });
			if (answer.ok) {
				saved++;
				failed.current.delete(change.name);
				if (needsReload(change.name)) reload = true;
				commit(change);
			} else {
				failed.current.add(change.name);
			}
		}
		setSaving(false);
		refresh();
		const left = todo.length - saved;
		if (left == 0 && reload) {
			location.reload();
			return;
		}
		setSummary(left == 0
			? { state: 'ok', text: `${countLabel(saved)} saved` }
			: { state: 'bad', text: `${left} of ${todo.length} not saved` });
		if (left == 0) setTimeout(() => setSummary(null), 6000);
	};

	const discard = (): void => {
		for (const change of pendingChanges()) revert(change.name);
		failed.current.clear();
		setResults({});
		setSummary(null);
		refresh();
	};

	useEffect(() => {
		const root = form();
		if (!root) return;

		const onEdit = (): void => { setSummary(null); refresh(); };
		root.addEventListener('input', onEdit);
		root.addEventListener('change', onEdit);

		// Row affordances that change a value: back to global, restore a default image.
		const onClick = (e: Event): void => {
			const target = e.target instanceof Element ? e.target : null;
			const reset = target?.closest<HTMLElement>('[data-reset]');
			const row = reset?.closest<HTMLElement>('[data-field]');
			if (row) resetToGlobal(row);
			const restore = target?.closest<HTMLElement>('[data-file-restore]');
			if (restore) stageRestore(restore.dataset.fileRestore || '', true);
		};
		root.addEventListener('click', onClick);

		// Enter in a field would submit the form and reload the page.
		const onSubmit = (e: Event): void => { e.preventDefault(); if (live.current.changes.length > 0) setOpen(true); };
		root.addEventListener('submit', onSubmit);

		const onKey = (e: KeyboardEvent): void => {
			if (!(e.ctrlKey || e.metaKey) || (e.key != 's' && e.key != 'S')) return;
			e.preventDefault();
			if (e.repeat || live.current.changes.length == 0) return;
			if (live.current.open) run(); else setOpen(true);
		};
		document.addEventListener('keydown', onKey);

		const onLeave = (e: BeforeUnloadEvent): void => {
			if (pendingChanges().length == 0) return;
			e.preventDefault();
			e.returnValue = '';
		};
		window.addEventListener('beforeunload', onLeave);

		refresh();
		return () => {
			root.removeEventListener('input', onEdit);
			root.removeEventListener('change', onEdit);
			root.removeEventListener('click', onClick);
			root.removeEventListener('submit', onSubmit);
			document.removeEventListener('keydown', onKey);
			window.removeEventListener('beforeunload', onLeave);
		};
	}, []);

	useEffect(() => { if (open) apply.current?.focus(); }, [open]);

	if (changes.length == 0 && !summary) return null;
	const wrong = changes.filter(change => change.problem != '');
	// The first field to fix, on screen and ready to type in.
	const showWrong = (): void => { document.getElementById(wrong[0].name)?.focus(); };

	return (
		<section class="nc-chg" aria-label="Pending changes">
			{open && changes.length > 0 && (
				<div class="nc-chg-review" id="chg-review">
					<h2>Review before applying{domain ? `, for ${domain} only` : ''}</h2>
					<ul class="nc-chg-list">
						{changes.map(change => {
							const result = results[change.name];
							return (
								<li class="nc-chg-item" key={change.name}>
									<span class="nc-chg-name">{change.label}<code>{change.name}</code></span>
									<button type="button" class="nc-linkbutton" disabled={saving} onClick={() => revert(change.name)} aria-label={`Undo the change to ${change.label}`}>Undo</button>
									<p class="nc-chg-diff"><del>{change.from}</del><span aria-hidden="true">→</span><span class="nc-sr">changes to</span><ins>{change.to}</ins></p>
									{change.problem != '' && <p class="nc-chg-result" data-state="bad">{change.problem}</p>}
									{result && result.state != 'ok' && <p class="nc-chg-result" data-state={result.state == 'bad' ? 'bad' : ''}>{result.message}</p>}
								</li>
							);
						})}
					</ul>
				</div>
			)}
			<div class="nc-chg-strip">
				<p class="nc-chg-count" role="status" data-state={changes.length == 0 || summary?.state == 'bad' ? summary?.state : ''}>
					{changes.length > 0 ? countLabel(changes.length) : ''}
					{changes.length > 0 && !summary && <span> not saved{wrong.length > 0 ? `, ${wrong.length} to fix` : ''}</span>}
					{wrong.length > 0 && <> <button type="button" class="nc-linkbutton" onClick={showWrong}>Show</button></>}
					{summary && <span>{changes.length > 0 ? ` · ${summary.text}` : summary.text}</span>}
				</p>
				{changes.length > 0 && <button type="button" class="nc-button nc-button-small" disabled={saving} onClick={discard}>Discard</button>}
				{changes.length > 0 && !open && <button type="button" class="nc-button nc-button-small nc-button-primary" aria-expanded="false" aria-controls="chg-review" onClick={() => setOpen(true)}>Review and apply</button>}
				{changes.length > 0 && open && <button type="button" class="nc-button nc-button-small" disabled={saving} aria-expanded="true" aria-controls="chg-review" onClick={() => setOpen(false)}>Keep editing</button>}
				{changes.length > 0 && open && <button type="button" class="nc-button nc-button-small nc-button-primary" ref={apply} disabled={saving || wrong.length > 0} onClick={run}>{saving ? 'Applying…' : `Apply ${countLabel(changes.length)}`}</button>}
			</div>
		</section>
	);
};

export { ChangesBar };
