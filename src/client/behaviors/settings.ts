/**
 * What the controls of a settings page do on their own, before anything is
 * saved: show a secret, list the plugins, create the rules in Cloudflare. Tracking and saving the changes is the "settings" island.
 */
import { el } from '../lib/dom.js';
import { refusal } from '../lib/dash-api.js';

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

interface WafRow { domain?: string; banRule?: string; relayRule?: string; error?: string; cachePurge?: string }

// Asks the server to put its rules in every Cloudflare zone, and lists how it went in each.
const initWaf = (root: HTMLElement): void => {
	const button = root.querySelector<HTMLButtonElement>('[data-waf-run]');
	const msg = root.querySelector<HTMLElement>('[data-waf-msg]');
	const rows = root.querySelector<HTMLElement>('[data-waf-rows]');
	if (!button || !msg || !rows) return;

	const say = (text: string, state: string): void => { msg.textContent = text; msg.dataset.state = state; };
	const line = (row: WafRow): HTMLElement => {
		const rules = row.error || (row.banRule ? `ban rule ${row.banRule}, relay rule ${row.relayRule}` : '');
		const purge = row.cachePurge == undefined ? '' : row.cachePurge == 'ok' ? 'can purge the cache' : `can't purge the cache (${row.cachePurge})`;
		const item = el('li', '', `${row.domain}: ${[rules, purge].filter(Boolean).join('; ')}`);
		if (row.error || (row.cachePurge != undefined && row.cachePurge != 'ok')) item.dataset.state = 'bad';
		return item;
	};

	button.addEventListener('click', async () => {
		button.disabled = true;
		rows.replaceChildren();
		say('Talking to Cloudflare…', '');
		try {
			const response = await fetch('/api/v2/admin/cloudflarewaf', { method: 'POST' });
			const data: { status?: string; message?: string; results?: WafRow[] } = await response.json().catch(() => ({}));
			rows.replaceChildren(...(data.results || []).map(line));
			const ok = data.status == 'success';
			say(ok ? data.message || 'Rules created' : data.message || refusal(response.status), ok ? 'ok' : 'bad');
		} catch {
			say('No answer from the server. Try again in a moment', 'bad');
		}
		button.disabled = false;
	});
};

/**
 * Wires the controls of the settings page in view.
 */
const initSettings = (): void => {
	const root = document.querySelector<HTMLElement>('[data-settings]');
	if (!root) return;
	initReveal(root);
	initFileTags(root);
	initPlugins(root);
	initWaf(root);
};

export { initSettings };
