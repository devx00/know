import { Database, SQLiteError } from "bun:sqlite";
import { chmodSync, lstatSync, writeFileSync } from "node:fs";

/**
 * How long taking the lock waits before refusing. `know update --status` holds it for a moment to
 * look; an update holds it to its end, so waiting longer would only put off saying that one runs.
 */
const WAIT_MS = 1_000;

/**
 * Takes the update lock beside `target`, or refuses while an update holds it. The lock is an
 * exclusive SQLite transaction on an empty database file: SQLite's file locks are the only ones Bun
 * gives access to, and the system drops them when the process holding them ends, however it ends.
 * An update that was killed or cut off by a shutdown leaves nothing for a later one to judge or
 * clear, and no two updates hold the lock at once. The file stays: removing it while an update runs
 * would let another update lock a new one. Returns how to give the lock back; until then the caller
 * keeps it, since the lock lasts as long as its connection.
 */
export function takeLock(target: string): () => void {
	const lock = `${target}.update-lock`;
	// Readable by nobody else, since whoever can read the file can hold a lock on it.
	try { writeFileSync(lock, "", { flag: "wx", mode: 0o600 }); }
	catch (err) { if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err; }
	const stat = lstatSync(lock);
	if (!stat.isFile() || stat.uid !== process.getuid?.()) throw new Error(`${lock} is not an update lock. Remove it.`);
	if ((stat.mode & 0o077) !== 0) chmodSync(lock, 0o600);
	const db = new Database(lock, { readwrite: true });
	try {
		db.run(`PRAGMA busy_timeout = ${WAIT_MS}`);
		// The transaction writes nothing, and with the journal in memory no file appears beside the lock.
		db.run("PRAGMA journal_mode = MEMORY");
		db.run("BEGIN EXCLUSIVE");
	} catch (err) {
		db.close();
		if (err instanceof SQLiteError && err.code?.startsWith("SQLITE_BUSY")) throw new Error("Another update is running.");
		throw err;
	}
	return () => {
		try { db.run("ROLLBACK"); } finally { db.close(); }
	};
}

/** Whether an update holds the lock now. Looks without waiting, and holds nothing past the look. */
export function updating(target: string): boolean {
	let db: Database;
	// No file: no update has run here.
	try { db = new Database(`${target}.update-lock`, { readonly: true }); } catch { return false; }
	try {
		db.query("SELECT count(*) FROM sqlite_master").get();
		return false;
	} catch (err) {
		return err instanceof SQLiteError && err.code?.startsWith("SQLITE_BUSY") === true;
	} finally { db.close(); }
}
