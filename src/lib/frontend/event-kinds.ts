/** The kinds of event people meet most, in words. */
const KINDS: Record<number, string> = { 0: 'Profile', 1: 'Note', 3: 'Follow list', 4: 'Private message', 5: 'Deletion', 6: 'Repost', 7: 'Reaction', 1059: 'Private message', 1063: 'File', 1111: 'Comment', 1984: 'Report', 9735: 'Zap', 10002: 'Relay list', 10063: 'File servers', 24242: 'Blossom authorization', 27235: 'HTTP authorization', 30023: 'Article', 10000: 'Mute list', 30000: 'People list', 30078: 'App data', 30311: 'Live stream', 1311: 'Live chat' };

const kindName = (kind: number): string => KINDS[kind] ? `${KINDS[kind]} (kind ${kind})` : `Kind ${kind}`;

export { kindName };
