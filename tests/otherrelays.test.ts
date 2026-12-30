import { AddressInfo } from "net";
import { Event, finalizeEvent, generateSecretKey } from "nostr-tools";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { openRelays } from "../src/lib/nostr/otherrelays.js";

const secret = generateSecretKey();
const note = (content: string): Event => finalizeEvent({ kind: 1, content, tags: [], created_at: 1796000000 }, secret);

describe("reading from other relays", () => {
	const servers: WebSocketServer[] = [];
	const relay = async (answer: (id: string) => unknown[]): Promise<{ url: string; asked: () => number }> => {
		let asked = 0;
		const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
		servers.push(server);
		await new Promise(resolve => server.once("listening", resolve));
		server.on("connection", socket => socket.on("message", data => {
			const [type, id] = JSON.parse(data.toString());
			if (type != "REQ") return;
			asked++;
			answer(id).forEach(message => socket.send(JSON.stringify(message)));
		}));
		return { url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`, asked: () => asked };
	};
	afterEach(() => servers.splice(0).forEach(server => { server.clients.forEach(client => client.terminate()); server.close(); }));

	it("joins what they have, once each", async () => {
		const [a, b, c] = ["a", "b", "c"].map(note);
		const one = await relay(id => [["EVENT", id, a], ["EVENT", id, b], ["EOSE", id]]);
		const other = await relay(id => [["EVENT", id, b], ["EVENT", id, c], ["EOSE", id]]);
		const others = openRelays([one.url, other.url]);
		expect((await others.ask([{ kinds: [1] }])).map(event => event.content).sort()).toEqual(["a", "b", "c"]);
		others.close();
	});
	it("doesn't believe a false signature, something nobody asked for or rubbish", async () => {
		const real = note("real");
		const bad = await relay(id => [["EVENT", id, { ...real, content: "false" }], ["EVENT", id, null], ["EVENT", id, { id: "x" }], ["EVENT", id, finalizeEvent({ kind: 7, content: "+", tags: [], created_at: 1796000000 }, secret)], ["EOSE", id]]);
		const others = openRelays([bad.url]);
		expect(await others.ask([{ kinds: [1] }])).toEqual([]);
		others.close();
	});
	it("leaves alone one that fails twice, and goes on with the rest", async () => {
		const good = await relay(id => [["EVENT", id, note("good")], ["EOSE", id]]);
		const closed = await relay(id => [["CLOSED", id, "blocked: no"]]);
		const others = openRelays([good.url, closed.url]);
		expect((await others.ask([{ kinds: [1] }])).length).toBe(1);
		expect(others.alive()).toBe(1);
		await others.ask([{ kinds: [1] }]);
		expect([good.asked(), closed.asked()]).toEqual([2, 2]);
		others.close();
	});
	it("without any it has nothing", async () => {
		expect(await openRelays([]).ask([{ kinds: [1] }])).toEqual([]);
	});
});
