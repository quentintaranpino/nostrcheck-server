// The addresses somebody should look at (lib/doubts.ts).

// What the events of the relay say about some keys. `by` is who says it.
interface AccountSigns {
	reports: { by: string; about: string; type: string }[];
	mutes: { by: string; about: string }[];
	// The last notes of each key: how many, how many say the same, how many name a crowd.
	notes: { key: string; count: number; same: number; crowd: number }[];
	abouts: { key: string; text: string }[];
}

interface DoubtAccount {
	id: number;
	key: string;
	name: string;
	// Seconds.
	at: number;
	// An admin checked it, it paid, or it is an admin: never in doubt.
	safe: boolean;
}

type DoubtReason =
	{ code: "reports"; people: number; types: string[] } |
	{ code: "mutes"; people: number } |
	{ code: "same"; count: number; of: number } |
	{ code: "crowd"; count: number };

type FamilySign = "about" | "numbered" | "random" | "clock" | "words" | "rush";

// Accounts that look made by the same hand.
interface Family {
	name: string;
	signs: FamilySign[];
	ids: number[];
}

interface Doubt {
	id: number;
	family: string;
	signs: FamilySign[];
	reasons: DoubtReason[];
}

interface DoubtRun {
	at: number;
	accounts: number;
	admins: number;
	followed: number;
	known: number;
}

export { AccountSigns, DoubtAccount, DoubtReason, FamilySign, Family, Doubt, DoubtRun };
