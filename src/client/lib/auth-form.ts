/** What the sign-in and register pages share. */
interface NostrSigner {
	getPublicKey: () => Promise<string>;
	signEvent: (event: object) => Promise<object>;
}

const signer = (): NostrSigner | null => (window as unknown as { nostr?: NostrSigner }).nostr || null;

const sha256Hex = async (text: string): Promise<string> => {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
	return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
};

/** `lost`: there was no answer, so what was asked may be done. */
const postJson = async (url: string, body: unknown, headers: Record<string, string> = {}): Promise<{ status?: string; message?: string; lost?: boolean; [key: string]: unknown }> => {
	let response: Response;
	try {
		response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: typeof body == 'string' ? body : JSON.stringify(body) });
	} catch { return { status: 'error', lost: true, message: 'Could not reach the server. Check your connection and try again.' }; }
	try { return await response.json(); } catch {
		return { status: 'error', lost: response.status != 429, message: response.status == 429 ? 'Too many attempts. Wait a minute and try again.' : `The server had a problem (${response.status}). Try again in a moment.` };
	}
};

const busy = async (button: HTMLButtonElement | null, label: string, work: () => Promise<void>): Promise<void> => {
	if (!button) { await work(); return; }
	const before = button.textContent || '';
	button.disabled = true;
	button.textContent = label;
	try { await work(); } finally { button.disabled = false; button.textContent = before; }
};

export type { NostrSigner };
export { busy, postJson, sha256Hex, signer };
