interface ResultMessage {
	result: boolean;
	description: string;
}

interface ResultMessagev2 {
	status: string, 
	message: any,
}

interface ServerStatusMessage extends ResultMessagev2 {
	uptime: string;
	version: string;
	ramUsage: number;
	cpuUsage: number;
	moderationQueue? : number;
}

type UpdateWay = "script" | "docker" | "";

interface ServerUpdateMessage extends ResultMessagev2 {
	currentVersion: string;
	latestVersion: string | null;
	updateAvailable: boolean;
	releaseUrl: string;
	releasedAt: string;
	// How this server is updated, and the command for it. Empty when there is no way of ours.
	updateWay: UpdateWay;
	updateCommand: string;
	checkFailed: boolean;
}

export { ResultMessage, ResultMessagev2, ServerStatusMessage, ServerUpdateMessage, UpdateWay };