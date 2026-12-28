/** Copying a key and saving it in a protected file, on the register page, the account and before signing out. */
import type { OwnKey } from './new-key.js';

const MIN_PASSWORD = 10;

/** On the clipboard, and the button says it. False when the browser didn't allow it. */
const copyKey = async (button: HTMLButtonElement, key: OwnKey): Promise<boolean> => {
	const words = button.dataset.words ??= button.textContent || '';
	let ok = true;
	try { await navigator.clipboard.writeText(key.nsec()); } catch { ok = false; }
	button.textContent = ok ? 'Copied' : 'Not copied';
	window.setTimeout(() => { button.textContent = words; }, 2000);
	return ok;
};

/** Saves the file. What went wrong, or an empty string. */
const saveKeyFile = async (key: OwnKey, password: string, name: string): Promise<string> => {
	if (password.length < MIN_PASSWORD) return `Use ${MIN_PASSWORD} characters or more.`;
	// The button says so before the work, which holds the page for a moment.
	await new Promise(resolve => setTimeout(resolve, 60));
	const link = document.createElement('a');
	link.href = URL.createObjectURL(new Blob([`${await key.protect(password)}\n`], { type: 'text/plain' }));
	link.download = `nostr-key-${name || key.npub.slice(0, 12)}.txt`;
	link.click();
	window.setTimeout(() => URL.revokeObjectURL(link.href), 10000);
	return '';
};

export { copyKey, saveKeyFile };
