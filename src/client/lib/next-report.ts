import { rowKey } from './dash-format.js';
import type { Row } from './dash-format.js';

const keyOf = (row: Row): string => rowKey(row, 0);

/** The file a report is about: its reports are looked at together, once. */
const fileOf = (row: Row): string => String(row.blob_id ?? '');

/**
 * The report to look at after one: the next of the table as it was, then the ones that came
 * up from below, then whatever else is waiting. Never one already seen in this round.
 * @param current - The report in sight.
 * @param before - The rows of the table when it was opened.
 * @param now - The rows of the table read again.
 * @param waiting - The first reports still to handle, whatever the table shows.
 * @param seen - Files already gone through.
 * @returns The next one, or null when there is none.
 */
const nextReport = (current: Row, before: Row[], now: Row[], waiting: Row[], seen: Set<string>): Row | null => {
	const fits = (row: Row): boolean => row.state == 'todo' && !!row.blob_id && fileOf(row) != fileOf(current) && !seen.has(fileOf(row));
	const at = before.findIndex(row => keyOf(row) == keyOf(current));
	const known = new Set(before.map(keyOf));
	const fresh = new Map(now.map(row => [keyOf(row), row]));
	const below = before.slice(at + 1).map(row => fresh.get(keyOf(row))).filter((row): row is Row => !!row);
	return [...below, ...now.filter(row => !known.has(keyOf(row))), ...waiting].find(fits) || null;
};

export { nextReport, fileOf };
