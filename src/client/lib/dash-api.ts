/**
 * Requests of the dashboard to the admin API. The session cookie carries the
 * authorization, as on the page it replaces.
 */

interface Answer {
	ok: boolean;
	message: string;
	data: Record<string, unknown>;
}

/**
 * GET that answers JSON.
 * @param url - Path of the endpoint.
 * @returns The parsed body. Throws with the reason when the server refuses or answers something else.
 */
const getJson = async <T>(url: string): Promise<T> => {
	const response = await fetch(url, { headers: { Accept: 'application/json' }, credentials: 'include' });
	let data: unknown = null;
	try {
		data = await response.json();
	} catch {
		throw new Error(`The server answered ${response.status}`);
	}
	if (!response.ok) throw new Error(String((data as { message?: unknown })?.message || `The server answered ${response.status}`));
	return data as T;
};

/**
 * POST of a JSON body to a write endpoint.
 * @param url - Path of the endpoint.
 * @param body - What it receives.
 * @returns Whether it was done and what the server said. Never throws.
 */
const postJson = async (url: string, body: Record<string, unknown>): Promise<Answer> => {
	try {
		const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include', body: JSON.stringify(body) });
		const data = await response.json().catch(() => ({}));
		const ok = response.ok && data.status == 'success';
		return { ok, message: String(data.message ?? (ok ? '' : `The server answered ${response.status}`)), data };
	} catch {
		return { ok: false, message: 'No answer from the server', data: {} };
	}
};

export { getJson, postJson };
export type { Answer };
