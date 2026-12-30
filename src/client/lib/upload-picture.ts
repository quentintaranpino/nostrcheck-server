/**
 * Uploads a picture to this server over Blossom, signed by the extension, for a form that
 * needs its link: the profile editor and the texts of the settings.
 */
import { now, signEvent, signer } from './nostr.js';

/**
 * @param pubkey - Who signs. Empty: whoever the extension has.
 * @returns The link of the file.
 * @throws With what to say when it can't be uploaded.
 */
const uploadPicture = async (file: File, pubkey: string): Promise<string> => {
	const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
	const hash = Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
	const owner = pubkey || await signer()?.getPublicKey() || '';
	const auth = await signEvent({ kind: 24242, tags: [['t', 'upload'], ['x', hash], ['expiration', String(now() + 3600)]], content: 'Blossom authorization event for file upload' }, owner, '');
	const response = await fetch('/api/v2/media/upload', { method: 'PUT', headers: { Authorization: `Nostr ${btoa(JSON.stringify(auth))}`, 'Content-Type': file.type || 'application/octet-stream' }, body: file });
	const data = await response.json().catch(() => ({}));
	if (response.status == 402) throw new Error('This file needs a payment first. Upload it on the Upload page, then paste the link here.');
	if (!response.ok) throw new Error(data.message || response.headers.get('X-Reason') || `Upload failed (${response.status})`);
	const tags: string[][] = data.nip94_event && Array.isArray(data.nip94_event.tags) ? data.nip94_event.tags : [];
	const url = (tags.find(t => t[0] == 'url') || [])[1] || data.url || '';
	if (!url) throw new Error('The server returned no link');
	return url;
};

export { uploadPicture };
