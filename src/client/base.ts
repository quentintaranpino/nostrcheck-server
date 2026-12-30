// Entry point for every page on the v8 layout. Loaded as a module, so the
// DOM is already parsed when this runs.
import { initTheme } from './behaviors/theme.js';
import { initAvatars } from './behaviors/avatar.js';
import { initNav } from './behaviors/nav.js';
import { initDialogs } from './behaviors/dialog.js';
import { initCopy } from './behaviors/copy.js';
import { initClaim } from './behaviors/claim.js';
import { initDirectory } from './behaviors/directory.js';
import { initViewerLinks } from './behaviors/viewer-links.js';
import { initNoteLinks } from './behaviors/note-links.js';
import { initProfileFill } from './behaviors/profile-fill.js';
import { initMesh } from './behaviors/mesh.js';
import { initSheet } from './behaviors/section-menu.js';
import { mountIslands } from './islands/index.js';

initTheme();
initAvatars();
initNav();
initDialogs();
initCopy();
initClaim();
initDirectory();
initViewerLinks();
initNoteLinks();
initProfileFill();
initMesh();
for (const sheet of document.querySelectorAll<HTMLElement>('[data-sheet]')) initSheet(sheet);
mountIslands();

// Page scripts, fetched only by the page that needs them.
if (document.querySelector('[data-relay]')) import('./behaviors/relay.js').then(m => m.initRelay()).catch(e => console.error('relay page script failed', e));
if (document.querySelector('[data-upload]')) import('./behaviors/upload.js').then(m => m.initUpload()).catch(e => console.error('upload page script failed', e));
if (document.querySelector('[data-upload-open]')) import('./behaviors/upload-popup.js').then(m => m.initUploadPopup()).catch(e => console.error('upload popup script failed', e));
if (document.querySelector('[data-profile]')) import('./behaviors/profile.js').then(m => m.initProfile()).catch(e => console.error('profile page script failed', e));
if (document.querySelector('[data-note-page]')) import('./behaviors/note.js').then(m => m.initNote()).catch(e => console.error('note page script failed', e));
if (document.querySelector('[data-account]')) import('./behaviors/account.js').then(m => m.initAccount()).catch(e => console.error('account page script failed', e));
if (document.querySelector('[data-account-files]')) import('./behaviors/account-files.js').then(m => m.initAccountFiles()).catch(e => console.error('files page script failed', e));
// The rest of the account pages mount it themselves.
const keyBox = document.querySelector('[data-own-key]') && document.querySelector<HTMLElement>('main[data-pubkey]:not([data-account])');
if (keyBox) import('./lib/account-key.js').then(m => m.mountAccountKey(document, keyBox.dataset.pubkey || '', '')).catch(e => console.error('account key script failed', e));
if (document.querySelector('[data-auth]')) import('./behaviors/auth.js').then(m => m.initAuth()).catch(e => console.error('auth page script failed', e));
if (document.querySelector('[data-adm-side]')) import('./behaviors/admin.js').then(m => m.initAdmin()).catch(e => console.error('admin shell script failed', e));
if (document.querySelector('[data-settings]')) import('./behaviors/settings.js').then(m => m.initSettings()).catch(e => console.error('settings page script failed', e));
if (document.querySelector('[data-doubts]')) import('./behaviors/doubts.js').then(m => m.initDoubts()).catch(e => console.error('doubts page script failed', e));
const gate = document.querySelector<HTMLElement>('[data-settings-gate]');
if (gate) import('./lib/settings-confirm.js').then(m => m.wireConfirm(gate, () => location.reload())).catch(e => console.error('settings confirm script failed', e));
if (document.querySelector('[data-connect]')) import('./behaviors/connect.js').then(m => m.initConnect()).catch(e => console.error('connect script failed', e));
if (document.querySelector('[data-docs]')) import('./behaviors/docs.js').then(m => m.initDocs()).catch(e => console.error('docs page script failed', e));
