/**
 * The key made in Tools, handed to the register page in another tab: from one
 * window to the other in memory, never through the address or the storage.
 */
const ASK = 'nostrcheck:which-key';
const FROM_TOOLS = '#my-key';

/** Opens the register page and gives it the key when it asks. False when the browser didn't open it. */
const giveKey = (nsec: string): boolean => {
	const opened = window.open(`/register${FROM_TOOLS}`, '_blank');
	if (!opened) return false;
	const answer = (event: MessageEvent): void => {
		if (event.origin != location.origin || event.source != opened || event.data != ASK) return;
		window.removeEventListener('message', answer);
		opened.postMessage({ nsec }, location.origin);
	};
	window.addEventListener('message', answer);
	window.setTimeout(() => window.removeEventListener('message', answer), 60000);
	return true;
};

/** On the register page: the key of the Tools tab, or an empty string if nobody has one. */
const takeKey = (): Promise<string> => new Promise(resolve => {
	const from = window.opener as Window | null;
	if (location.hash != FROM_TOOLS || !from) { resolve(''); return; }
	history.replaceState(null, '', location.pathname + location.search);
	const done = (nsec: string): void => { window.clearTimeout(timer); window.removeEventListener('message', read); resolve(nsec); };
	const read = (event: MessageEvent): void => {
		if (event.origin == location.origin && event.source == from && typeof event.data?.nsec == 'string') done(event.data.nsec);
	};
	const timer = window.setTimeout(() => done(''), 3000);
	window.addEventListener('message', read);
	try { from.postMessage(ASK, location.origin); } catch { done(''); }
});

export { giveKey, takeKey };
