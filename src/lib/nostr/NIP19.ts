import { nip19 } from "nostr-tools";
import { logger } from "../logger.js";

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

export {hextoNpub, normalizePubkey, npubToHex, validatePubkey};