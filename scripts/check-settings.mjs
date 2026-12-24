// Parity of the settings pages, old against new, and what a save does to
// config/local.json.
//   node scripts/check-settings.mjs            render both sets of templates with the same
//                                              config and compare every control (after tsc)
//   node scripts/check-settings.mjs snapshot   keep a copy of config/local.json
//   node scripts/check-settings.mjs compare    list what changed in config/local.json since
// The first is the gate: no field of the old page may be missing, hold another
// value or be locked differently in the new one; a page must open with nothing
// to save; and saving a field with the value it already has must leave the
// file exactly as it was, types included. Secrets are the exception: the new
// pages never print them, and an empty field keeps what is stored.
import * as esbuild from 'esbuild';
import ejs from 'ejs';
import { copyFileSync, existsSync, readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOCAL = path.join(root, 'config/local.json');
const SNAPSHOT = `${LOCAL}.snapshot`;
const TENANT = 'tenant.example';

// Differences that are meant. Anything else fails.
const EXPECTED = {
	'appearance.pages.login.noindex': 'new: the old Login tab carried the relay switch by mistake',
	'appearance.accentColor': 'new: the accent has its own setting',
	'media.quota.enabled': 'new: storage quota',
	'media.quota.anonymousGB': 'new: storage quota',
	'media.quota.registeredGB': 'new: storage quota',
	'media.quota.pricePerGbMonth': 'new: storage quota',
};
// Left out on purpose: only the pages of the old layout paint the gradient.
const GONE = /^appearance\.dynamicbackground\./;

const clone = (value) => JSON.parse(JSON.stringify(value));
const isObject = (value) => value != null && typeof value == 'object' && !Array.isArray(value);

// Every leaf that differs between two configs, as dotted paths.
const diff = (a, b, prefix = '') => {
	const out = [];
	for (const key of new Set([...Object.keys(a || {}), ...Object.keys(b || {})])) {
		const where = prefix ? `${prefix}.${key}` : key;
		const left = a?.[key], right = b?.[key];
		if (isObject(left) && isObject(right)) out.push(...diff(left, right, where));
		else if (JSON.stringify(left) !== JSON.stringify(right)) out.push(`${where}: ${JSON.stringify(left)} -> ${JSON.stringify(right)}`);
	}
	return out;
};

if (process.argv[2] == 'snapshot') {
	copyFileSync(LOCAL, SNAPSHOT);
	console.log(`check-settings - kept ${path.relative(root, SNAPSHOT)}`);
	process.exit(0);
}
if (process.argv[2] == 'compare') {
	if (!existsSync(SNAPSHOT)) { console.error('check-settings - no snapshot yet: run "snapshot" first'); process.exit(1); }
	const changes = diff(JSON.parse(readFileSync(SNAPSHOT, 'utf8')), JSON.parse(readFileSync(LOCAL, 'utf8')));
	console.log(changes.length == 0 ? 'check-settings - config/local.json is unchanged' : `check-settings - ${changes.length} keys changed:\n  ${changes.join('\n  ')}`);
	process.exit(changes.length == 0 ? 0 : 1);
}

if (!existsSync(path.join(root, 'dist/interfaces/config.js'))) {
	console.error('check-settings - dist/ is missing: run tsc first');
	process.exit(1);
}
const load = (file) => import(pathToFileURL(path.join(root, file)).href);
const { defaultConfig } = await load('dist/interfaces/config.js');
const { dynamicbackgroundThemes, particles } = await load('dist/interfaces/appearance.js');
const { settingsSections } = await load('dist/lib/frontend/admin.js');
const { moduleWords } = await load('dist/lib/frontend/modules.js');
const { settingProblem } = await load('dist/lib/config/validate.js');

// The client's own rule for what goes to the server, compiled on the spot.
const bundled = await esbuild.build({ entryPoints: [path.join(root, 'src/client/lib/settings-values.ts')], bundle: true, format: 'esm', write: false, logLevel: 'silent' });
const { wireValue } = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`);

// A config with something in every kind of field, and a tenant that overrides a few.
const globalConfig = clone(defaultConfig);
globalConfig.multiTenancy = true;
globalConfig.server.host = 'global.example';
globalConfig.appearance.siteName = 'Global <site> & "name"';
globalConfig.logger.sendPubkey = 'ab'.repeat(32);
const SECRET = 'c0ffee'.repeat(8);
globalConfig.server.secretKey = SECRET;
globalConfig.database.password = SECRET;
const overrides = {
	appearance: { siteName: 'Tenant', dynamicbackground: { color1: '#00AA55', color2Percent: '40%' }, pages: { home: { pageTitle: 'Tenant home', noindex: true }, relay: { intro: 'Two lines\nof text' } } },
	register: { minUsernameLength: 2, requireinvite: true },
	relay: { description: 'Tenant relay', language_tags: ['ca'], limitation: { auth_required: true, max_filters: 5 } },
	media: { maxMBfilesize: 50, transform: { enabled: false } },
	payments: { satoshi: { mediaMaxSatoshi: 21 } },
	server: { availableModules: { relay: { enabled: !defaultConfig.server.availableModules.relay.enabled } } },
};
const merge = (base, over) => {
	if (over === undefined) return base;
	if (!isObject(base) || !isObject(over)) return over;
	const out = { ...base };
	for (const key of Object.keys(over)) out[key] = merge(base[key], over[key]);
	return out;
};

const localsFor = (domain) => {
	const scoped = domain ? merge(globalConfig, overrides) : globalConfig;
	const pick = (config) => ({ ...config, legal: config.server.legal });
	return {
		selectedDomain: domain,
		globalConfig: pick(globalConfig),
		domainConfig: pick(scoped),
		availableModules: globalConfig.server.availableModules,
		activeModules: [],
		moduleWords,
		domainsList: [TENANT],
		settingsLookAndFeelThemes: dynamicbackgroundThemes,
		settingsLookAndFeelParticles: particles,
	};
};

const attr = (tag, name) => {
	const found = new RegExp(`\\s${name}="([^"]*)"`).exec(tag);
	return found ? found[1].replace(/&quot;|&#34;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;/g, "'").replace(/&amp;/g, '&') : null;
};
const has = (tag, name) => new RegExp(`\\s${name}(?=[\\s=>/])`).test(tag);
const unescape = (text) => text.replace(/&quot;|&#34;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;/g, "'").replace(/&amp;/g, '&');

// Every named control of a rendered page: its kind, the value it shows and whether it is locked.
const controlsOf = (html) => {
	const found = new Map();
	const add = (name, control) => { if (name && !name.startsWith('reset-') && !found.has(name)) found.set(name, control); };
	html = html.replace(/<script[\s\S]*?<\/script>/g, '');
	for (const m of html.matchAll(/<select\b[^>]*>[\s\S]*?<\/select>/g)) {
		const tag = /<select\b[^>]*>/.exec(m[0])[0];
		const options = [...m[0].matchAll(/<option\b[^>]*>/g)].map(o => o[0]);
		// What the browser shows: the option marked selected, or the first one.
		const selected = options.find(o => has(o, 'selected')) || options[0] || '';
		add(attr(tag, 'name'), { kind: 'select', value: attr(selected, 'value') ?? '', disabled: has(tag, 'disabled'), initial: attr(tag, 'data-initial'), type: attr(tag, 'data-type') });
	}
	for (const m of html.matchAll(/<textarea\b[^>]*>([\s\S]*?)<\/textarea>/g)) {
		const tag = /<textarea\b[^>]*>/.exec(m[0])[0];
		add(attr(tag, 'name'), { kind: 'text', value: unescape(m[1]), disabled: has(tag, 'disabled'), initial: attr(tag, 'data-initial'), type: attr(tag, 'data-type') });
	}
	for (const m of html.matchAll(/<input\b[^>]*>/g)) {
		const tag = m[0];
		const type = attr(tag, 'type') || 'text';
		if (type == 'range' || (attr(tag, 'id') || '').endsWith('.default')) continue;
		const kind = type == 'checkbox' ? 'checkbox' : type == 'file' ? 'file' : type == 'color' ? 'color' : type == 'password' ? 'secret' : 'text';
		const value = kind == 'checkbox' ? String(has(tag, 'checked')) : kind == 'file' ? '' : attr(tag, 'value') ?? '';
		add(attr(tag, 'name'), { kind, value, disabled: has(tag, 'disabled'), initial: attr(tag, 'data-initial'), type: attr(tag, 'data-type') });
	}
	return found;
};

const render = (file, locals) => ejs.renderFile(path.join(root, file), locals, { root: path.join(root, 'src/pages'), views: [path.join(root, 'src/pages')] });

// Old sections, by the template that held them. The plugins one also draws a
// dashboard table that needs a browser; only its form matters here.
const LEGACY = ['appearance', 'server', 'database', 'modules', 'logging', 'notifications', 'security', 'storage', 'register', 'media', 'payments', 'plugins', 'relay', 'legal'];
const renderLegacy = async (locals) => {
	const all = new Map();
	for (const name of LEGACY) {
		let source = readFileSync(path.join(root, `src/pages/components/settings/${name}.ejs`), 'utf8');
		if (name == 'plugins') source = source.replace(/<%- include\('\.\.\/table'[\s\S]*?%>/, '');
		const html = ejs.render(source, locals, { filename: path.join(root, `src/pages/components/settings/${name}.ejs`) });
		for (const [key, control] of controlsOf(html)) if (!all.has(key)) all.set(key, control);
	}
	all.delete('plugins.reload');
	return all;
};
const renderNew = async (locals) => {
	const all = new Map();
	for (const section of settingsSections) {
		const html = await render(`src/pages/components/admin/settings/${section.slug}.ejs`, locals);
		if (html.includes(SECRET)) problems.push(`${section.slug} prints a stored secret`);
		for (const [key, control] of controlsOf(html)) {
			if (all.has(key)) problems.push(`${key} is rendered twice (again in ${section.slug})`);
			all.set(key, { ...control, section: section.slug });
		}
	}
	return all;
};

// What updateLocalConfigKey does with a saved key.
const setKey = (config, name, value) => {
	const parts = name.split('.');
	let at = config;
	for (let i = 0; i < parts.length - 1; i++) {
		if (!at[parts[i]]) at[parts[i]] = {};
		at = at[parts[i]];
	}
	at[parts[parts.length - 1]] = value;
};

const problems = [];
const notes = [];
let total = 0;

for (const domain of [null, TENANT]) {
	const scope = domain ? 'tenant' : 'global';
	const locals = localsFor(domain);
	const before = await renderLegacy(locals);
	const after = await renderNew(locals);
	if (!domain) total = after.size;

	for (const [name, old] of before) {
		const now = after.get(name);
		if (!now && GONE.test(name)) continue;
		if (!now) { problems.push(`[${scope}] ${name} has no control in the new pages`); continue; }
		if (old.kind == 'file') continue;
		if (now.kind == 'secret') {
			if (now.value != '') problems.push(`[${scope}] ${name} opens with a value: a secret must open empty`);
			if (old.disabled != now.disabled) problems.push(`[${scope}] ${name} is ${now.disabled ? 'locked' : 'editable'}, the old page had it ${old.disabled ? 'locked' : 'editable'}`);
			continue;
		}
		// The old select fell back to its first option when the stored value wasn't a string.
		const oldValue = old.kind == 'select' && old.value != now.value ? null : old.value;
		if (oldValue == null) notes.push(`[${scope}] ${name}: the old select showed "${old.value}" for a stored "${now.value}"`);
		else if (old.kind == 'color' ? oldValue.toLowerCase() != now.value.toLowerCase() : oldValue != now.value) problems.push(`[${scope}] ${name} shows "${now.value}", the old page showed "${oldValue}"`);
		if (old.disabled != now.disabled) problems.push(`[${scope}] ${name} is ${now.disabled ? 'locked' : 'editable'}, the old page had it ${old.disabled ? 'locked' : 'editable'}`);
	}
	for (const name of after.keys()) {
		if (before.has(name)) continue;
		if (EXPECTED[name]) { if (!domain) notes.push(`${name}: ${EXPECTED[name]}`); }
		else problems.push(`[${scope}] ${name} is new and not listed as expected`);
	}

	// A page that opens with something to save would write it on the first Apply.
	const saved = clone(domain ? merge(globalConfig, overrides) : globalConfig);
	const reference = clone(saved);
	for (const [name, control] of after) {
		if (control.initial == null) { problems.push(`[${scope}] ${name} is not tracked (no data-initial)`); continue; }
		if (control.kind == 'file' || control.kind == 'secret' || control.disabled) continue;
		const shown = control.kind == 'color' ? control.value.toLowerCase() : control.value;
		const initial = control.kind == 'color' ? control.initial.toLowerCase() : control.initial;
		if (shown != initial) problems.push(`[${scope}] ${name} opens already changed: "${control.initial}" -> "${control.value}"`);
		// Saving it as it is must not move the file, type included.
		const parts = name.split('.');
		let stored = reference;
		for (const part of parts) stored = stored?.[part];
		if (stored === undefined) continue;
		const wire = wireValue(control.kind == 'checkbox' ? 'checkbox' : 'text', control.initial, control.type || '');
		// Same value the server would be asked to take: it can't refuse what it already holds.
		const refused = settingProblem(name, name.split('.').reduce((at, part) => at?.[part], globalConfig), wire);
		if (refused != '') problems.push(`[${scope}] the server refuses the value ${name} holds: ${refused}`);
		setKey(saved, name, wire);
	}
	const moved = diff(reference, saved);
	for (const line of moved) problems.push(`[${scope}] saving without changes would rewrite ${line}`);
}

for (const note of notes) console.log(`  note  ${note}`);
if (problems.length > 0) {
	console.error(`check-settings - ${problems.length} problems:`);
	for (const problem of problems) console.error(`  ${problem}`);
	process.exit(1);
}
console.log(`check-settings - ${total} fields in ${settingsSections.length} sections match the old page, global and per tenant; a save without changes leaves local.json as it was`);
