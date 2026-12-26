import { Application } from "express";
import express from "express";

import { limiter } from "../lib/security/core.js";
import { getConfig, getModuleInfo } from "../lib/config/core.js";
import { validateRegisterOTC, registerUsername, checkUsernameAvailable } from "../controllers/register.js";

export const loadRegisterEndpoint = async (app: Application, version: string): Promise<void> => {

    const HOUR = 60 * 60 * 1000;
    const dayMessage = { status: "error", message: "Too many registrations from your connection today. Try again tomorrow." };
    const triesMessage = { status: "error", message: "Too many attempts. Try again in an hour." };

	const base = `/api/${version}${getModuleInfo("register", "")?.path}`;

    // Register endpoint: so many addresses a day, and more tries, for a name that was taken or a mistake.
    app.post(`${base}`,
        express.json(), 
        limiter(20, triesMessage, HOUR),
        limiter(getConfig(null, ["security", "register", "maxRegisterDay"]), dayMessage, 24 * HOUR, true),
        registerUsername
    );

    // Validate OTC endpoint: a code typed wrong is a try, not a registration.
    app.post(`${base}/validate`,
        express.json(), 
        limiter(10, triesMessage, HOUR),
        validateRegisterOTC
    );

    // Username availability 
    app.get(`${base}/available`,
        limiter(60),
        checkUsernameAvailable
    );

}