/**
 * What the settings page does before anything is saved: moving between its
 * sections, finding a setting, showing a secret, picking a colour, listing the
 * plugins, creating the rules in Cloudflare. Following and saving the changes
 * is the "settings" island.
 */
import { el } from '../lib/dom.js';
import { getJson, postJson, refusal } from '../lib/dash-api.js';
import { settingsFetch } from '../lib/settings-confirm.js';
import { toast } from '../lib/toast.js';
import { waiting } from '../lib/skeleton.js';
import { initNavigation } from '../lib/settings-nav.js';
import { initBubbles } from './bubble.js';
import { initColorPickers } from './color-picker.js';
import { initFinder } from './settings-finder.js';

const initReveal = (root: HTMLElement): void => {
	for (const button of root.querySelectorAll<HTMLButtonElement>('[data-reveal]')) {
		const input = button.parentElement?.querySelector<HTMLInputElement>('input');
		if (!input) continue;
		button.addEventListener('click', () => {
			const show = input.type == 'password';
			input.type = show ? 'text' : 'password';
			button.textContent = show ? 'Hide' : 'Show';
			button.setAttribute('aria-pressed', String(show));
		});
	}
};

// A domain's image is its own when its bytes differ from the global one.
const initFileTags = (root: HTMLElement): void => {
	const digest = async (url: string): Promise<string> => {
		const bytes = await (await fetch(url, { cache: 'no-cache' })).arrayBuffer();
		return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(b => b.toString(16).padStart(2, '0')).join('');
	};
	for (const row of root.querySelectorAll<HTMLElement>('[data-field][data-kind="file"]')) {
		const tag = row.querySelector<HTMLElement>('[data-inherit]');
		const preview = row.querySelector<HTMLImageElement>('img');
		if (!preview) continue;
		// A cover nobody has uploaded has no picture to show.
		const none = row.querySelector<HTMLElement>('[data-no-picture]');
		const seen = (there: boolean): void => { preview.hidden = !there; if (none) none.hidden = there; };
		preview.addEventListener('load', () => seen(true));
		preview.addEventListener('error', () => { seen(false); if (tag) tag.hidden = true; });
		if (preview.complete && preview.naturalWidth == 0 && preview.loading != 'lazy') seen(false);
		if (!tag) continue;
		const compare = async (): Promise<void> => {
			try {
				const [own, global] = await Promise.all([digest(preview.src), digest(preview.src.split('?')[0])]);
				tag.textContent = own != global ? 'Own value' : 'Global value';
				tag.dataset.state = own != global ? 'on' : '';
				tag.hidden = false;
			} catch { tag.hidden = true; }
		};
		preview.addEventListener('load', compare);
		if (preview.complete) compare();
	}
};

interface Plugin { name?: string; module?: string; order?: number; enabled?: boolean }

const MODULES: { [name: string]: string } = { media: 'uploads', relay: 'relay events' };

// The module of a plugin is known once it has been enabled: its code isn't read before.
const pluginHelp = (plugin: Plugin): string => {
	if (plugin.module) return `Checks ${MODULES[plugin.module] || plugin.module}. Order: ${plugin.order ?? 0}.`;
	return plugin.enabled ? `Checks all: uploads and relay events. Order: ${plugin.order ?? 0}.` : '';
};

// The plugins of the folder, one row each. The rows are like any other setting for the changes bar.
const initPlugins = (root: HTMLElement): void => {
	const box = root.querySelector<HTMLElement>('[data-plugins]');
	const rows = box?.querySelector<HTMLElement>('[data-plugins-rows]');
	const msg = box?.querySelector<HTMLElement>('[data-plugins-msg]');
	const button = box?.querySelector<HTMLButtonElement>('[data-plugins-reload]');
	const model = box?.querySelector<HTMLTemplateElement>('template')?.content.firstElementChild;
	if (!box || !rows || !msg || !button || !model) return;

	const states: { [name: string]: boolean } = JSON.parse(box.dataset.states || '{}');
	const say = (text: string): void => { msg.textContent = text; };

	const newRow = (name: string): HTMLElement => {
		const row = model.cloneNode(true) as HTMLElement;
		const key = `plugins.list.${name}.enabled`;
		const input = row.querySelector('input') as HTMLInputElement;
		row.dataset.field = key;
		row.dataset.initial = String(states[name] == true);
		input.id = input.name = key;
		input.checked = states[name] == true;
		input.setAttribute('aria-describedby', `help-${key} problem-${key}`);
		const label = row.querySelector('label') as HTMLLabelElement;
		label.htmlFor = key;
		label.textContent = name;
		(row.querySelector('.nc-set-key') as HTMLElement).textContent = key;
		(row.querySelector('.nc-set-desc') as HTMLElement).id = `help-${key}`;
		(row.querySelector('[data-problem]') as HTMLElement).id = `problem-${key}`;
		return row;
	};

	const load = async (): Promise<boolean> => {
		let plugins: Plugin[];
		const arrived = waiting(rows, 'row', rows.children.length ? 0 : 3, { state: msg, text: 'Loading the plugins…' });
		try {
			plugins = (await getJson<{ plugins?: Plugin[] }>('/api/v2/plugins')).plugins || [];
		} catch (e) {
			arrived();
			const why = e instanceof Error ? e.message : 'The list is not available';
			say(why == 'Module is not enabled' ? 'Turn the module on to see them.' : why);
			return false;
		}
		arrived();
		for (const plugin of plugins.sort((a, b) => Number(a.order || 0) - Number(b.order || 0) || String(a.name).localeCompare(String(b.name)))) {
			const name = String(plugin.name || '');
			// A row that is there keeps what is being edited in it.
			let row = rows.querySelector<HTMLElement>(`[data-field="${CSS.escape(`plugins.list.${name}.enabled`)}"]`);
			if (!row) rows.append(row = newRow(name));
			(row.querySelector('.nc-set-desc') as HTMLElement).textContent = pluginHelp({ ...plugin, enabled: row.dataset.initial == 'true' });
		}
		say(plugins.length == 0 ? 'The folder is empty. Put a plugin in it and reload.' : '');
		return true;
	};

	button.addEventListener('click', async () => {
		button.disabled = true;
		const balloon = toast('Reloading the plugins…', { tone: 'busy' });
		const answer = await postJson('/api/v2/plugins/reload', {}, settingsFetch);
		if (!answer.ok) balloon.update(answer.message, 'bad');
		else if (await load()) balloon.update('Plugins reloaded', 'ok');
		else balloon.close();
		button.disabled = false;
	});

	// Enabled for the first time, a plugin says what it checks.
	root.addEventListener('settings-saved', () => { if (rows.children.length > 0) load(); });
	// Asked for when the section is opened, not in every visit to the settings.
	const seen = new IntersectionObserver(items => {
		if (!items.some(item => item.isIntersecting)) return;
		seen.disconnect();
		load();
	});
	seen.observe(box);
};

interface WafRow { domain?: string; banRule?: string; relayRule?: string; error?: string; cachePurge?: string }

// Asks the server to put its rules in every Cloudflare zone, and lists how it went in each.
const initWaf = (root: HTMLElement): void => {
	const button = root.querySelector<HTMLButtonElement>('[data-waf-run]');
	const rows = root.querySelector<HTMLElement>('[data-waf-rows]');
	if (!button || !rows) return;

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
		const balloon = toast('Talking to Cloudflare…', { tone: 'busy' });
		try {
			const response = await settingsFetch('/api/v2/admin/cloudflarewaf', { method: 'POST' });
			const data: { status?: string; message?: string; results?: WafRow[] } = await response.json().catch(() => ({}));
			rows.replaceChildren(...(data.results || []).map(line));
			const ok = data.status == 'success';
			balloon.update(ok ? data.message || 'Rules created' : data.message || refusal(response.status), ok ? 'ok' : 'bad');
		} catch {
			balloon.update('No answer from the server. Try again in a moment', 'bad');
		}
		button.disabled = false;
	});
};

/**
 * Wires the settings page.
 */
const initSettings = (): void => {
	const root = document.querySelector<HTMLElement>('[data-settings]');
	if (!root) return;
	initNavigation();
	initBubbles();
	initFinder();
	initReveal(root);
	initColorPickers(root);
	initFileTags(root);
	initPlugins(root);
	initWaf(root);

	// Its colours and samples are more code than the rest of the page: fetched by whoever opens it.
	const appearance = root.querySelector<HTMLElement>('[data-section="appearance"]');
	const wire = (): void => {
		if (!appearance || appearance.hidden) return;
		document.removeEventListener('settings-section', wire);
		import('./settings-appearance.js').then(m => m.initAppearance(root)).catch(e => console.error('appearance settings script failed', e));
	};
	document.addEventListener('settings-section', wire);
	wire();
};

export { initSettings };
