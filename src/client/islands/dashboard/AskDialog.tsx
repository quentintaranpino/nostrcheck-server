import { useState } from 'preact/hooks';
import { useDialog } from '../../lib/admin-hooks.js';
import type { Ask, Given } from './actions.js';

type Category = { name: string; tone: string; description: string };

type AskDialogProps = {
	ask: Ask;
	categories: Category[];
	busy: boolean;
	// What the server said when the action failed; the dialog stays open on it.
	error: string;
	onConfirm: (given: Given) => void;
	onCancel: () => void;
};

/**
 * The question before an action that can't be taken back, or that needs
 * something typed: a ban's category, a report's reference, an amount.
 * A native <dialog>. It opens on the first thing to answer; a plain question opens on Cancel.
 */
const AskDialog = ({ ask, categories, busy, error, onConfirm, onCancel }: AskDialogProps) => {
	const dialog = useDialog();
	const [input, setInput] = useState(ask.input?.value || '');
	const [category, setCategory] = useState('');

	const missing = ask.categories && category == ''
		? 'Pick a category'
		: ask.input?.required && input.trim() == ''
			? `${ask.input.label} is needed`
			: ask.input?.numeric && !(Number(input) > 0)
				? 'An amount above zero'
				: '';

	const submit = (e: Event): void => {
		e.preventDefault();
		if (missing == '' && !busy) onConfirm({ input, category });
	};

	return (
		<dialog class="nc-dialog nc-dash-dialog" ref={dialog} aria-labelledby="dash-ask-title" onCancel={e => { e.preventDefault(); if (!busy) onCancel(); }}>
			<form onSubmit={submit}>
				<div class="nc-dialog-head">
					<h2 id="dash-ask-title">{ask.title}</h2>
				</div>
				<div class="nc-dialog-body">
					<p>{ask.body}{ask.note && <> <strong>{ask.note}</strong></>}</p>
					{ask.categories && (
						<fieldset class="nc-dash-cats">
							<legend>Category</legend>
							{categories.map((item, index) => (
								<label key={item.name} data-tone={item.tone}>
									<input type="radio" name="dash-category" value={item.name} checked={category == item.name} data-autofocus={index == 0 ? '' : undefined} onChange={() => setCategory(item.name)} />
									<span><strong>{item.name}</strong>{item.description}</span>
								</label>
							))}
						</fieldset>
					)}
					{ask.input && (
						<div class="nc-field">
							<label for="dash-ask-input">{ask.input.label}{!ask.input.required && <span class="nc-field-opt"> (optional)</span>}</label>
							<input class="nc-input" id="dash-ask-input" type="text" data-autofocus={ask.categories ? undefined : ''} inputMode={ask.input.numeric ? 'numeric' : undefined} value={input} placeholder={ask.input.placeholder} autocomplete="off" onInput={e => setInput(e.currentTarget.value)} />
						</div>
					)}
					<p class="nc-dash-hint" role="status" data-state={error != '' ? 'bad' : ''}>{error != '' ? error : missing}</p>
					<div class="nc-dash-dialog-actions">
						<button type="button" class="nc-button nc-button-small" data-autofocus={ask.categories || ask.input ? undefined : ''} disabled={busy} onClick={onCancel}>Cancel</button>
						<button type="submit" class={`nc-button nc-button-small ${ask.danger ? 'nc-button-danger' : 'nc-button-primary'}`} disabled={busy || missing != ''}>{busy ? 'Working…' : ask.confirm}</button>
					</div>
				</div>
			</form>
		</dialog>
	);
};

export { AskDialog };
export type { Category };
