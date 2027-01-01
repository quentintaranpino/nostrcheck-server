/** The bunker they signed in with, for the pages where something has to be signed. */
import { hasOwnSigner, setOwnSigner } from './nostr.js';
import { forgetSealed, listSealed } from './sealed.js';

const DRAWER = 'nostr-bunker';

/** The public keys whose bunker is known here. */
const bunkerKeys = (): Promise<string[]> => listSealed(DRAWER);

const forgetBunker = (pubkey: string): Promise<boolean> => forgetSealed(DRAWER, pubkey);

/** Who is signed in, as the menu or the page that confirms it's them say it. */
const whoIsHere = (): string => {
	const said = document.querySelector<HTMLElement>('[data-who], [data-logout]');
	return said?.dataset.who || said?.dataset.logout || '';
};

/** From here on it signs, if they have one here and no key of their own is signing. */
const useBunker = async (pubkey: string = whoIsHere()): Promise<boolean> => {
	if (!pubkey || hasOwnSigner() || !(await bunkerKeys()).includes(pubkey)) return false;
	const bunker = await (await import('./bunker.js')).keptBunker(pubkey);
	if (!bunker || hasOwnSigner()) return false;
	setOwnSigner(bunker, true);
	return true;
};

export { bunkerKeys, forgetBunker, useBunker };
