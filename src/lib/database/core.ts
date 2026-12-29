import { ConnectionOptions, createPool, Pool, PoolConnection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { logger } from "../logger.js";
import { getConfig } from "../config/core.js";
import { registerGauge } from "../diagnostics.js";

// Two pools: the relay (boot load, every REQ, bulk inserts) used to take all
// 20 connections and leave the web waiting minutes behind its queue. Now each
// side has its own, and neither can starve the other.
type PoolName = "core" | "relay";
const pools: Record<PoolName, Pool | undefined> = { core: undefined, relay: undefined };

// A full queue fails at once ("Queue limit reached.") instead of keeping the
// request waiting until the client or the watchdog gives up.
const poolLimits: Record<PoolName, { connectionLimit: number, queueLimit: number }> = {
	core:  { connectionLimit: 20, queueLimit: 200 },
	relay: { connectionLimit: 10, queueLimit: 1000 },
};

// Tables that belong to the relay go to its pool.
const relayTables = ["events", "eventtags", "eventmetadata", "jobstate"];
const poolFor = (table: string): PoolName => relayTables.includes(table) ? "relay" : "core";

// Pool usage for the memstats line: a full pool (free 0, queue > 0) stalls every request that queries.
const poolState = (name: PoolName): any => (pools[name] as any)?.pool;
for (const name of ["core", "relay"] as PoolName[]) {
	const prefix = name == "core" ? "db" : "db.relay";
	registerGauge(`${prefix}.all`, () => poolState(name)?._allConnections?.length ?? 0);
	registerGauge(`${prefix}.free`, () => poolState(name)?._freeConnections?.length ?? 0);
	registerGauge(`${prefix}.queue`, () => poolState(name)?._connectionQueue?.length ?? 0);
}

const connOptions : ConnectionOptions = {
	host: process.env.DATABASE_HOST || getConfig(null, ["database", "host"]),
	user: process.env.DATABASE_USER || getConfig(null, ["database", "user"]),
	password: process.env.DATABASE_PASSWORD || getConfig(null, ["database", "password"]),
	database: process.env.DATABASE_DATABASE || getConfig(null, ["database", "database"]),
	waitForConnections: true,
	// mysql2 caches prepared statements per connection (16000 by default) and
	// never closes them. Queries with a variable number of placeholders make a
	// new statement each time, so 20 connections ran MariaDB into its global
	// max_prepared_stmt_count (16382) and every query failed. Evicted entries
	// are closed, so this keeps both pools (30 connections) under 9000.
	maxPreparedStatements: 300,
	connectTimeout: 5000,
	enableKeepAlive: true,
	keepAliveInitialDelay: 60000,
};

// Last time each pool handed out a connection. Within a second of that the
// pool is returned as it is: checking before every query was a second pass
// through the pool's queue, twice the wait whenever it was full.
const POOL_CHECK_MS = 1000;
const poolCheckedAt: Record<PoolName, number> = { core: 0, relay: 0 };

// An update of the database takes it away for some seconds. Everybody waits for the same new
// pool, and only after a minute without one the server stops.
const RECONNECT_MS = 2 * 1000;
const RECONNECT_LIMIT_MS = 60 * 1000;
const opening: Record<PoolName, Promise<Pool> | undefined> = { core: undefined, relay: undefined };

const openPool = async (name: PoolName, source: string): Promise<Pool> => {
	const start = Date.now();
	for (let failed = 0; ; failed++) {
		// JSON always as text, whatever the driver version makes of it: the callers parse it.
		const pool = createPool({ ...connOptions, ...poolLimits[name], jsonStrings: true });
		try {
			const conn = await pool.getConnection();
			conn.release();
			pools[name] = pool;
			poolCheckedAt[name] = Date.now();
			logger.info(`Created a new ${name} connection pool from ${source}`);
			if (failed > 0) logger.warn(`openPool - The database is back for ${name}, ${Math.round((Date.now() - start) / 1000)} seconds later`);
			return pool;
		} catch (error) {
			pool.end().catch(() => undefined);
			if (failed == 0) logger.error(`Failed to connect to database, trying for ${RECONNECT_LIMIT_MS / 1000} seconds: ${error}`);
			if (Date.now() - start >= RECONNECT_LIMIT_MS) {
				logger.fatal(`Failed to connect to database for ${RECONNECT_LIMIT_MS / 1000} seconds. Exiting. ${error}`);
				process.exit(1);
			}
			await new Promise(resolve => setTimeout(resolve, RECONNECT_MS));
		}
	}
};

// source is only read to log a problem: a function keeps callers from building
// the text (JSON.stringify of the fields) on every query.
const connect = async (source: string | (() => string), name: PoolName = "core"): Promise<Pool> => {

	const current = pools[name];
	if (current && Date.now() - poolCheckedAt[name] < POOL_CHECK_MS) return current;

	const sourceText = (): string => typeof source == "function" ? source() : source;

	if (current) {
		try {
			const conn = await current.getConnection();
			conn.release();
			poolCheckedAt[name] = Date.now();
			return current
		} catch (error) {
			// A full queue is load, not a broken pool: recreating it would leave
			// the old connections open. The query itself fails in the caller.
			if (String(error).includes("Queue limit reached")) {
				logger.warn(`connect - ${name} pool queue full: ${sourceText()}`);
				return current;
			}
			logger.warn(`Pool ${name} is not functional, recreating...`);
			// Another query may have replaced it already.
			if (pools[name] == current) pools[name] = undefined;
			current.end().catch(() => undefined);
		}
	}

	opening[name] ??= openPool(name, sourceText()).finally(() => { opening[name] = undefined; });
	return opening[name] as Promise<Pool>;
};

/**
 * Updates a record in the database table.
 * 
 * @param tableName - The name of the table to update.
 * @param fields - An object containing the fields to update and their new values (e.g. { field1: value1, field2: value2 }).
 * @param whereFieldName - Array of names of the fields to use in the WHERE clause.
 * @param whereFieldValue - Array of values of the fields to use in the WHERE clause.
 * @returns A Promise that resolves to a boolean indicating whether the update was successful.
 * @async
 */
const dbUpdate = async (
	tableName: string,
	fields: Record<string, any>,
	whereFieldName: string[],
	whereFieldValue: any[]
  ): Promise<boolean> => {
  
	if (whereFieldName.length !== whereFieldValue.length) {
		logger.error(`dbUpdate - whereFieldName and whereFieldValue must have the same length`);
		return false;
	}
  
	const pool = await connect(() => "dbUpdate: " + JSON.stringify(fields) + " | Table: " + tableName, poolFor(tableName));
  
	try {

		const fieldKeys = Object.keys(fields);
		const setClause = fieldKeys.map(key => `${key} = ?`).join(', ');

		const whereClause = whereFieldName.map((field, index) => {
			if (whereFieldValue[index] === "IS NOT NULL" || whereFieldValue[index] === "IS NULL") {
				return `${field} ${whereFieldValue[index]}`;
			} else {
				return `${field} = ?`;
			}
		}).join(' AND ');

		// "IS NULL" and "IS NOT NULL" are written in the clause and have no placeholder.
		const params = fieldKeys.map(key => fields[key]).concat(whereFieldValue.filter(value => value !== "IS NOT NULL" && value !== "IS NULL"));

		const [result]: any[] = await pool.execute(
		`UPDATE ${tableName} SET ${setClause} WHERE ${whereClause}`,
		params
		);

		if (!result) {
			logger.error(`dbUpdate - Error updating ${tableName} table | ${whereFieldName.join(', ')} : ${whereFieldValue.join(', ')} | Fields: ${Object.keys(fields).join(", ")}`);
			return false;
		}

		if (result.affectedRows === 0) {
			logger.debug(`dbUpdate - No rows updated in ${tableName} table | ${whereFieldName.join(', ')} : ${whereFieldValue.join(', ')} | Fields: ${Object.keys(fields).join(", ")}`);
			return false;
		}

		logger.debug(`dbUpdate - Updated ${result.affectedRows} rows in ${tableName} table | ${whereFieldName.join(', ')} : ${whereFieldValue.join(', ')} | Fields: ${Object.keys(fields).join(", ")}`);
		return true;

	} catch (error) {
		logger.error(`Error updating ${tableName} table | ${whereFieldName.join(', ')} : ${whereFieldValue.join(', ')} | Fields: ${Object.keys(fields).join(", ")} with error: ${error}`);
		return false;
	}
};
  
/**
 * Inserts data into the specified table in the database.
 * 
 * @param tableName - The name of the table to insert data into.
 * @param fields - An array of field names in the table.
 * @param values - An array of values to insert into the table.
 * @returns A Promise that resolves to the ID of the inserted record, or 0 if an error occurred.
 */
const dbInsert = async (tableName: string, fields: string[], values: (string | number | boolean)[]): Promise<number> => {

	// Check if fields are not empty
	if (fields.length == 0){
		logger.error(`dbInsert - Error inserting data into ${tableName} table, fields are empty`);
		return 0;
	}

	const pool = await connect("dbInsert:" + tableName, poolFor(tableName));
	try{
		const [dbFileInsert] = await pool.execute(
			"INSERT INTO " + tableName + " (" + fields.join(", ") + ") VALUES (" + Array(fields.length).fill("?").join(", ") + ")",
			values
		);
		if (!dbFileInsert) {
			logger.error(`dbInsert - Error inserting data into ${tableName} table | Fields: ${fields.join(", ")}`);
			return 0;
		}

		logger.debug(`dbInsert - Inserted record into ${tableName}`,"with id:", JSON.parse(JSON.stringify(dbFileInsert)).insertId )
		return JSON.parse(JSON.stringify(dbFileInsert)).insertId;
	} catch (error) {
		logger.error(`dbInsert - Error inserting data into ${tableName} table: ${(error as Error)?.message}`);
		logger.debug(error, "Fields:", fields.join(", "));
		return 0;
	}
}

/**
 * Executes a SELECT SQL query on a database and returns the specified field from the first row of the result.
 * @param {string} queryStatement - The SQL query to be executed.
 * @param {string} returnField - The field to be returned from the first row of the result.
 * @param {string[]} whereFields - The fields to be used in the WHERE clause of the SQL query.
 * @param {boolean} [onlyFirstResult=true] - A boolean indicating whether to return only the first result from the query or all results.
 * @returns {Promise<string>} A promise that resolves to the value of the specified return field from the first row of the result, or an empty string if an error occurs or if the result is empty.
 */
const dbSelect = async (queryStatement: string, returnField :string, whereFields: string[], onlyFirstResult = true): Promise<string | string[]> => {

	const pool = await connect(() => "dbSimpleSelect: " + queryStatement + " | Fields: " + whereFields.join(", "));

    try {
        const [rows] = await pool.execute<RowDataPacket[]>(queryStatement, whereFields);
        if (onlyFirstResult){
            return rows[0]?.[returnField] as string || "";
        }
        const result = rows.map(row => row[returnField] as string);
		logger.debug(`dbSelect - Retrieved ${returnField} from database`);
        return result;
        
    } catch (error) {
		logger.error(`dbSelect - Error getting ${returnField} from database with error: ${error}`);
        return "";
    }
}

/**
/  * Executes a SELECT SQL query on a database and returns the specified fields from the result.
/  * @param {string[]} queryFields - The fields to be selected from the table.
/  * @param {string} fromStatement - The table (or tables) to select data from.
/  * @param {string} whereStatement - The WHERE and ORDER clause of the SQL query.
/  * @param {string[]} whereFields - The fields to be used in the WHERE clause of the SQL query.
/  * @param {boolean} [onlyFirstResult=true] - A boolean indicating whether to return only the first result from the query or all results.
/  * @param {string} [limitClause=""] - The LIMIT clause of the SQL query.
/  * @returns {Promise<any[]>} A promise that resolves to an array of objects containing the specified fields from the result, or an empty array if an error occurs or if the result is empty.
*/
const dbMultiSelect = async (queryFields: string[], fromStatement: string, whereStatement: string, whereFields: any[], onlyFirstResult = true, limitClause = ""): Promise<any[]> => {

    if (queryFields.length === 0){
		logger.error(`dbMultiSelect - Error getting data from database, queryFields are empty`);
        return [];
    }

	const pool = await connect(() => "dbMultiSelect: " + queryFields.join(',') + " | Fields: " + whereFields.join(", "));
    try {
        const [rows] = await pool.execute<RowDataPacket[]>(`SELECT ${queryFields.join(',')} FROM ${fromStatement} WHERE ${whereStatement} ${limitClause}`, whereFields);
        if (onlyFirstResult){
            if (rows.length > 0) {
                return [rows[0]];
            }
        } else {
			logger.debug(`dbMultiSelect - Retrieved ${queryFields.join(',')} from database`);
            return rows;
        }
        return [];

    } catch (error) {
		logger.error(`dbMultiSelect - Error getting ${queryFields.join(',')} from database with error: ${error}`);
        return [];
    }
}

/**
/* Executes a SELECT SQL query on a database and returns the result.
/* @param {string} table - The name of the table to select data from.
/* @param {string} query - The SQL query to be executed.
/* @param {string} extraCommand - Additional command to be sent to the database (e.g. "SET SESSION group_concat_max_len = 4194304;").
/* @returns {Promise<string>} A promise that resolves to the result of the query, or an empty string if an error occurs or if the result is empty.
 */
const dbSimpleSelect = async (table:string, query:string, extraCommand : string = "", params: (string | number)[] = []): Promise<string> =>{

	const pool = await connect("dbSimpleSelect " + table, poolFor(table));

	try{
		if (extraCommand != "") {
			await pool.execute(extraCommand);
		}
		const [dbResult] = await pool.execute(query, params);
		const rowstemp = JSON.parse(JSON.stringify(dbResult));
		if (rowstemp[0] == undefined || rowstemp[0] == "") {
			return "";
		}else{
			logger.debug(`dbSimpleSelect - Retrieved data from ${table}`);
			return rowstemp;
		}
	} catch (error) {
		logger.error(`dbSimpleSelect - Error getting data from ${table} with error: ${error}`);
		return "";
	} 
}

/**
 * Deletes records from a specified table in the database where the specified conditions are met.
 *
 * @param tableName - The name of the table from which records will be deleted.
 * @param whereFieldNames - An array of field names that will be used in the WHERE clause of the DELETE query.
 * @param whereFieldValues - An array of corresponding values for the field names in `whereFieldNames` that will be used in the WHERE clause of the DELETE query.
 * @returns A Promise that resolves to a boolean. The Promise will resolve to `true` if the deletion was successful, and `false` otherwise.
 */
const dbDelete = async (tableName: string, whereFieldNames: string[], whereFieldValues: (string | number)[]): Promise<boolean> => {

  if (!whereFieldNames.length || !whereFieldValues.length) {
    logger.error(`dbDelete - Error deleting data from ${tableName} table, whereFieldNames or whereFieldValues is empty`);
    return false;
  }

  const pool = await connect("dbDelete:" + tableName, poolFor(tableName));

  let deleteStatement: string;
  let params: (string | number)[];

  if (whereFieldNames.length === 1) {
    const field = whereFieldNames[0];
    if (whereFieldValues.length === 1) {
      deleteStatement = `DELETE FROM ${tableName} WHERE ${field} = ?`;
      params = whereFieldValues;
    } else {
      const placeholders = whereFieldValues.map(() => "?").join(", ");
      deleteStatement = `DELETE FROM ${tableName} WHERE ${field} IN (${placeholders})`;
      params = whereFieldValues;
    }
  } else {
    deleteStatement = `DELETE FROM ${tableName} WHERE ${whereFieldNames.map(name => `${name} = ?`).join(" AND ")}`;
    params = whereFieldValues;
  }

  try {
    const [result] = await pool.execute(deleteStatement, params);
    const ok = (result as ResultSetHeader).affectedRows > 0;
    if (!ok) {
      logger.debug(`dbDelete - 0 rows affected | ${deleteStatement} | params=${JSON.stringify(params)}`);
    }
    return ok;
  } catch (error) {
    logger.error(`dbDelete - Error deleting data from ${tableName} table with error: ${error}`);
    return false;
  }
};

/**
 * Inserts or updates a record in the specified table in the database.
 * @param {string} tableName - The name of the table to insert or update the record in.
 * @param {Record<string, string | number | boolean | null>} data - An object containing the data to be inserted or updated in the table.
 * @returns {Promise<number>} A promise that resolves to the ID of the inserted or updated record, or 0 if an error occurred.
 * @async
 */
const dbUpsert = async (tableName: string, data: Record<string, string | number | boolean | null>, uniqueKeys: string[]): Promise<number> => {

	const columns = Object.keys(data);
	if (columns.length === 0) {
		logger.error("Error in dbUpsert: no columns provided for table", tableName);
		return 0;
	}

	const placeholders = columns.map(() => "?").join(", ");

	const updateAssignmentsBase = columns
		.filter(col => !uniqueKeys.includes(col))
		.filter(col => col !== "id")
		.map(col => `${col} = VALUES(${col})`)
		.join(", ");

	const updateAssignments = `id = LAST_INSERT_ID(id)` + (updateAssignmentsBase ? `, ${updateAssignmentsBase}` : "");

    const sql = `
        INSERT INTO ${tableName} (${columns.join(", ")})
        VALUES (${placeholders})
        ON DUPLICATE KEY UPDATE ${updateAssignments}
    `;

	const values = columns.map(col => data[col]);
	const pool = await connect("dbUpsert:" + tableName, poolFor(tableName));

	try {
		const [result] = await pool.execute(sql, values);

		const resObj = JSON.parse(JSON.stringify(result));
		logger.debug(`dbUpsert - Upserted record into ${tableName} with id:`, resObj.insertId);

		return resObj.insertId || 0;

	} catch (error) {
		logger.error(`dbUpsert - Error upserting record into ${tableName} with error:`, error);
		return 0;
	} 
}

/**
 * Inserts multiple records into the specified table in the database.
 * @param {string} table - The name of the table to insert the records into.
 * @param {string[]} columns - An array of column names in the table.
 * @param {any[][]} valuesArray - An array of arrays containing the values to insert into the table.
 * @returns {Promise<number>} A promise that resolves to the number of records inserted, or 0 if an error occurred.
 */
const dbBulkInsert = async (table: string, columns: string[], valuesArray: any[][]): Promise<number> => {

	if (valuesArray.length === 0) return 0;

  const pool = await connect("bulkInsert:" + table, poolFor(table));
  const placeholdersPerRow = columns.length;
  const maxRowsPerChunk = Math.floor(1000 / Math.max(1, placeholdersPerRow));
  let totalInserted = 0;

  const pending: any[][][] = [];
  for (let i = 0; i < valuesArray.length; i += maxRowsPerChunk) pending.push(valuesArray.slice(i, i + maxRowsPerChunk));

  while (pending.length > 0) {
    const chunk = pending.shift() as any[][];

    const placeholders = chunk
      .map(() => "(" + Array(placeholdersPerRow).fill("?").join(", ") + ")")
      .join(", ");

    const sql = `INSERT IGNORE INTO ${table} (${columns.join(", ")}) VALUES ${placeholders}`;
    const values = chunk.flat();

    try {
      const [result]: any = await pool.execute(sql, values);
      totalInserted += result.affectedRows;
      logger.debug(`bulkInsert - Inserted ${result.affectedRows} records into ${table}`);
    } catch (error) {
      // One row the database refuses takes the others with it: they go again without it, half
      // of them at a time. With the database gone there is nothing to look for.
      const isRefused = error instanceof TypeError || String((error as { code?: unknown })?.code ?? "").startsWith("ER_");
      if (isRefused && chunk.length > 1) {
        const half = Math.ceil(chunk.length / 2);
        pending.unshift(chunk.slice(0, half), chunk.slice(half));
        continue;
      }
      logger.error(`dbBulkInsert - Error inserting ${chunk.length} records into ${table} with error: ${error}`);
    }
  }

  return totalInserted;
};

// pool.query escapes on the client. An object would be expanded into
// `key` = value pairs there, so it goes as the JSON text execute() would send.
const asQueryValue = (value: any): any => {
	if (value != null && typeof value == "object" && !(value instanceof Date) && !Buffer.isBuffer(value)) return JSON.stringify(value);
	return value;
}

/**
 * Sets the same fields on several rows with a single UPDATE.
 *
 * Runs through pool.query on purpose: an id list of variable length through
 * execute() prepares one statement per distinct length, and that is what ran
 * MariaDB out of max_prepared_stmt_count once.
 *
 * @param tableName - The name of the table to update. Must come from an allowlist.
 * @param fields - Fields to write and their values (e.g. { checked: 1 }). Names must come from an allowlist.
 * @param ids - Ids of the rows to update.
 * @returns The ids that were updated. Ids with no row behind are left out; empty on error.
 */
const dbUpdateByIds = async (tableName: string, fields: Record<string, any>, ids: number[]): Promise<number[]> => {

	const uniqueIds = [...new Set(ids)];
	const fieldKeys = Object.keys(fields);
	if (uniqueIds.length == 0 || fieldKeys.length == 0) return [];

	const pool = await connect(() => "dbUpdateByIds: " + JSON.stringify(fields) + " | Table: " + tableName, poolFor(tableName));

	try {
		const setClause = fieldKeys.map(key => `${key} = ?`).join(", ");
		const [result]: any[] = await pool.query(
			`UPDATE ${tableName} SET ${setClause} WHERE id IN (?)`,
			[...fieldKeys.map(key => asQueryValue(fields[key])), uniqueIds]
		);

		if (!result) {
			logger.error(`dbUpdateByIds - Error updating ${uniqueIds.length} rows of ${tableName} table | Fields: ${Object.keys(fields).join(", ")}`);
			return [];
		}

		logger.debug(`dbUpdateByIds - Updated ${result.affectedRows} of ${uniqueIds.length} rows in ${tableName} table | Fields: ${Object.keys(fields).join(", ")}`);
		if (result.affectedRows >= uniqueIds.length) return uniqueIds;

		// Some ids matched nothing. Which ones is not in the result, ask.
		const [rows]: any[] = await pool.query(`SELECT id FROM ${tableName} WHERE id IN (?)`, [uniqueIds]);
		return (rows as RowDataPacket[]).map(row => Number(row.id));

	} catch (error) {
		logger.error(`dbUpdateByIds - Error updating ${uniqueIds.length} rows of ${tableName} table | Fields: ${Object.keys(fields).join(", ")} with error: ${error}`);
		return [];
	}
};

/**
 * Inserts several rows with a single INSERT. Unlike dbBulkInsert there is no
 * IGNORE: a row that doesn't fit fails the statement instead of being dropped
 * or truncated without a word.
 *
 * @param tableName - The name of the table to insert into.
 * @param fields - Column names, the same for every row.
 * @param rows - One array of values per row, in the order of `fields`.
 * @returns The number of rows inserted, 0 on error (nothing is inserted then).
 */
const dbInsertRows = async (tableName: string, fields: string[], rows: (string | number | boolean | null)[][]): Promise<number> => {

	if (fields.length == 0 || rows.length == 0) return 0;

	const pool = await connect("dbInsertRows:" + tableName, poolFor(tableName));

	try {
		const [result]: any[] = await pool.query(`INSERT INTO ${tableName} (${fields.join(", ")}) VALUES ?`, [rows]);
		logger.debug(`dbInsertRows - Inserted ${result.affectedRows} records into ${tableName}`);
		return Number(result.affectedRows) || 0;
	} catch (error) {
		logger.error(`dbInsertRows - Error inserting ${rows.length} records into ${tableName} with error: ${error}`);
		return 0;
	}
};

/**
 * Runs several statements as one: all of them are stored or none is. Core pool only.
 *
 * READ COMMITTED: after waiting for a row lock, the reads see what the previous
 * holder of the lock wrote.
 *
 * @param source - What it is for, for the log.
 * @param work - Runs the statements on the connection it gets. Throwing undoes everything.
 * @returns What `work` returned, or null if anything failed.
 */
const dbTransaction = async <T>(source: string, work: (conn: PoolConnection) => Promise<T>): Promise<T | null> => {

	let conn: PoolConnection | undefined;
	try {
		const pool = await connect("dbTransaction: " + source);
		conn = await pool.getConnection();
		await conn.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
		await conn.beginTransaction();
		const result = await work(conn);
		await conn.commit();
		conn.release();
		return result;
	} catch (error) {
		logger.error(`dbTransaction - ${source} undone: ${error}`);
		try {
			await conn?.rollback();
			conn?.release();
		} catch {
			// Never back to the pool with a transaction open.
			conn?.destroy();
		}
		return null;
	}
};

export {
	connect, 
	dbTransaction,
	dbSelect,
	dbUpdate,
	dbDelete,
	dbMultiSelect,
	dbSimpleSelect,
	dbInsert,
	dbUpsert,
	dbBulkInsert,
	dbUpdateByIds,
	dbInsertRows
};