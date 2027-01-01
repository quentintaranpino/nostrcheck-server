import { describe, it, expect } from 'vitest';
import ejs from 'ejs';
import path from 'path';
import { defaultConfig } from '../src/interfaces/config.js';
import { settingProblem, settingValue } from '../src/lib/config/validate.js';
import { settingsSections } from '../src/lib/frontend/admin.js';
import { allGroups, definitions, findSetting, sectionOf } from '../src/lib/frontend/settings/index.js';
import type { Setting } from '../src/lib/frontend/settings/types.js';
import { settingsView } from '../src/lib/frontend/settings/view.js';
import type { FieldView } from '../src/lib/frontend/settings/view.js';
import { fillSnippets, snippetValues, unknownSnippets } from '../src/lib/frontend/settings/snippets.js';
import { conditionsFor, failing } from '../src/lib/frontend/settings/when.js';
import { inWords } from '../src/lib/frontend/settings/words.js';
import { SETTINGS } from '../src/lib/frontend/settings/docs.js';
import { wireValue } from '../src/client/lib/settings-values.js';

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const at = (config: any, key: string): any => key.split('.').reduce((from, part) => from?.[part], config);
const put = (config: any, key: string, value: unknown): void => {
	const parts = key.split('.');
	const last = parts.pop() as string;
	parts.reduce((from, part) => from[part] ??= {}, config)[last] = value;
};

const SECRET = 'c0ffee'.repeat(8);
const config: any = clone(defaultConfig);
config.appearance.siteName = 'Global <site> & "name"';
// Off by default, and some settings are only there with it on.
config.server.availableModules.relay.enabled = true;

const settings = (): Setting[] => allGroups(config).flatMap(group => group.fields);

// The settings of 0.8.0 before each had a definition: none can be lost or change its key.
const PAGES = ['cdn', 'dashboard', 'directory', 'docs', 'gallery', 'home', 'legal', 'login', 'privacy', 'profile', 'register', 'relay', 'settings', 'tools', 'tos'];
const under = (prefix: string, names: string): string[] => names.split(' ').map(name => `${prefix}.${name}`);
const BEFORE = [
	...PAGES.flatMap(page => under(`appearance.pages.${page}`, 'title description noindex')),
	...['home', 'relay'].flatMap(page => under(`appearance.pages.${page}`, 'pageTitle pageSubtitle intro')),
	...under('appearance', 'accentColor server.logo.dark server.logo.light siteName'),
	'autoLogin', 'environment', 'multiTenancy', 'redis.expireTime', 'plugins.path',
	...under('database', 'database host password user'),
	...under('logger', 'minLevel sendDM sendPubkey'),
	...under('media', 'allowPublicUploads cdnCacheSeconds maxInputPixels maxMBfilesize reports.enabled returnURL useCDNPrefix'),
	...under('media.mediainspector', 'enabled type local.modelName local.strictness remote.apikey remote.endpoint'),
	...under('media.quota', 'anonymousGB enabled maxPaidGB pricePerGbMonth registeredGB'),
	...under('media.transform', 'enabled media.image.height media.image.width media.video.height media.video.width'),
	...under('notifications', 'dedupeWindow enabled maxPerMinute reporter.enabled retries timeout webhook.secret webhook.url'),
	...under('notifications.events', 'banned banned_hash_reupload csam_report illegal_report'),
	...under('payments', 'LNAddress allowUnpaidUploads invoicePaidInterval paymentProvider sendMessageToPubkey'),
	...under('payments', 'paymentProviders.lnbits.nodeUrl paymentProviders.lnbits.readKey paymentProviders.nwc.url'),
	...under('payments.satoshi', 'balanceMaxSatoshi mediaMaxSatoshi registerMaxSatoshi'),
	...under('register', 'maxUsernameLength minPasswordLength minUsernameLength requireinvite'),
	...under('relay', 'contact description feedHiddenTags feedHideSensitive icon isolated language_tags tags workers'),
	...under('relay.limitation', 'auth_required created_at_lower_limit created_at_upper_limit max_content_length max_event_tags max_filters max_limit max_message_length max_subid_length max_subscriptions min_pow_difficulty'),
	...under('security', 'maxDefaultRequestMinute media.maxUploadsMinute register.maxRegisterDay relay.maxMessageMinute'),
	...under('security.cloudflare', 'accountId apiToken enabled listName'),
	...'admin domains frontend lightning media nostraddress payments plugins register relay security verify'.split(' ').map(name => `server.availableModules.${name}.enabled`),
	...under('server', 'host pubkey secretKey updateSource'),
	...under('server.legal', 'address company country email entityType jurisdiction phone vat'),
	...under('storage', 'type local.mediaPath local.tempPath'),
	...under('storage.remote', 'accessKeyId bucketName endpoint region secretAccessKey'),
];
// They could be edited, without any effect.
const DROPPED = ['appearance.pages.profile.title', 'appearance.pages.profile.description', 'appearance.pages.dashboard.noindex', 'appearance.pages.settings.noindex',
	// Always on.
	...under('server.availableModules', 'admin.enabled domains.enabled security.enabled verify.enabled'),
	// Only for whoever still uses the inspector of before.
	'media.mediainspector.remote.apikey', 'media.mediainspector.remote.endpoint'];
const ADDED = [...under('server.backups', 'enabled every time relay database settings files unreviewed folder daily weekly monthly minFreeGB locked password'), 'security.doubts.type', 'security.doubts.relays', ...under('security.doubts.llm', 'endpoint model apikey dailyLimit guide'), ...under('media.mediainspector.llm', 'endpoint model apikey dailyLimit guide'), 'server.statusPage', 'security.register.maxFreeRegisterMonth', 'security.relay.maxMessageBurst', 'security.doubts.enabled',
	...under('register.addresses', 'relays ownRelay reserved domainKey'),
	'register.invitesPerUser', 'register.assistants', 'register.offerRelay', 'register.offerFiles', 'payments.satoshi.registerMinSatoshi', 'relay.url', 'relay.dmMaxPerDay', 'relay.limitation.restricted_writes',
	'relay.readyNotes', 'appearance.pages.docs.enabled', 'appearance.pages.tools.enabled', ...under('appearance.pages.converter', 'enabled title description noindex'), 'appearance.pages.register.enabled', 'appearance.pages.gallery.enabled',
	'appearance.pages.cdn.enabled', 'appearance.pages.directory.enabled', 'appearance.pages.relay.enabled',
	...under('appearance', 'theme colorMode sectionColors mediaColor relayColor identityColor paymentsColor background fonts corners homeCover galleryLayout galleryHours directoryLayout directoryOrder relayLayout relayOrder homeSections homeBlockText homeBlockLayout site.icon home.cover'),
];

describe('the definition of the settings', () => {
	it('has the settings of before, those added and nothing else', () => {
		expect(BEFORE.length).toBe(177);
		expect(settings().map(setting => setting.key).sort()).toEqual([...BEFORE.filter(key => !DROPPED.includes(key)), ...ADDED].sort());
	});
	it('has every section of the side bar', () => {
		expect(Object.keys(definitions).sort()).toEqual(settingsSections.map(section => section.slug).sort());
	});
	it('is about keys that exist in the default config', () => {
		for (const setting of settings()) if (setting.type != 'file') expect(at(defaultConfig, setting.key), setting.key).not.toBe(undefined);
	});
	it('accepts what the default config holds, unless it comes empty', () => {
		for (const setting of settings()) {
			if (setting.type == 'file' || setting.type == 'fixed') continue;
			const value = settingValue(setting, at(defaultConfig, setting.key));
			if (value !== '') expect(settingProblem(setting, value), setting.key).toBe('');
		}
	});
	it('depends only on settings that exist', () => {
		const keys = settings().map(setting => setting.key);
		for (const group of allGroups(config)) for (const when of [group.when, ...group.fields.map(field => field.when)]) if (when) expect(keys).toContain(when.key);
	});
	it('keeps the help short', () => {
		for (const setting of settings()) expect((setting.help || '').length, setting.key).toBeLessThan(110);
	});
});

const viewOf = (over: any = {}, domain: string | null = null, own: any = {}): Map<string, FieldView> => {
	const merged = clone(config);
	for (const key of Object.keys(over)) put(merged, key, over[key]);
	const view = settingsView({ domain, config: merged, read: key => own[key] ?? at(merged, key), own: key => key in own });
	return new Map(view.flatMap(section => section.groups).flatMap(group => group.fields).map(field => [field.key, field]));
};
const hidden = (view: Map<string, FieldView>, key: string): boolean => (view.get(key) as FieldView).hidden;

describe('when', () => {
	it('shows the wallet that is chosen and not the other', () => {
		const lnbits = viewOf({ 'payments.paymentProvider': 'lnbits' });
		expect(hidden(lnbits, 'payments.paymentProviders.lnbits.readKey')).toBe(false);
		expect(hidden(lnbits, 'payments.paymentProviders.nwc.url')).toBe(true);
		const nwc = viewOf({ 'payments.paymentProvider': 'nwc' });
		expect(hidden(nwc, 'payments.paymentProviders.lnbits.readKey')).toBe(true);
		expect(hidden(nwc, 'payments.paymentProviders.nwc.url')).toBe(false);
		// No invoices without it, with either wallet.
		expect(hidden(nwc, 'payments.LNAddress') || hidden(lnbits, 'payments.LNAddress')).toBe(false);
	});
	it('counts the condition of the one it depends on', () => {
		const key = 'media.mediainspector.local.modelName';
		expect(hidden(viewOf({ 'media.mediainspector.enabled': false, 'media.mediainspector.type': 'local' }), key)).toBe(true);
		expect(hidden(viewOf({ 'media.mediainspector.enabled': true, 'media.mediainspector.type': 'local' }), key)).toBe(false);
		expect(hidden(viewOf({ 'media.mediainspector.enabled': true, 'media.mediainspector.type': 'remote' }), key)).toBe(true);
	});
	it('"not" is the other way round', () => {
		const key = 'notifications.webhook.secret';
		expect(hidden(viewOf({ 'notifications.enabled': true, 'notifications.webhook.url': '' }), key)).toBe(true);
		expect(hidden(viewOf({ 'notifications.enabled': true, 'notifications.webhook.url': 'https://a.b' }), key)).toBe(false);
		expect(hidden(viewOf({ 'notifications.enabled': false, 'notifications.webhook.url': 'https://a.b' }), key)).toBe(true);
	});
	it('follows the value of the domain being edited, its own or the global one', () => {
		const key = 'media.transform.media.image.width';
		expect(hidden(viewOf({ 'media.transform.enabled': true }, 'a.test', { 'media.transform.enabled': false }), key)).toBe(true);
		expect(hidden(viewOf({ 'media.transform.enabled': false }, 'a.test'), key)).toBe(true);
		expect(hidden(viewOf({ 'media.transform.enabled': true }, 'a.test'), key)).toBe(false);
	});
	it('leaves what is used either way', () => {
		for (const type of ['local', 'remote']) expect(hidden(viewOf({ 'storage.type': type }), 'storage.local.tempPath')).toBe(false);
	});
	it('says first the condition that is further out, and ends when two depend on each other', () => {
		const conditions = conditionsFor([{ key: 'media.mediainspector.type', is: 'local' }], allGroups(config));
		expect(failing(conditions, () => '')?.key).toBe('media.mediainspector.enabled');
		const loop = [{ fields: [
			{ key: 'a', type: 'text' as const, label: 'A', when: { key: 'b', is: 1 } },
			{ key: 'b', type: 'text' as const, label: 'B', when: { key: 'a', is: 1 } },
		] }];
		expect(conditionsFor([{ key: 'a', is: 1 }], loop).map(condition => condition.key).sort()).toEqual(['a', 'b']);
	});
});

const PAGES_DIR = path.resolve('src/pages');
const html = async (over: any = {}, domain: string | null = null, own: any = {}, uploaded: string[] = []): Promise<string> => {
	const merged = clone(config);
	for (const key of Object.keys(over)) put(merged, key, over[key]);
	const sections = settingsView({ domain, config: merged, read: key => own[key] ?? at(merged, key), own: key => key in own, uploaded: key => uploaded.includes(key) });
	const parts = await Promise.all(sections.map(section => ejs.renderFile(path.join(PAGES_DIR, 'components/admin/section.ejs'), { section, current: 'server', domain, multiTenancy: domain != null, asset: (name: string) => `/static/${name}` })));
	return parts.join('\n');
};

describe('the page', () => {
	const stored = Object.fromEntries(settings().filter(setting => setting.type == 'password').map(setting => [setting.key, SECRET]));

	it('has a row for each setting, and never a stored secret', async () => {
		for (const domain of [null, 'tenant.example']) {
			const page = await html(stored, domain);
			expect(page).not.toContain(SECRET);
			for (const setting of settings()) expect(page.split(`data-field="${setting.key}"`).length - 1, setting.key).toBe(1);
			expect(page).not.toMatch(/undefined|\[object/);
		}
	});
	it('escapes what the config holds', async () => {
		expect(await html()).toContain('data-initial="Global &lt;site&gt; &amp; &#34;name&#34;"');
	});
	it('a picture says whether it was uploaded, and goes back only when it was', async () => {
		const page = async (uploaded: string[]): Promise<string> => (await html({}, null, {}, uploaded)).split('data-field="appearance.server.logo.dark"')[1].split('data-field=')[0];
		expect(await page([])).toMatch(/data-file-restore[^>]* hidden/);
		expect(await page([])).toContain('Nothing uploaded, this is the default</span>');
		const own = await page(['appearance.server.logo.dark']);
		expect(own).toContain('Your image</span>');
		expect(own).not.toMatch(/data-file-restore[^>]* hidden/);
	});

	it('marks what is the same for every domain, and what the domain holds', async () => {
		const page = await html({}, 'tenant.example', { 'register.minUsernameLength': 2 });
		const row = (key: string): string => new RegExp(`<div class="nc-set-row" data-field="${key}"[^>]*>`).exec(page)?.[0] || '';
		expect(row('database.host')).toContain('data-locked');
		expect(row('register.minUsernameLength')).toContain('data-own');
		expect(row('register.minUsernameLength')).toContain('data-global="3"');
		expect(row('register.maxUsernameLength')).not.toContain('data-own');
	});
	it('has every section, and one in sight', async () => {
		const tags = (await html()).match(/<section class="nc-set-section"[^>]*>/g) || [];
		expect(tags).toHaveLength(settingsSections.length);
		expect(tags.filter(tag => !tag.endsWith(' hidden>'))).toHaveLength(1);
	});
	it('saving a field as it opens changes nothing, but a number held as text becomes one', () => {
		for (const field of viewOf().values()) {
			if (['file', 'fixed', 'password'].includes(field.type)) continue;
			const value = at(config, field.key);
			expect(wireValue(field.type, field.value, field.scale), field.key).toEqual(field.type == 'number' ? Number(value) : value);
		}
	});
	it('an option that is not in the list any more stays, or opening the page would change it', () => {
		const field = viewOf({ 'payments.paymentProvider': 'other' }).get('payments.paymentProvider') as FieldView;
		expect(field.options[0].value).toBe('other');
	});
	it('a page added to the config gets its fields', () => {
		const more = clone(config);
		more.appearance.pages.extra = { title: '', description: '', noindex: false };
		expect(sectionOf('pages', more).groups.some(group => group.id == 'page-extra')).toBe(true);
	});
});

describe('large numbers', () => {
	it('show in a unit that can be read, with their limits', () => {
		const pixels = viewOf().get('media.maxInputPixels') as FieldView;
		expect([pixels.value, pixels.min]).toEqual(['200', 1]);
		expect(wireValue('number', '24.5', pixels.scale)).toBe(24500000);
		expect(wireValue('number', '', pixels.scale)).toBe('');
		expect((viewOf({ 'relay.limitation.max_message_length': 262144 }).get('relay.limitation.max_message_length') as FieldView).value).toBe('262.144');
	});
	it('say what they mean', () => {
		expect(inWords('seconds', '3600')).toBe('1 hour');
		expect(inWords('seconds', '5400')).toBe('1.5 hours');
		expect(inWords('seconds', '200')).toBe('about 3.3 minutes');
		expect(inWords('seconds', '30')).toBe('');
		expect(inWords('ms', '10000')).toBe('10 seconds');
		expect(inWords('days', '1095')).toBe('3 years');
		expect(inWords('days', '30')).toBe('');
		expect(inWords('megapixels', '200')).toBe('A photo of up to 16,300 x 12,200 pixels');
		for (const none of ['', '0', '-1', 'x']) expect(inWords('seconds', none), none).toBe('');
	});
});

describe('the snippets of the pages', () => {
	const values = snippetValues(path => ({ 'server.host': 'a.test', 'appearance.siteName': '', 'media.maxMBfilesize': 100, 'server.secretKey': SECRET } as any)[path]);
	it('become their value, the site name being the domain without one', () => {
		expect(fillSnippets('{appearance.siteName} at {server.host}, {media.maxMBfilesize} MB', values)).toBe('a.test at a.test, 100 MB');
	});
	it('nothing else of the config gets in a public text', () => {
		for (const text of ['{server.secretKey}', '{session.secret}', '{constructor}', '{__proto__}', '{}', '{ server.host']) expect(fillSnippets(text, values)).toBe(text);
		expect(unknownSnippets('{server.host} {nope} {nope}')).toEqual(['{nope}']);
	});
	it('are listed with their value, and each text shows how it ends up', async () => {
		const page = await html({ 'server.host': 'a.test', 'appearance.siteName': '', 'appearance.pages.login.title': 'Sign in, {server.host}', 'appearance.pages.docs.title': 'Docs {nope}' });
		expect(page).toContain('data-copy="{server.host}"');
		expect(page).toContain('Shows as: Sign in, a.test</p>');
		expect(page).toContain('{nope} is not a snippet, it shows as it is written</p>');
	});
});

describe('what the server accepts', () => {
	const problem = (key: string, value: unknown): string => {
		const setting = findSetting(key, config) as Setting;
		return settingProblem(setting, settingValue(setting, value));
	};
	it('only known settings', () => {
		for (const key of ['session.secret', 'server.port', 'relay.storage', '__proto__.x', 'constructor', 'appearance', 'server.availableModules.relay.path', 'appearance.pages.nope.title', 'redis.password']) expect(findSetting(key, config), key).toBe(null);
		expect(findSetting('server.availableModules.relay.enabled', config)?.type).toBe('checkbox');
	});
	it('not the folder of the plugins, nor a file as text', () => {
		expect(problem('plugins.path', '/tmp')).not.toBe('');
		expect(problem('relay.icon', 'x')).not.toBe('');
	});
	it('numbers within their limits, also from text', () => {
		expect(problem('relay.workers', '4')).toBe('');
		expect(settingValue(findSetting('relay.workers', config) as Setting, '4')).toBe(4);
		expect(problem('relay.workers', 0)).not.toBe('');
		expect(problem('media.mediainspector.local.strictness', 0.6)).not.toBe('');
		for (const bad of ['', 'many', null, true, [], NaN]) expect(problem('media.maxMBfilesize', bad), String(bad)).not.toBe('');
	});
	it('the links to the documentation are of settings that exist', () => {
		expect(Object.keys(SETTINGS).filter(key => !findSetting(key, config))).toEqual([]);
	});

	it('switches, lists, options and text in their type', () => {
		expect(problem('autoLogin', false)).toBe('');
		expect(problem('autoLogin', 'no')).not.toBe('');
		expect(settingValue(findSetting('relay.tags', config) as Setting, 'a, b,')).toEqual(['a', 'b']);
		expect(problem('relay.tags', [1])).not.toBe('');
		expect(problem('security.doubts.relays', [])).toBe('');
		expect(problem('appearance.homeSections', ['notes', 'connect'])).toBe('');
		expect(problem('appearance.homeSections', [])).toBe('');
		for (const bad of [['notes', 'notes'], ['nope'], 5]) expect(problem('appearance.homeSections', bad), String(bad)).not.toBe('');
		expect(problem('security.doubts.relays', ['wss://a.com', 'wss://b.com'])).toBe('');
		expect(problem('security.doubts.relays', ['wss://a.com', 'b.com'])).toBe('It has to start with wss://');
		expect(problem('security.doubts.relays', Array(6).fill('wss://a.com'))).toBe('5 at most');
		expect(problem('storage.type', 'remote')).toBe('');
		expect(problem('storage.type', 'ftp')).not.toBe('');
		expect(problem('logger.minLevel', '4')).toBe('');
		expect(problem('server.legal.email', { a: 1 })).not.toBe('');
	});
	it('nothing empty where it can\'t be, nor in another format', () => {
		expect(problem('server.host', ' ')).not.toBe('');
		expect(problem('server.secretKey', '')).not.toBe('');
		expect(problem('security.doubts.llm.apikey', '')).toBe('');
		expect(problem('security.cloudflare.listName', 'My list')).not.toBe('');
		expect(problem('security.cloudflare.listName', '')).toBe('');
		expect(problem('storage.local.tempPath', 'tmp')).not.toBe('');
		expect(problem('relay.url', 'relay.example.com')).not.toBe('');
		expect(problem('appearance.accentColor', '#a575ff')).toBe('');
		expect(problem('appearance.accentColor', '')).toBe('');
		expect(problem('appearance.accentColor', 'red')).not.toBe('');
	});
});
