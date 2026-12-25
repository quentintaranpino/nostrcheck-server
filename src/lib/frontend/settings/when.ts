// When a setting is on the page. The server uses it for the first render and
// the browser while the form is edited.
import type { SettingGroup, When } from "./types.js";

// One flat condition: the value of `key`, as text, has to be in the list, or out of it.
interface Condition {
	key: string;
	values: string[];
	not: boolean;
}

const flat = (when: When): Condition => {
	const list = when.is !== undefined ? when.is : when.not;
	return { key: when.key, values: (Array.isArray(list) ? list : [list]).map(value => String(value ?? "")), not: when.is === undefined };
};

/**
 * Every condition a setting or a group depends on, those of its controllers included.
 * @param own - The `when` of the group and of the field.
 * @param groups - Where to find the controllers.
 * @returns The conditions, all of which have to hold. The outermost goes first.
 */
const conditionsFor = (own: (When | undefined)[], groups: SettingGroup[]): Condition[] => {
	const found: Condition[] = [];
	const add = (when: When | undefined, seen: string[]): void => {
		if (!when || seen.includes(when.key)) return;
		const group = groups.find(item => item.fields.some(field => field.key == when.key));
		add(group?.when, [...seen, when.key]);
		add(group?.fields.find(field => field.key == when.key)?.when, [...seen, when.key]);
		const condition = flat(when);
		if (!found.some(other => JSON.stringify(other) == JSON.stringify(condition))) found.push(condition);
	};
	for (const when of own) add(when, []);
	return found;
};

/**
 * The first condition that doesn't hold.
 * @param conditions - From conditionsFor.
 * @param read - Value of a setting as text: "true" / "false" for a switch.
 * @returns The condition, or null when all of them hold.
 */
const failing = (conditions: Condition[], read: (key: string) => string): Condition | null => {
	return conditions.find(condition => condition.values.includes(read(condition.key)) == condition.not) || null;
};

export { conditionsFor, failing };
export type { Condition };
