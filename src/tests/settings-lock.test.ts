import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ autoLogin: false }));
vi.mock("../lib/config/core.js", () => ({ getConfig: () => state.autoLogin }));

import { needJustConfirmed, needSettingsOpen, openSettings } from "../lib/settings-lock.js";

const MINUTE = 60 * 1000;
const request = (more: object = {}): any => ({ cookies: { authkey: "x" }, headers: {}, session: { identifier: "me" }, body: {}, ...more });
// What a middleware answers: "next", or the body of the refusal.
const run = (middleware: any, req: any): any => {
	let said: any = null;
	const res = { status: () => ({ send: (body: any) => { said = body; } }) };
	middleware(req, res, () => { said = "next"; });
	return said;
};

describe("adding code from the settings", () => {
	beforeEach(() => { state.autoLogin = false; });

	it("needs the key to have confirmed a moment ago, not just the settings open", () => {
		const req = request();
		expect(run(needJustConfirmed, req)).toMatchObject({ confirm: true });
		openSettings(req);
		expect(run(needJustConfirmed, req)).toBe("next");
		openSettings(req, Date.now() - 6 * MINUTE);
		expect(run(needSettingsOpen, req)).toBe("next");
		expect(run(needJustConfirmed, req)).toMatchObject({ confirm: true });
	});
	it("doesn't take the confirmation of another key", () => {
		const req = request();
		openSettings(req);
		req.session.identifier = "other";
		expect(run(needJustConfirmed, req)).toMatchObject({ confirm: true });
	});
	it("is not possible with auto-login, where anybody is an admin", () => {
		state.autoLogin = true;
		const said = run(needJustConfirmed, request());
		expect(said.status).toBe("error");
		expect(said.confirm).toBeUndefined();
		expect(run(needSettingsOpen, request())).toBe("next");
	});
});
