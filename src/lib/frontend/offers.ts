import type { AddressOffer } from "../../interfaces/account.js";

const sats = (n: number): string => `${n.toLocaleString("en")} sats`;

/** What a card says of a domain. */
const offerText = (offer: Pick<AddressOffer, "state" | "price" | "from" | "min" | "max">): { price: string; note: string; free: boolean } => {
	const usual = offer.from > 0 ? `From ${sats(offer.from)}` : "Free";
	if (offer.state == "taken") return { price: "Taken", note: "Try another name", free: false };
	if (offer.state == "short") return { price: usual, note: `${offer.min} characters or more`, free: false };
	if (offer.state == "long") return { price: usual, note: `${offer.max} characters at most`, free: false };
	return { price: offer.price > 0 ? sats(offer.price) : "Free", note: offer.price > 0 ? "Paid once, no renewals" : "Yours to keep", free: true };
};

export { offerText };
