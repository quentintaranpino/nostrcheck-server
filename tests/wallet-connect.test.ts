import { AddressInfo } from "net";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools";
import * as nip04 from "nostr-tools/nip04";
import * as nip44 from "nostr-tools/nip44";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";

let url = "";
vi.mock("../src/lib/config/core.js", () => ({ getConfig: () => url }));
vi.mock("../src/lib/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const { generateNwcInvoice, isInvoicePaidNwc, parseWalletUrl } = await import("../src/lib/nostr/NIP47.js");

const wallet = generateSecretKey(), walletPubkey = getPublicKey(wallet), client = generateSecretKey(), clientPubkey = getPublicKey(client);
const asked: string[] = [];
let encryption = "nip44_v2";
let mute = false;

// A relay with a wallet inside.
const openRelay = async () => {
	const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
	await new Promise(resolve => server.once("listening", resolve));
	server.on("connection", socket => {
		let listening = "";
		socket.on("message", async text => {
			const [type, one, filter] = JSON.parse(text.toString());
			if (type == "REQ" && filter.kinds[0] == 13194) {
				socket.send(JSON.stringify(["EVENT", one, finalizeEvent({ kind: 13194, created_at: 1, tags: encryption ? [["encryption", encryption]] : [], content: "make_invoice lookup_invoice" }, wallet)]));
				socket.send(JSON.stringify(["EOSE", one]));
			} else if (type == "REQ") listening = one;
			if (type != "EVENT") return;
			socket.send(JSON.stringify(["OK", one.id, true, ""]));
			const modern = one.tags.find((tag: string[]) => tag[0] == "encryption")[1] == "nip44_v2";
			const shared = nip44.getConversationKey(wallet, clientPubkey);
			const { method, params } = JSON.parse(modern ? nip44.decrypt(one.content, shared) : await nip04.decrypt(wallet, clientPubkey, one.content));
			asked.push(`${modern ? "nip44" : "nip04"} ${method}`);
			if (mute) return;
			const answer = method == "make_invoice" ? { result: { invoice: "lnbc1", payment_hash: "h".repeat(64), amount: params.amount, created_at: 1000, expires_at: 1000 + params.expiry } }
				: params.payment_hash == "paid" ? { result: { state: "settled", settled_at: 1234, preimage: "abc" } }
				: params.payment_hash == "waiting" ? { result: { state: "pending", preimage: "abc" } }
				: { error: { code: params.payment_hash == "gone" ? "NOT_FOUND" : "INTERNAL", message: "no" } };
			const content = modern ? nip44.encrypt(JSON.stringify(answer), shared) : await nip04.encrypt(wallet, clientPubkey, JSON.stringify(answer));
			socket.send(JSON.stringify(["EVENT", listening, finalizeEvent({ kind: 23195, created_at: Math.floor(Date.now() / 1000), tags: [["p", clientPubkey], ["e", one.id]], content }, wallet)]));
		});
	});
	return { server, address: `ws://127.0.0.1:${(server.address() as AddressInfo).port}` };
};

const link = (...relays: string[]) => `nostr+walletconnect://${walletPubkey}?${relays.map(relay => `relay=${encodeURIComponent(relay)}&`).join("")}secret=${Buffer.from(client).toString("hex")}`;

describe("Nostr Wallet Connect", () => {
	let one: Awaited<ReturnType<typeof openRelay>>, two: Awaited<ReturnType<typeof openRelay>>;
	beforeAll(async () => { one = await openRelay(); two = await openRelay(); });
	afterAll(() => { url = ""; one.server.close(); two.server.close(); });

	it("reads the connection with all its relays", () => {
		expect(parseWalletUrl(link("wss://a.test", "wss://b.test", "wss://a.test"))).toMatchObject({ wallet: walletPubkey, relays: ["wss://a.test", "wss://b.test"] });
		expect(parseWalletUrl(link("wss://a.test").replace("nostr+walletconnect://", "nostr+walletconnect:"))?.wallet).toBe(walletPubkey);
		for (const bad of ["", "hello", link(), link("https://a.test"), `nostr+walletconnect://${walletPubkey}?relay=wss://a.test`, "nostr+walletconnect://abc?relay=wss://a.test&secret=abc"]) expect(parseWalletUrl(bad)).toBeNull();
	});
	it("makes an invoice and asks whether it is paid", async () => {
		url = link(one.address);
		const invoice = await generateNwcInvoice("me@test", 250, 600, "Funds");
		expect(invoice).toMatchObject({ paymentRequest: "lnbc1", paymentHash: "h".repeat(64), satoshi: 250, description: "Funds", createdDate: new Date(1000000), expiryDate: new Date(1600000) });
		expect(await isInvoicePaidNwc("paid")).toEqual({ status: "paid", paiddate: "1234", preimage: "abc" });
		expect(await isInvoicePaidNwc("waiting")).toEqual({ status: "unpaid", paiddate: "", preimage: "" });
		expect((await isInvoicePaidNwc("gone")).status).toBe("unpaid");
		expect((await isInvoicePaidNwc("broken")).status).toBe("unknown");
		expect(asked).toEqual(["nip44 make_invoice", ...Array(4).fill("nip44 lookup_invoice")]);
	});
	it("works with the first relay down", async () => {
		url = link("ws://127.0.0.1:1", two.address);
		expect((await generateNwcInvoice("me@test", 10, 600)).paymentRequest).toBe("lnbc1");
	}, 15000);
	it("talks in NIP-04 to a wallet that only knows that", async () => {
		encryption = ""; asked.length = 0;
		url = link(one.address, two.address);
		expect((await isInvoicePaidNwc("paid")).status).toBe("paid");
		expect(new Set(asked)).toEqual(new Set(["nip04 lookup_invoice"]));
	});
	it("does not take silence for an answer", async () => {
		mute = true;
		expect((await isInvoicePaidNwc("paid")).status).toBe("unknown");
		mute = false;
		url = "nothing";
		expect((await isInvoicePaidNwc("paid")).status).toBe("unknown");
		expect((await generateNwcInvoice("me@test", 10, 600)).paymentRequest).toBe("");
	}, 15000);
});
