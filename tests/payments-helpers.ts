import { createRequire } from "module";

// The payment statements run on a real SQL engine: SQLite in memory, which node
// has from 22.13 on. Older versions skip these tests.
let sqlite: any = null;
try { sqlite = createRequire(import.meta.url)("node:sqlite"); } catch { /* not in this node */ }

const hasSqlite = sqlite != null;

const bind = (value: any): any => value instanceof Date ? value.toISOString() : value === undefined ? null : value;

/**
 * A database with the tables payments touch and a mysql2-like execute().
 * transaction() undoes everything when the work throws, as dbTransaction does.
 */
const createPaymentsDb = () => {
	const db = new sqlite.DatabaseSync(":memory:");
	db.exec(`
		CREATE TABLE transactions (id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT, accountid TEXT, paymentrequest TEXT, paymenthash TEXT, satoshi INT NOT NULL, paid INT NOT NULL DEFAULT 0, preimage TEXT, createddate TEXT, expirydate TEXT, paiddate TEXT, comments TEXT);
		CREATE TABLE ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, accountid INT, transactionid INT, debit INT, credit INT, createddate TEXT, comments TEXT);
		CREATE TABLE registered (id INTEGER PRIMARY KEY AUTOINCREMENT, pubkey TEXT, hex TEXT, username TEXT, domain TEXT, active INT DEFAULT 0, pendingotc INT DEFAULT 0, comments TEXT DEFAULT '', transactionid INT, balance INT DEFAULT 0, date TEXT);
		CREATE TABLE mediafiles (id INTEGER PRIMARY KEY AUTOINCREMENT, pubkey TEXT, transactionid INT);
		CREATE TABLE invitations (id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT, inviteeid INT, inviteedate TEXT, active INT DEFAULT 1);
	`);

	const execute = async (sql: string, params: any[] = []): Promise<any> => {
		const text = sql.replace(/ FOR UPDATE/g, "");
		if (/^\s*SELECT/i.test(text)) return [db.prepare(text).all(...params.map(bind)).map((row: any) => ({ ...row }))];
		// MySQL compares a text column with a number, SQLite doesn't.
		const result = db.prepare(text).run(...params.map(bind));
		return [{ affectedRows: Number(result.changes), insertId: Number(result.lastInsertRowid) }];
	};

	// One at a time, like two requests waiting for the same row lock.
	let turn: Promise<unknown> = Promise.resolve();
	const transaction = <T>(work: (conn: { execute: typeof execute }) => Promise<T>): Promise<T | null> => {
		const run = turn.then(async () => {
			db.exec("BEGIN");
			try {
				const result = await work({ execute });
				db.exec("COMMIT");
				return result;
			} catch {
				db.exec("ROLLBACK");
				return null;
			}
		});
		turn = run;
		return run;
	};

	const all = (sql: string, ...params: any[]): any[] => db.prepare(sql).all(...params.map(bind));
	const run = (sql: string, ...params: any[]): any => db.prepare(sql).run(...params.map(bind));
	return { execute, transaction, all, run };
};

export { hasSqlite, createPaymentsDb };
