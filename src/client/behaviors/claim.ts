/**
 * Home "Get a Nostr address" form. /register/available is the single source
 * of truth: it answers available with its price, taken, or a reason to show verbatim.
 */
import { fillDomains } from '../lib/domain-options.js';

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

	// Every domain this server registers on, with the one of the page chosen.
	(async () => {
		try {
			const res = await fetch('/api/v2/domains');
			const data = await res.json();
			fillDomains(domain, (data && data.availableDomains) || {});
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
			const address = name + '@' + domain.value, price = Number(data.price) || 0;
			if (data.available === true) setState('available', address + (price > 0 ? ' is available for ' + price.toLocaleString('en') + ' sats, paid once' : ' is available'));
			// Theirs already, and not paid yet: the register page brings its invoice back.
			else if (data.waiting === true) setState('available', address + ' waits for your payment');
			else if (data.reason) setState('invalid', data.reason);
			else setState('taken', 'Already taken. Try another name.');
		} catch (err) {
			if ((err as Error).name == 'AbortError') return;
			setState('error', 'Could not check the name. Try again.');
		}
	};

	input.addEventListener('input', () => { clearTimeout(timer); timer = window.setTimeout(check, 400); });
	domain.addEventListener('change', () => { void check(); });
	form.addEventListener('submit', e => { if (button.disabled) e.preventDefault(); });
};

export { initClaim };
