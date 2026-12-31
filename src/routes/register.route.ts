import { Application, Request } from "express";
import express from "express";

import { limiter } from "../lib/security/core.js";
import { keptCounts, noteStopped } from "../lib/security/keptlimits.js";
import { getConfig, getModuleInfo, isModuleEnabled } from "../lib/config/core.js";
import { getUnpaidRegistration, isAlreadyTheirs } from "../lib/register.js";
import { npubToHex } from "../lib/nostr/NIP19.js";
import { validateRegisterOTC, registerUsername, checkUsernameAvailable, getRegisterSpec } from "../controllers/register.js";

export const loadRegisterEndpoint = async (app: Application, version: string): Promise<void> => {

    const HOUR = 60 * 60 * 1000;
    const dayMessage = { status: "error", message: "Too many registrations from your connection today. Try again tomorrow." };
    const perMonth = Number(getConfig(null, ["security", "register", "maxFreeRegisterMonth"])) || 0;
    const contact = getConfig(null, ["server", "legal", "email"]);
    const monthMessage = { status: "error", message: `Your connection has reached the limit of ${perMonth} free addresses in 30 days. If you need more, write to us${contact ? ` at ${contact}` : ""}.` };
    const triesMessage = { status: "error", message: "Too many attempts. Try again in an hour." };

    // A new invoice, another name for one not paid yet, or asking again after a lost answer, isn't one more address.
    const again = async (req: Request): Promise<boolean> => {
        const { pubkey, username, domain } = req.body ?? {};
        if ([pubkey, username, domain].some(field => typeof field != "string" || !field)) return false;
        const hex = pubkey.startsWith("npub") ? await npubToHex(pubkey) : pubkey;
        return !!await getUnpaidRegistration(hex, domain) || isAlreadyTheirs(hex, domain, username);
    };

    // A domain that charges needs no more limit than its price.
    const againOrPaid = async (req: Request): Promise<boolean> => {
        const domain = req.body?.domain;
        if (typeof domain == "string" && isModuleEnabled("payments", domain) && Number(getConfig(domain, ["payments", "satoshi", "registerMaxSatoshi"])) > 0) return true;
        return again(req);
    };

	const base = `/api/${version}${getModuleInfo("register", "")?.path}`;

    // Register endpoint: so many addresses a day, and more tries, for a name that was taken or a mistake.
    app.post(`${base}`,
        express.json(), 
        limiter(20, triesMessage, HOUR),
        limiter(getConfig(null, ["security", "register", "maxRegisterDay"]), dayMessage, 24 * HOUR, true, again, { store: keptCounts("register-day"), stopped: noteStopped }),
        ...(perMonth > 0 ? [limiter(perMonth, monthMessage, 30 * 24 * HOUR, true, againOrPaid, { store: keptCounts("register-month"), stopped: noteStopped })] : []),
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

    // The same, for the programs that read an API by themselves
    app.get("/openapi.json",
        limiter(60),
        getRegisterSpec
    );

}