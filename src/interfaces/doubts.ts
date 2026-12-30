// The addresses somebody should look at (lib/doubts.ts).

// What the events of the relay say about some keys. `by` is who says it, `at` in seconds.
interface AccountSigns {
	reports: { by: string; about: string; type: string; at: number }[];
	mutes: { by: string; about: string }[];
	// The last notes of each key: how many, how many say the same (one of them in `text`), how many name a crowd.
	notes: { key: string; count: number; same: number; crowd: number; text: string }[];
	profiles: { key: string; about: string; bot: boolean }[];
}

interface DoubtAccount {
	id: number;
	key: string;
	name: string;
	// Seconds.
	at: number;
	// An admin: never in doubt.
	admin: boolean;
	// It paid: never part of a group, what it does still counts.
	paid: boolean;
	// When an admin said it is fine, 0 for never. Only later reports count again.
	fine: number;
	// Switched off or banned: helps to recognise the next ones, never listed.
	gone: boolean;
}

type DoubtReason =
	{ code: "reports"; people: string[]; types: string[]; at: number } |
	{ code: "mutes"; people: number } |
	{ code: "same"; count: number; of: number; text: string } |
	{ code: "crowd"; count: number; text: string };

type FamilySign = "about" | "numbered" | "random" | "clock" | "words" | "rush";

// In words, for the admin and for the AI model.
const signWords: Record<FamilySign, string> = {
	about: "The same text in their profiles",
	numbered: "The same name with another number",
	random: "Random letters that start the same way",
	clock: "Registered like clockwork, always the same time apart",
	words: "Names made of the same words",
	rush: "Many with the same kind of name, minutes apart",
};

const reasonNames: Record<DoubtReason["code"], string> = {
	reports: "Reported by people the admin trusts",
	mutes: "Muted by people the admin trusts",
	same: "The same note again and again",
	crowd: "Notes that mention a crowd",
};

// Accounts that look made by the same hand, each with what gives it away.
interface Family {
	members: { account: DoubtAccount; signs: FamilySign[] }[];
}

interface Doubt {
	id: number;
	// The first account of its group, 0 when it is alone.
	family: number;
	signs: FamilySign[];
	reasons: DoubtReason[];
	// How many like it are switched off or banned.
	gone: number;
	// How many notes of it the relay has, up to the ones that were read.
	notes: number;
}

interface DoubtRun {
	at: number;
	accounts: number;
	admins: number;
	followed: number;
	known: number;
}

type DoubtDecision = "" | "fine" | "off";

// An address in doubt, or decided, with what the dashboard shows of it.
interface DoubtRow {
	id: number;
	hex: string;
	name: string;
	domain: string;
	at: number;
	family: number;
	signs: FamilySign[];
	reasons: DoubtReason[];
	gone: number;
	notes: number;
	files: number;
	decision: DoubtDecision;
	why: string;
	decidedAt: number;
	// What the AI model said, "" when it wasn't asked. `asked` is about what.
	verdict: string;
	opinion: string;
	asked: string;
}

export { AccountSigns, DoubtAccount, DoubtReason, FamilySign, Family, Doubt, DoubtRow, DoubtRun, DoubtDecision, signWords, reasonNames };
