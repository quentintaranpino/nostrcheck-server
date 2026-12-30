import { DoubtDecision, DoubtReason, DoubtRow, signWords } from "../../interfaces/doubts.js";
import { accountFormat } from "./account.js";

// How /dashboard/doubts says why (islands/people).

interface PersonLink { name: string; href: string }

interface CardReason {
	text: string;
	// Who reported it.
	by: PersonLink[];
	// One of its notes.
	quote: string;
}

interface CardMember {
	id: number;
	address: string;
	href: string;
	at: string;
	// What it has here, "" when nothing: somebody may be using it.
	uses: string;
	why: string;
}

interface DoubtCard {
	key: string;
	name: string;
	// The ones of a group, or one alone.
	group: boolean;
	why: CardReason[];
	// What the AI model said, "" when it wasn't asked.
	opinion: string;
	when: string;
	members: CardMember[];
}

interface DecidedCard {
	key: string;
	name: string;
	ids: number[];
	decision: DoubtDecision;
	why: string;
	at: string;
}

const verdictWords: Record<string, string> = {
	person: "a normal person",
	robot: "a robot that does no harm",
	spam: "spam",
	scam: "a scam",
	impersonation: "somebody who pretends to be another",
};

const opinionOf = (rows: DoubtRow[]): string => {
	const asked = rows.find(row => row.verdict != "");
	if (!asked) return "";
	const said = verdictWords[asked.verdict] ? `The AI model thinks it is ${verdictWords[asked.verdict]}` : "The AI model is not sure";
	return asked.opinion == "" ? said : `${said}. ${asked.opinion}`;
};

const { day } = accountFormat;
const plural = (count: number, one: string): string => `${count.toLocaleString("en")} ${one}${count == 1 ? "" : "s"}`;

const nameIn = (profile: string | undefined): string => {
	try {
		const { display_name, name } = JSON.parse(profile || "{}") || {};
		return [display_name, name].find(text => typeof text == "string" && text.trim() != "")?.trim().slice(0, 40) || "";
	} catch {
		return "";
	}
};

const reasonWords = (reason: DoubtReason, profiles: Map<string, string>): CardReason => {
	switch (reason.code) {
		case "reports": return {
			text: `Reported${reason.types.length > 0 ? ` for ${reason.types.join(" and ")}` : ""} by ${reason.people.length == 1 ? "somebody" : `${reason.people.length} people`} you trust, the last time on ${day(reason.at)}`,
			by: reason.people.map(hex => ({ name: nameIn(profiles.get(hex)) || `${hex.slice(0, 8)}…`, href: `/u/${hex}` })), quote: "",
		};
		case "mutes": return { text: `Muted by ${reason.people} people you trust`, by: [], quote: "" };
		case "same": return { text: `${reason.count} of its last ${reason.of} notes say the same`, by: [], quote: reason.text };
		case "crowd": return { text: `${reason.count} of its last notes mention ten people or more`, by: [], quote: reason.text };
	}
};

const datesOf = (rows: DoubtRow[]): string => {
	const first = day(Math.min(...rows.map(row => row.at))), last = day(Math.max(...rows.map(row => row.at)));
	return first == last ? first : `${first} to ${last}`;
};

const gather = <T>(rows: DoubtRow[], keyOf: (row: DoubtRow) => string, make: (key: string, rows: DoubtRow[]) => T): T[] => {
	const groups = new Map<string, DoubtRow[]>();
	for (const row of rows) groups.set(keyOf(row), [...groups.get(keyOf(row)) || [], row]);
	return [...groups].map(([key, members]) => make(key, members));
};

/** What the page shows: a card for each decision, the biggest first, and the ones already taken. */
const doubtCards = (rows: DoubtRow[], profiles: Map<string, string>): { cards: DoubtCard[]; decided: DecidedCard[] } => {
	const inOrder = [...rows].sort((a, b) => a.at - b.at);
	const cards = gather(inOrder.filter(row => row.decision == ""), row => row.family > 0 ? `g${row.family}` : `a${row.id}`, (key, members): DoubtCard => {
		const signs = [...new Set(members.flatMap(row => row.signs))].map(sign => ({ sign, count: members.filter(row => row.signs.includes(sign)).length })).sort((a, b) => b.count - a.count);
		const why = signs.map(({ sign, count }): CardReason => ({ text: count == members.length ? signWords[sign] : `${signWords[sign]}, ${count} of them`, by: [], quote: "" }));
		if (members[0].gone > 0) why.push({ text: `${members[0].gone} more like ${members.length == 1 ? "it" : "them"} ${members[0].gone == 1 ? "is" : "are"} already switched off or banned`, by: [], quote: "" });
		if (members[0].family == 0) why.push(...members[0].reasons.map(reason => reasonWords(reason, profiles)));
		return {
			key, name: members[0].name, group: members[0].family > 0, why, opinion: opinionOf(members), when: datesOf(members),
			members: members.map(row => ({
				id: row.id, address: `${row.name}@${row.domain}`, href: `/u/${row.hex}`, at: day(row.at),
				uses: [row.notes > 0 ? plural(row.notes, "note") : "", row.files > 0 ? plural(row.files, "file") : ""].filter(Boolean).join(", "),
				why: [...(signs.length > 1 ? row.signs.map(sign => signWords[sign]) : []), ...(row.family > 0 ? row.reasons.map(reason => reasonWords(reason, profiles).text) : [])].join(". "),
			})),
		};
	}).sort((a, b) => b.members.length - a.members.length);
	const decided = gather(inOrder.filter(row => row.decision != ""), row => `${row.decidedAt} ${row.decision} ${row.family || `a${row.id}`}`, (key, members): DecidedCard => ({
		key, name: members[0].name, ids: members.map(row => row.id), decision: members[0].decision, why: members[0].why, at: day(members[0].decidedAt),
	})).sort((a, b) => b.key.localeCompare(a.key));
	return { cards, decided };
};

export { doubtCards };
export type { CardMember, CardReason, DecidedCard, DoubtCard };
