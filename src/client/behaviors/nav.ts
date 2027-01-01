/**
 * Chrome behaviours: scroll hairline, light-dismiss for the <details> menus,
 * the search hotkeys and the logout cleanup.
 */
const initNav = (): void => {

	const nav = document.querySelector<HTMLElement>('[data-nav]');
	if (nav) {
		const onScroll = (): void => { nav.classList.toggle('is-scrolled', window.scrollY > 4); };
		onScroll();
		addEventListener('scroll', onScroll, { passive: true });
	}

	// Native <details> doesn't light-dismiss; give it outside-click and Escape.
	const menus = [...document.querySelectorAll<HTMLDetailsElement>('[data-menu]')];
	document.addEventListener('click', e => {
		for (const menu of menus) {
			if (menu.open && e.target instanceof Node && !menu.contains(e.target)) menu.open = false;
		}
	});
	document.addEventListener('keydown', e => {
		if (e.key != 'Escape') return;
		for (const menu of menus) {
			if (!menu.open) continue;
			menu.open = false;
			menu.querySelector<HTMLElement>('summary')?.focus();
		}
	});

	// The search palette (lib/search-palette.ts), fetched on first use. Without
	// JavaScript the search link and the forms still go to the directory.
	const openSearch = (q = ''): void => {
		import('../lib/search-palette.js').then(mod => mod.openSearch(q)).catch(() => { location.href = document.querySelector<HTMLAnchorElement>('[data-search]')?.href || '/'; });
	};

	// The Ctrl/Cmd+K hint has to be true. "/" works too, outside a field.
	const search = document.querySelector<HTMLAnchorElement>('[data-search]');
	if (search) {
		search.addEventListener('click', e => { e.preventDefault(); openSearch(); });
		addEventListener('keydown', e => {
			const inField = e.target instanceof Element && e.target.closest('input, textarea, select, [contenteditable="true"]') != null;
			const cmdK = (e.key == 'k' || e.key == 'K') && (e.ctrlKey || e.metaKey);
			const slash = e.key == '/' && !inField && !e.ctrlKey && !e.metaKey && !e.altKey;
			if (!cmdK && !slash) return;
			e.preventDefault();
			openSearch();
		});
	}

	// The search tab of the phone bar (layout/tabbar.ejs) opens the same palette.
	for (const tab of document.querySelectorAll<HTMLAnchorElement>('[data-search-tab]')) {
		tab.addEventListener('click', e => { e.preventDefault(); openSearch(); });
	}

	// Search boxes in a page (the home hero) open the palette with what was typed.
	for (const form of document.querySelectorAll<HTMLFormElement>('[data-search-form]')) {
		form.addEventListener('submit', e => {
			e.preventDefault();
			const field = form.querySelector<HTMLInputElement>('input[name="q"]');
			openSearch(field ? field.value.trim() : '');
		});
	}

	// The endpoint kills the session, but the cached profile lives in
	// localStorage. Drop it too.
	for (const link of document.querySelectorAll('[data-logout]')) {
		link.addEventListener('click', async event => {
			if (!(link instanceof HTMLAnchorElement)) return;
			event.preventDefault();
			try { if (!await (await import('../lib/sign-out.js')).askBeforeSignOut(link.dataset.logout || '')) return; } catch { /* signing out goes on */ }
			try { await (await import('../lib/use-bunker.js')).forgetBunker(link.dataset.logout || ''); } catch { /* signing out goes on */ }
			try { localStorage.removeItem('profileData'); } catch { /* private mode */ }
			location.href = link.href;
		});
	}
};

export { initNav };
