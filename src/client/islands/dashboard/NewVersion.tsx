import { useEffect, useState } from 'preact/hooks';
import type { ServerUpdateMessage } from '../../../interfaces/server.js';
import { getJson } from '../../lib/dash-api.js';

/** Says when there is a new version, which one is here, and the command that updates it. */
const NewVersion = () => {
	const [update, setUpdate] = useState<ServerUpdateMessage | null>(null);

	useEffect(() => {
		getJson<ServerUpdateMessage>('/api/v2/admin/updates')
			.then(found => {
				if (found.checkFailed || !found.updateAvailable || !found.latestVersion) return;
				let skipped = false;
				try { skipped = localStorage.getItem(`update-dismissed:${found.latestVersion}`) == '1'; } catch { /* shown */ }
				if (!skipped) setUpdate(found);
			})
			.catch(() => undefined);
	}, []);

	if (!update) return null;

	const skip = (): void => {
		try { localStorage.setItem(`update-dismissed:${update.latestVersion}`, '1'); } catch { /* not kept */ }
		setUpdate(null);
	};
	const released = new Date(update.releasedAt);
	const command = update.updateCommand;

	return (
		<section class="nc-ov-new" aria-labelledby="ov-new">
			<div class="nc-ov-move-head">
				<h2 id="ov-new">Version {update.latestVersion} is out</h2>
				<button type="button" class="nc-linkbutton" onClick={skip}>Skip this version</button>
			</div>
			<p>
				You have {update.currentVersion}.{!isNaN(released.getTime()) && ` The new one is from ${released.toLocaleDateString('en', { day: 'numeric', month: 'long', year: 'numeric' })}.`}
				{update.releaseUrl != '' && <> <a href={update.releaseUrl} target="_blank" rel="noopener noreferrer">See what's new</a></>}
			</p>
			{command != '' && <>
				<p>{update.updateWay == 'docker' ? 'Run this in the folder of compose.yml. On Umbrel, update it from the app store.' : 'Run this on the server. It copies your data first, and the site is down a few minutes while it rebuilds.'}</p>
				<div class="nc-ov-new-command">
					<code tabIndex={0}>{command}</code>
					<button type="button" class="nc-button nc-button-small" data-copy={command} data-copy-text>Copy</button>
				</div>
			</>}
		</section>
	);
};

export { NewVersion };
