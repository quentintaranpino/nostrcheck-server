/**
 * Sends one change of the settings to the server.
 */
import { postJson, refusal } from './dash-api.js';
import { settingsFetch } from './settings-confirm.js';
import { pickedFile } from './settings-form.js';
import type { Change } from './settings-values.js';

const SETTINGS_URL = '/api/v2/admin/updatesettings';
const FILES_URL = '/api/v2/admin/updatesettingsfile';
const RECORDS_URL = '/api/v2/admin/updaterecord';

const PLUGIN = /^plugins\.list\.([A-Za-z0-9_-]+)\.enabled$/;

interface Saved { ok: boolean; message: string }

const sendFile = async (change: Change, domain: string | null): Promise<Saved> => {
	const body = new FormData();
	body.append('name', change.name);
	if (domain) body.append('domain', domain);
	const file = pickedFile(change.name);
	if (change.action == 'restore') body.append(`${change.name}.default`, 'true');
	else if (file) body.append(change.name, file);
	try {
		const response = await settingsFetch(FILES_URL, { method: 'POST', body });
		const data = await response.json().catch(() => ({}));
		const ok = response.ok && data.status == 'success';
		return { ok, message: ok ? '' : refusal(response.status, data.message ? String(data.message) : '') };
	} catch {
		return { ok: false, message: 'No answer from the server. Try again in a moment' };
	}
};

/**
 * Saves a change.
 * @param change - The change.
 * @param domain - The domain being edited, null for the global settings.
 * @returns Whether it was saved, and why not.
 */
const sendChange = async (change: Change, domain: string | null): Promise<Saved> => {
	if (change.action == 'file' || change.action == 'restore') return sendFile(change, domain);

	// A plugin is loaded or unloaded as it is saved, and the endpoint of the tables does it.
	const plugin = PLUGIN.exec(change.name);
	if (plugin) return postJson(RECORDS_URL, { table: 'pluginsData', id: plugin[1], field: 'active', value: change.value ? 1 : 0, tenant: domain || '' }, settingsFetch);

	return postJson(SETTINGS_URL, change.action == 'inherit'
		? { name: change.name, domain, inherit: true }
		: { name: change.name, value: change.value, domain }, settingsFetch);
};

export { sendChange };
