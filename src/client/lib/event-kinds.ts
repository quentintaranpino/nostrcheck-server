/** The kinds of event people meet most, in words. */
const KINDS: Record<number, string> = { 0: 'Profile', 1: 'Note', 3: 'Follow list', 4: 'Private message', 5: 'Deletion', 6: 'Repost', 7: 'Reaction', 1059: 'Private message', 1063: 'File', 1111: 'Comment', 1984: 'Report', 9735: 'Zap', 10002: 'Relay list', 10063: 'Media servers', 24242: 'Blossom authorization', 27235: 'HTTP authorization', 30023: 'Article' };

const kindName = (kind: number): string => KINDS[kind] ? `${KINDS[kind]} (kind ${kind})` : `Kind ${kind}`;

export { kindName };
