import { Application, Request } from "express";
import express from "express";

import { limiter } from "../lib/security/core.js";
import { getConfig, getModuleInfo } from "../lib/config/core.js";
import { getUnpaidRegistration, isAlreadyTheirs } from "../lib/register.js";
import { npubToHex } from "../lib/nostr/NIP19.js";
import { validateRegisterOTC, registerUsername, checkUsernameAvailable } from "../controllers/register.js";

export const loadRegisterEndpoint = async (app: Application, version: string): Promise<void> => {

    const HOUR = 60 * 60 * 1000;
    const dayMessage = { status: "error", message: "Too many registrations from your connection today. Try again tomorrow." };
    const triesMessage = { status: "error", message: "Too many attempts. Try again in an hour." };

    // A new invoice, another name for one not paid yet, or asking again after a lost answer, isn't one more address.
    const again = async (req: Request): Promise<boolean> => {
        const { pubkey, username, domain } = req.body ?? {};
        if ([pubkey, username, domain].some(field => typeof field != "string" || !field)) return false;
        const hex = pubkey.startsWith("npub") ? await npubToHex(pubkey) : pubkey;
        return !!await getUnpaidRegistration(hex, domain) || isAlreadyTheirs(hex, domain, username);
    };

	const base = `/api/${version}${getModuleInfo("register", "")?.path}`;

    // Register endpoint: so many addresses a day, and more tries, for a name that was taken or a mistake.
    app.post(`${base}`,
        express.json(), 
        limiter(20, triesMessage, HOUR),
        limiter(getConfig(null, ["security", "register", "maxRegisterDay"]), dayMessage, 24 * HOUR, true, again),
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