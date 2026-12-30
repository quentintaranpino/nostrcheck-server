// Which modules count as on. Free of project imports: the settings page uses it too.

// Part of the server itself: without them nobody can manage it, bans don't apply or the
// register form can't list the domains. What the config says of them doesn't count.
const ALWAYS_ON = ["admin", "security", "domains", "verify"];

/** Whether a module is on. */
const isOn = (modules: { [name: string]: { enabled?: boolean } } | undefined, name: string): boolean => ALWAYS_ON.includes(name) || !!modules?.[name]?.enabled;

export { ALWAYS_ON, isOn };
