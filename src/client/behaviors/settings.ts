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

interface PluginFailure { at: number; hook: string; message: string }
interface Plugin {
	name: string; state: string; enabled: boolean; onError: string; pausedFor: number;
	calls: number; refused: number; errors: number; timeouts: number; dropped: number; averageMs: number;
	lastErrors: PluginFailure[];
}
interface PluginTest { hook: string; outcome: string; reason: string; ms: number }

const HOOKS: { [hook: string]: string } = {
	'upload.before': 'An upload', 'event.before': 'A relay event', 'register.before': 'A registration',
	'upload.after': 'After an upload', 'event.after': 'After a relay event', 'register.after': 'After a registration', 'report.after': 'After a report',
};

const count = (n: number, one: string, many: string = `${one}s`): string => `${n.toLocaleString()} ${n == 1 ? one : many}`;

// How a plugin is doing, in a sentence or two.
const pluginState = (plugin: Plugin): string => {
	const parts: string[] = [];
	if (plugin.state == 'paused') {
		parts.push(`Paused: it failed several times in a row. Meanwhile ${plugin.onError == 'allow' ? 'what it checks is let through' : 'what it checks is refused'}. It is tried again in ${count(plugin.pausedFor, 'second')}.`);
	}
	if (plugin.calls > 0) {
		const failed = plugin.errors + plugin.timeouts;
		parts.push(`${count(plugin.calls, 'call')} since it was loaded, ${plugin.averageMs} ms on average. ${plugin.refused.toLocaleString()} refused, ${failed.toLocaleString()} failed${plugin.timeouts > 0 ? ` (${plugin.timeouts.toLocaleString()} without an answer in time)` : ''}.`);
		if (plugin.dropped > 0) parts.push(`${count(plugin.dropped, 'call')} left out for coming too many at once.`);
	} else if (plugin.enabled && plugin.state == 'ready') {
		parts.push('Nothing has reached it since it was loaded.');
	}
	return parts.join(' ');
};

const testLine = (result: PluginTest): HTMLElement => {
	const what = HOOKS[result.hook] || result.hook;
	const said = result.outcome == 'pass' ? 'would pass'
		: result.outcome == 'refuse' ? `would be refused: ${result.reason}`
		: result.outcome == 'done' ? 'ran without errors'
		: `failed: ${result.reason}`;
	const item = el('li', '', `${what}: ${said} (${result.ms} ms)`);
	if (result.outcome == 'error') item.dataset.state = 'bad';
	return item;
};

// The plugins come printed with their settings. Here: how each is doing, trying one, and reading the files again.
const initPlugins = (root: HTMLElement): void => {
	const box = root.querySelector<HTMLElement>('[data-plugins]');
	const msg = box?.querySelector<HTMLElement>('[data-plugins-msg]');
	const button = box?.querySelector<HTMLButtonElement>('[data-plugins-reload]');
	if (!box || !msg || !button) return;

	const domain = box.dataset.domain || '';
	const cards = [...root.querySelectorAll<HTMLElement>('[data-plugin]')];
	const say = (text: string): void => { msg.textContent = text; };

	const load = async (): Promise<void> => {
		let plugins: Plugin[];
		try {
			plugins = (await getJson<{ plugins?: Plugin[] }>(`/api/v2/plugins${domain ? `?domain=${encodeURIComponent(domain)}` : ''}`)).plugins || [];
		} catch (e) {
			const why = e instanceof Error ? e.message : 'The plugins are not available';
			say(why == 'Module is not enabled' ? 'Turn the module on to see how they are doing.' : why);
			return;
		}
		say('');
		for (const card of cards) {
			const plugin = plugins.find(item => item.name == card.dataset.plugin);
			const state = card.querySelector<HTMLElement>('[data-plugin-state]');
			const errors = card.querySelector<HTMLElement>('[data-plugin-errors]');
			if (!plugin || !state || !errors) continue;
			state.textContent = pluginState(plugin);
			state.dataset.state = plugin.state == 'paused' ? 'bad' : '';
			errors.replaceChildren(...plugin.lastErrors.map((failure) => {
				const item = el('li', '', `${new Date(failure.at * 1000).toLocaleString()}, ${(HOOKS[failure.hook] || failure.hook).toLowerCase()}: ${failure.message}`);
				item.dataset.state = 'bad';
				return item;
			}));
		}
		// Files added or removed since the page was made.
		const shown = cards.map(card => card.dataset.plugin);
		if (plugins.length != shown.length || plugins.some(plugin => !shown.includes(plugin.name))) say('The plugins changed since this page was opened. Open it again to see them.');
	};

	for (const card of cards) {
		const test = card.querySelector<HTMLButtonElement>('[data-plugin-test]');
		const results = card.querySelector<HTMLElement>('[data-plugin-results]');
		if (!test || !results) continue;
		test.addEventListener('click', async () => {
			test.disabled = true;
			results.replaceChildren(el('li', '', 'Running…'));
			const answer = await postJson('/api/v2/plugins/test', { name: card.dataset.plugin, domain }, settingsFetch);
			const lines = Array.isArray(answer.data.results) ? answer.data.results as PluginTest[] : [];
			if (answer.ok) results.replaceChildren(...lines.map(testLine));
			else {
				const item = el('li', '', answer.message);
				item.dataset.state = 'bad';
				results.replaceChildren(item);
			}
			test.disabled = false;
			load();
		});
	}

	button.addEventListener('click', async () => {
		button.disabled = true;
		const balloon = toast('Reloading the plugins…', { tone: 'busy' });
		const answer = await postJson('/api/v2/plugins/reload', {}, settingsFetch);
		button.disabled = false;
		if (!answer.ok) return balloon.update(answer.message, 'bad');
		// The page is printed from the plugins: with nothing half edited, it is made again.
		if (root.querySelector('[data-edited]:not([hidden])')) {
			balloon.update('Plugins reloaded. Save or discard your changes and open the page again to see them', 'ok');
			load();
		} else {
			balloon.update('Plugins reloaded', 'ok');
			location.reload();
		}
	});

	root.addEventListener('settings-saved', () => { load(); });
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
