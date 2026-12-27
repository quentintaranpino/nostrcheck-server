import express, { Application } from "express";
import { getPlugins, reloadPlugins, tryPlugin } from "../controllers/plugins.js";
import { limiter } from "../lib/security/core.js";
import { needSettingsOpen } from "../lib/settings-lock.js";
import { getModuleInfo } from "../lib/config/core.js";

export const loadPluginsEndpoint = async (app: Application, version:string): Promise<void> => {

	if (version != "v2") return;

	const base = `/api/${version}${getModuleInfo("plugins", "")?.path}`;
	
	// Get plugins
	app.get(`${base}`, limiter(), getPlugins);

	// Reload plugins
	app.post(`${base}/reload`, limiter(), needSettingsOpen, reloadPlugins);

	// Run a plugin once with made-up data
	app.post(`${base}/test`, limiter(), express.json(), needSettingsOpen, tryPlugin);

};
