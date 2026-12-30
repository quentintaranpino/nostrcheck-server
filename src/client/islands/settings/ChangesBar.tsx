import { useEffect, useRef, useState } from 'preact/hooks';
import { guardLeaving } from '../../lib/leave-guard.js';
import { askOf, commit, form, paint, pendingChanges, resetToGlobal, revert, stageClear, stageRestore } from '../../lib/settings-form.js';
import { confirmAction } from '../../lib/confirm.js';
import { openSection, openSetting, paintNav } from '../../lib/settings-nav.js';
import { sendChange } from '../../lib/settings-save.js';
import { bySection, countLabel, needsReload, saveOrder } from '../../lib/settings-values.js';
import { keepToast, showKept, toast } from '../../lib/toast.js';
import type { Toast } from '../../lib/toast.js';
import type { Change } from '../../lib/settings-values.js';

type ChangesBarProps = { domain: string | null };
type Result = { state: 'saving' | 'ok' | 'bad'; message: string };

/**
 * The bar under the settings, one for all the sections: how many fields
 * changed, a review of each one with its old and new value, and the button
 * that saves them.
 * How it went is said in a balloon. Nothing is sent until Apply; leaving with changes pending asks first.
 */
const ChangesBar = ({ domain }: ChangesBarProps) => {
	const [changes, setChanges] = useState<Change[]>([]);
	const [open, setOpen] = useState(false);
	const [saving, setSaving] = useState(false);
	const [results, setResults] = useState<Record<string, Result>>({});
	const apply = useRef<HTMLButtonElement>(null);
	const live = useRef({ changes, open, saving });
	live.current = { changes, open, saving };
	const balloon = useRef<Toast | null>(null);
	const failed = useRef(new Set<string>());

	const refresh = (): void => {
		for (const name of [...failed.current]) if (!pendingChanges().some(change => change.name == name)) failed.current.delete(name);
		const next = paint(failed.current);
		paintNav(next);
		setChanges(next);
		if (next.length == 0) setOpen(false);
	};

	const run = async (): Promise<void> => {
		if (live.current.saving) return;
		const todo = saveOrder(pendingChanges());
		if (todo.length == 0 || todo.some(change => change.problem != '')) return;
		for (const change of todo) {
			const ask = askOf(change.name);
			if (ask && !await confirmAction(ask.title, ask.text, ask.go)) return;
		}
		setSaving(true);
		balloon.current?.close();
		balloon.current = null;
		let saved = 0;
		let reload = false;
		const outcome: Record<string, Result> = {};
		for (const change of todo) {
			outcome[change.name] = { state: 'saving', message: 'Saving…' };
			setResults({ ...outcome });
			const answer = await sendChange(change, domain);
			outcome[change.name] = { state: answer.ok ? 'ok' : 'bad', message: answer.ok ? 'Saved' : answer.message };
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
		if (saved > 0) form()?.dispatchEvent(new Event('settings-saved', { bubbles: true }));
		const left = todo.length - saved;
		if (left == 0 && reload) {
			keepToast(`${countLabel(saved)} saved`);
			location.reload();
			return;
		}
		balloon.current = left == 0
			? toast(`${countLabel(saved)} saved`, { tone: 'ok' })
			: toast(`${left} of ${todo.length} not saved. ${Object.values(outcome).find(result => result.state == 'bad')?.message || ''}`.trim(), { tone: 'bad' });
	};

	const discard = (): void => {
		// Also what a condition keeps off the page: it would come back with it.
		for (const change of pendingChanges(true)) revert(change.name);
		failed.current.clear();
		setResults({});
		balloon.current?.close();
		balloon.current = null;
		refresh();
	};

	useEffect(() => {
		const root = form();
		if (!root) return;

		const onEdit = (): void => refresh();
		root.addEventListener('input', onEdit);
		root.addEventListener('change', onEdit);

		// Buttons of a row that change its value: back to global, the default image, remove a secret.
		const onClick = (e: Event): void => {
			const target = e.target instanceof Element ? e.target : null;
			if (target?.closest('[data-reset]')) resetToGlobal(target);
			if (target?.closest('[data-file-restore]')) stageRestore(target);
			if (target?.closest('[data-clear]')) stageClear(target);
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

		const unguard = guardLeaving({
			pending: () => pendingChanges().length > 0,
			title: 'Leave without saving?',
			text: () => { const count = pendingChanges().length; return `${countLabel(count)} in the settings ${count == 1 ? 'is' : 'are'} not saved and will be lost.`; },
			stay: 'Keep editing',
			leave: 'Leave without saving',
		});

		refresh();
		showKept();
		return () => {
			root.removeEventListener('input', onEdit);
			root.removeEventListener('change', onEdit);
			root.removeEventListener('click', onClick);
			root.removeEventListener('submit', onSubmit);
			document.removeEventListener('keydown', onKey);
			unguard();
		};
	}, []);

	useEffect(() => { if (open) apply.current?.focus(); }, [open]);

	if (changes.length == 0) return null;
	const wrong = changes.filter(change => change.problem != '');
	const single = bySection(changes).length == 1;

	return (
		<section class="nc-chg" aria-label="Pending changes">
			{open && (
				<div class="nc-chg-review" id="chg-review">
					<h2>Review before applying{domain ? `, for ${domain} only` : ''}</h2>
					{bySection(changes).map(group => (
						<section class="nc-chg-group" key={group.slug} aria-label={group.label}>
							<h3><button type="button" class="nc-linkbutton" onClick={() => openSection(group.slug)}>{group.label}</button>{!single && <span>{countLabel(group.changes.length)}</span>}</h3>
							<ul class="nc-chg-list">
								{group.changes.map(change => {
									const result = results[change.name];
									return (
										<li class="nc-chg-item" key={change.name}>
											<span class="nc-chg-name"><button type="button" class="nc-linkbutton" onClick={() => openSetting(change.name)}>{change.label}</button><code>{change.name}</code></span>
											<button type="button" class="nc-linkbutton nc-chg-undo" disabled={saving} onClick={() => revert(change.name)} aria-label={`Undo the change to ${change.label}`}>Undo</button>
											<p class="nc-chg-diff"><del>{change.from}</del><span aria-hidden="true">→</span><span class="nc-sr">changes to</span><ins>{change.to}</ins></p>
											{change.problem != '' && <p class="nc-chg-result" data-state="bad">{change.problem}</p>}
											{result && result.state != 'ok' && <p class="nc-chg-result" data-state={result.state == 'bad' ? 'bad' : ''}>{result.message}</p>}
										</li>
									);
								})}
							</ul>
						</section>
					))}
				</div>
			)}
			<div class="nc-chg-strip">
				<p class="nc-chg-count" role="status">
					{countLabel(changes.length)}<span> not saved{wrong.length > 0 ? `, ${wrong.length} to fix` : ''}</span>
					{wrong.length > 0 && <> <button type="button" class="nc-linkbutton" onClick={() => openSetting(wrong[0].name)}>Show</button></>}
				</p>
				<button type="button" class="nc-button nc-button-small" disabled={saving} onClick={discard}>Discard</button>
				{!open && <button type="button" class="nc-button nc-button-small nc-button-primary" aria-expanded="false" aria-controls="chg-review" onClick={() => setOpen(true)}>Review and apply</button>}
				{open && <button type="button" class="nc-button nc-button-small" disabled={saving} aria-expanded="true" aria-controls="chg-review" onClick={() => setOpen(false)}>Keep editing</button>}
				{open && <button type="button" class="nc-button nc-button-small nc-button-primary" ref={apply} disabled={saving || wrong.length > 0} onClick={run}>{saving ? 'Applying…' : `Apply ${countLabel(changes.length)}`}</button>}
			</div>
		</section>
	);
};

export { ChangesBar };
