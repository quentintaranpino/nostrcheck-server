/**
 * Notes that open in the shared note viewer: a `[data-note-group]` holding
 * `[data-note-item]` elements, each with the event as JSON in data-event.
 * A click anywhere on it opens it, the keyboard uses its time (data-note-open); the arrow keys walk the group. Delegated, so items
 * added later (a feed loading more) work too. Links inside an item keep
 * working as links. The viewer module is only fetched on the first open.
 */
import type { NoteItem } from '../lib/note-viewer.js';

const parse = (node: HTMLElement): NoteItem | null => {
	try { return JSON.parse(node.dataset.event || ''); } catch { return null; }
};

const open = async (group: HTMLElement, item: HTMLElement): Promise<void> => {
	const nodes = [...group.querySelectorAll<HTMLElement>('[data-note-item]:not([hidden])')];
	const notes = nodes.map(parse);
	const list = notes.filter((n): n is NoteItem => !!n);
	const current = parse(item);
	if (!current) return;
	const { openNote } = await import('../lib/note-viewer.js');
	openNote(list, Math.max(0, list.findIndex(n => n.event_id == current.event_id)));
};

const initNoteLinks = (): void => {
	document.addEventListener('click', event => {
		if (event.defaultPrevented || event.button != 0 || event.ctrlKey || event.metaKey || event.shiftKey) return;
		const target = event.target as Element;
		const item = target.closest<HTMLElement>('[data-note-item]');
		const group = item?.closest<HTMLElement>('[data-note-group]');
		if (!item || !group) return;
		// A link inside the note (author, "Open") goes where it says.
		const control = target.closest<HTMLElement>('a, button, video');
		if (control && control.dataset.noteOpen == undefined) return;
		event.preventDefault();
		open(group, item);
	});
};

export { initNoteLinks };
