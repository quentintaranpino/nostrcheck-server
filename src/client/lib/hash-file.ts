import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from 'nostr-tools/utils';

/**
 * The sha256 of a file, which is its id in Blossom. Read in pieces: a file of
 * hundreds of MB in one buffer takes the tab down.
 * @param onProgress - Percentage read, once per point.
 */
const hashFile = async (file: File, onProgress: (percent: number) => void): Promise<string> => {
	const hasher = sha256.create();
	const reader = file.stream().getReader();
	let read = 0;
	let shown = -1;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return bytesToHex(hasher.digest());
		hasher.update(value);
		read += value.byteLength;
		const percent = file.size > 0 ? Math.floor(read / file.size * 100) : 100;
		if (percent != shown) onProgress(shown = percent);
	}
};

export { hashFile };
