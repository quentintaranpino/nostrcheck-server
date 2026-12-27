/**
 * Asks before leaving a page with something unsaved. Links and forms of the
 * page get our dialog. Closing the tab, reloading or going back only allow the
 * question of the browser itself, so that one stays for them.
 */
import { el } from './dom.js';

interface Guard {
	pending: () => boolean;
	title: string;
	text: () => string;
	stay: string;
	leave: string;
}

const guards = new Set<Guard>();
let leaving = false;
let asking: Promise<boolean> | null = null;

const waiting = (): Guard | undefined => leaving ? undefined : [...guards].find(guard => guard.pending());

const ask = (guard: Guard): Promise<boolean> => new Promise(resolve => {
	const dialog = el('dialog', 'nc-dialog nc-leave');
	dialog.setAttribute('aria-labelledby', 'leave-title');
	const head = el('div', 'nc-dialog-head');
	const title = el('h2', '', guard.title);
	title.id = 'leave-title';
	head.append(title);
	const actions = el('div', 'nc-leave-actions');
	const leave = el('button', 'nc-button nc-button-small', guard.leave);
	const stay = el('button', 'nc-button nc-button-small nc-button-primary', guard.stay);
	leave.type = stay.type = 'button';
	let yes = false;
	leave.addEventListener('click', () => { yes = true; dialog.close(); });
	stay.addEventListener('click', () => dialog.close());
	actions.append(leave, stay);
	const body = el('div', 'nc-dialog-body');
	body.append(el('p', '', guard.text()), actions);
	dialog.append(head, body);
	// The browser gives the focus back to what opened it.
	dialog.addEventListener('close', () => { dialog.remove(); resolve(yes); }, { once: true });
	document.body.append(dialog);
	dialog.showModal();
	stay.focus();
});

/**
 * For a script about to go to another page.
 * @returns False when the person would rather stay.
 */
const askToLeave = async (): Promise<boolean> => {
	const guard = waiting();
	if (!guard) return true;
	asking ??= ask(guard).finally(() => { asking = null; });
	if (!await asking) return false;
	// Said once, the browser doesn't ask again. Still here a moment later (a download), it counts again.
	leaving = true;
	setTimeout(() => { leaving = false; }, 3000);
	return true;
};

const onUnload = (event: BeforeUnloadEvent): void => {
	if (!waiting()) return;
	event.preventDefault();
	event.returnValue = '';
};

// On window, after everybody else: a link the page handles by itself doesn't leave.
const onClick = async (event: MouseEvent): Promise<void> => {
	if (event.defaultPrevented || event.button != 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
	const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a[href]') : null;
	if (!link || (link.target != '' && link.target != '_self') || link.hasAttribute('download') || !link.protocol.startsWith('http')) return;
	if (link.hash != '' && link.href.split('#')[0] == location.href.split('#')[0]) return;
	if (!waiting()) return;
	event.preventDefault();
	if (await askToLeave()) location.href = link.href;
};

const onSubmit = async (event: SubmitEvent): Promise<void> => {
	const form = event.target;
	if (event.defaultPrevented || !(form instanceof HTMLFormElement) || form.method == 'dialog' || !waiting()) return;
	const submitter = event.submitter;
	event.preventDefault();
	if (await askToLeave()) form.requestSubmit(submitter);
};

/**
 * Watches over something unsaved.
 * @param guard - When there is something to lose, and the words of the question.
 * @returns Stops watching.
 */
const guardLeaving = (guard: Guard): (() => void) => {
	if (guards.size == 0) {
		window.addEventListener('beforeunload', onUnload);
		window.addEventListener('click', onClick);
		window.addEventListener('submit', onSubmit);
	}
	guards.add(guard);
	return () => {
		guards.delete(guard);
		if (guards.size > 0) return;
		window.removeEventListener('beforeunload', onUnload);
		window.removeEventListener('click', onClick);
		window.removeEventListener('submit', onSubmit);
	};
};

export { guardLeaving, askToLeave };
