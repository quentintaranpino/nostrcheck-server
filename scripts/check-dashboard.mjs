// Parity of the dashboard tables, old against new.
//   node scripts/check-dashboard.mjs     (after tsc)
// The old page declared each table in src/pages/components/tables/*.ejs; the
// new one in src/lib/frontend/dashboard.ts. This reads both and fails when a
// table of the old page has no section, a column is missing or changed what
// can be edited or whether it starts hidden, an action is gone, a chart
// counts something else or is not on the overview, or a card of the old
// dashboard (components/dashcards.ejs) has no figure reading the same thing.
import ejs from 'ejs';
import { existsSync, readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

if (!existsSync(path.join(root, 'dist/lib/frontend/dashboard.js'))) {
	console.error('check-dashboard - dist/ is missing: run tsc first');
	process.exit(1);
}
const { dashboardSections, dashboardTable, dashboardMetrics, dashboardSectionMetrics, dashboardTrends } = await import(pathToFileURL(path.join(root, 'dist/lib/frontend/dashboard.js')).href);

// Old partial -> sections it held, by the id of each table.
const LEGACY = ['users', 'invites', 'domains', 'lightning', 'files', 'filetypes', 'reports', 'payments', 'security', 'auditlog', 'relay', 'logger'];

// Position of each button in the old "buttons" list, and the action it is now.
const BUTTONS = ['add', 'disable', 'enable', 'show', 'hide', 'admin', 'edit', 'password', 'remove', 'pay', 'balance', 'moderate', 'ban'];

// Actions the old page injected with its own script, per table id.
const INJECTED = {
	reportsData: ['accept', 'dismiss', 'blobhide', 'blobshow'],
	bannedData: ['report', 'deleteobjects'],
};

// Filters of the old toolbar, per table id: field -> value sent.
const FILTERS = {
	registeredData: { checked: '!1', banned: '1' },
	filesData: { checked: '!1', banned: '1' },
	ipsData: { checked: '!1', banned: '1' },
	reportsData: { checked: '!1' },
	bannedData: { isreported: '0', origintable: null, category: null, origin: null },
	loggerData: { severity: null },
};

// Differences that are meant. Anything else fails.
const EXPECTED = {
	'lightningData.transactionid': 'the old row was malformed (three items instead of four); it is a hidden, read-only column now',
	'filesData.paid': 'dropped on a phone: the file and its state come first',
	'filesData.satoshi': 'hidden until asked for: the table did not fit',
	'bannedData.originid': 'hidden: what is banned has its own column',
	'auditlogData.origintable': 'hidden: the table did not fit',
	'auditlogData.notified': 'hidden: the notice column says it',
	'auditlogData.status': 'not typed by hand any more: "Send notice again" puts it back to pending',
	'auditlogData.edit': 'see auditlogData.status',
	'auditlogData.resend': 'takes the place of edit',
	'relayWSConnectionsData.edit': 'the server never took it: a connection has no record',
	'relayWSConnectionsData.enable': 'the server never took it',
	'relayWSConnectionsData.disable': 'the server never took it',
	'relayWSConnectionsData.remove': 'the server never took it',
	'relayWSConnectionsData.ban': 'the server never took it: "Ban IP" bans the address',
	'relayWSConnectionsData.banip': 'takes the place of ban',
	'logHistory': 'the card counted warnings and errors together: "Errors, 24 h" says both apart',
	'loggerData.edit': 'no field of a log line could be changed: the dialog was a viewer, and "More" on the row shows the same',
};

const every = ['frontend', 'nostraddress', 'register', 'domains', 'lightning', 'media', 'payments', 'security', 'relay', 'logger', 'admin'];
const locals = { activeModules: every.map(name => ({ name })), settingsMedia: { mediainspector: { enabled: true } } };

// The old partials call include('../table', {...}): the options are the definition.
const legacyTables = [];
const legacyCharts = [];
for (const name of LEGACY) {
	const file = path.join(root, `src/pages/components/tables/${name}.ejs`);
	const source = readFileSync(file, 'utf8')
		.replace(/include\('\.\.\/table',/g, '__table(')
		.replace(/include\('\.\.\/charts\/combined',/g, '__chart(');
	ejs.render(source, { locals, ...locals, __table: (options) => { legacyTables.push(options); return ''; }, __chart: (options) => { legacyCharts.push(options); return ''; } }, { filename: file });
}

const context = { modules: every, inspector: true };
const tables = dashboardSections.map(section => dashboardTable(section.slug, context));
const problems = [];
const notes = [];
let columns = 0;
let actions = 0;

for (const section of dashboardSections) {
	// The moderation queue is the one section that is not a table.
	if (section.slug != 'moderation' && !tables.some(table => table && table.slug == section.slug)) problems.push(`section ${section.slug} has no table`);
}

for (const old of legacyTables) {
	const now = tables.find(table => table && table.id == old.tableId);
	if (!now) { problems.push(`${old.tableId} has no section in the new dashboard`); continue; }
	if (now.module != old.datakey) problems.push(`${old.tableId} reads "${now.module}", the old table read "${old.datakey}"`);

	for (const field of old.fields) {
		const [name, , , classes] = field;
		const where = `${old.tableId}.${name}`;
		const column = now.columns.find(item => item.field == name);
		if (!column) { problems.push(`${where} has no column`); continue; }
		columns++;
		if (field.length < 4) { notes.push(`${where}: ${EXPECTED[where] || 'malformed in the old page'}`); if (!EXPECTED[where]) problems.push(`${where} was malformed in the old page and is not listed as expected`); continue; }
		if (EXPECTED[where]) { notes.push(`${where}: ${EXPECTED[where]}`); continue; }
		const flags = String(classes).split(/\s+/);
		// What "enabled" meant: the edit dialog let it change. Without an edit button it meant nothing.
		const couldEdit = flags.includes('enabled') && old.buttons[BUTTONS.indexOf('edit')][1] == 'show';
		if (column.editable != couldEdit) problems.push(`${where} is ${column.editable ? 'editable' : 'read only'}, the old page had it ${couldEdit ? 'editable' : 'read only'}`);
		if (column.hidden != flags.includes('hide')) problems.push(`${where} starts ${column.hidden ? 'hidden' : 'shown'}, the old page had it ${flags.includes('hide') ? 'hidden' : 'shown'}`);
		if (column.narrow != flags.includes('mobile-hide')) problems.push(`${where} is ${column.narrow ? 'dropped' : 'kept'} on a narrow screen, the old page ${flags.includes('mobile-hide') ? 'dropped' : 'kept'} it`);
	}
	for (const column of now.columns) {
		if (!old.fields.some(field => field[0] == column.field)) problems.push(`${old.tableId}.${column.field} is new and the old table didn't have it`);
	}

	const wanted = old.buttons.filter(button => button[1] == 'show').map(button => BUTTONS[old.buttons.indexOf(button)]).concat(INJECTED[old.tableId] || []);
	for (const action of wanted) {
		actions++;
		if (now.actions.includes(action)) continue;
		const where = `${old.tableId}.${action}`;
		if (EXPECTED[where]) notes.push(`${where}: ${EXPECTED[where]}`);
		else problems.push(`${old.tableId} lost the action "${action}"`);
	}
	for (const action of now.actions) {
		if (!wanted.includes(action) && !EXPECTED[`${old.tableId}.${action}`]) problems.push(`${old.tableId} has the action "${action}", the old table didn't`);
	}

	const filters = FILTERS[old.tableId] || {};
	for (const [field, value] of Object.entries(filters)) {
		const filter = now.filters.find(item => item.field == field);
		if (!filter) problems.push(`${old.tableId} lost the filter on ${field}`);
		else if (value != null && filter.value != value) problems.push(`${old.tableId} filters ${field} by "${filter.value}", the old toolbar sent "${value}"`);
	}
	for (const filter of now.filters) {
		if (!(filter.field in filters)) problems.push(`${old.tableId} has a filter on ${filter.field} the old toolbar didn't have`);
	}
	for (const selectFilter of old.selectFilters || []) {
		const filter = now.filters.find(item => item.field == selectFilter.field);
		const had = selectFilter.options.map(option => option[0]).join(',');
		const has = filter && filter.options ? filter.options.map(option => option[0]).join(',') : '';
		if (had != has) problems.push(`${old.tableId} offers "${has}" for ${selectFilter.field}, the old toolbar offered "${had}"`);
	}
}

for (const old of legacyCharts) {
	const now = tables.find(table => table && table.module == old.datakey && table.chart);
	if (!now) { problems.push(`the chart of ${old.datakey} is gone`); continue; }
	if (now.chart.field != old.monthField) problems.push(`the chart of ${old.datakey} buckets by ${now.chart.field}, the old one by ${old.monthField}`);
	if (now.chart.share != old.doughnutField) problems.push(`the chart of ${old.datakey} counts ${now.chart.share}, the old one ${old.doughnutField}`);
	if (now.chart.bucket != (old.defaultBucket || 'month')) problems.push(`the chart of ${old.datakey} opens by ${now.chart.bucket}, the old one by ${old.defaultBucket || 'month'}`);
}

for (const table of tables) {
	if (table && !legacyTables.some(old => old.tableId == table.id)) problems.push(`${table.id} is a new table the old dashboard didn't have`);
}

// The overview shows every chart the old page had under a table.
const trends = dashboardTrends(context);
for (const old of legacyCharts) {
	if (!trends.some(trend => trend.module == old.datakey && trend.chart.field == old.monthField)) problems.push(`the chart of ${old.datakey} is not on the overview`);
}

// The cards on top of the old dashboard: one figure each, reading the same thing.
const legacyCards = [];
{
	const file = path.join(root, 'src/pages/components/dashcards.ejs');
	const source = readFileSync(file, 'utf8').replace(/include\('\.\/dashcard',/g, '__card(').replace(/include\('\.\/loading'[^)]*\)/g, "''");
	ejs.render(source, { locals, ...locals, __card: (options) => { legacyCards.push(options); return ''; } }, { filename: file });
}
const metrics = dashboardMetrics(every, 90).flatMap(group => group.metrics);
for (const card of legacyCards) {
	const metric = metrics.find(item => item.card == card.dashcardId);
	if (!metric && EXPECTED[card.dashcardId]) { notes.push(`${card.dashcardId}: ${EXPECTED[card.dashcardId]}`); continue; }
	if (!metric) { problems.push(`the card ${card.dashcardId} ("${card.dashcardName}") has no figure`); continue; }
	const source = metric.source;
	// A card with action "status" read one field of /admin/status, or of /relay/status for the relay.
	const same = card.action == 'status'
		? source.from == (card.dashcardDataKey == 'relay' ? 'relay' : 'status') && source.field == card.field
		: source.from == 'count' && source.module == card.dashcardDataKey && source.action == card.action && source.field == card.field;
	if (!same) problems.push(`the figure "${metric.label}" reads ${JSON.stringify(source)}, the card ${card.dashcardId} read ${card.dashcardDataKey} / ${card.action} / ${card.field}`);
	// A doughnut on the card was the part of the total with the field set: the figure prints it.
	if (card.icon == 'doughnut' && source.from == 'count' && source.show != 'both') problems.push(`the figure "${metric.label}" dropped the part the card ${card.dashcardId} drew as a doughnut`);
}
for (const metric of metrics) {
	// A figure without a card is one the old dashboard never had.
	if (metric.card && !legacyCards.some(card => card.dashcardId == metric.card)) problems.push(`the figure "${metric.label}" has no card in the old dashboard`);
}
// A section keeps on top the figures about its data, as the old cards stayed over every tab.
for (const section of dashboardSections) {
	const own = metrics.filter(metric => metric.source.from == 'count' ? metric.source.module == section.module && metric.section == section.slug : false);
	const shown = dashboardSectionMetrics(section.slug, every, 90);
	for (const metric of own) if (!shown.some(item => item.key == metric.key)) problems.push(`section ${section.slug} does not show its figure "${metric.label}"`);
}
if (dashboardSectionMetrics('relay', every, 90).length < metrics.filter(metric => metric.source.from == 'relay').length) problems.push('the relay section does not show every relay figure');

// The moderation queue (islands/moderation) against the gallery and the viewer it replaces:
// the same buckets, the same endpoints, the same keys, the same things to do to a selection.
const read = (file) => readFileSync(path.join(root, file), 'utf8');
const oldGallery = read('src/pages/components/moderation-gallery.ejs');
const oldViewer = read('src/pages/static/js/modal.js');
const queue = read('src/client/islands/moderation/Queue.tsx');
const viewer = read('src/client/islands/moderation/Viewer.tsx');
const tile = read('src/client/islands/moderation/Tile.tsx');
const select = (id) => [...(new RegExp(`<select id="${id}"[^>]*>([^]*?)</select>`).exec(oldGallery)?.[1] || '').matchAll(/<option value="([^"]*)"/g)].map(match => match[1]);
const rules = read('src/client/lib/mod-queue.ts');
const statuses = select('moderationGallery-status');
if (statuses.length == 0) problems.push('moderation: the buckets of the old gallery could not be read');
for (const status of statuses) if (!queue.includes(`['${status}', `) && !queue.includes(`value="${status}"`)) problems.push(`moderation: the bucket "${status}" is gone`);
for (const lens of select('moderationGallery-mimetype')) if (!queue.includes(`['${lens}', `)) problems.push(`moderation: the type lens "${lens}" is gone`);
for (const sort of select('moderationGallery-sort')) if (!queue.includes(`['${sort}', `)) problems.push(`moderation: the order "${sort}" is gone`);
for (const facet of ['active', 'checked', 'nsfw', 'banned']) if (!queue.includes(`{ key: '${facet}', `)) problems.push(`moderation: the condition "${facet}" is gone`);
for (const size of select('moderationGallery-size')) if (!queue.includes(`<option value="${size}">`)) problems.push(`moderation: the tile size ${size} is gone`);
for (const speed of select('moderationGallery-speed')) if (!queue.includes(`'${speed}'`)) problems.push(`moderation: the speed ${speed} is gone`);
const oldEndpoints = new Set([...oldGallery.matchAll(/\/api\/v2\/admin\/(\w+)/g)].map(match => match[1]));
for (const endpoint of oldEndpoints) if (!queue.includes(`/${endpoint}`) && !rules.includes(`/${endpoint}`)) problems.push(`moderation: /admin/${endpoint} is not called any more`);
const oldBulk = [...oldGallery.matchAll(/id="moderationGallery-bulk-([a-z]+)"[^>]*>(?:<i [^>]*><\/i>)?([^<]*)</g)].filter(match => match[1] != 'close').map(match => match[2].trim());
const bulkNow = queue.slice(queue.indexOf('nc-mod-bulk'), queue.indexOf('nc-mod-grid'));
const renamed = { 'Recategorize': 'Change category' };
for (const label of oldBulk) if (!bulkNow.includes(`label: '${renamed[label] || label}'`)) problems.push(`moderation: the selection lost "${label}"`);
const oldTile = [...oldGallery.matchAll(/\{ kind: '(\w+)'/g)].map(match => match[1]);
for (const kind of oldTile) if (!tile.includes(`act('${kind == 'zoom' ? 'open' : kind}')`)) problems.push(`moderation: a card lost its "${kind}" button`);
const oldKeys = [...oldViewer.matchAll(/e\.(?:key|code) === '(\w+)'/g)].map(match => match[1]).filter(key => key.length > 1 || key == key.toLowerCase());
if (oldKeys.length < 7) problems.push('moderation: the keys of the old viewer could not be read');
for (const key of oldKeys) if (!viewer.includes(`'${key}'`)) problems.push(`moderation: the viewer lost the key ${key}`);
const oldStores = [...oldGallery.matchAll(/const store\w+ = '(\w+)'/g)].map(match => match[1]);
for (const name of oldStores) if (!queue.includes(`'${name}'`)) problems.push(`moderation: the preference ${name} is not read any more`);

for (const note of notes) console.log(`  note  ${note}`);
if (problems.length > 0) {
	console.error(`check-dashboard - ${problems.length} problems:`);
	for (const problem of problems) console.error(`  ${problem}`);
	process.exit(1);
}
console.log(`check-dashboard - ${legacyTables.length} tables, ${columns} columns, ${actions} actions, ${legacyCharts.length} charts and ${legacyCards.length} cards of the old dashboard are in the new one; moderation keeps ${statuses.length} buckets, ${oldEndpoints.size} endpoints, ${oldBulk.length} selection actions, ${oldTile.length} card buttons and ${oldKeys.length} keys`);
