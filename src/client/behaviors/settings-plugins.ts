/**
 * The plugins of the settings page: finding one, opening its settings, how each
 * is doing, trying one with what is on the page, and adding or removing files.
 * Their settings are fields of the form like any other (lib/settings-form.ts).
 */
import { el } from '../lib/dom.js';
import { getJson, postJson } from '../lib/dash-api.js';
import { settingsFetch } from '../lib/settings-confirm.js';
import { valueOf } from '../lib/settings-form.js';
import { keepToast, toast } from '../lib/toast.js';
import { sizeText } from '../../lib/frontend/size.js';

interface PluginFailure { at: number; hook: string; message: string }
interface Plugin {
	name: string; state: string; enabled: boolean; onError: string; pausedFor: number;
	calls: number; refused: number; errors: number; timeouts: number; dropped: number; averageMs: number;
	lastErrors: PluginFailure[];
}
interface PluginTest { hook: string; outcome: string; reason: string; note?: string; ms: number }

const MAX_BYTES = 256 * 1024;

const HOOKS: { [hook: string]: string } = {
	'upload.before': 'An upload', 'event.before': 'A relay event', 'register.before': 'A registration',
	'upload.after': 'After an upload', 'event.after': 'After a relay event', 'register.after': 'After a registration', 'report.after': 'After a report',
};

const count = (n: number, one: string, many: string = `${one}s`): string => `${n.toLocaleString()} ${n == 1 ? one : many}`;

// How a plugin is doing, in a sentence or two.
const pluginState = (plugin: Plugin): string => {
	const parts: string[] = [];
	if (plugin.state == 'paused') {
		parts.push(`Paused, it failed several times in a row. Meanwhile ${plugin.onError == 'allow' ? 'what it checks is let through' : 'what it checks is refused'}. It is tried again in ${count(plugin.pausedFor, 'second')}.`);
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

// The same in a few words, for its tile.
const pluginBrief = (plugin: Plugin): string => {
	if (plugin.state == 'broken') return "Can't be used";
	if (plugin.state == 'paused') return 'Paused, it keeps failing';
	if (!plugin.enabled) return 'Off';
	const failed = plugin.errors + plugin.timeouts;
	if (plugin.calls == 0) return 'On, nothing yet';
	return `${count(plugin.calls, 'call')}, ${plugin.refused.toLocaleString()} refused${failed > 0 ? `, ${failed.toLocaleString()} failed` : ''}`;
};

const testLine = (result: PluginTest): HTMLElement => {
	const says = { pass: 'It would pass', refuse: 'It would be refused', done: 'It ran without errors' }[result.outcome] || 'It failed';
	const item = el('li');
	item.dataset.state = result.outcome == 'pass' || result.outcome == 'done' ? 'ok' : 'bad';
	const head = el('p');
	head.append(el('span', '', HOOKS[result.hook] || result.hook), el('strong', '', says), el('small', '', `${result.ms} ms`));
	item.append(head);
	if (result.note) item.append(el('p', '', `${result.note}.`));
	if (result.reason) item.append(el('p', '', result.outcome == 'refuse' ? `Whoever sent it reads “${result.reason}”.` : result.reason));
	return item;
};

// Its settings as they are on the page. A secret not typed again is left to the stored one.
const typedSettings = (card: HTMLElement): { [key: string]: string } => {
	const base = `plugins.list.${card.dataset.plugin}.settings.`;
	const typed: { [key: string]: string } = {};
	for (const row of card.querySelectorAll<HTMLElement>('[data-field]')) {
		const key = row.dataset.field || '';
		if (!key.startsWith(base)) continue;
		const value = valueOf(key);
		if (row.dataset.kind == 'password' && value == '') continue;
		typed[key.slice(base.length)] = value;
	}
	return typed;
};

const tryWith = (card: HTMLElement): { [key: string]: unknown } => {
	const given: { [key: string]: unknown } = {};
	for (const control of card.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-try]')) {
		const what = control.dataset.try || '';
		const value = control.value.trim();
		if (what == 'who') given.stranger = value == 'stranger';
		else if (what == 'size') given.size = Math.max(Number(value) || 0, 0) * 1024 * 1024;
		else if (value != '') given[what] = value;
	}
	return given;
};

const wireTry = (card: HTMLElement, domain: string): void => {
	const button = card.querySelector<HTMLButtonElement>('[data-plugin-test]');
	const results = card.querySelector<HTMLElement>('[data-plugin-results]');
	if (!button || !results) return;
	button.addEventListener('click', async () => {
		if (button.disabled) return;
		button.disabled = true;
		results.replaceChildren(el('li', '', 'Trying…'));
		const answer = await postJson('/api/v2/plugins/test', { name: card.dataset.plugin, domain, settings: typedSettings(card), with: tryWith(card) }, settingsFetch);
		const lines = Array.isArray(answer.data.results) ? answer.data.results as PluginTest[] : [];
		if (answer.ok) results.replaceChildren(...lines.map(testLine));
		else {
			const item = el('li', '', answer.message);
			item.dataset.state = 'bad';
			results.replaceChildren(item);
		}
		button.disabled = false;
	});
	// Enter here tries it, it doesn't send the form of the page.
	card.querySelector('[data-plugin-try]')?.addEventListener('keydown', e => {
		if (!(e instanceof KeyboardEvent) || e.key != 'Enter' || !(e.target instanceof HTMLInputElement)) return;
		e.preventDefault();
		button.click();
	});
};

const edited = (root: HTMLElement): boolean => root.querySelector('[data-edited]:not([hidden])') != null;

// The page is printed from the plugins there are: made again, unless something in it is half edited.
const again = (root: HTMLElement, said: string): void => {
	if (edited(root)) { toast(`${said}. Save or discard your changes and open the page again to see it`, { tone: 'ok' }); return; }
	keepToast(said);
	location.reload();
};

const wireRemove = (card: HTMLElement, root: HTMLElement): void => {
	const button = card.querySelector<HTMLButtonElement>('[data-plugin-remove]');
	const msg = card.querySelector<HTMLElement>('[data-plugin-remove-msg]');
	if (!button || !msg) return;
	button.addEventListener('click', async () => {
		if (button.dataset.sure == undefined) {
			button.dataset.sure = '';
			button.textContent = 'Yes, remove it';
			return;
		}
		button.disabled = true;
		const answer = await postJson('/api/v2/plugins/remove', { name: card.dataset.plugin }, settingsFetch);
		button.disabled = false;
		if (answer.ok) { card.querySelector('dialog')?.close(); again(root, answer.message); return; }
		msg.textContent = answer.message;
		delete button.dataset.sure;
		button.textContent = 'Remove this plugin';
	});
};

const wireAdd = (root: HTMLElement): void => {
	const dialog = root.querySelector<HTMLDialogElement>('[data-plugin-add]');
	const find = <T extends HTMLElement>(name: string): T | null => dialog?.querySelector<T>(`[data-add-${name}]`) || null;
	const [drop, input, go, msg] = [find('drop'), find<HTMLInputElement>('file'), find<HTMLButtonElement>('go'), find('msg')];
	const [name, size, codeBox, code] = [find('name'), find('size'), find('code-box'), find('code')];
	if (!dialog || !drop || !input || !go || !msg || !name || !size || !codeBox || !code) return;

	let picked: { name: string; code: string } | null = null;
	let replace = false;
	const say = (text: string): void => { msg.textContent = text; };

	const pick = async (file: File | undefined): Promise<void> => {
		if (!file) return;
		picked = null;
		replace = false;
		go.textContent = 'Add it';
		go.disabled = true;
		codeBox.hidden = true;
		say('');
		name.textContent = file.name;
		size.textContent = sizeText(file.size);
		if (!/^[A-Za-z0-9_-]{1,60}\.js$/i.test(file.name)) return say('The name of the file can have letters, numbers, - and _, and ends in .js');
		if (file.size > MAX_BYTES) return say('A plugin can be up to 256 KB');
		picked = { name: file.name, code: await file.text() };
		code.textContent = picked.code;
		codeBox.hidden = false;
		go.disabled = false;
	};

	root.querySelector('[data-plugins-add]')?.addEventListener('click', () => dialog.showModal());
	input.addEventListener('change', () => { pick(input.files?.[0]); input.value = ''; });
	for (const type of ['dragenter', 'dragover'] as const) drop.addEventListener(type, e => { e.preventDefault(); drop.dataset.over = ''; });
	drop.addEventListener('dragleave', () => { delete drop.dataset.over; });
	drop.addEventListener('drop', e => { e.preventDefault(); delete drop.dataset.over; pick(e.dataTransfer?.files[0]); });

	go.addEventListener('click', async () => {
		if (!picked || go.disabled) return;
		go.disabled = true;
		say('');
		const answer = await postJson('/api/v2/plugins/add', { ...picked, replace }, settingsFetch);
		go.disabled = false;
		if (answer.ok) { dialog.close(); again(root, answer.message); return; }
		if (answer.data.exists === true) {
			replace = true;
			go.textContent = 'Replace it';
			say(`${answer.message}. Replacing it keeps the one there is as ${picked.name}.old`);
			return;
		}
		say(answer.message);
	});
};

/**
 * Wires the plugins section.
 * @param root - The settings page.
 */
const initPlugins = (root: HTMLElement): void => {
	const box = root.querySelector<HTMLElement>('[data-plugins]');
	const section = box?.closest<HTMLElement>('[data-section]');
	const msg = section?.querySelector<HTMLElement>('[data-plugins-msg]');
	const reload = section?.querySelector<HTMLButtonElement>('[data-plugins-reload]');
	if (!box || !section || !msg || !reload) return;

	const domain = box.dataset.domain || '';
	const cards = [...section.querySelectorAll<HTMLElement>('[data-plugin]')];

	const load = async (): Promise<void> => {
		let plugins: Plugin[];
		try {
			plugins = (await getJson<{ plugins?: Plugin[] }>(`/api/v2/plugins${domain ? `?domain=${encodeURIComponent(domain)}` : ''}`)).plugins || [];
		} catch (e) {
			const why = e instanceof Error ? e.message : 'The plugins are not available';
			msg.textContent = why == 'Module is not enabled' ? 'Turn the module on to see how they are doing.' : why;
			return;
		}
		msg.textContent = '';
		for (const card of cards) {
			const plugin = plugins.find(item => item.name == card.dataset.plugin);
			const state = card.querySelector<HTMLElement>('[data-plugin-state]');
			const brief = card.querySelector<HTMLElement>('[data-plugin-brief]');
			const errors = card.querySelector<HTMLElement>('[data-plugin-errors]');
			if (!plugin || !state || !brief || !errors) continue;
			const bad = plugin.state == 'paused' || plugin.state == 'broken' ? 'bad' : '';
			brief.textContent = pluginBrief(plugin);
			brief.dataset.state = bad;
			state.textContent = pluginState(plugin);
			state.dataset.state = bad;
			errors.replaceChildren(...plugin.lastErrors.map((failure) => {
				const item = el('li', '', `${new Date(failure.at * 1000).toLocaleString()}, ${(HOOKS[failure.hook] || failure.hook).toLowerCase()}: ${failure.message}`);
				item.dataset.state = 'bad';
				return item;
			}));
		}
		// Files added or removed since the page was made.
		if (plugins.length != cards.length) msg.textContent = 'The plugins changed since this page was opened. Open it again to see them.';
	};

	const finder = box.querySelector<HTMLInputElement>('[data-plugins-find]');
	const total = box.querySelector<HTMLElement>('[data-plugins-count]');
	const none = section.querySelector<HTMLElement>('[data-plugins-none]');
	const search = (): void => {
		const words = (finder?.value || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
		let shown = 0;
		for (const card of cards) {
			const there = words.every(word => (card.dataset.find || '').includes(word));
			card.hidden = !there;
			if (there) shown++;
		}
		if (total) total.textContent = words.length > 0 ? `${shown} of ${cards.length}` : String(cards.length);
		if (none) none.hidden = shown > 0;
	};
	finder?.addEventListener('input', e => { e.stopPropagation(); search(); });
	finder?.addEventListener('keydown', e => { if (e.key == 'Enter') e.preventDefault(); });
	search();

	section.addEventListener('click', e => {
		const target = e.target instanceof Element ? e.target : null;
		if (target?.closest('[data-plugin-open]')) target.closest('[data-plugin]')?.querySelector('dialog')?.showModal();
		// The dialog itself is what is clicked around its content.
		else if (target?.closest('[data-dialog-close]') || target?.matches('dialog.nc-plg-dialog')) target.closest('dialog')?.close();
	});
	// Ctrl+S opens the review of the changes, which is under the dialog.
	document.addEventListener('keydown', e => {
		if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() == 's') section.querySelector<HTMLDialogElement>('dialog[open]')?.close();
	}, true);

	for (const card of cards) {
		wireTry(card, domain);
		wireRemove(card, root);
	}
	wireAdd(root);

	reload.addEventListener('click', async () => {
		reload.disabled = true;
		const balloon = toast('Reloading the plugins…', { tone: 'busy' });
		const answer = await postJson('/api/v2/plugins/reload', {}, settingsFetch);
		reload.disabled = false;
		if (!answer.ok) return balloon.update(answer.message, 'bad');
		balloon.close();
		again(root, 'Plugins reloaded');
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

export { initPlugins };
