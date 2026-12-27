import { AsyncLocalStorage } from "async_hooks";
import { createStream } from "rotating-file-stream";
import { Logger } from "tslog";
import { getNewDate } from "./utils.js";
import { sendMessage } from "./nostr/NIP04.js";
import { getConfig } from "./config/core.js";
import { createLogGroups, messageShape } from "./log-groups.js";

// Levels, for who reads the log:
//   error  something of ours is broken or was lost, and somebody has to act
//   warn   it works, but it deserves a look this week
//   info   something normal happened
//   debug  the fault is of who asked: a refused request, a bad signature, a client that hangs up
// One failure is one line, with what failed and what happens now. One that can repeat goes through logRepeated.
const HOUR_MS = 60 * 60 * 1000;
const logGroups = createLogGroups(1000);

// Sending a message can write to the log, and that must not send another.
const sendingDM = new AsyncLocalStorage<boolean>();
const lastDM = new Map<string, number>();

const filename = (getConfig(null, ["logger", "filename"]) || 'server' ) + '.log'
const fileInterval = getConfig(null, ["logger", "fileInterval"]) || '1d';
const fileSize = getConfig(null, ["logger", "fileSize"]) || '10M';
const fileCompress = getConfig(null, ["logger", "fileCompress"]) || 'gzip';
const logPath = getConfig(null, ["logger", "logPath"]) || 'logs/';
const minLevel = getConfig(null, ["logger", "minLevel"]) || 4;

// Create a rotating write stream
const stream = createStream(filename, {
	size: fileSize, 
	interval: fileInterval,
	compress: fileCompress, 
	path: logPath,
});

// Create a logger instance
const logger = new Logger({
	minLevel: minLevel,
	prettyLogTemplate: "{{yyyy}}.{{mm}}.{{dd}} {{hh}}:{{MM}}:{{ss}}:{{ms}}\t{{logLevelName}} - ",
	prettyErrorTemplate: "\n{{errorName}} {{errorMessage}}\nerror stack:\n{{errorStack}}",
	prettyErrorStackTemplate: "  • {{fileName}}\t{{method}}\n\t{{filePathWithLine}}",
	prettyErrorParentNamesSeparator: ":",
	prettyErrorLoggerNameDelimiter: "\t",
	stylePrettyLogs: true,
	prettyLogTimeZone: "UTC",
	hideLogPositionForProduction: getConfig(null, ["environment"]) === 'production' ? true : false,
	prettyLogStyles: {
		logLevelName: {
			"*": ["bold", "black", "bgWhiteBright", "dim"],
			SILLY: ["bold", "white"],
			TRACE: ["bold", "whiteBright"],
			DEBUG: ["bold", "green"],
			INFO: ["bold", "blue"],
			WARN: ["bold", "yellow"],
			ERROR: ["bold", "red"],
			FATAL: ["bold", "redBright"],
		},
		dateIsoStr: "white",
		name: ["white", "bold"],
		nameWithDelimiterPrefix: ["white", "bold"],
		nameWithDelimiterSuffix: ["white", "bold"],
		errorName: ["bold", "bgRedBright", "whiteBright"],
		fileName: ["yellow"],
	},
});

// An error given apart from the message comes as an object.
const partText = (part: any): string => {
	if (typeof part != "object" || part === null) return String(part);
	if (part.nativeError) return String(part.nativeError);
	try { return JSON.stringify(part); } catch { return String(part); }
};

// The same error is told once an hour.
const isDMDue = (message: string): boolean => {
	const now = Date.now(), shape = messageShape(message);
	if (now - (lastDM.get(shape) || 0) < HOUR_MS) return false;
	if (lastDM.size > 1000) lastDM.clear();
	lastDM.set(shape, now);
	return true;
};

logger.attachTransport(async (log) => {
	try{
		const formattedLog = {
			...log,
			_meta: {
			  ...log._meta,
			  date: getNewDate(),
			}
		  };
		  stream.write(`${JSON.stringify(formattedLog)}\n`);
			let logMessage: string = "";
			for (let key in log) {
				if (!isNaN(Number(key))) {
					logMessage += " " + partText(log[key]);
				}
			}
			const severity = log._meta.logLevelName;
			logGroups.add(severity, logMessage, log._meta.date.getTime());

			if (getConfig(null, ["logger", "sendDM"]) == true && log._meta.logLevelId >= 5 && !sendingDM.getStore() && isDMDue(logMessage)){
				await sendingDM.run(true, () => sendMessage(
					`${severity} message detected: ${logMessage}`, 
					getConfig(null, ["logger", "sendPubkey"]) != "" ? 
					getConfig(null, ["logger", "sendPubkey"]) : getConfig(null, ["server", "pubkey"]),
					""));
			} 
	}catch(e){
		logger.fatal(`Logger - Error writing to log file: ${e}`);
	}
	
});

const repeated = new Map<string, { at: number; more: number }>();

/**
 * Writes something that can repeat many times: the first one at once, and after that
 * one an hour that tells how many more there were.
 * @param level - Level of the message.
 * @param key - What makes two of them the same.
 * @param message - The message.
 */
const logRepeated = (level: "warn" | "error", key: string, message: string): void => {
	const now = Date.now(), last = repeated.get(key);
	if (last && now - last.at < HOUR_MS) {
		last.more++;
		return;
	}
	if (repeated.size > 1000) repeated.clear();
	repeated.set(key, { at: now, more: 0 });
	logger[level](last && last.more > 0 ? `${message} (${last.more} more since the last time)` : message);
};

/**
 * Writes a measure to the log file only: whoever looks into a problem wants it, the dashboard doesn't.
 * @param message - The message.
 */
const logMeasure = (message: string): void => {
	stream.write(`${JSON.stringify({ "0": message, _meta: { date: getNewDate(), logLevelName: "MEASURE" } })}\n`);
};

const getLogGroups = logGroups.list;

const getLastDayLogs = (): { errors: number; errorTimes: number; warnings: number } => logGroups.lastDay(Date.now());

export { logger, logRepeated, logMeasure, getLogGroups, getLastDayLogs };
