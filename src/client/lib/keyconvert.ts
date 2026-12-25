// Subpaths, not the root barrel: that one bundles relay/pool/WebSocket code
// this page has no business shipping to the browser.
import * as nip19 from 'nostr-tools/nip19';
import { getPublicKey } from 'nostr-tools/pure';
import { bytesToHex } from 'nostr-tools/utils';

type ConversionRow = { label: string; value: string };
type Detection = {
	type: 'npub' | 'nsec' | 'note' | 'nevent' | 'nprofile' | 'naddr' | 'hex' | 'empty' | 'unknown';
	rows: ConversionRow[];
	// The person it is or belongs to, as hex, when it says so.
	pubkey?: string;
	warning?: string;
};

const HEX64 = /^[0-9a-f]{64}$/i;
// As they travel: alone, after "nostr:" or at the end of a link of some client.
const BECH32 = /^(?:nostr:|https?:\/\/\S*\/)?((?:npub|nsec|note|nevent|nprofile|naddr)1[a-z0-9]+)(?:[?#]\S*)?$/i;

/**
 * Works out what kind of Nostr entity a pasted string is and returns every
 * other form that can be derived from it. Pure: nothing leaves the caller.
 * @param raw - Whatever the user pasted: npub, nsec, note, nevent, nprofile, naddr or 64-char hex.
 * @returns The detected type, the derived rows and, for secret keys, a warning.
 */
const detectAndConvert = (raw: string): Detection => {
	const input = raw.trim();
	if (input == '') return { type: 'empty', rows: [] };

	if (HEX64.test(input)) {
		const hex = input.toLowerCase();
		return {
			type: 'hex',
			rows: [
				{ label: 'npub (if this is a public key)', value: nip19.npubEncode(hex) },
				{ label: 'note (if this is an event id)', value: nip19.noteEncode(hex) },
			],
		};
	}

	let decoded: ReturnType<typeof nip19.decode>;
	try {
		decoded = nip19.decode((BECH32.exec(input)?.[1] || input).toLowerCase());
	} catch {
		return { type: 'unknown', rows: [] };
	}

	switch (decoded.type) {
		case 'npub':
			return { type: 'npub', pubkey: decoded.data, rows: [{ label: 'hex public key', value: decoded.data }] };
		case 'note':
			return { type: 'note', rows: [{ label: 'hex event id', value: decoded.data }] };
		case 'nsec': {
			const skHex = bytesToHex(decoded.data);
			return {
				type: 'nsec',
				pubkey: getPublicKey(decoded.data),
				rows: [
					{ label: 'hex secret key', value: skHex },
					{ label: 'npub (derived public key)', value: nip19.npubEncode(getPublicKey(decoded.data)) },
				],
				warning: 'This is a secret key. Nothing leaves your browser, but never paste it on a machine you do not trust.',
			};
		}
		case 'nevent': {
			const rows: ConversionRow[] = [{ label: 'hex event id', value: decoded.data.id }];
			if (decoded.data.author) rows.push({ label: 'author (hex)', value: decoded.data.author });
			for (const r of decoded.data.relays ?? []) rows.push({ label: 'relay hint', value: r });
			return { type: 'nevent', rows, pubkey: decoded.data.author };
		}
		case 'nprofile': {
			const rows: ConversionRow[] = [
				{ label: 'hex public key', value: decoded.data.pubkey },
				{ label: 'npub', value: nip19.npubEncode(decoded.data.pubkey) },
			];
			for (const r of decoded.data.relays ?? []) rows.push({ label: 'relay hint', value: r });
			return { type: 'nprofile', rows, pubkey: decoded.data.pubkey };
		}
		case 'naddr': {
			// Addressable events (long-form posts, lists): the coordinate is
			// kind + author + identifier, so all three are worth showing.
			const rows: ConversionRow[] = [
				{ label: 'identifier (d tag)', value: decoded.data.identifier },
				{ label: 'kind', value: String(decoded.data.kind) },
				{ label: 'author (hex)', value: decoded.data.pubkey },
				{ label: 'author (npub)', value: nip19.npubEncode(decoded.data.pubkey) },
			];
			for (const r of decoded.data.relays ?? []) rows.push({ label: 'relay hint', value: r });
			return { type: 'naddr', rows, pubkey: decoded.data.pubkey };
		}
		default:
			return { type: 'unknown', rows: [] };
	}
};

export { detectAndConvert };
export type { ConversionRow, Detection };
