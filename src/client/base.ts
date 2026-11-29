// Entry point for every page on the v8 layout. Loaded as a module, so the
// DOM is already parsed when this runs.
import { initTheme } from './behaviors/theme.js';
import { initNav } from './behaviors/nav.js';
import { initDialogs } from './behaviors/dialog.js';
import { initCopy } from './behaviors/copy.js';
import { initClaim } from './behaviors/claim.js';
import { initDirectory } from './behaviors/directory.js';
import { initViewerLinks } from './behaviors/viewer-links.js';
import { initMesh } from './behaviors/mesh.js';
import { mountIslands } from './islands/index.js';

initTheme();
initNav();
initDialogs();
initCopy();
initClaim();
initDirectory();
initViewerLinks();
initMesh();
mountIslands();
