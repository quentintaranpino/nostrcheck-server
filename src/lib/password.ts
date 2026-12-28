// What a password of this site can be. Shared with the page, which looks before sending it.

// bcrypt reads no further: past this, two different passwords would be the same one.
const MAX_BYTES = 72;

// A secret key of Nostr, as nsec or as hex.
const SECRET_KEY = /^\s*(nostr:)?nsec1|^\s*[0-9a-f]{64}\s*$/i;

/**
 * Why a password can't be used.
 * @param password - As it was typed.
 * @param min - Shortest one the domain takes (register.minPasswordLength).
 * @returns The reason, "" when it is fine.
 */
const passwordProblem = (password: unknown, min: number): string => {
	if (typeof password != "string" || password == "") return "Write a password";
	if (SECRET_KEY.test(password)) return "That looks like the secret key of your Nostr account. Never use it as a password";
	if (password.length < min) return `Use at least ${min} characters`;
	if (new TextEncoder().encode(password).length > MAX_BYTES) return `That is too long. Use up to ${MAX_BYTES} characters, fewer with accents or symbols`;
	return "";
};

export { passwordProblem };
