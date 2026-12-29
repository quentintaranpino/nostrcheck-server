import { nip19 } from "nostr-tools";
import { logger } from "../logger.js";
import { EventLink, HEX64 } from "../../interfaces/nostr.js";

/**
 * Encodes a hex string to a npub string.
 * @param hex - The hex string to be encoded.
 * @returns The npub string.
 */
const hextoNpub = async (hex : string) : Promise<string> => {

    try {

        if (hex != "" && hex != undefined && hex.startsWith("npub")) {
            return hex;
        }

        return await nip19.npubEncode(hex);
        
    } catch (error) {
        logger.debug(`hextoNpub - Error while encoding pubkey to npub: ${error}`);
    }

    return "";

}

const npubToHex = async (npub : string) : Promise<string> => {
   
    try {

        if (npub != "" && npub != undefined && !npub.startsWith("npub")) {
            return npub;
        }

        return await nip19.decode(npub).data.toString();

    } catch (error) {
        logger.debug(`npubToHex - Error while decoding npub to hex: ${error}`);
    }

    return "";
}

/**
 * One way to write a public key, whichever it came in.
 * @returns 64 lower case hex characters, or "" when it isn't a public key.
 */
const normalizePubkey = async (pubkey: unknown): Promise<string> => {
    const text = typeof pubkey == "string" ? pubkey.trim() : "";
    const hex = text.startsWith("npub") ? await npubToHex(text) : text;
    return /^[0-9a-f]{64}$/i.test(hex) ? hex.toLowerCase() : "";
};

/**
 * Validates a pubkey.
 * @param pubkey - The pubkey to be validated. (hex or npub)
 * @returns True if the pubkey is valid, false otherwise.
 */
const validatePubkey = async (pubkey : string) : Promise<boolean> => await normalizePubkey(pubkey) != "";

/**
 * What a link to an event names: note1, nevent1, naddr1 or its id in hex.
 * @returns The filter that finds it and the relays the link says it is on, or null when it is none of those.
 */
const parseEventLink = (link: string): EventLink | null => {
    const text = link.trim().replace(/^nostr:/i, "").toLowerCase();
    if (HEX64.test(text)) return { filter: { ids: [text] }, relays: [] };
    try {
        const decoded = nip19.decode(text);
        if (decoded.type == "note") return { filter: { ids: [decoded.data] }, relays: [] };
        if (decoded.type == "nevent") return { filter: { ids: [decoded.data.id] }, relays: decoded.data.relays || [] };
        if (decoded.type == "naddr") return { filter: { kinds: [decoded.data.kind], authors: [decoded.data.pubkey], "#d": [decoded.data.identifier] }, relays: decoded.data.relays || [] };
    } catch (error) {
        logger.debug(`parseEventLink - Not a link to an event: ${error}`);
    }
    return null;
};

export {hextoNpub, normalizePubkey, npubToHex, parseEventLink, validatePubkey};