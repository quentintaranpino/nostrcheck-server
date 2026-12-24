/**
 * What the islands of the admin area share: how a dialog takes and gives back
 * the focus, how a <details> menu closes and which layout is on screen.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import type { RefObject } from 'preact';

/**
 * Opens a <dialog> while its component is mounted. The focus goes to
 * [data-autofocus] and, on closing, back to what opened it; when that is gone
 * (a row was deleted), to [data-focus-home] of the page.
 * @returns The ref for the <dialog>.
 */
const useDialog = (): RefObject<HTMLDialogElement | null> => {
	const dialog = useRef<HTMLDialogElement>(null);
	useEffect(() => {
		const element = dialog.current;
		if (!element) return;
		const opener = document.activeElement;
		if (!element.open) element.showModal();
		element.querySelector<HTMLElement>('[data-autofocus]')?.focus();
		return () => {
			element.close();
			requestAnimationFrame(() => {
				if (document.activeElement != null && document.activeElement != document.body) return;
				if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
				if (document.activeElement == document.body) document.querySelector<HTMLElement>('[data-focus-home]')?.focus({ preventScroll: true });
			});
		};
	}, []);
	return dialog;
};

/**
 * A native <details> doesn't close by itself: a click outside or Escape does it.
 * @returns The ref for the <details>.
 */
const useMenu = (): RefObject<HTMLDetailsElement | null> => {
	const menu = useRef<HTMLDetailsElement>(null);
	useEffect(() => {
		const onClick = (e: MouseEvent): void => {
			if (menu.current?.open && e.target instanceof Node && !menu.current.contains(e.target)) menu.current.open = false;
		};
		const onKey = (e: KeyboardEvent): void => {
			if (e.key != 'Escape' || !menu.current?.open) return;
			menu.current.open = false;
			menu.current.querySelector<HTMLElement>('summary')?.focus();
		};
		document.addEventListener('click', onClick);
		document.addEventListener('keydown', onKey);
		return () => {
			document.removeEventListener('click', onClick);
			document.removeEventListener('keydown', onKey);
		};
	}, []);
	return menu;
};

/** Whether the page is in its phone layout, the one with the tab bar. */
const useNarrow = (): boolean => {
	const query = useRef(window.matchMedia('(max-width: 920px)')).current;
	const [narrow, setNarrow] = useState(query.matches);
	useEffect(() => {
		const onChange = (): void => setNarrow(query.matches);
		query.addEventListener('change', onChange);
		return () => query.removeEventListener('change', onChange);
	}, []);
	return narrow;
};

export { useDialog, useMenu, useNarrow };
