/**
 * What the settings page does before anything is saved: moving between its
 * sections, finding a setting, showing a secret, picking a colour, creating the rules in Cloudflare. Following and saving the changes
 * is the "settings" island.
 */
import { el } from '../lib/dom.js';
import { postJson, refusal } from '../lib/dash-api.js';
import { initReveal } from '../lib/reveal.js';
import { settingsFetch } from '../lib/settings-confirm.js';
import { toast } from '../lib/toast.js';
import { initNavigation } from '../lib/settings-nav.js';
import { initBubbles } from './bubble.js';
import { initColorPickers } from './color-picker.js';
import { initLists } from './list-field.js';
import { initMarkdown } from './markdown-field.js';
import { initOrders } from './order-field.js';
import { initFinder } from './settings-finder.js';
import { initPlugins } from './settings-plugins.js';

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

const initModel = (root: HTMLElement): void => {
	for (const button of root.querySelectorAll<HTMLButtonElement>('[data-llm-try]')) button.addEventListener('click', async () => {
		button.disabled = true;
		const balloon = toast('Asking the model…', { tone: 'busy' });
		const { ok, message } = await postJson('/api/v2/admin/trymodel', { use: button.dataset.llmTry }, settingsFetch);
		balloon.update(message, ok ? 'ok' : 'bad');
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
	initLists(root);
	initOrders(root);
	initMarkdown(root);
	for (const dialog of root.querySelectorAll<HTMLDialogElement>('[data-set-dialog]')) {
		dialog.addEventListener('click', event => {
			if (event.target == dialog || (event.target instanceof Element && event.target.closest('[data-dialog-close]'))) dialog.close();
		});
	}
	initFileTags(root);
	initPlugins(root);
	initWaf(root);
	initModel(root);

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
