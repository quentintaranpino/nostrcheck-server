import { Application, NextFunction, Request, Response } from "express";
import express from "express";

import { limiter } from "../lib/security/core.js";
import { handleMcp } from "../controllers/mcp.js";

export const loadMcpEndpoint = async (app: Application): Promise<void> => {

	// For AI assistants
	app.post("/mcp",
		limiter(60),
		express.json({ limit: "16kb" }),
		(_error: Error, _req: Request, res: Response, _next: NextFunction) => { // eslint-disable-line @typescript-eslint/no-unused-vars
			res.status(400).json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "The body is not JSON, or it is too long" } });
		},
		handleMcp
	);

	// There are no sessions and nothing to listen to.
	app.all("/mcp", limiter(60), (_req, res) => {
		res.setHeader("Allow", "POST");
		res.status(405).send({"status": "error", "message": "It is for AI assistants, with POST. How to add it is at /documentation/names"});
	});
};
