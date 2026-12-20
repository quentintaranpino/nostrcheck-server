/**
 * Home "Get a Nostr address" form. /register/available is the single source
 * of truth: it answers available, taken, or a reason to show verbatim.
 */
const initClaim = (): void => {
	const form = document.querySelector<HTMLFormElement>('[data-claim]');
	if (!form) return;
	const input = form.querySelector<HTMLInputElement>('input[name="name"]');
	const domain = form.querySelector<HTMLSelectElement>('select[name="domain"]');
	const button = form.querySelector<HTMLButtonElement>('button[type="submit"]');
	const status = document.querySelector<HTMLElement>('[data-claim-status]');
	if (!input || !domain || !button || !status) return;

	const setState = (state: string, message = ''): void => {
		button.disabled = state != 'available';
		status.dataset.state = state;
		status.textContent = message;
	};

	// Every domain this server registers on, current host first.
	(async () => {
		try {
			const res = await fetch('/api/v2/domains');
			const data = await res.json();
			const names = Object.keys((data && data.availableDomains) || {});
			if (!names.length) return;
			domain.replaceChildren(...names.map(name => new Option(name, name, false, name == location.hostname)));
		} catch { /* keep the server host option */ }
	})();

	let timer = 0;
	let inFlight: AbortController | null = null;
	let lastKey = '';

	const check = async (): Promise<void> => {
		const name = input.value.trim().toLowerCase();
		const key = name + '|' + domain.value;
		if (key == lastKey) return;
		lastKey = key;
		inFlight?.abort();
		if (!name) { setState('idle'); return; }
		const controller = new AbortController();
		inFlight = controller;
		setState('checking', 'Checking…');
		try {
			const res = await fetch('/api/v2/register/available?name=' + encodeURIComponent(name) + '&domain=' + encodeURIComponent(domain.value), { signal: controller.signal });
			const data = await res.json();
			if (data.available === true) setState('available', name + '@' + domain.value + ' is free');
			else if (data.reason) setState('invalid', data.reason);
			else setState('taken', 'Already taken. Try another name.');
		} catch (err) {
			if ((err as Error).name == 'AbortError') return;
			setState('error', 'Could not check the name. Try again.');
		}
	};

	// QSL home: the card shows the name as it's typed.
	const preview = document.querySelector<HTMLElement>('[data-claim-preview]');
	const zap = document.querySelector<HTMLElement>('[data-claim-zap]');
	const showPreview = (): void => {
		const name = input.value.trim().toLowerCase() || 'yourname';
		if (preview) preview.textContent = name;
		if (zap) zap.textContent = name + '@' + domain.value;
	};
	input.addEventListener('input', showPreview);
	domain.addEventListener('change', showPreview);

	input.addEventListener('input', () => { clearTimeout(timer); timer = window.setTimeout(check, 400); });
	domain.addEventListener('change', () => { void check(); });
	form.addEventListener('submit', e => { if (button.disabled) e.preventDefault(); });
};

export { initClaim };
