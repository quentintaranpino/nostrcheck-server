import type { SettingSection } from "./types.js";

const payments: SettingSection = {
	groups: [{
		fields: [
			{ key: "payments.LNAddress", type: "text", label: "Lightning address", global: true, placeholder: "you@example.com", help: "Where payments arrive. Without it there are no invoices." },
			{
				key: "payments.paymentProvider", type: "choice", label: "Wallet", global: true,
				options: [{ value: "nwc", label: "Nostr Wallet Connect" }, { value: "lnbits", label: "LNbits" }],
			},
		],
	}, {
		when: { key: "payments.paymentProvider", is: "nwc" },
		fields: [
			{ key: "payments.paymentProviders.nwc.url", type: "password", label: "Connection string", global: true, placeholder: "nostr+walletconnect://...", help: "Your wallet gives it to you." },
		],
	}, {
		when: { key: "payments.paymentProvider", is: "lnbits" },
		fields: [
			{ key: "payments.paymentProviders.lnbits.nodeUrl", type: "text", label: "LNbits URL", global: true, placeholder: "https://lnbits..." },
			{ key: "payments.paymentProviders.lnbits.readKey", type: "password", label: "LNbits invoice key", global: true },
		],
	}, {
		label: "Prices and limits",
		fields: [
			{ key: "payments.satoshi.mediaMaxSatoshi", type: "number", label: "Upload, at most (sats)", placeholder: "1000", help: "0: free." },
			{ key: "payments.satoshi.registerMaxSatoshi", type: "number", label: "Registration, at most (sats)", placeholder: "1000", help: "What the shortest username costs. 0: free." },
			{ key: "payments.satoshi.registerMinSatoshi", type: "number", label: "Registration, at least (sats)", min: 1, placeholder: "1", help: "What the longest one costs, while the one above isn't 0." },
			{ key: "payments.satoshi.balanceMaxSatoshi", type: "number", label: "Balance of a user, at most (sats)", global: true, placeholder: "50000", help: "There are no refunds. 0: no balances." },
			{ key: "payments.allowUnpaidUploads", type: "checkbox", label: "Accept uploads before they are paid" },
		],
	}, {
		label: "Invoices",
		fields: [
			{ key: "payments.sendMessageToPubkey", type: "checkbox", label: "Send the invoice by DM", global: true },
			{ key: "payments.invoicePaidInterval", type: "number", reads: "seconds", label: "Check for payments every (seconds)", global: true, min: 1, placeholder: "60" },
		],
	}],
};

export { payments };
