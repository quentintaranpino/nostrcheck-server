/**
 * Notices of the overview somebody has looked at and dismissed, in this browser.
 * One comes back after a day, when it is about something else (another key, for
 * example), or when its number has grown by a quarter.
 */
interface Notice { key: string; href: string; main: string }
type Hidden = Record<string, { at: number; href: string; main: string }>;

const KEPT = 'nc-ov-hidden';
const A_DAY = 24 * 60 * 60 * 1000;

const amount = (main: string): number => Number(main.replace(/[^\d.]/g, '')) || 0;

const isHidden = (hidden: Hidden, notice: Notice, now: number = Date.now()): boolean => {
	const kept = hidden[notice.key];
	return !!kept && now - kept.at < A_DAY && kept.href == notice.href && amount(notice.main) <= amount(kept.main) * 1.25;
};

const readHidden = (): Hidden => {
	try {
		const kept = JSON.parse(localStorage.getItem(KEPT) || '{}');
		return kept && typeof kept == 'object' ? kept : {};
	} catch { return {}; }
};

const write = (hidden: Hidden): Hidden => {
	try { localStorage.setItem(KEPT, JSON.stringify(hidden)); } catch { /* until the page is closed */ }
	return hidden;
};

const hide = ({ key, href, main }: Notice): Hidden => write({ ...readHidden(), [key]: { at: Date.now(), href, main } });
const showAll = (): Hidden => write({});

export { hide, isHidden, readHidden, showAll };
