/** A note in a few lines: its links shortened to their site, its pictures and videos counted instead of shown. */

const IMAGE = /https?:\/\/\S+\.(?:jpe?g|png|webp|gif|avif)(?:\?\S*)?/gi;
const VIDEO = /https?:\/\/\S+\.(?:mp4|webm|mov)(?:\?\S*)?/gi;
const MAX_TEXT = 1200;

/**
 * @param content - The text of the note.
 * @returns The text, and what it carries in words ("2 pictures"), "" without any.
 */
const shortNote = (content: string): { text: string, media: string } => {
	const pictures = content.match(IMAGE)?.length ?? 0;
	const videos = content.match(VIDEO)?.length ?? 0;
	const text = content.replace(IMAGE, " ").replace(VIDEO, " ")
		.replace(/https?:\/\/([^/\s]+)\S*/g, (_, host) => `${host.replace(/^www\./, "")}/…`)
		.replace(/nostr:((?:npub|note|nevent|nprofile|naddr)1[0-9a-z]+)/g, (_, id) => `${id.slice(0, 10)}…${id.slice(-4)}`)
		.replace(/[ \t]+/g, " ").replace(/\s*\n\s*\n\s*/g, "\n\n").trim();
	const many = (n: number, one: string): string => n == 0 ? "" : n == 1 ? `1 ${one}` : `${n} ${one}s`;
	return { text: text.slice(0, MAX_TEXT), media: [many(pictures, "picture"), many(videos, "video")].filter(Boolean).join(", ") };
};

export { shortNote };
