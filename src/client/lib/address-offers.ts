/** Another address, on /account/addresses: the name typed, on every domain that still can give one. */
import { offerText } from '../../lib/frontend/offers.js';
import type { AddressOffer } from '../../interfaces/account.js';

const mountOffers = (root: HTMLElement): void => {
	const input = root.querySelector<HTMLInputElement>('[data-offer-name]');
	const state = root.querySelector<HTMLElement>('[data-offer-state]');
	const cards = [...root.querySelectorAll<HTMLElement>('[data-offer-domain]')];
	if (!input) return;
	const say = (text: string): void => { if (state) state.textContent = text; };
	let turn = 0, timer = 0;
	const look = async (): Promise<void> => {
		const name = input.value.trim().toLowerCase();
		const mine = ++turn;
		if (!/^[a-z0-9_-]+$/.test(name)) { say(name ? 'Use letters, numbers, dashes and underscores only.' : 'Write the name you would like.'); return; }
		for (const card of cards) { const label = card.querySelector('[data-offer-user]'); if (label) label.textContent = name; }
		try {
			const data = await (await fetch(`/api/v2/account/offers?name=${encodeURIComponent(name)}`)).json();
			if (mine != turn) return;
			if (data.status != 'success') { say('Prices could not be read. Try again in a moment.'); return; }
			const offers = data.offers as AddressOffer[];
			for (const card of cards) {
				const offer = offers.find(one => one.domain == card.dataset.offerDomain);
				if (!offer) continue;
				const text = offerText(offer);
				card.dataset.state = offer.state;
				const price = card.querySelector('[data-offer-price]'), note = card.querySelector('[data-offer-note]');
				if (price) price.textContent = text.price;
				if (note) note.textContent = text.note;
				const link = card.querySelector<HTMLAnchorElement>('[data-offer-get]');
				if (!link) continue;
				link.hidden = !text.free;
				link.href = `/register?name=${encodeURIComponent(name)}&domain=${encodeURIComponent(offer.domain)}`;
				link.setAttribute('aria-label', `Get ${name}@${offer.domain}`);
			}
			const free = offers.filter(offer => offer.state == 'free').length;
			say(`${name} is available on ${free} of ${offers.length} ${offers.length == 1 ? 'domain' : 'domains'}.`);
		} catch { if (mine == turn) say('Prices could not be read. Try again in a moment.'); }
	};
	input.addEventListener('input', () => { window.clearTimeout(timer); timer = window.setTimeout(look, 350); });
	root.querySelector('form')?.addEventListener('submit', event => { event.preventDefault(); window.clearTimeout(timer); look(); });
};

export { mountOffers };
