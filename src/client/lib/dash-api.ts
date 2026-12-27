/**
 * Requests of the dashboard to the admin API. The session cookie carries the
 * authorization, as on the page it replaces.
 */

interface Answer {
	ok: boolean;
	message: string;
	data: Record<string, unknown>;
}

const NO_CONNECTION = 'No connection to the server';

/**
 * Why a request failed, in words the admin can act on.
 * @param status - HTTP status of the answer.
 * @param said - What the server said, "" when it said nothing readable.
 * @returns The reason.
 */
const refusal = (status: number, said: string = ''): string => {
	if (status == 401) return 'Your session has ended. Log in again in another tab, then come back and repeat it here';
	if (status == 429) return 'Too many requests in a minute. Wait a little and try again';
	if (status == 502 || status == 503 || status == 504) return said || 'The server is busy or restarting. Try again in a moment';
	return said || `The server answered with an error (${status})`;
};

/**
 * GET that answers JSON.
 * @param url - Path of the endpoint.
 * @returns The parsed body. Throws with the reason when the server refuses or answers something else.
 */
const getJson = async <T>(url: string): Promise<T> => {
	let response: Response;
	try {
		response = await fetch(url, { headers: { Accept: 'application/json' }, credentials: 'include' });
	} catch {
		throw new Error(NO_CONNECTION);
	}
	const data = await response.json().catch(() => null) as { message?: unknown } | null;
	if (!response.ok || data == null) throw new Error(refusal(response.ok ? 503 : response.status, data?.message ? String(data.message) : ''));
	return data as T;
};

/**
 * POST of a JSON body to a write endpoint.
 * @param url - Path of the endpoint.
 * @param body - What it receives.
 * @param send - fetch, or one that does something else first (lib/settings-confirm.ts).
 * @returns Whether it was done and what the server said. Never throws.
 */
const postJson = async (url: string, body: Record<string, unknown>, send: typeof fetch = fetch): Promise<Answer> => {
	try {
		const response = await send(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include', body: JSON.stringify(body) });
		const data = await response.json().catch(() => ({}));
		const ok = response.ok && data.status == 'success';
		return { ok, message: ok ? String(data.message ?? '') : refusal(response.status, data.message ? String(data.message) : ''), data };
	} catch {
		// The answer was lost, not always the request: it can have been done.
		return { ok: false, message: 'No answer from the server. Refresh to see if it was done', data: {} };
	}
};

export { getJson, postJson, refusal };
export type { Answer };
