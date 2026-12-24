import { useMenu, useNarrow } from '../../lib/admin-hooks.js';

type BarAction = {
	key: string;
	label: string;
	danger?: boolean;
	// One of the few that stay in sight on a phone; the rest go in its menu.
	main?: boolean;
	// Why it can't be pressed now, "" when it can.
	why?: string;
	title?: string;
	run: () => void;
};

type ActionBarProps = {
	count: number;
	label: string;
	actions: BarAction[];
	busy: boolean;
	onClear: () => void;
	// "Select all loaded", where there is one.
	onAll?: () => void;
};

/**
 * What can be done to the selection. On a phone it sits over the tab bar with
 * the main actions, and the others in a menu instead of off the screen.
 */
const ActionBar = ({ count, label, actions, busy, onClear, onAll }: ActionBarProps) => {
	const narrow = useNarrow();
	const menu = useMenu();
	const button = (action: BarAction) => (
		<button key={action.key} type="button" class="nc-button nc-button-small" data-tone={action.danger ? 'danger' : undefined} disabled={busy || !!action.why} title={action.why || action.title || ''}
			onClick={() => { if (menu.current) menu.current.open = false; action.run(); }}>{action.label}</button>
	);
	// An action that doesn't apply only takes room on a phone.
	const offered = narrow ? actions.filter(action => !action.why) : actions;
	const inSight = narrow ? offered.filter(action => action.main) : offered;
	const rest = narrow ? offered.filter(action => !action.main) : [];
	return (
		<div class="nc-dt-picked" role="group" aria-label={label}>
			<span class="nc-dt-count">{count.toLocaleString('en')} selected</span>
			<span class="nc-dt-picked-acts">
				{inSight.map(button)}
				{rest.length > 0 && (
					<details class="nc-dt-menu" ref={menu}>
						<summary class="nc-button nc-button-small">More</summary>
						<div class="nc-dt-menu-list">{rest.map(button)}</div>
					</details>
				)}
			</span>
			{onAll && <button type="button" class="nc-linkbutton" onClick={onAll}>Select all loaded</button>}
			<button type="button" class="nc-linkbutton" onClick={onClear}>Clear<span class="nc-sr"> the selection</span></button>
		</div>
	);
};

export { ActionBar };
export type { BarAction };
