// When a copy is due and which ones stay. Dates in the time zone of the server.
// No project imports: the scripts load this too.

import type { BackupEvery, BackupKeep } from "../../interfaces/backup.js";

const two = (n: number): string => String(n).padStart(2, "0");

/** Name of the folder of a copy, "2027-01-01_0400". */
const backupName = (at: number): string => {
	const date = new Date(at);
	return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}_${two(date.getHours())}${two(date.getMinutes())}`;
};

const NAME = /^(\d{4})-(\d{2})-(\d{2})_(\d{2})(\d{2})$/;

/** When a copy was made, from the name of its folder. Null when the folder is not one of ours. */
const backupTime = (name: string): number | null => {
	const found = NAME.exec(name);
	return found ? new Date(+found[1], +found[2] - 1, +found[3], +found[4], +found[5]).getTime() : null;
};

// The day, the week (from Sunday) or the month a moment is in, moved by some of them.
const startOf = (at: number, every: BackupEvery, move: number = 0): Date => {
	const date = new Date(at);
	if (every == "month") return new Date(date.getFullYear(), date.getMonth() + move, 1);
	const back = every == "week" ? date.getDay() : 0;
	return new Date(date.getFullYear(), date.getMonth(), date.getDate() - back + move * (every == "week" ? 7 : 1));
};

const slotIn = (at: number, every: BackupEvery, time: string, move: number): number => {
	const [hours, minutes] = time.split(":").map(part => Number(part) || 0);
	const day = startOf(at, every, move);
	return new Date(day.getFullYear(), day.getMonth(), day.getDate(), hours, minutes).getTime();
};

/** The last moment a copy should have started, and the next one. */
const backupSlots = (now: number, every: BackupEvery, time: string): { last: number, next: number } => {
	const here = slotIn(now, every, time, 0);
	return here <= now ? { last: here, next: slotIn(now, every, time, 1) } : { last: slotIn(now, every, time, -1), next: here };
};

/**
 * Which copies stay. The newest days, and the first copy of each of the last weeks and months:
 * the first one, so that it is always the same copy that waits for its turn to go.
 * @param names - Folders of the copies.
 * @param keep - How many of each.
 */
const keptBackups = (names: string[], keep: BackupKeep): Set<string> => {
	const copies = names.map(name => ({ name, at: backupTime(name) })).filter((copy): copy is { name: string, at: number } => copy.at != null).sort((a, b) => a.at - b.at);
	const kept = new Set<string>();
	const choose = (every: BackupEvery, amount: number, which: "first" | "last"): void => {
		const periods = new Map<number, string>();
		for (const copy of copies) {
			const period = startOf(copy.at, every).getTime();
			if (which == "last" || !periods.has(period)) periods.set(period, copy.name);
		}
		if (amount > 0) [...periods.values()].slice(-amount).forEach(name => kept.add(name));
	};
	choose("day", keep.daily, "last");
	choose("week", keep.weekly, "first");
	choose("month", keep.monthly, "first");
	// Never without the one just made.
	if (copies.length > 0) kept.add(copies[copies.length - 1].name);
	return kept;
};

export { backupName, backupTime, backupSlots, keptBackups };
