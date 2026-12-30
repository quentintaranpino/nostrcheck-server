import type { DoubtReason, FamilySign } from "../../interfaces/doubts.js";

// How /dashboard/doubts says why (components/admin/doubts.ejs).

const signWords: Record<FamilySign, string> = {
	about: "The same text in their profiles",
	numbered: "The same name with another number",
	random: "Random letters that start the same way",
	clock: "Registered like clockwork, always the same time apart",
	words: "Names made of the same words",
	rush: "Many with the same kind of name in a few hours",
};

const reasonWords = (reason: DoubtReason): string => {
	switch (reason.code) {
		case "reports": return `Reported${reason.types.length > 0 ? ` for ${reason.types.join(" and ")}` : ""} by ${reason.people == 1 ? "somebody" : `${reason.people} people`} you trust`;
		case "mutes": return `Muted by ${reason.people} people you trust`;
		case "same": return `${reason.count} of its last ${reason.of} notes say the same`;
		case "crowd": return `${reason.count} of its last notes mention ten people or more`;
	}
};

export { reasonWords, signWords };
