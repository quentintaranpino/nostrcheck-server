/**
 * The Nostr profile editor (kind 0). It lives on Nostr, not on this server:
 * saving reads the newest kind 0 from the person's relays, merges only the
 * fields they changed over it and publishes it signed with their key, so
 * fields another client set are kept.
 *
 * Markup, inside the form: inputs named name, display_name, picture, banner,
 * nip05, lud16, website, about; [data-pf-upload="picture|banner"] buttons and
 * one hidden [data-pf-file] input; [data-pf-save] and [data-pf-save-state];
 * [data-pf-nip05-suggest] to offer an address registered here; [data-pf-preview],
 * how it will look, with a [data-pf-pick="picture|banner"] button over each picture.
 */
import { clean, signEvent, signer, now, type Kind0 } from './nostr.js';
import { guardLeaving } from './leave-guard.js';
import { paintProfile } from './profile-head.js';
import { NOT_SURE, publishNext, readLatest } from './replaceable.js';

interface ProfileFormOptions {
	pubkey: string;
	readRelays: () => string[];
	// The addresses registered here, to offer one as the NIP-05.
	addresses: string[];
	nsec: () => string;
	needKey: () => void;
	onLoaded?: (profile: Kind0) => void;
	onSaved?: (profile: Kind0) => void;
}

const FIELDS = ['name', 'display_name', 'picture', 'banner', 'nip05', 'lud16', 'website', 'about'] as const;

const mountProfileForm = (form: HTMLFormElement, options: ProfileFormOptions): void => {
	const field = (name: string): HTMLInputElement | HTMLTextAreaElement | null => form.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[name="${name}"]`);
	const stateEl = form.querySelector<HTMLElement>('[data-pf-save-state]');
	const setState = (text: string): void => { if (stateEl) stateEl.textContent = text; };
	const dirty = (): boolean => FIELDS.some(name => { const input = field(name); return !!input && input.value != input.defaultValue; });

	// How it will look. The pictures are loaded again only when their address changes.
	const preview = form.querySelector<HTMLElement>('[data-pf-preview]');
	const media = preview?.querySelector<HTMLElement>('[data-pf-media]');
	let shown = '', later = 0;
	const paint = (): void => {
		if (!preview) return;
		const value = (name: string, max: number): string => clean(field(name)?.value, max);
		const put = (part: string, text: string): void => { const node = preview.querySelector(`[data-pf-pv-${part}]`); if (node) node.textContent = text; };
		const profile: Kind0 = { picture: value('picture', 300), banner: value('banner', 300), nip05: value('nip05', 120), website: value('website', 300), lud16: value('lud16', 120) };
		const name = value('display_name', 120) || value('name', 120);
		put('name', name);
		put('user', value('name', 120) && value('name', 120) != name ? `@${value('name', 120)}` : '');
		put('about', value('about', 2000));
		paintProfile(preview.querySelector('[data-pf-links]')?.parentElement || preview, { nip05: profile.nip05, website: profile.website, lud16: profile.lud16 }, [], false);
		clearTimeout(later);
		const pictures = `${profile.picture} ${profile.banner}`;
		if (media && pictures != shown) later = window.setTimeout(() => { shown = pictures; paintProfile(media, profile, []); }, 300);
	};
	form.addEventListener('input', paint);
	for (const button of form.querySelectorAll<HTMLElement>('[data-pf-pick]')) button.addEventListener('click', () => form.querySelector<HTMLElement>(`[data-pf-upload="${button.dataset.pfPick}"]`)?.click());
	for (const [part, name] of [['[data-pf-avatar]', 'picture'], ['[data-pf-banner]', 'banner']]) media?.querySelector(part)?.addEventListener('error', () => setState(`The address of the ${name} doesn't open a picture.`), true);

	const fill = (profile: Kind0): void => {
		if (dirty()) return;
		for (const name of FIELDS) {
			const input = field(name);
			if (!input) continue;
			const value = typeof profile[name] == 'string' ? String(profile[name]) : '';
			input.value = value;
			input.defaultValue = value;
		}
		suggest();
		paint();
	};

	// No NIP-05 yet: offer the address registered here, without filling it in for them.
	const suggestButton = form.querySelector<HTMLButtonElement>('[data-pf-nip05-suggest]');
	const suggest = (): void => {
		const nip05 = field('nip05');
		if (!suggestButton || !nip05) return;
		const offer = options.addresses[0] || '';
		suggestButton.hidden = !offer || nip05.value.trim() != '';
		suggestButton.textContent = `Use ${offer}`;
	};
	suggestButton?.addEventListener('click', () => {
		const nip05 = field('nip05');
		if (!nip05 || !options.addresses[0]) return;
		nip05.value = options.addresses[0];
		suggestButton.hidden = true;
		paint();
		nip05.focus();
	});
	field('nip05')?.addEventListener('input', suggest);

	// Nothing to type over until what there is has been read.
	const inputs = FIELDS.map(field).filter(input => input != null);
	const wait = (on: boolean): void => {
		for (const input of inputs) { input.toggleAttribute('data-wait', on); input.readOnly = on; }
		form.setAttribute('aria-busy', String(on));
		preview?.toggleAttribute('data-loading', on);
		preview?.setAttribute('aria-busy', String(on));
	};
	wait(true);
	setState('Reading your profile from your relays…');
	readLatest(options.pubkey, [0], options.readRelays()).then(({ events, sure }) => {
		const event = events.get(0);
		let profile: Kind0 = {};
		try { profile = event ? JSON.parse(event.content) : {}; } catch { profile = {}; }
		if (!profile || typeof profile != 'object') profile = {};
		wait(false);
		fill(profile);
		options.onLoaded?.(profile);
		setState(event ? '' : !sure ? 'Your relays did not answer. Reload the page to try again.' : 'No profile found on your relays yet. Fill it in and publish to create one.');
	});

	guardLeaving({
		pending: dirty,
		title: 'Leave without publishing?',
		text: () => 'The changes to your profile are not published and will be lost.',
		stay: 'Keep editing',
		leave: 'Leave without publishing',
	});

	// Picture and banner: upload over Blossom signed by the extension, then fill the field.
	const picker = form.querySelector<HTMLInputElement>('[data-pf-file]');
	let target = '';
	for (const button of form.querySelectorAll<HTMLButtonElement>('[data-pf-upload]')) {
		button.addEventListener('click', () => {
			if (!signer()) { setState('Uploading from here needs a Nostr browser extension. Or upload on the Upload page and paste the link.'); return; }
			target = button.dataset.pfUpload || '';
			picker?.click();
		});
	}
	picker?.addEventListener('change', async () => {
		const file = picker.files?.[0];
		picker.value = '';
		const input = field(target);
		const button = form.querySelector<HTMLButtonElement>(`[data-pf-upload="${target}"]`);
		if (!file || !input || !button) return;
		button.disabled = true;
		button.textContent = 'Uploading…';
		try {
			const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
			const hash = Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
			const auth = await signEvent({ kind: 24242, tags: [['t', 'upload'], ['x', hash], ['expiration', String(now() + 3600)]], content: 'Blossom authorization event for file upload' }, options.pubkey, '');
			const response = await fetch('/api/v2/media/upload', { method: 'PUT', headers: { Authorization: `Nostr ${btoa(JSON.stringify(auth))}`, 'Content-Type': file.type || 'application/octet-stream' }, body: file });
			const data = await response.json().catch(() => ({}));
			if (response.status == 402) throw new Error('This file needs a payment first. Upload it on the Upload page, then paste the link here.');
			if (!response.ok) throw new Error(data.message || response.headers.get('X-Reason') || `Upload failed (${response.status})`);
			const tags: string[][] = data.nip94_event && Array.isArray(data.nip94_event.tags) ? data.nip94_event.tags : [];
			const url = (tags.find(t => t[0] == 'url') || [])[1] || data.url || '';
			if (!url) throw new Error('The server returned no link');
			input.value = url;
			paint();
			setState('Uploaded. Publish to use it on your profile.');
		} catch (error) {
			setState(error instanceof Error ? error.message : 'Upload failed');
		} finally { button.disabled = false; button.textContent = 'Upload'; }
	});

	form.addEventListener('submit', async event => {
		event.preventDefault();
		const save = form.querySelector<HTMLButtonElement>('[data-pf-save]');
		if (!save) return;
		const changed: Kind0 = {};
		for (const name of FIELDS) {
			const input = field(name);
			if (input && input.value != input.defaultValue) changed[name] = clean(input.value, name == 'about' ? 2000 : 300);
		}
		if (Object.keys(changed).length == 0) { setState('Nothing changed.'); return; }
		const nsec = options.nsec();
		if (!signer() && !nsec) { options.needKey(); setState('Publishing needs your signer: a Nostr browser extension, or your nsec in the field below.'); return; }

		save.disabled = true;
		try {
			setState('Reading your current profile…');
			const latest = await readLatest(options.pubkey, [0], options.readRelays());
			if (!latest.sure) throw new Error(NOT_SURE);
			const before = latest.events.get(0);
			let current: Kind0 = {};
			try { current = before ? JSON.parse(before.content) : {}; } catch { current = {}; }
			const content = { ...current, ...changed };
			setState('Signing…');
			if (!await publishNext(options.pubkey, { kind: 0, tags: before?.tags || [], content: JSON.stringify(content) }, latest, nsec)) throw new Error('No relay accepted the profile. Nothing changed.');
			for (const name of FIELDS) { const input = field(name); if (input) input.defaultValue = input.value; }
			options.onSaved?.(content);
			setState('Profile published to your relays.');
		} catch (error) {
			setState(error instanceof Error ? error.message : 'Could not publish the profile.');
		} finally { save.disabled = false; }
	});
};

export { mountProfileForm };
