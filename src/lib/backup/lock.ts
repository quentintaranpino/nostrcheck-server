// Locks the files of a copy with a password. Each file is cut in pieces of 1 MB, and each one is
// closed with AES-256-GCM. The number of the piece and whether it is the last one go in the
// nonce, so a piece changed, moved or missing is noticed before anything of it is used.
//
// No project imports: the scripts load this too.

import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "crypto";
import { Transform } from "stream";

const MAGIC = Buffer.from("NCBACK01");
const SALT = 16, PREFIX = 7, TAG = 16;
const HEAD = MAGIC.length + SALT + PREFIX;
const PIECE = 1024 * 1024;

// It is slow on purpose, and a copy can have thousands of files: the last key is kept, and the ones of a run share the salt.
let lastKey: { password: string, salt: Buffer, key: Buffer } | null = null;
const keyOf = (password: string, salt: Buffer): Buffer => {
	if (lastKey == null || lastKey.password != password || !lastKey.salt.equals(salt)) lastKey = { password, salt: Buffer.from(salt), key: scryptSync(password.normalize("NFKC"), salt, 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }) };
	return lastKey.key;
};
let runSalt: Buffer | null = null;

const nonceOf = (prefix: Buffer, count: number, last: boolean): Buffer => {
	const nonce = Buffer.alloc(12);
	prefix.copy(nonce);
	nonce.writeUInt32BE(count, PREFIX);
	nonce[11] = last ? 1 : 0;
	return nonce;
};

// Gives the pieces of a size, and the last one apart: it is only known when nothing comes after.
const inPieces = (size: number, work: (piece: Buffer, last: boolean, push: (data: Buffer) => void) => void, head?: { size: number, read: (data: Buffer) => void }): Transform => {
	let waiting: Buffer[] = [], held = 0, headRead = head == undefined;
	const take = (bytes: number): Buffer => {
		const all = waiting.length == 1 ? waiting[0] : Buffer.concat(waiting);
		waiting = all.length > bytes ? [all.subarray(bytes)] : [];
		held = all.length - Math.min(bytes, all.length);
		return all.subarray(0, bytes);
	};
	return new Transform({
		transform(chunk: Buffer, _encoding, done) {
			try {
				waiting.push(chunk);
				held += chunk.length;
				if (!headRead && held >= head!.size) { head!.read(take(head!.size)); headRead = true; }
				while (headRead && held > size) work(take(size), false, data => this.push(data));
				done();
			} catch (error) { done(error as Error); }
		},
		flush(done) {
			try {
				if (!headRead) throw new Error("the file is cut");
				work(take(size), true, data => this.push(data));
				done();
			} catch (error) { done(error as Error); }
		},
	});
};

/** Locks what goes through it. */
const lockStream = (password: string): Transform => {
	const salt = runSalt ??= randomBytes(SALT), prefix = randomBytes(PREFIX), key = keyOf(password, salt);
	let count = 0;
	const stream = inPieces(PIECE, (piece, last, push) => {
		const cipher = createCipheriv("aes-256-gcm", key, nonceOf(prefix, count++, last));
		push(Buffer.concat([cipher.update(piece), cipher.final(), cipher.getAuthTag()]));
	});
	stream.push(Buffer.concat([MAGIC, salt, prefix]));
	return stream;
};

/** Opens what lockStream closed. It fails with another password, or if a single byte has changed. */
const unlockStream = (password: string): Transform => {
	let key: Buffer, prefix: Buffer, count = 0;
	return inPieces(PIECE + TAG, (piece, last, push) => {
		if (piece.length < TAG) throw new Error("the file is cut");
		const decipher = createDecipheriv("aes-256-gcm", key, nonceOf(prefix, count++, last));
		decipher.setAuthTag(piece.subarray(piece.length - TAG));
		try {
			push(Buffer.concat([decipher.update(piece.subarray(0, piece.length - TAG)), decipher.final()]));
		} catch {
			throw new Error(count == 1 ? "the password is not the one of this copy, or the file is broken" : "the file is broken");
		}
	}, {
		size: HEAD,
		read: data => {
			if (!data.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("it is not a locked file");
			key = keyOf(password, Buffer.from(data.subarray(MAGIC.length, MAGIC.length + SALT)));
			prefix = Buffer.from(data.subarray(MAGIC.length + SALT));
		},
	});
};

export { lockStream, unlockStream };
