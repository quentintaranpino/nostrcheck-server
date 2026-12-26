/**
 * The key behind a Nostr address (NIP-05), asked to its own domain from the browser.
 */
const ADDRESS = /^([a-z0-9._-]+)@((?:[a-z0-9-]+\.)+[a-z]{2,}|localhost(?::\d+)?)$/i;

const isAddress = (text: string): boolean => ADDRESS.test(text);

/**
 * @param address - name@domain.
 * @returns The public key in hex, or "" when the domain doesn't know it or doesn't answer.
 */
const keyOfAddress = async (address: string): Promise<string> => {
	const [, name, domain] = ADDRESS.exec(address) || [];
	if (!name) return '';
	const wanted = name.toLowerCase();
	const path = `/.well-known/nostr.json?name=${encodeURIComponent(wanted)}`;
	try {
		const response = await fetch(domain.toLowerCase() == location.hostname ? path : `https://${domain}${path}`, { signal: AbortSignal.timeout(8000), credentials: 'omit', redirect: 'error' });
		const names = (await response.json())?.names || {};
		const key = String(names[wanted] || names[name] || '').toLowerCase();
		return /^[a-f0-9]{64}$/.test(key) ? key : '';
	} catch { return ''; }
};

export { isAddress, keyOfAddress };
