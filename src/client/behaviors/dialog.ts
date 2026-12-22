// Whether this browser has seen the notice already. Without storage it is shown again.
const seenBefore = (name: string): boolean => {
	try {
		const key = `nc-seen-${name}`;
		if (localStorage.getItem(key)) return true;
		localStorage.setItem(key, '1');
	} catch { /* storage blocked */ }
	return false;
};

/**
 * Native <dialog> wiring. `data-dialog-autoshow` opens one on load (with a
 * name, `data-dialog-autoshow="name"`, only the first time),
 * `data-dialog-open="id"` on any control opens that dialog. Closing is a
 * `<form method="dialog">` button or Escape, both handled by the browser.
 */
const initDialogs = (): void => {

	for (const dialog of document.querySelectorAll<HTMLDialogElement>('dialog[data-dialog-autoshow]')) {
		const name = dialog.dataset.dialogAutoshow || '';
		if (name != '' && seenBefore(name)) continue;
		if (!dialog.open) dialog.showModal();
	}

	for (const opener of document.querySelectorAll<HTMLElement>('[data-dialog-open]')) {
		opener.addEventListener('click', () => {
			const target = document.getElementById(opener.dataset.dialogOpen || '');
			if (target instanceof HTMLDialogElement && !target.open) target.showModal();
		});
	}
};

export { initDialogs };
