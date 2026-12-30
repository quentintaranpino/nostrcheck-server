/**
 * The conversation of a note, with what other relays have of it: the server looks for it and
 * sends it drawn (pages/components/thread.ejs).
 */
import { fillProfiles } from '../behaviors/profile-fill.js';

interface Thread { up: HTMLElement; down: HTMLElement; replies: number }

/**
 * @param id - The note, by its id or its link.
 * @param own - Only with what this server has, which comes at once.
 * @returns What it answers and what answers it, or null when it can't be read.
 */
const loadThread = async (id: string, own: boolean = false): Promise<Thread | null> => {
	try {
		const response = await fetch(`/n/${id}/thread${own ? '?own=1' : ''}`);
		if (!response.ok) return null;
		const page = new DOMParser().parseFromString(await response.text(), 'text/html');
		const up = page.querySelector<HTMLElement>('[data-thread-up]');
		const down = page.querySelector<HTMLElement>('[data-thread-down]');
		if (!up || !down) return null;
		return { up: document.adoptNode(up), down: document.adoptNode(down), replies: Number(down.querySelector<HTMLElement>('[data-replies]')?.dataset.replies) || 0 };
	} catch { return null; }
};

/** The names and pictures the server doesn't have. For when it is already on the page. */
const fillThread = (...parts: HTMLElement[]): void => fillProfiles(parts.flatMap(part => [...part.querySelectorAll<HTMLElement>('[data-profile="missing"]')]));

export { fillThread, loadThread };
export type { Thread };
