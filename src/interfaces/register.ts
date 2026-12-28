import { ResultMessagev2 } from "./server";

interface nostrAddressResult {
	names : {
		[username: string]: string;
	};
}

interface registerFormResult extends ResultMessagev2 {
	otc: boolean;
	// Where the code was sent, and which relays took it.
	otc_relays?: { relay: string, ok: boolean }[];
	payment_request: string;
	satoshi: number;
}

export {nostrAddressResult, registerFormResult};
