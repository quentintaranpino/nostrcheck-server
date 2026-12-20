/**
 * What the controls of a settings page do on their own, before anything is
 * saved: show a secret, print a colour, move a gradient stop, fill a preset,
 * list the plugins. Tracking and saving the changes is the "settings" island.
 */
import { el } from '../lib/dom.js';
import { stopValue } from '../lib/settings-values.js';

type Preset = { [key: string]: string };

const announce = (control: HTMLElement): void => {
	control.dispatchEvent(new Event('input', { bubbles: true }));
	control.dispatchEvent(new Event('change', { bubbles: true }));
};

const byName = <T extends HTMLElement>(root: ParentNode, name: string): T | null => {
	return root.querySelector<T>(`[name="${CSS.escape(name)}"]`);
};

// Show / hide for password fields. The field stays a secret for the review list.
const initReveal = (root: HTMLElement): void => {
	for (const button of root.querySelectorAll<HTMLButtonElement>('[data-reveal]')) {
		const input = byName<HTMLInputElement>(root, button.dataset.reveal || '');
		if (!input) continue;
		input.dataset.secret = '';
		button.addEventListener('click', () => {
			const show = input.type == 'password';
			input.type = show ? 'text' : 'password';
			button.textContent = show ? 'Hide' : 'Show';
			button.setAttribute('aria-pressed', String(show));
		});
	}
};

// The three colours, their positions and the direction, drawn as they are set.
const initGradient = (root: HTMLElement): void => {
	const group = root.querySelector<HTMLElement>('[data-gradient]');
	if (!group) return;
	const preview = group.querySelector<HTMLElement>('[data-gradient-preview]');
	const key = (name: string): string => `appearance.dynamicbackground.${name}`;
	const value = (name: string): string => byName<HTMLInputElement>(group, key(name))?.value || '';

	const paint = (): void => {
		for (const color of group.querySelectorAll<HTMLInputElement>('input[type="color"]')) {
			const text = color.parentElement?.querySelector<HTMLElement>('[data-color-text]');
			if (text) text.textContent = color.value;
		}
		for (const range of group.querySelectorAll<HTMLInputElement>('[data-stop]')) {
			const text = range.parentElement?.querySelector<HTMLElement>('[data-stop-text]');
			const hidden = byName<HTMLInputElement>(group, range.dataset.stop || '');
			if (text && hidden) text.textContent = `${Math.round(parseFloat(hidden.value) || 0)}%`;
		}
		if (preview) {
			const stops = [1, 2, 3]
				.map(n => ({ color: value(`color${n}`), at: parseFloat(value(`color${n}Percent`)) || 0 }))
				.sort((a, b) => a.at - b.at)
				.map(stop => `${stop.color} ${stop.at}%`);
			preview.style.background = `linear-gradient(${value('orientation') || 'to top left'}, ${stops.join(', ')})`;
		}
	};

	// The range is only the handle: the value that is saved lives in the hidden
	// field next to it, untouched until the handle moves.
	for (const range of group.querySelectorAll<HTMLInputElement>('[data-stop]')) {
		range.addEventListener('input', () => {
			const hidden = byName<HTMLInputElement>(group, range.dataset.stop || '');
			if (!hidden) return;
			hidden.value = stopValue(Number(range.value));
			announce(hidden);
		});
	}

	// A hidden field changed from elsewhere (preset, undo, back to global) moves its handle.
	const syncRanges = (): void => {
		for (const range of group.querySelectorAll<HTMLInputElement>('[data-stop]')) {
			const hidden = byName<HTMLInputElement>(group, range.dataset.stop || '');
			if (hidden && document.activeElement != range) range.value = String(parseFloat(hidden.value) || 0);
		}
	};

	let presets: { [name: string]: Preset } = {};
	try { presets = JSON.parse(group.querySelector('[data-gradient-themes]')?.textContent || '{}'); } catch { presets = {}; }
	const presetSelect = byName<HTMLSelectElement>(group, key('theme'));
	presetSelect?.addEventListener('change', () => {
		const preset = presets[presetSelect.value];
		if (!preset) return;
		for (const field of ['color1', 'color2', 'color3', 'color1Percent', 'color2Percent', 'color3Percent', 'orientation', 'particles']) {
			const control = byName<HTMLInputElement | HTMLSelectElement>(group, key(field));
			if (!control || control.disabled || preset[field] == undefined) continue;
			// A colour input only takes lowercase #rrggbb.
			control.value = field.startsWith('color') && !field.endsWith('Percent') ? preset[field].toLowerCase() : preset[field];
			announce(control);
		}
	});

	group.addEventListener('input', () => { syncRanges(); paint(); });
	group.addEventListener('change', () => { syncRanges(); paint(); });
	paint();
};

// A tenant's image is "overridden" when its bytes differ from the global one.
const initFileTags = (root: HTMLElement): void => {
	const digest = async (url: string): Promise<string> => {
		const bytes = await (await fetch(url)).arrayBuffer();
		return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(b => b.toString(16).padStart(2, '0')).join('');
	};
	for (const row of root.querySelectorAll<HTMLElement>('[data-field][data-kind="file"]')) {
		const tag = row.querySelector<HTMLElement>('[data-inherit]');
		const preview = row.querySelector<HTMLImageElement>('img');
		if (!tag || !preview) continue;
		const compare = async (): Promise<void> => {
			try {
				const [own, global] = await Promise.all([digest(preview.src), digest(preview.src.split('?')[0])]);
				tag.textContent = own != global ? 'Overridden' : 'Inherited';
				tag.dataset.state = own != global ? 'on' : '';
				tag.hidden = false;
			} catch { tag.hidden = true; }
		};
		preview.addEventListener('load', compare);
		if (preview.complete) compare();
	}
};

// Installed plugins, read-only, and the button that loads them again.
const initPlugins = (root: HTMLElement): void => {
	const box = root.querySelector<HTMLElement>('[data-plugins]');
	if (!box) return;
	const rows = box.querySelector<HTMLElement>('[data-plugins-rows]');
	const msg = box.querySelector<HTMLElement>('[data-plugins-msg]');
	const button = box.querySelector<HTMLButtonElement>('[data-plugins-reload]');
	if (!rows) return;

	const note = (text: string): void => {
		const row = el('tr');
		const cell = el('td', 'nc-set-table-empty', text);
		cell.colSpan = 4;
		row.append(cell);
		rows.replaceChildren(row);
	};

	const load = async (): Promise<void> => {
		try {
			const response = await fetch('/api/v2/plugins');
			const data = await response.json();
			if (data.status != 'success') return note(String(data.message || 'The plugin list is not available.'));
			const plugins: { name?: string; module?: string; order?: number; enabled?: boolean }[] = Array.isArray(data.plugins) ? data.plugins : [];
			if (plugins.length == 0) return note('No plugins installed. Drop one in the plugins folder and reload.');
			rows.replaceChildren(...plugins
				.sort((a, b) => Number(a.order || 0) - Number(b.order || 0))
				.map(plugin => {
					const row = el('tr');
					row.append(el('td', '', String(plugin.order ?? 0)), el('td', '', String(plugin.name || '')), el('td', '', String(plugin.module || '')), el('td', '', plugin.enabled ? 'Enabled' : 'Disabled'));
					return row;
				}));
		} catch {
			note('The plugin list is not available.');
		}
	};

	button?.addEventListener('click', async () => {
		button.disabled = true;
		if (msg) { msg.textContent = 'Reloading…'; msg.dataset.state = ''; }
		try {
			const response = await fetch('/api/v2/plugins/reload', { method: 'POST', headers: { 'Content-Type': 'application/json' } });
			const data = await response.json();
			const ok = data.status == 'success';
			if (msg) { msg.textContent = ok ? 'Plugins reloaded' : String(data.message || 'Reload failed'); msg.dataset.state = ok ? 'ok' : 'bad'; }
			if (ok) await load();
		} catch {
			if (msg) { msg.textContent = 'No answer from the server'; msg.dataset.state = 'bad'; }
		}
		button.disabled = false;
	});

	load();
};

/**
 * Wires the controls of the settings page in view.
 */
const initSettings = (): void => {
	const root = document.querySelector<HTMLElement>('[data-settings]');
	if (!root) return;
	initReveal(root);
	initGradient(root);
	initFileTags(root);
	initPlugins(root);
};

export { initSettings };
