import { afterAll, describe, expect, it } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { compareVersions, howToUpdate } from "../src/lib/updater.js";

const folder = fs.mkdtempSync(path.join(os.tmpdir(), "nc-updater-"));
afterAll(() => fs.rmSync(folder, { recursive: true, force: true }));

describe("updater", () => {
	it("compares versions with and without build number", () => {
		expect(compareVersions("0.9.0", "0.8.0.0215")).toBe(1);
		expect(compareVersions("v0.8.0", "0.8.0")).toBe(0);
		expect(compareVersions("0.8.0", "0.8.0.0215")).toBe(-1);
	});

	it("says how each kind of install is updated", () => {
		expect(howToUpdate(folder, true).way).toBe("docker");
		expect(howToUpdate(folder, false)).toEqual({ way: "", command: "" });
		fs.mkdirSync(path.join(folder, ".git"));
		fs.mkdirSync(path.join(folder, "scripts"));
		fs.writeFileSync(path.join(folder, "scripts", "update.sh"), "");
		expect(howToUpdate(folder, false)).toEqual({ way: "script", command: `cd '${folder}' && bash scripts/update.sh --backup-db` });
	});
});
