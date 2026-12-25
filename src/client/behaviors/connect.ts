/**
 * Home, "Connect your client": the "Add to Nostr" of the account page for
 * whoever is reading, signed in or not. No relay is asked anything before a click.
 */
import { mountAddToNostr } from '../lib/add-to-nostr.js';
import { DEFAULT_RELAYS } from '../lib/nostr.js';

const initConnect = (): void => {
	const root = document.querySelector<HTMLElement>('[data-connect]');
	if (root) mountAddToNostr(root, { pubkey: root.dataset.connect || '', readRelays: () => [...new Set([...(root.dataset.relay ? [root.dataset.relay] : []), ...DEFAULT_RELAYS])] });
};

export { initConnect };
