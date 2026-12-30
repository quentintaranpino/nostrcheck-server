// Which modules count as on. Free of project imports: the settings page uses it too.

// Part of the server itself: without them nobody can manage it, bans don't apply or the
// register form can't list the domains. What the config says of them doesn't count.
const ALWAYS_ON = ["admin", "security", "domains", "verify"];

// A name registered here is of no use while its address doesn't answer.
const NEEDS: { [name: string]: string } = { register: "nostraddress" };

/** Whether a module is on, with what it needs. */
const isOn = (modules: { [name: string]: { enabled?: boolean } } | undefined, name: string): boolean =>
	ALWAYS_ON.includes(name) || (!!modules?.[name]?.enabled && (!NEEDS[name] || isOn(modules, NEEDS[name])));

export { ALWAYS_ON, isOn };
