import { mediaModerationFacetKeys, mediaModerationFacets, mediaModerationFilters, mediaModerationSelectFields, mediaModerationStatus, mediaModerationStatusFacets, ModuleDataTables, moduleDataSelectFields, moduleDataWhereFields } from "../interfaces/admin.js";
import { dbMultiSelect, dbSelect, dbSimpleSelect } from "./database/core.js";
import { logger } from "./logger.js";
import { npubToHex } from "./nostr/NIP19.js";
import { initRedis } from "./redis/client.js";
import { Bucket, countReceivedBetween, countReceivedBy, getEventsTotal, listEvents, periodBefore } from "./relay/webevents.js";
import { readVisits, visitorsUntil } from "./visits.js";
import { dayKey } from "./frontend/account.js";
import { escape } from "mysql2/promise";

const redisCore = await initRedis(0, false);

// Dashboard figures, not balances: a number up to this many seconds old is
// invisible to the operator, while the polling that asked for it several times a
// minute per widget is what took the database down.
const countCacheTTL = 45;

// Above this many estimated rows an exact COUNT(*) stops being affordable: on
// InnoDB it walks an index, and on the events table (millions of rows, being
// written to by the relay at the same time) it can sit there for minutes. Below
// it the exact count is cheap and stays exact, so the small modules behave
// exactly as they do today.
const exactCountRowLimit = 500000;

// Reads never fail loudly: RedisService.get already swallows its own errors and
// returns null, so a cache miss and a cache outage look the same to the caller
// and both fall through to the query.
const countCacheGet = async (key: string): Promise<string | null> => {
	try {
		return await redisCore.get(key);
	} catch (error) {
		logger.debug(`countCacheGet - cache unavailable, using the query instead: ${error}`);
		return null;
	}
};

const countCacheSet = async (key: string, value: string): Promise<void> => {
	try {
		await redisCore.set(key, value, { EX: countCacheTTL });
	} catch (error) {
		logger.debug(`countCacheSet - could not store ${key}: ${error}`);
	}
};

// How long a dashcard counter outlives its TTL. Inside this window the card gets
// the stored figure at once and the recount runs behind it; past it the figure is
// too old to show and the request waits for a fresh one.
const countStaleLimit = 600;

// Recounts in flight, so the card, its doughnut and a second tab asking for the
// same figure on the same beat share one query instead of running three.
const countRefreshes = new Map<string, Promise<string | null>>();

/**
 * Dashcard counter kept in Redis and refreshed behind the request.
 *
 * Fresh (under countCacheTTL): returned as is. Stale but under countStaleLimit:
 * returned as is while a recount runs in the background. Missing or older: the
 * request waits for the recount. A failed recount stores nothing, so the last
 * good figure keeps being served until it ages out.
 *
 * @param key - Cache key.
 * @param compute - Runs the count. Resolves to null when it failed.
 * @returns The value, or null when there is none and the count failed.
 */
const countCacheRefreshed = async (key: string, compute: () => Promise<string | null>): Promise<string | null> => {

	let stored: { value: string; at: number } | null = null;
	const cached = await countCacheGet(key);
	if (cached !== null) {
		try {
			stored = JSON.parse(cached);
		} catch (error) {
			logger.debug(`countCacheRefreshed - cached value for ${key} was unreadable, counting again`);
		}
	}

	const age = stored ? (Date.now() - stored.at) / 1000 : Infinity;
	if (stored && age <= countCacheTTL) return stored.value;

	let refresh = countRefreshes.get(key);
	if (!refresh) {
		refresh = (async () => {
			try {
				const value = await compute();
				if (value !== null) await redisCore.set(key, JSON.stringify({ value, at: Date.now() }), { EX: countStaleLimit });
				return value;
			} catch (error) {
				logger.error(`countCacheRefreshed - Count for ${key} failed: ${error}`);
				return null;
			} finally {
				countRefreshes.delete(key);
			}
		})();
		countRefreshes.set(key, refresh);
	}

	if (stored && age <= countStaleLimit) return stored.value;
	return await refresh;
};

/**
 * Total rows of a module's table, exact on small tables and estimated on the ones
 * where an exact count is what brings the server down.
 *
 * The estimate comes from information_schema, which is metadata: it answers
 * instantly and never touches the table. On InnoDB it is an approximation, so the
 * flag travels with the number and the UI has to say so; a figure that looks
 * exact and isn't is worse than one that admits it.
 *
 * @param module - Module key (relay, media, ...).
 * @returns The count and whether it is an estimate.
 */
const dbCountTableRows = async (module: string): Promise<{ count: number; approximate: boolean }> => {

	const table = ModuleDataTables[module];
	if (!table) return { count: 0, approximate: false };

	const events = module == "relay" ? getEventsTotal() : null;
	if (events != null) return { count: events, approximate: false };

	// Every card and doughnut asked for this on each beat, and for media that
	// was a COUNT(*) over the whole table every time.
	const cached = await countCacheRefreshed(`admincount:v2:rows:global:${module}`, async () => {

		const estimated = Number(await dbSelect(
										"SELECT table_rows FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ?",
										"table_rows",
										[table])) || 0;

		if (estimated <= exactCountRowLimit) {
			// No row back means the query failed, not that the table is empty.
			// Reporting 0 for a full table reads as "nothing to review here".
			const exact = await dbMultiSelect(["COUNT(*) AS total"], table, "1 = 1", [], true);
			if (exact.length > 0) return JSON.stringify({ count: Number(exact[0].total) || 0, approximate: false });
			logger.error(`dbCountTableRows - Exact count of ${table} failed, falling back to the information_schema estimate`);
		}

		return JSON.stringify({ count: estimated, approximate: true });
	});

	if (cached === null) return { count: 0, approximate: true };

	try {
		return JSON.parse(cached);
	} catch (error) {
		logger.error(`dbCountTableRows - Unreadable count for ${table}: ${error}`);
		return { count: 0, approximate: true };
	}
};

const dbCountModuleData = async (module: string, field = ""): Promise<number> => {

	const table = ModuleDataTables[module];
	if (!table) {return 0;}

	// Filtered count: information_schema cannot answer a WHERE, so this one is
	// memoised instead of estimated. The query itself is untouched.
	if (field) {
		const counted = await countCacheRefreshed(`admincount:v2:field:global:${module}:${field}`, async () => {
			// No row back is a failed query; a real zero comes back as a row.
			const rows = await dbMultiSelect([`COUNT(${field}) AS total`], table, `${field} = '1'`, [], true);
			if (rows.length == 0) {
				logger.error(`dbCountModuleData - Count of ${table}.${field} failed, nothing cached`);
				return null;
			}
			return String(Number(rows[0].total) || 0);
		});
		return Number(counted) || 0;
	}

	return (await dbCountTableRows(module)).count;
}


const dbCountMonthModuleData = async (module: string, field: string): Promise<object> => {
	return (await dbCountBucketModuleData(module, field, "month")).rows;
};

// How each one is written, and how far back it is counted (0 for everything). The charts show no
// more (BUCKET_SIZES in client/lib/dash-format.ts).
const countBuckets: Record<Bucket, { format: string; days: number }> = {
	day: { format: "%Y-%m-%d", days: 32 },
	week: { format: "%x-%v", days: 27 * 7 },
	month: { format: "%Y-%m", days: 25 * 31 },
	year: { format: "%Y", days: 0 },
};

// The dates that have a chart, by module: with their type known the count reads only the days asked
// for, off the index of the column.
const chartDates: Record<string, "unix" | "date"> = {
	"relay.received_at": "unix",
	"nostraddress.date": "date",
	"media.date": "date",
	"payments.createddate": "date",
	"visits.day": "date",
};

/**
 * Counts rows grouped by day, week (ISO), month or year.
 * @param module - Module of the data, or "visits" for the visitors of the site.
 * @param field - The date to group by: a datetime column or a unix timestamp (s or ms).
 * @param bucket - What to group by.
 * @returns { bucket, count } rows, the newest first, and how many the period before this one had
 * at this same moment of it, null when it can't be known.
 */
const dbCountBucketModuleData = async (module: string, field: string, bucket: Bucket = "month"): Promise<{ rows: object, before: number | null }> => {

	const visits = module == "visits";
	const table = visits ? "pagevisits" : ModuleDataTables[module];
	const kind = chartDates[`${module}.${field}`];
	if (!table || (visits && !kind)) return { rows: {}, before: null };

	const { format, days } = countBuckets[bucket] || countBuckets.month;

	const date = kind == "date" ? field : kind == "unix" ? `FROM_UNIXTIME(${field})` : `IF(
				CAST(${field} AS CHAR) REGEXP '^[0-9]+$',
				IF(${field} > 9999999999, FROM_UNIXTIME(${field} / 1000), FROM_UNIXTIME(${field})),
				${field}
			)`;
	const where = [visits ? "kind = 'visitors'" : "1=1"];
	if (days > 0 && kind == "date") where.push(`${field} >= CURDATE() - INTERVAL ${days} DAY`);
	if (days > 0 && kind == "unix") where.push(`${field} >= UNIX_TIMESTAMP(CURDATE() - INTERVAL ${days} DAY)`);

	const countBefore = async (): Promise<number | null> => {
		const { from, until } = periodBefore(bucket, new Date());
		if (visits) return visitorsUntil(await readVisits(dayKey(from)), from, until);
		const [start, end] = [from, until].map(moment => Math.floor(moment.getTime() / 1000));
		const between = kind == "unix" ? `${field} >= ? AND ${field} < ?` : `${date} >= FROM_UNIXTIME(?) AND ${date} < FROM_UNIXTIME(?)`;
		const fromDB = async () => {
			const [row] = await dbMultiSelect(["COUNT(*) AS n"], table, between, [start, end], true);
			return row ? Number(row.n) : null;
		};
		return module == "relay" && field == "received_at" ? countReceivedBetween(start, end, fromDB) : fromDB();
	};

	const counted = await countCacheRefreshed(`admincount:v3:bucket:global:${module}:${field}:${bucket}`, async () => {
		const fromDB = () => dbMultiSelect(
			[`${visits ? "SUM(visits)" : "COUNT(*)"} as 'count'`, `DATE_FORMAT(${date}, '${format}') as bucket`],
			table,
			`${where.join(" AND ")} GROUP BY bucket ORDER BY bucket DESC LIMIT 100`,
			[],
			false
		);
		const rows = await (module == "relay" && field == "received_at" ? countReceivedBy(bucket, days, fromDB) : fromDB());
		// An empty result is also what a failed query returns, so it is never kept: a chart
		// frozen empty reads as "no activity".
		return rows && rows.length > 0 ? JSON.stringify({ rows, before: await countBefore() }) : null;
	});
	return counted ? JSON.parse(counted) : { rows: [], before: null };
};

// Splits a select list on its top-level commas (not the ones inside functions or quotes).
const splitSelectList = (selectList: string): string[] => {
	const items: string[] = [];
	let depth = 0, quote = "", current = "";
	for (const ch of selectList) {
		if (quote) { if (ch == quote) quote = ""; }
		else if (ch == "'" || ch == '"') quote = ch;
		else if (ch == "(") depth++;
		else if (ch == ")") depth--;
		else if (ch == "," && depth == 0) { items.push(current.trim()); current = ""; continue; }
		current += ch;
	}
	if (current.trim()) items.push(current.trim());
	return items;
};

/**
 * The columns a module's admin list can sort and filter on. The list query wraps the select in
 * a derived table, so the dashboard sends the output names (date, checked, banned, severity...);
 * the table-qualified search columns are valid there too. Anything else never reaches the SQL.
 */
const moduleDataColumns = (module: string): Set<string> => {
	const columns = new Set<string>();
	for (const item of splitSelectList(moduleDataSelectFields[module] || "")) {
		const alias = item.match(/\s+as\s+['"`]?([A-Za-z0-9_]+)['"`]?\s*$/i);
		columns.add(alias ? alias[1] : item.split(".").pop()!.trim());
	}
	for (const field of (moduleDataWhereFields[module] || []).join(",").split(",")) columns.add(field.trim());
	return new Set([...columns].filter(column => /^[A-Za-z_][A-Za-z0-9_.]*$/.test(column)));
};

type ModulePage = { total: number; totalNotFiltered: number; rows: any; searched?: number };

const dbSelectModuleData = async (module: string, offset: number, limit: number, order: string = "DESC", sort: string, search: string, filter: any): Promise<ModulePage> => {
	const fromDB = () => selectModuleData(module, offset, limit, order, sort, search, filter);
	return module == "relay" ? listEvents({ offset, limit, order: String(order || ""), sort: sort || "", search: search || "", filtered: filter?.length > 0 }, fromDB) : fromDB();
};

async function selectModuleData(module:string, offset:number, limit:number, order:string = "DESC", sort:string, search:string, filter: any): Promise<ModulePage>{

	const table = ModuleDataTables[module];
	if (!table) {return {total: 0, totalNotFiltered: 0, rows: []}}

	let {fieldsLogic, fromLogic, whereLogic, sortLogic, limitLogic} = {fieldsLogic: "", fromLogic: "", whereLogic: "WHERE (1=1) ", sortLogic: "", limitLogic: ""};

	// Sort, order, search and filter come straight from the request: columns are checked
	// against the module's own list and values are escaped (reported in #63 by aroh3006).
	const columns = moduleDataColumns(module);
	const sortOrder = String(order || "").trim().toUpperCase() == "ASC" ? "ASC" : "DESC";

	fieldsLogic = moduleDataSelectFields[module];
	fromLogic = `FROM ${table}`;
    if (search) {
        const fieldsArray = moduleDataWhereFields[module].join(',').split(',');
        const fields = fieldsArray.map(field => `COALESCE(${field.trim()}, '')`).join(", ");
        whereLogic += `AND CONCAT(${fields}) LIKE ${escape(`%${search}%`)}`;
    } else {
        whereLogic = "WHERE (1=1) ";
    }
	sortLogic = sort && columns.has(sort) ? `ORDER BY ${sort} ${sortOrder}` : `ORDER BY ${table}.id ${sortOrder}`;
	limitLogic = `LIMIT ${Math.max(0, Math.floor(Number(offset)) || 0)} , ${Math.max(0, Math.floor(Number(limit)) || 0)}`;

	if (filter && filter.length > 0){
		for (const item of filter) {
			if (item.field && typeof item.value == "string" && item.value != "" && columns.has(item.field)) {
				whereLogic += item.value.startsWith("!")
					? ` AND ${item.field} != ${escape(item.value.substring(1))}`
					: ` AND ${item.field} = ${escape(item.value)}`;
			}
		}
	}

	logger.debug(`dbSelectModuleData - executing query: SELECT ${fieldsLogic} ${fromLogic} ${whereLogic} ${sortLogic} ${limitLogic}`);
	logger.debug(`dbSelectModuleData - executing query: SELECT COUNT(*) as total FROM (SELECT ${fieldsLogic} ${fromLogic}) as ${table} ${whereLogic}`);

	// This total drives the page count of the table, so it stays exact: an
	// estimate here would leave the last page empty or hide rows. What it gets
	// instead is a short-lived cache, and only in the unfiltered case, which is
	// the one the dashboard polls (a search or a filter is an interactive query
	// and would fragment the key space for nothing).
	const plainQuery = whereLogic.trim() === "WHERE (1=1)";
	const totalCacheKey = `admincount:v1:total:global:${module}`;

	let totalValue: number | null = null;
	if (plainQuery) {
		const cached = await countCacheGet(totalCacheKey);
		if (cached !== null) totalValue = Number(cached) || 0;
	}

	if (totalValue === null) {
		const total = await dbSimpleSelect(table, `SELECT COUNT(*) as total FROM (SELECT ${fieldsLogic} ${fromLogic}) as ${table} ${whereLogic}`);
		if (total) {
			totalValue = Number(JSON.parse(JSON.stringify(total[0])).total) || 0;
			if (plainQuery) await countCacheSet(totalCacheKey, String(totalValue));
		} else {
			// Failed query: report 0 for this response but don't freeze it into
			// the cache for the next TTL.
			logger.error(`dbSelectModuleData - Count of ${table} failed, returning 0 without caching it`);
			totalValue = 0;
		}
	}

	const totalNotFiltered =  await dbCountModuleData(module);
	const data = await dbSimpleSelect(table, `SELECT * FROM (SELECT ${fieldsLogic} ${fromLogic}) as ${table} ${whereLogic} ${sortLogic} ${limitLogic}`);

	const result = {
		total: totalValue,
		totalNotFiltered: totalNotFiltered,
		rows: data || []
	}

	return result;
}

// An active ban on a mediafiles row. Used both to select the banned bucket and
// to keep banned files out of the pending one.
const mediaBannedExists = "EXISTS (SELECT 1 FROM banned WHERE banned.originid = CAST(mediafiles.id AS CHAR) AND banned.origintable = 'mediafiles' AND banned.active = '1')";

// Hardcoded SQL for each facet value. The request only ever picks a key here,
// nothing it sends is written into the query.
// checked = 1 includes the nsfw files on purpose: flagging is a review decision.
// A ban does not write checked = 1 (that would falsify "reviewed" for every other
// consumer of the column), so "pending" excludes banned files explicitly instead.
const mediaModerationFacetClauses: { [facet: string]: { [value: string]: string } } = {
	active:  { "1": "mediafiles.active = 1",  "0": "mediafiles.active <> 1" },
	checked: { "1": "mediafiles.checked = 1", "0": "mediafiles.checked <> 1" },
	nsfw:    { "1": "mediafiles.nsfw = 1",    "0": "mediafiles.nsfw <> 1" },
	banned:  { "1": mediaBannedExists,        "0": "NOT " + mediaBannedExists },
};

/**
 * Reads the gallery's facets from a request query. The four facet params win
 * when any of them is present (absent ones mean any); otherwise the legacy
 * status bucket is mapped to its facets, and no status at all is the pending
 * queue.
 *
 * @param query - The request query.
 * @returns The facets, or null when a facet param holds anything but 1, 0, "" or "any".
 */
const parseMediaModerationFacets = (query: Record<string, unknown>): mediaModerationFacets | null => {

	const hasFacet = mediaModerationFacetKeys.some(key => query[key] !== undefined);
	if (!hasFacet) {
		const status = typeof query.status === "string" && mediaModerationStatus.includes(query.status) ? query.status : "pending";
		return { ...mediaModerationStatusFacets[status] };
	}

	const facets: mediaModerationFacets = { active: "", checked: "", nsfw: "", banned: "" };
	for (const key of mediaModerationFacetKeys) {
		const value = query[key];
		if (value === undefined || value === "" || value === "any") continue;
		if (value !== "1" && value !== "0") return null;
		facets[key] = value;
	}
	return facets;
};

// Compact tag of the facets for cache keys and logs: a1c0n*b0 = active, not
// reviewed, any nsfw, not banned.
const mediaModerationFacetTag = (facets: mediaModerationFacets): string =>
	`a${facets.active || "*"}c${facets.checked || "*"}n${facets.nsfw || "*"}b${facets.banned || "*"}`;

/**
 * Builds the WHERE clause for the moderation gallery.
 * Every value the operator can type (mimetype, pubkey) travels as a bound
 * parameter, the facets only ever pick hardcoded clauses. dbSelectModuleData
 * concatenates its filters into the SQL and we don't want to widen that.
 *
 * @param filters - facets (ANDed), mimetype ("image/webp" or "image/*"), pubkey, dates and ban category.
 * @returns The clause and its bound parameters.
 */
const mediaModerationWhere = (filters: mediaModerationFilters): { clause: string; params: (string | number)[] } => {

	const clauses: string[] = [];
	const params: (string | number)[] = [];

	for (const key of mediaModerationFacetKeys) {
		const clause = mediaModerationFacetClauses[key][filters[key]];
		if (clause) clauses.push(clause);
	}

	if (filters.reported) {
		clauses.push(filters.reported.length > 0 ? `mediafiles.id IN (${filters.reported.map(() => "?").join(", ")})` : "1 = 0");
		params.push(...filters.reported);
	}

	if (filters.mimetype != "") {
		if (filters.mimetype == "visual") {
			// "visual" is not a real mimetype but the gallery's default lens:
			// what a human can judge by looking at it. Kept server side so the
			// filtered count and the page agree on what it means.
			clauses.push("(mediafiles.mimetype LIKE 'image/%' OR mediafiles.mimetype LIKE 'video/%')");
		} else if (filters.mimetype.endsWith("/*")) {
			clauses.push("mediafiles.mimetype LIKE ?");
			params.push(filters.mimetype.replace("/*", "/%"));
		} else {
			clauses.push("mediafiles.mimetype = ?");
			params.push(filters.mimetype);
		}
	}

	if (filters.pubkey != "") {
		clauses.push("mediafiles.pubkey = ?");
		params.push(filters.pubkey);
	}

	if (filters.uploaders) {
		clauses.push(filters.uploaders.length > 0 ? `mediafiles.pubkey IN (${filters.uploaders.map(() => "?").join(", ")})` : "1 = 0");
		params.push(...filters.uploaders);
	}

	if (filters.hash) {
		clauses.push("(mediafiles.hash = ? OR mediafiles.original_hash = ?)");
		params.push(filters.hash, filters.hash);
	}

	// A category only narrows banned files; anywhere else it would silently turn
	// "not banned" into "nothing".
	if (filters.category && filters.banned == "1") {
		clauses.push("EXISTS (SELECT 1 FROM banned WHERE banned.originid = CAST(mediafiles.id AS CHAR) AND banned.origintable = 'mediafiles' AND banned.active = '1' AND banned.category = ?)");
		params.push(filters.category);
	}

	// Upload date window. The controller validated the shape (YYYY-MM-DD), here
	// they only ever travel as bound parameters against the raw datetime column,
	// never through DATE(): that would throw the index away on a 300k row table.
	//
	// Each date bound also becomes an id bound, resolved by an uncorrelated
	// subquery (one instant idx_date probe). Without it the optimizer sees
	// ORDER BY id DESC LIMIT n and walks the primary key backwards from the
	// newest row until it reaches the window: for an old month that is millions
	// of rows and the request dies in the proxy. id is AUTO_INCREMENT and date
	// is set at insert, so the id window brackets the date window and the date
	// clause itself trims the stragglers exactly.
	if (filters.since != "") {
		clauses.push("mediafiles.date >= ?");
		params.push(`${filters.since} 00:00:00`);
		clauses.push("mediafiles.id >= (SELECT COALESCE(MIN(m2.id), 0) FROM mediafiles m2 WHERE m2.date >= ?)");
		params.push(`${filters.since} 00:00:00`);
	}
	if (filters.until != "") {
		clauses.push("mediafiles.date <= ?");
		params.push(`${filters.until} 23:59:59`);
		clauses.push("mediafiles.id <= (SELECT COALESCE(MAX(m2.id), 0) FROM mediafiles m2 WHERE m2.date <= ?)");
		params.push(`${filters.until} 23:59:59`);
	}

	return { clause: clauses.length > 0 ? clauses.join(" AND ") : "1=1", params };
};

/**
 * What was typed in the search of the moderation gallery: a pubkey, a name of this
 * server, or a file by its hash, its name or its link.
 *
 * @param typed - The text as it came.
 * @returns The part of the filter it stands for, or null when it can't be any of them.
 */
const findModerationTarget = async (typed: string): Promise<Pick<mediaModerationFilters, "pubkey" | "uploaders" | "hash"> | null> => {

	const text = typed.trim();
	if (text == "") return { pubkey: "" };

	if (/^npub1/i.test(text)) {
		const pubkey = await npubToHex(text.toLowerCase());
		return pubkey != "" ? { pubkey } : null;
	}

	// A file name or a link carries the hash, and its link can carry the pubkey before it.
	const hash = (text.match(/[a-f0-9]{64}/gi) || []).pop()?.toLowerCase();
	if (hash) {
		if (text.length > 64) return { pubkey: "", hash };
		// Nothing tells a pubkey from a hash but which of them is here.
		const file = await dbMultiSelect(["id"], "mediafiles", "hash = ? OR original_hash = ?", [hash, hash], true);
		return file.length > 0 ? { pubkey: "", hash } : { pubkey: hash };
	}

	const [name, domain = "", ...rest] = text.split("@");
	if (name == "" || rest.length > 0 || text.length > 200 || /[\s/\\]/.test(text)) return null;
	const people = await dbMultiSelect(["DISTINCT hex"], "registered", `username = ?${domain != "" ? " AND domain = ?" : ""} LIMIT 50`, domain != "" ? [name, domain] : [name], false);
	return { pubkey: "", uploaders: people.map(row => String(row.hex)) };
};

/**
 * How much is left to review on the whole server, regardless of what the gallery
 * is filtered to. This is the number that answers "how much is left" after 1,500
 * manual actions, which a per-filter total cannot.
 *
 * Uses the same predicate as the "pending" bucket (unchecked and not banned) so
 * the figure matches what the grid shows when that bucket is selected; a global
 * that counted banned files would never reach zero.
 *
 * Deliberately NOT the information_schema estimate: that shortcut is for whole
 * table totals with no WHERE, and an approximate progress counter would drift
 * between reloads without the operator having done anything, which is worse than
 * showing nothing.
 *
 * Both counts are memoised for countCacheTTL so the incremental scroll never pays
 * for them: the caller only asks on first load, on a filter change and on refresh.
 *
 * @returns Pending files, and how many of those are image or video.
 */
const dbCountPendingOverview = async (): Promise<{ total: number; visual: number }> => {

	const { clause, params } = mediaModerationWhere({ ...mediaModerationStatusFacets.pending, mimetype: "", pubkey: "", since: "", until: "" });
	const visualClause = `${clause} AND (mediafiles.mimetype LIKE 'image/%' OR mediafiles.mimetype LIKE 'video/%')`;

	const readCount = async (cacheKey: string, whereClause: string): Promise<number> => {

		const cached = await countCacheGet(cacheKey);
		if (cached !== null) return Number(cached) || 0;

		const counted = await dbMultiSelect(["COUNT(*) as total"], "mediafiles", whereClause, params, true);
		if (counted.length === 0) {
			// A failed count is not zero pending files. Report 0 for this response
			// but never freeze it into the cache.
			logger.error(`dbCountPendingOverview - Count failed for ${cacheKey}, returning 0 without caching it`);
			return 0;
		}

		const total = Number(counted[0].total) || 0;
		await countCacheSet(cacheKey, String(total));
		return total;
	};

	const total = await readCount("admincount:v1:pending:global:total", clause);
	const visual = await readCount("admincount:v1:pending:global:visual", visualClause);

	return { total, visual };
};

/** Forgets the pending count: files were just reviewed, and the next page has to say so. */
const dropPendingCount = async (): Promise<void> => {
	try {
		await Promise.all(["total", "visual"].map(name => redisCore.del(`admincount:v1:pending:global:${name}`)));
	} catch (error) {
		logger.debug(`dropPendingCount - cache unavailable: ${error}`);
	}
};

/**
 * Reads a page of files for the moderation gallery.
 *
 * Pages by id cursor, not by offset: the operator is changing the very flags
 * the filter selects on, so an OFFSET window would slide and skip files that
 * were never looked at. Sorted by id only (never by a user supplied column)
 * and capped at 200 rows per call.
 *
 * @param filters - facets, mimetype and pubkey.
 * @param cursor - Last id of the previous page, 0 for the first page.
 * @param limit - Rows to return (1-200).
 * @param order - "ASC" or "DESC", anything else falls back to "DESC".
 * @param sort - "largest" pages by filesize, anything else by id.
 * @param cursorSize - Filesize of the last row of the previous page (largest only).
 * @returns The requested page. Counting is dbCountMediaModeration's job: the
 *          page must paint in the time a LIMIT takes, never in the time a
 *          COUNT over the whole predicate takes.
 */
const dbSelectMediaModerationData = async (filters: mediaModerationFilters, cursor: number, limit: number, order: string, sort: string = "", cursorSize: number = 0): Promise<{ rows: Record<string, unknown>[] }> => {

	const { clause, params } = mediaModerationWhere(filters);
	const safeCursor = Number.isFinite(cursor) && cursor > 0 ? Math.floor(cursor) : 0;
	const safeLimit = Math.min(Math.max(Number.isFinite(limit) ? Math.floor(limit) : 60, 1), 200);
	const safeOrder = order && order.toUpperCase() === "ASC" ? "ASC" : "DESC";

	let pageClause = clause;
	const pageParams = [...params];
	let orderBy = `mediafiles.id ${safeOrder}`;
	if (sort === "largest") {
		// Biggest first: hosting abuse and long videos surface at the top. Keyset
		// on (size, id) so a page never repeats or skips rows of the same size.
		const size = "COALESCE(mediafiles.filesize, 0)";
		orderBy = `${size} DESC, mediafiles.id DESC`;
		if (safeCursor > 0) {
			const safeSize = Number.isFinite(cursorSize) && cursorSize > 0 ? Math.floor(cursorSize) : 0;
			pageClause += ` AND (${size} < ? OR (${size} = ? AND mediafiles.id < ?))`;
			pageParams.push(safeSize, safeSize, safeCursor);
		}
	} else if (safeCursor > 0) {
		pageClause += safeOrder === "ASC" ? " AND mediafiles.id > ?" : " AND mediafiles.id < ?";
		pageParams.push(safeCursor);
	}

	const rows = await dbMultiSelect(mediaModerationSelectFields,
									"mediafiles",
									`${pageClause} ORDER BY ${orderBy}`,
									pageParams,
									false,
									`LIMIT ${safeLimit}`);

	logger.debug(`dbSelectMediaModerationData - facets: ${mediaModerationFacetTag(filters)} | mimetype: ${filters.mimetype} | pubkey: ${filters.pubkey} | cursor: ${safeCursor} | rows: ${rows.length}`);

	return { rows: rows || [] };
};

/**
 * Exact count of what the current filter matches. Split from the page reader so
 * the gallery can ask for it asynchronously: the pending predicate is an
 * inequality plus a NOT EXISTS, a full scan the first paint must never wait on.
 *
 * @param filters - facets, mimetype and pubkey.
 * @returns Matching rows.
 */
const dbCountMediaModeration = async (filters: mediaModerationFilters): Promise<number> => {

	const { clause, params } = mediaModerationWhere(filters);
	const counted = await dbMultiSelect(["COUNT(*) as total"], "mediafiles", clause, params, true);
	return counted.length > 0 ? Number(counted[0].total) || 0 : 0;
};

/**
 * Counts files per mimetype and per uploader inside the current facets, so the
 * gallery toolbar can offer real options instead of a blank text field. The
 * uploader list is what makes the backlog tractable: a couple of pubkeys
 * usually hold most of it.
 *
 * @param filters - facets (mimetype and pubkey are ignored on purpose).
 * @returns Mimetypes and uploaders with their counts, most files first.
 */
const dbSelectMediaModerationFacets = async (filters: mediaModerationFilters): Promise<{ mimetypes: Record<string, unknown>[]; pubkeys: Record<string, unknown>[]; pending: { total: number; visual: number } }> => {

	// Two GROUP BY scans over the whole bucket. Memoised like the counts: the
	// figures move slower than the operator, and a stale-by-45s toolbar beats
	// paying both scans on every status flip. v2: keyed by facets, not bucket.
	const cacheKey = `admincount:v2:facets:${mediaModerationFacetTag(filters)}${filters.reported ? "r" : ""}`;
	const cached = await countCacheGet(cacheKey);
	if (cached !== null) {
		try {
			return JSON.parse(cached);
		} catch (error) {
			logger.debug(`dbSelectMediaModerationFacets - discarding malformed cache entry ${cacheKey}: ${error}`);
		}
	}

	const { clause, params } = mediaModerationWhere({ active: filters.active, checked: filters.checked, nsfw: filters.nsfw, banned: filters.banned, mimetype: "", pubkey: "", since: "", until: "", reported: filters.reported });

	const mimetypes = await dbMultiSelect(["mediafiles.mimetype", "COUNT(*) as 'count'"],
										"mediafiles",
										`${clause} GROUP BY mediafiles.mimetype ORDER BY count DESC`,
										params,
										false,
										"LIMIT 40");

	// The username is resolved outside the GROUP BY (on the already aggregated
	// rows) so the grouped query stays plain COUNT and can't argue with
	// ONLY_FULL_GROUP_BY.
	const pubkeys = await dbMultiSelect(["uploaders.pubkey",
										"uploaders.count",
										"(SELECT registered.username FROM registered WHERE registered.hex = uploaders.pubkey LIMIT 1) as username"],
										`(SELECT mediafiles.pubkey, COUNT(*) as 'count' FROM mediafiles WHERE ${clause} GROUP BY mediafiles.pubkey ORDER BY count DESC LIMIT 20) as uploaders`,
										"1=1",
										params,
										false);

	// Rides along with the facets because they share the same triggers: first load,
	// status change and refresh. The scroll never asks for either.
	const pending = await dbCountPendingOverview();

	const result = { mimetypes: mimetypes || [], pubkeys: pubkeys || [], pending };
	await countCacheSet(cacheKey, JSON.stringify(result));
	return result;
};

// null = not probed yet. Installations that haven't migrated simply get no
// notification state instead of an error on every gallery page.
let auditlogTableAvailable: boolean | null = null;

/**
 * Bridge reader for delivery state, kept as the fallback for when
 * lib/audit/core.getNotificationStatusBulk can't be reached (the controller
 * prefers that helper and only lands here if the module isn't loadable). Same
 * shape: one entry per originid.
 *
 * Only notifiable rows count. An audit-only row (notified = 0) has no channel
 * and no status, and letting those in would drag every "worst status" down to
 * an empty string and paint "not notified" on files that never had anything to
 * notify.
 *
 * A record can have several notices (one per channel, plus retries), and the
 * interesting one is never the newest but the worst: a failure means the
 * operator believes they warned somebody and they didn't. So failed wins over
 * pending, and pending over sent. That is also the row a manual retry should
 * target, which is why the controller uses this to resolve the retry id even
 * when the audit layer supplied the status.
 *
 * If the auditlog table isn't there dbMultiSelect logs and returns an empty
 * array, which degrades to "no notification info" instead of breaking the
 * caller.
 *
 * @param origintable - Table the events point at (e.g. "mediafiles").
 * @param ids - Origin ids to look up.
 * @returns Map of originid to the notice that matters for it.
 */
const dbSelectNotificationStatusBulk = async (origintable: string, ids: number[]): Promise<Record<string, { id: number; status: string; attempts: number; lasterror: string }>> => {

	const result: Record<string, { id: number; status: string; attempts: number; lasterror: string }> = {};
	const safeIds = ids.filter(id => Number.isInteger(id) && id > 0);
	if (origintable === "" || safeIds.length === 0) return result;

	// Probe once per process instead of letting every page load fail against a
	// missing table and write an error line for it.
	if (auditlogTableAvailable === null) {
		const probe = await dbSimpleSelect("auditlog", "SHOW TABLES LIKE 'auditlog'");
		auditlogTableAvailable = probe !== "" && probe.length > 0;
		if (!auditlogTableAvailable) logger.info(`dbSelectNotificationStatusBulk - no auditlog table on this install, notification state stays empty`);
	}
	if (auditlogTableAvailable === false) return result;

	// auditlog.originid is a varchar: bind the ids as strings or MySQL casts the
	// column and idx_auditlog_origin_created stops being usable.
	const rows = await dbMultiSelect(["id", "originid", "status", "attempts", "lasterror"],
									"auditlog",
									`origintable = ? AND notified = 1 AND originid IN (${safeIds.map(() => "?").join(",")}) ORDER BY id DESC`,
									[origintable, ...safeIds.map(id => String(id))],
									false);

	const severity: { [key: string]: number } = { sent: 0, pending: 1, failed: 2 };
	for (const row of rows) {
		const key = String(row.originid);
		const current = result[key];
		const candidate = {
			id: Number(row.id),
			status: String(row.status || ""),
			attempts: Number(row.attempts) || 0,
			lasterror: String(row.lasterror || ""),
		};
		if (!current || (severity[candidate.status] || 0) > (severity[current.status] || 0)) result[key] = candidate;
	}

	return result;
};

export { dropPendingCount, dbCountPendingOverview, dbCountModuleData, dbCountTableRows, dbSelectModuleData, dbCountMonthModuleData, dbCountBucketModuleData, dbSelectMediaModerationData, dbCountMediaModeration, dbSelectMediaModerationFacets, dbSelectNotificationStatusBulk, mediaModerationWhere, findModerationTarget, parseMediaModerationFacets, mediaModerationFacetTag };