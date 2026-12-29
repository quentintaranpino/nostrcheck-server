import { ResultMessagev2 } from "./server";

interface nostrAddressResult {
	names : {
		[username: string]: string;
	};
	// Where the events of each key are found, when it is known.
	relays?: {
		[pubkey: string]: string[];
	};
}

interface registerFormResult extends ResultMessagev2 {
	otc: boolean;
	// Where the code was sent, and which relays took it.
	otc_relays?: { relay: string, ok: boolean }[];
	// The account the code comes from.
	otc_from?: string;
	payment_request: string;
	satoshi: number;
}

export {nostrAddressResult, registerFormResult};
