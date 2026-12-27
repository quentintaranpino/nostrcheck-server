import { logger } from "./logger.js";

// Requests refused to strangers are not logged one by one. Once an hour, when they are too many
// to be mistakes, one line says so.
const HOUR_MS = 60 * 60 * 1000;
const MANY = 500;
const MAX_ADDRESSES = 10000;

const refused = new Map<string, { times: number; addresses: Map<string, number> }>();

const noteRefusal = (what: string, ip: string): void => {
	const entry = refused.get(what) || { times: 0, addresses: new Map<string, number>() };
	refused.set(what, entry);
	entry.times++;
	if (entry.addresses.has(ip) || entry.addresses.size < MAX_ADDRESSES) entry.addresses.set(ip, (entry.addresses.get(ip) || 0) + 1);
};

const reportRefusals = (): void => {
	for (const [what, { times, addresses }] of refused) {
		if (times < MANY) continue;
		const [ip, most] = [...addresses].reduce((top, one) => one[1] > top[1] ? one : top);
		logger.warn(`refusals - ${what}: ${times} in the last hour from ${addresses.size} addresses, ${most} of them from ${ip}`);
	}
	refused.clear();
};

setInterval(reportRefusals, HOUR_MS).unref();

export { noteRefusal, reportRefusals };
