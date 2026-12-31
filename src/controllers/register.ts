import { Request, Response } from "express";
import validator from "validator";
import { logger } from "../lib/logger.js";
import { activateRegistration, addNewUsername, confirmRegistration, deleteRegistration, getPendingRegistration, getUnpaidRegistration, isAlreadyTheirs, isPubkeyOnDomainAvailable, isReservedName, isUsernameAvailable, leaveUnpaidName } from "../lib/register.js";
import { generateOTC, isPubkeyBanned, verifyOTC, parseAuthHeader } from "../lib/authorization.js";
import { signatureProblem } from "../lib/nostr/NIP98.js";
import { hextoNpub, normalizePubkey } from "../lib/nostr/NIP19.js";
import { registerFormResult } from "../interfaces/register.js";
import { dbUpdate } from "../lib/database/core.js";
import { validateInviteCode } from "../lib/invitations.js";
import { calculateSatoshi, checkTransaction } from "../lib/payments/core.js";
import { PENDING_PAYMENT } from "../lib/payments/ledger.js";
import { INVOICE_SECONDS, Transaction } from "../interfaces/payments.js";
import { setAuthCookie } from "../lib/frontend.js";
import { isIpAllowed } from "../lib/security/ips.js";
import { getConfig, isModuleEnabled } from "../lib/config/core.js";
import { askPlugins, tellPlugins } from "../lib/plugins/core.js";
import { asSentence } from "../lib/plugins/manifest.js";
import { priceOf } from "../lib/offers.js";
import { getDomains } from "../lib/domains.js";
import { notePrice } from "../lib/visits.js";
import { registerSpec } from "../lib/openapi.js";

/**
 * The invoice of a registration, made or brought back. Free or paid already, it is activated.
 * @returns failed: there is something to pay and no invoice for it, the wallet did not answer.
 */
const chargeRegistration = async (id: number, username: string, domain: string, hex: string): Promise<{ paymentRequest: string, satoshi: number, active: boolean, failed: boolean }> => {
	const transaction: Transaction = await checkTransaction(
		domain,
		"0",
		id.toString(),
		"registered",
		username.length,
		getConfig(domain, ["register", "minUsernameLength"]),
		getConfig(domain, ["register", "maxUsernameLength"]),
		getConfig(domain, ["payments", "satoshi", "registerMaxSatoshi"]),
		hex
	);
	if (transaction.transactionid != 0 && !transaction.isPaid) return { paymentRequest: transaction.paymentRequest, satoshi: transaction.satoshi, active: false, failed: false };
	if (transaction.transactionid == 0 && transaction.satoshi != 0) {
		logger.error(`chargeRegistration - No invoice for ${username}@${domain}`);
		return { paymentRequest: "", satoshi: transaction.satoshi, active: false, failed: true };
	}
	// Paid already (from the balance, or in a previous try), or free.
	await activateRegistration(id);
	return { paymentRequest: "", satoshi: 0, active: true, failed: false };
};

// An address waiting for its payment is held while its invoice lasts, and so is who registered it.
const rememberKey = (req: Request, key: string): void => {
	if (req.session) req.session.registering = { key, until: Date.now() + INVOICE_SECONDS * 1000 };
};

const NO_INVOICE = "The Lightning wallet of this server is not answering, so there is no invoice yet";

const registerUsername = async (req: Request, res: Response): Promise<Response> => {

    // Check if the request IP is allowed
	const reqInfo = await isIpAllowed(req);
	if (reqInfo.banned == true) {
		logger.debug(`registerUsername - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
		return res.status(403).send({"status": "error", "message": reqInfo.comments});
	}

	// Check if current module is enabled
	if (!isModuleEnabled("register", req.hostname)) {
		logger.debug(`registerUsername - Attempt to access a non-active module: register | IP:`, reqInfo.ip);
		return res.status(403).send({"status": "error", "message": "Module is not enabled"});
	}
	
	let activateUser = true;
	let needOTC = false;

    // Check if authorization header is valid, if not we will set the activateUser to false.
	const eventHeader = await parseAuthHeader(req,"registerUsername", false, false, false);
	if (eventHeader.status != "success") {
		activateUser = false;
		needOTC = true;
		// A signature that fails is not a request for a code: a key made a moment ago is in no app to read it.
		if (req.headers.authorization) {
			logger.info(`registerUsername - 401 Unauthorized - ${eventHeader.message}`, "|", reqInfo.ip);
			return res.status(401).send({status: "error", message: signatureProblem(eventHeader.message)});
		}
	}
	setAuthCookie(res, eventHeader.authkey);

	logger.info(`registerUsername - Request from:`, reqInfo.ip);

	if ([req.body.pubkey, req.body.username, req.body.domain, req.body.inviteCode].some(field => field != null && typeof field != "string")) {
		logger.info(`registerUsername - 400 Bad request - Invalid parameters`, "|", reqInfo.ip);
		return res.status(400).send({status: "error", message: "Invalid parameters"});
	}

	const pubkey = req.body.pubkey || "";
	if (pubkey == null || pubkey == "" || pubkey == undefined) {
		logger.info(`registerUsername - 400 Bad request - Public key not provided`, "|", reqInfo.ip);
		return res.status(400).send({status: "error", message: "Public key not provided"});
	}
	
	const hex = await normalizePubkey(pubkey);
	if (hex == "") {
		logger.info(`registerUsername - 422 Bad request - Invalid public key format`, "|", reqInfo.ip);
		return res.status(422).send({status: "error", message: "Invalid public key format"});
	}

	// If the pubkey from the auth header is different than the one provided in the body, we will set the needOTC to true and activateUser to false
	// Signed in here with that same key: it proved itself then, and another address needs no code.
	if (req.body.session === true && req.session?.identifier && req.session.identifier == hex) {
		activateUser = true;
		needOTC = false;
	} else if (hex != eventHeader.pubkey && req.session?.registering?.key == hex && req.session.registering.until > Date.now()) {
		// It proved itself a moment ago for a name it is changing now.
		activateUser = true;
		needOTC = false;
	} else if (hex != eventHeader.pubkey) {
		activateUser = false;
		needOTC = true;
	}
	
	const provenKey = !needOTC;
	if (provenKey && await isPubkeyBanned(hex)) {
		logger.info(`registerUsername - 403 Forbidden - Banned key ${hex}`, "|", reqInfo.ip);
		return res.status(403).send({status: "error", message: "This key can't register here"});
	}

	const username = req.body.username || "";
	if (username == null || username == "" || username == undefined) {
		logger.info(`registerUsername - 400 Bad request - Username not provided`, "|", reqInfo.ip);
		return res.status(400).send({status: "error", message: "Username not provided"});
	}

	const domain = req.body.domain || "";
	if (domain == null || domain == "" || domain == undefined) {
		logger.info(`registerUsername - 400 Bad request - Domain not provided`, "|", reqInfo.ip);
		return res.status(400).send({status: "error", message: "Domain not provided"});
	}
	if (!Object.prototype.hasOwnProperty.call(await getDomains(), domain)) {
		logger.debug(`registerUsername - 406 Not Acceptable - Invalid domain`, "|", reqInfo.ip);
		return res.status(406).send({status: "error", message: "Invalid domain"});
	}

	// The address belongs to that domain, whatever host the request came through.
	if (!isModuleEnabled("register", domain)) {
		logger.debug(`registerUsername - 403 Forbidden - Registration is closed on ${domain}`, "|", reqInfo.ip);
		return res.status(403).send({status: "error", message: `Registration is closed on ${domain}`});
	}

	let validUsername = validator.default.isLength(username, { min: getConfig(domain, ["register","minUsernameLength"]), max: getConfig(domain, ["register","maxUsernameLength"]) });
	validUsername == true? validUsername = validator.default.matches(username, /^[a-zA-Z0-9-_]+$/) : validUsername = false;
	if (!validUsername) {
		logger.debug(`registerUsername - 401 Unauthorized - Invalid username format`, "|", reqInfo.ip);
		return res.status(401).send({status: "error", message: "Invalid username format"});
	}
	if (isReservedName(username, domain)) {
		logger.debug(`registerUsername - 406 Not Acceptable - Reserved name`, "|", reqInfo.ip);
		return res.status(406).send({status: "error", message: "That name is reserved"});
	}

	// Someone who left before paying comes back to the same registration and its invoice.
	const unpaid = await getUnpaidRegistration(hex, domain, username);

	// Registered a moment ago, and the answer never arrived.
	if (!unpaid && provenKey && await isAlreadyTheirs(hex, domain, username, true)) {
		rememberKey(req, hex);
		return res.status(200).send({status: "success", message: "User registered successfully", otc: false, payment_request: "", satoshi: 0});
	}

	if (!unpaid && !await isUsernameAvailable(username, domain, hex)) {
		logger.info(`registerUsername - 406 Not Acceptable - Username already registered`, "|", reqInfo.ip);
		return res.status(406).send({status: "error", message: "Username already registered"});
	}

	// Another name than the one it left without paying.
	const left = unpaid || !provenKey ? null : await getUnpaidRegistration(hex, domain);
	if (!unpaid && !left && !await isPubkeyOnDomainAvailable(hex, domain)) {
		logger.info(`registerUsername - 406 Not Acceptable - Pubkey already registered`, "|", reqInfo.ip);
		return res.status(406).send({status: "error", message: "Pubkey already registered"});
	}

	const inviteCode = String(req.body.inviteCode || "").trim();
	const pending = unpaid ? null : await getPendingRegistration(hex, domain);
	if (!unpaid && getConfig(domain, ["register", "requireinvite"]) == true) {
		if ((inviteCode == null || inviteCode == "" || inviteCode == undefined)) {
			logger.info(`registerUsername - 400 Bad request - Invitation key not provided`, "|", reqInfo.ip);
			return res.status(400).send({status: "error", message: "This domain needs an invitation code"});
		}

		if (await validateInviteCode(inviteCode, pending?.id ?? left?.id, domain) == false) {
			logger.info(`registerUsername - 401 Unauthorized - Invalid invitation key`, "|", reqInfo.ip);
			return res.status(401).send({status: "error", message: "That invitation code is not valid here, or somebody used it already"});
		}
	}

	const requirePayment = getConfig(domain, ["payments", "satoshi", "registerMaxSatoshi"]) > 0 && isModuleEnabled("payments", domain);
	if (requirePayment) activateUser = false;

	// Paid, but its code was never confirmed: the payment is good for a name of that price.
	if (requirePayment && pending?.paid && pending.username.toLowerCase() != username.toLowerCase()) {
		const price = calculateSatoshi(domain, "reversed", username.length, getConfig(domain, ["register", "minUsernameLength"]), getConfig(domain, ["register", "maxUsernameLength"]), getConfig(domain, ["payments", "satoshi", "registerMaxSatoshi"]));
		if (price > pending.satoshi) {
			logger.info(`registerUsername - 406 Not Acceptable - Already paid for ${pending.username}`, "|", reqInfo.ip);
			return res.status(406).send({status: "error", message: `This key already paid for ${pending.username}@${domain}, register that name to finish`});
		}
	}

	// Plugins: the owner's own checks, per domain of the address.
	const verdict = await askPlugins("register.before", domain, {pubkey: hex, ip: reqInfo.ip, username, domain});
	if (!verdict.allowed) {
		const code = verdict.failed ? 503 : 403;
		logger.info(`registerUsername - ${code} - Refused by a plugin: ${verdict.reason}`, "|", reqInfo.ip);
		return res.status(code).send({status: "error", message: asSentence(verdict.reason)});
	}

	// After every check: the first name is not lost for one they can't have.
	if (left && !await leaveUnpaidName(left)) {
		logger.info(`registerUsername - 406 Not Acceptable - ${left.username} was paid meanwhile`, "|", reqInfo.ip);
		return res.status(406).send({status: "error", message: `${left.username}@${domain} is already paid, so it is yours`});
	}

	const comments = needOTC ? "Pending OTC verification" : !activateUser ? PENDING_PAYMENT : "";

	// Never with a password from here: whoever asks may not have the key. It is set in the account.
	const addUsername = unpaid ? unpaid.id : await addNewUsername(username, pubkey, "", domain, comments, activateUser, inviteCode);
	if (addUsername == 0) {
		logger.error(`registerUsername - Failed to add new username to the database`, "|", reqInfo.ip);
		return res.status(500).send({status: "error", message: "Failed to add new username to the database"});
	}

	// Its key was already checked.
	if (unpaid) needOTC = false;

	// If no OTC is needed, clear the pendingotc flag: what is left is the payment.
	if (!needOTC && !unpaid) await dbUpdate("registered", {"pendingotc": 0}, ["id"], [addUsername.toString()]);

	// Check if payments module is active and if true generate paymentRequest
	let paymentRequest = "";
	let satoshi = 0;

	// With a one-time code the invoice comes once it is confirmed: until then the name isn't
	// held for anyone, and it could be paid and lost.
	if (requirePayment && !needOTC) {
		const charge = await chargeRegistration(addUsername, username, domain, hex);
		if (charge.failed) {
			// The same request sent twice: the other one may have its invoice.
			if (!unpaid && !(await getUnpaidRegistration(hex, domain, username))?.transactionid) await deleteRegistration(addUsername);
			return res.status(503).send({status: "error", message: `${NO_INVOICE}. Try again in a few minutes`});
		}
		({ paymentRequest, satoshi } = charge);
		if (charge.active) activateUser = true;
	} else if (unpaid) {
		// The domain stopped charging since.
		await activateRegistration(addUsername);
		activateUser = true;
	}

	// If needOTC is true, generate OTC and send it to the user.
	let codeRelays: registerFormResult["otc_relays"];
	if (needOTC) {
		const OTC = await generateOTC(domain, pubkey, reqInfo.ip)
		if (OTC) codeRelays = OTC;
		else {
			logger.error(`registerUsername - Failed to generate OTC`, "|", reqInfo.ip);
			return res.status(500).send({status: "error", message: "Failed to generate OTC"});
		}
	} 

	let message : string = "User registered successfully";
	if (needOTC) {
		message = message + ", please verify your account with the OTC sent to your nostr pubkey via DM";
	}
	if (paymentRequest != "") {
		message = message + ", please pay the required amount to activate your account";
	}
	if (provenKey) rememberKey(req, hex);
	const result : registerFormResult = {
		status: "success",
		message: message,
		otc: needOTC,
		otc_relays: codeRelays,
		otc_from: needOTC ? await hextoNpub(getConfig(domain, ["server", "pubkey"])) : undefined,
		payment_request: paymentRequest,
		satoshi: satoshi
	};

	logger.info(`registerUsername - New user ${username} registered successfully - Active: ${activateUser} - Require payment : ${requirePayment}`, "|", reqInfo.ip);
	tellPlugins("register.after", domain, {pubkey: hex, ip: reqInfo.ip, username, domain, active: activateUser});
	return res.status(200).send(result);

};

const validateRegisterOTC = async (req: Request, res: Response): Promise<Response> => {

    // Check if the request IP is allowed
	const reqInfo = await isIpAllowed(req);
	if (reqInfo.banned == true) {
		logger.debug(`validateRegisterOTC - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
		return res.status(403).send({"status": "error", "message": reqInfo.comments});
	}

	// Check if current module is enabled
	if (!isModuleEnabled("register", req.hostname)) {
		logger.debug(`validateRegisterOTC - Attempt to access a non-active module: register | IP:`, reqInfo.ip);
		return res.status(403).send({"status": "error", "message": "Module is not enabled"});
	}

	logger.info(`validateRegisterOTC - Request from:`, reqInfo.ip);

	if (req.body.otc == undefined || req.body.otc == "" || req.body.otc == null ||  req.body.domain == undefined || req.body.domain == "" || req.body.domain == null || typeof req.body.domain != "string") {
		logger.debug(`validateRegisterOTC - 400 Bad request - OTC or domain not provided`, "|", reqInfo.ip);
		return res.status(400).send({status: "error", message: "OTC or domain not provided"});
	}

	let validDomain = false;
	const availableDomains = await getDomains();
	if (Object.prototype.hasOwnProperty.call(availableDomains, req.body.domain)) {
		validDomain = true;
	}
	if (!validDomain) {
		logger.debug(`validateRegisterOTC - 406 Not Acceptable - Invalid domain`, "|", reqInfo.ip);
		return res.status(406).send({ status: "error", message: "Invalid domain" });
	}

	if (!isModuleEnabled("register", req.body.domain)) {
		logger.debug(`validateRegisterOTC - 403 Forbidden - Registration is closed on ${req.body.domain}`, "|", reqInfo.ip);
		return res.status(403).send({status: "error", message: `Registration is closed on ${req.body.domain}`});
	}

	const validOTC = await verifyOTC(req.body.otc, req.body.pubkey, reqInfo.ip);
	if(validOTC == "") {
		logger.debug(`validateRegisterOTC - 401 Unauthorized - Invalid OTC`, "|", reqInfo.ip);
		return res.status(401).send({status: "error", message: "Invalid OTC"});
	}

	rememberKey(req, validOTC);
	const confirmed = await confirmRegistration(validOTC, req.body.domain, typeof req.body.username == "string" ? req.body.username : "");
	if (confirmed == "changed") {
		logger.warn(`validateRegisterOTC - Another name was asked for with this key meanwhile`, "|", reqInfo.ip);
		return res.status(409).send({status: "error", message: "Another name was asked for with this key meanwhile. Register yours again"});
	}
	if (confirmed == "taken") {
		logger.debug(`validateRegisterOTC - The username was registered by another key meanwhile`, "|", reqInfo.ip);
		return res.status(406).send({status: "error", message: "Username already registered"});
	}
	if (confirmed == "none") {
		logger.error(`validateRegisterOTC - Failed to activate user`, "|", reqInfo.ip);
		return res.status(500).send({status: "error", message: "Failed to activate user"});
	}
	if (confirmed == "payment") {
		logger.info(`validateRegisterOTC - OTC verified, waiting for the payment`, "|", reqInfo.ip);
		// The name is held while the invoice lasts: registering it again brings the invoice.
		const waiting = await getUnpaidRegistration(validOTC, req.body.domain);
		if (!waiting) return res.status(500).send({status: "error", message: "Failed to activate user"});
		const charge = await chargeRegistration(waiting.id, waiting.username, req.body.domain, validOTC);
		if (charge.failed) return res.status(200).send({status: "success", message: `Code verified. ${NO_INVOICE}. Register the same name again in a few minutes to pay for it`, payment_request: "", satoshi: charge.satoshi});
		if (charge.active) return res.status(200).send({status: "success", message: "User activated successfully"});
		return res.status(200).send({status: "success", message: "Code verified, your account will be active once the payment arrives", payment_request: charge.paymentRequest, satoshi: charge.satoshi});
	}

	logger.info(`validateRegisterOTC - OTC verified successfully`, "|", reqInfo.ip);
	return res.status(200).send({status: "success", message: "User activated successfully"});

}


const checkUsernameAvailable = async (req: Request, res: Response): Promise<Response> => {

	// Check if the request IP is allowed
	const reqInfo = await isIpAllowed(req);
	if (reqInfo.banned == true) {
		return res.status(403).send({status: "error", message: reqInfo.comments});
	}

	// Resolve target domain. Optional ?domain= lets registerform check availability/price
	// for a tenant different from the one serving the page; fall back to req.hostname for
	// the home widget. Unknown domains collapse to req.hostname to avoid config leaks.
	let domain = (typeof req.query.domain == "string" && req.query.domain || req.hostname).toLowerCase().trim();
	try {
		const domains = await getDomains();
		if (!domains[domain]) domain = req.hostname;
	} catch {
		domain = req.hostname;
	}

	if (!isModuleEnabled("register", domain)) {
		return res.status(403).send({status: "error", message: "Module is not enabled"});
	}

	const name = (typeof req.query.name == "string" ? req.query.name : "").toLowerCase().trim();
	if (name === "") {
		return res.status(400).send({status: "error", available: false, reason: "Username not provided"});
	}

	// Character set must match the registerform server-side rule.
	if (!/^[a-z0-9_-]+$/.test(name)) {
		return res.status(200).send({status: "success", available: false, reason: "Invalid characters"});
	}

	if (isReservedName(name, domain)) {
		return res.status(200).send({status: "success", available: false, reason: "Reserved"});
	}

	// Per-domain length limits 
	const minLen = Number(getConfig(domain, ["register","minUsernameLength"]) || 1);
	const maxLen = Number(getConfig(domain, ["register","maxUsernameLength"]) || 64);
	if (name.length < minLen) {
		return res.status(200).send({status: "success", available: false, reason: `Too short (min ${minLen})`});
	}
	if (name.length > maxLen) {
		return res.status(200).send({status: "success", available: false, reason: `Too long (max ${maxLen})`});
	}

	const available = await isUsernameAvailable(name, domain);

	// Not taken for who is registering it: its invoice waits for them.
	if (!available) {
		const registering = req.session?.registering;
		const keys = [req.session?.identifier, registering && registering.until > Date.now() ? registering.key : ""];
		for (const key of keys) {
			if (key && await getUnpaidRegistration(key, domain, name)) return res.status(200).send({status: "success", available: false, waiting: true});
		}
	}

	let price: number | null = null;
	const maxSats = Number(getConfig(domain, ["payments", "satoshi", "registerMaxSatoshi"]) || 0);
	if (isModuleEnabled("payments", domain) && maxSats > 0) {
		try {
			price = priceOf(domain, name.length);
		} catch (e) {
			logger.error(`checkUsernameAvailable - calculateSatoshi failed for ${name}@${domain}`, e);
		}
	}

	if (available && price) notePrice(req, domain);
	return res.status(200).send({status: "success", available, name, domain, price});
};

const getRegisterSpec = async (req: Request, res: Response): Promise<Response> => {

	// Check if the request IP is allowed
	const reqInfo = await isIpAllowed(req);
	if (reqInfo.banned == true) {
		return res.status(403).send({status: "error", message: reqInfo.comments});
	}

	const spec = isModuleEnabled("register", req.hostname) ? await registerSpec(req.hostname) : null;
	if (!spec) return res.status(404).send({status: "error", message: "This server takes no registrations"});

	res.setHeader("Cache-Control", "public, max-age=300");
	return res.status(200).send(spec);
};

export { registerUsername, validateRegisterOTC, checkUsernameAvailable, getRegisterSpec };