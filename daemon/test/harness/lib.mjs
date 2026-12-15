/**
 * What the daemon suites under `daemon/test/suites` are written against: a knowd client over
 * `/ws`, check counting, and the instances of a run.
 *
 * A run boots its own daemons from this working tree, one per instance, each on a database of its
 * own that it creates and drops again, and attaches an endpoint to each (the stand-in in
 * `relay.mjs`, or a real `know-link` with `LINK=real`). Nothing of a particular machine is in
 * here: the Postgres to use comes from `DATABASE_URL`, and the databases and ports are this run's
 * own — several agents share one Postgres, so a run names its databases after itself and binds a
 * block of ports before its daemons take them, rather than only asking whether they are free.
 * `KNOW_TEST_DB_PREFIX`, `KNOW_TEST_PORT` and `KNOW_TEST_RUN` pin them where that is wanted; the
 * runner passes the first of them on to each suite. What a run killed outright leaves behind is
 * swept by the next run a day later (`sweepStale`). The same suites run locally and in CI.
 *
 * knowd runs without Ollama: these suites check linking, messages, tasks and the directory, none
 * of which needs an embedding, so no `EMBED_URL` is set and semantic search is simply not used.
 */
import { spawn } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SQL } from "bun";
import { FakeLink, Network } from "./relay.mjs";
import { RealLink } from "./real.mjs";

export const REAL = process.env.LINK === "real";
/** The repository this runs from: three directories up from `daemon/test/harness`. */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
/**
 * What tells this run's databases, ports and endpoint home from another run's. The pool shares one
 * Postgres, and a fixed name meant that one run dropped the database another was creating: the
 * suites failed on `duplicate key value violates unique constraint "pg_database_datname_index"`
 * and a reviewer could trust neither a green set nor a red one. The tag is the time the run began
 * in base 36 followed by four random characters; the time is what the sweep in `sweepStale` reads
 * to tell a database of a run that is long over from one of a run going on now. `KNOW_TEST_RUN`
 * pins it where a run has to be found again (CI logs, a debugger); a pinned tag may be anything,
 * including something shaped like a generated one, so the databases of a pinned run are marked
 * (`know_t_pin_…`) and the sweep's pattern cannot reach them whatever the tag says. It is folded
 * as the prefix is folded, and for the same reason: `KNOW_TEST_RUN=CI7` created `know_t_pin_ci7_…`,
 * since Postgres folds the unquoted identifier a database is created under, while the end of the
 * run dropped `know_t_pin_CI7_%` and left the databases of a killed suite standing, where the
 * sweep never comes for a pinned run.
 */
const PINNED_RUN = process.env.KNOW_TEST_RUN?.toLowerCase();
export const RUN = PINNED_RUN ?? `${Date.now().toString(36)}${randomBytes(2).toString("hex")}`;

/** A run of four instances plus their endpoints: a block that is free from end to end. */
const PORTS_PER_RUN = 8;

/** The ports this run has bound and not yet handed to a daemon. */
const held = new Map();

/** Binds `port` on this machine and keeps it bound, or gives null when something else holds it. */
function hold(port) {
	return new Promise(resolve => {
		const server = createServer();
		server.once("error", () => resolve(null));
		server.once("listening", () => resolve(server));
		server.listen(port, "127.0.0.1");
	});
}

/**
 * The first instance's port; the next instances take the ones after it. The whole block is bound
 * here and held until each daemon is started: asking whether a port was free and then letting go
 * of it told two runs starting at the same moment that the same block was theirs, and the second
 * run's checks then spoke to the first run's daemon.
 */
async function reserveBlock() {
	const given = process.env.KNOW_TEST_PORT;
	// From a different place per process, so two runs starting together do not probe the same block.
	const first = given === undefined ? 7600 + (process.pid % 200) * PORTS_PER_RUN : Number(given);
	const past = given === undefined ? first + 200 * PORTS_PER_RUN : first + 1;
	for (let base = first; base < past; base += PORTS_PER_RUN) {
		const block = [...Array(PORTS_PER_RUN).keys()].map(i => (base + i > 65_000 ? 7600 + i : base + i));
		const servers = await Promise.all(block.map(hold));
		if (servers.every(server => server !== null)) {
			for (const [i, server] of servers.entries()) held.set(block[i], server);
			return block[0];
		}
		await Promise.all(servers.map(server => (server === null ? null : new Promise(done => server.close(done)))));
		// A pinned block is the one that was asked for, so say which port is in the way. Starting a
		// daemon on it instead would leave the run waiting on an answer from whatever holds it.
		if (given !== undefined) throw new Error(`KNOW_TEST_PORT=${given}: :${block[servers.indexOf(null)]} is in use`);
	}
	throw new Error("no free block of ports for a test run");
}

/** Taken when the first instances are started, so that importing this module binds nothing: the
 *  runner imports it for the names and the sweep. */
let PORT = null;

/** Hands the port that was held for it to the daemon about to be started on it. */
async function releasePort(port) {
	const server = held.get(port);
	if (server === undefined) return;
	held.delete(port);
	await new Promise(done => server.close(done));
}

/** Where a real `know-link` keeps its home and where its log goes; one directory per run. */
const LINK_HOME = process.env.KNOW_TEST_LINK_HOME ?? join(tmpdir(), `know-test-link-${RUN}`);
const LINK_BIN = process.env.KNOW_TEST_LINK_BIN ?? join(ROOT, "link/target/release/know-link");
/** The Postgres the run makes its databases in. The suites never touch a database that was there. */
const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://know:know@127.0.0.1:5432/postgres";
/** The database `DATABASE_URL` names: this harness makes none that it could be read as part of. */
const LIVE_DB = decodeURIComponent(new URL(DATABASE_URL).pathname.slice(1)) || "postgres";
/** What every run of this harness names its databases under, this one and every other session's. */
const HARNESS_BASE = "know_t";

/**
 * Prefix of the databases a run creates, so that two runs on one Postgres do not share one. The
 * runner pins it per suite from this very value, so that `KNOW_TEST_DB_PREFIX` names the databases
 * of a whole run as well as of a suite run on its own.
 *
 * A pinned prefix is checked, because the end of a run drops everything matching `<prefix>_%`:
 * `know` would take every `know_*` database on a shared Postgres with it, `know_t` every other
 * session's harness databases, and so would any prefix the live database's own name begins with.
 * A mixed-case one is folded, since Postgres folds the unquoted identifier a database is created
 * under and the run would then look for names it never made.
 */
function testPrefix(given) {
	if (given === undefined) return `${HARNESS_BASE}_${PINNED_RUN === undefined ? RUN : `pin_${RUN}`}`;
	const prefix = given.toLowerCase();
	if (!/^[a-z_][a-z0-9_]*$/.test(prefix)) {
		throw new Error(`KNOW_TEST_DB_PREFIX has to read as a database name (letters, digits and underscores, not opening with a digit): ${given}`);
	}
	// Every run names its databases under `know_t_`, so a prefix that `know_t_` itself begins with
	// — `know`, `know_t` — ends the run by dropping what other sessions are running on.
	if (`${HARNESS_BASE}_`.startsWith(`${prefix}_`)) {
		throw new Error(
			`KNOW_TEST_DB_PREFIX ${prefix} is refused: a run ends by dropping every database matching ${prefix}_%, which would take every other run's databases (${HARNESS_BASE}_…) on this Postgres with it. Pin something below that base, such as ${HARNESS_BASE}_${prefix.replace(/_/g, "")}`,
		);
	}
	// `know_t_pin` is the roof every pinned run's databases sit under, and a run ending drops
	// `<prefix>_%`: pinning it would take every other session's pinned run with it, which is the
	// same defect as `know_t` one level down.
	const PINNED_BASE = `${HARNESS_BASE}_pin`;
	if (`${PINNED_BASE}_`.startsWith(`${prefix}_`)) {
		throw new Error(
			`KNOW_TEST_DB_PREFIX ${prefix} is refused: a run ends by dropping every database matching ${prefix}_%, which would take every pinned run's databases (${PINNED_BASE}_…) on this Postgres with it. Pin something below it, such as ${PINNED_BASE}_${prefix.replace(/_/g, "")}`,
		);
	}
	if (LIVE_DB.startsWith(prefix)) {
		throw new Error(
			`KNOW_TEST_DB_PREFIX ${prefix} is refused: a run ends by dropping every database matching ${prefix}_%, which would take live databases of this Postgres (${LIVE_DB}) with it. Pin something of this harness's own, such as ${HARNESS_BASE}_${prefix}`,
		);
	}
	return prefix;
}

export const DB_PREFIX = testPrefix(process.env.KNOW_TEST_DB_PREFIX);

let passed = 0;
const failures = [];
/** When the run began, so that every line it prints can be placed against a daemon's log. */
const runStart = Date.now();
const seconds = ms => `${(ms / 1000).toFixed(1)}s`;
const sinceStart = () => seconds(Date.now() - runStart);
/** Each section and when it began: what a slow host is judged by against an earlier run. */
const sections = [];
/**
 * How many lines of each daemon's log a FAIL or a crash prints. Enough for the requests and passes
 * around the moment, few enough that a run with many FAILs stays readable.
 */
const LOG_TAIL = 60;
export function check(name, ok, detail) {
	if (ok) passed++;
	else {
		failures.push(name);
		console.log(`FAIL [t=${sinceStart()}] ${name}${detail === undefined ? "" : `: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`}`);
		dumpLogs(`after FAIL ${name}`);
	}
}
/**
 * The longest a section may take, or `null` for no ceiling, which is the default. A suite that has
 * been sized against one sets it through {@link bounds}. Going over is a FAIL, fired by a timer so
 * that it is told while the section is still waiting. The section is not cut short: the next one
 * begins only once its code, `finally` included, has run, and everything it can wait on is bounded
 * (`REQUEST_MS`, lock timeouts, `until`).
 */
export let SECTION_MS = null;
/** Closes the open section, if any: stops its ceiling timer and fails it if it went over. */
function closeSection(now) {
	const previous = sections.at(-1);
	if (previous === undefined || previous.ms !== undefined) return previous;
	clearTimeout(previous.timer);
	previous.ms = now - previous.start;
	// The timer can be late when the event loop was held; the timestamps still say it went over.
	if (SECTION_MS !== null && previous.ms > SECTION_MS && !previous.overran) previous.report = overran(previous, now);
	return previous;
}
/** A FAIL for a section past its ceiling, with every instance's lock waits at that moment. */
async function overran(one, now = Date.now()) {
	one.overran = true;
	const waits = {};
	for (const [port, database] of databaseOf) waits[`:${port}`] = await lockWaits(database);
	check(`section "${one.name}" ends within ${seconds(SECTION_MS)}`, false, { began: seconds(one.start - runStart), took: seconds((one.ms ?? now - one.start)), lockWaits: waits });
}
export function section(name) {
	const now = Date.now();
	const previous = closeSection(now);
	const one = { name, start: now, ms: undefined, overran: false, timer: undefined };
	// Only ever a FAIL: nothing waits on this timer, so it cannot make anything pass.
	if (SECTION_MS !== null) {
		one.timer = setTimeout(() => {
			if (one.ms === undefined) one.report = overran(one);
		}, SECTION_MS);
		one.timer.unref?.();
	}
	sections.push(one);
	console.log(`── ${name} [t=${seconds(now - runStart)}${previous ? `; the previous section took ${seconds(previous.ms)}` : ""}]`);
}
/** How long each section took; the last one is still open, so it is measured to now. */
function sectionTable() {
	if (sections.length === 0) return;
	const now = Date.now();
	console.log(`\nwall time per section (run ${sinceStart()}):`);
	for (const one of sections) console.log(`  ${seconds(one.ms ?? now - one.start).padStart(8)}  ${one.name}`);
}
/** The end of each running daemon's log, labelled with the instance it belongs to. */
function dumpLogs(why) {
	for (const daemon of started) {
		const lines = daemon.log.join("").split("\n");
		if (lines.at(-1) === "") lines.pop();
		const tail = lines.slice(-LOG_TAIL);
		console.log(`┄┄ knowd ${daemon.letter} on :${daemon.port}, the last ${tail.length} of ${lines.length} lines of its log, ${why}`);
		for (const line of tail) console.log(`   ${daemon.letter}| ${line}`);
		console.log(`┄┄ end of knowd ${daemon.letter}`);
	}
}
export async function done() {
	closeSection(Date.now());
	// A section's FAIL for going over is written once its lock waits are in, before the count.
	await Promise.all(sections.map(one => one.report));
	sectionTable();
	console.log(`\n${passed} passed, ${failures.length} failed${failures.length ? `:\n  ${failures.join("\n  ")}` : ""}`);
	process.exit(failures.length ? 1 : 0);
}
export const sleep = ms => new Promise(r => setTimeout(r, ms));
/**
 * Asks `fn` until it answers, for about `ms`. The deadline is only looked at between calls, so a
 * call that does not return holds it open; that is bounded because every request is
 * (`REQUEST_MS`), and a request that runs out has already been counted a FAIL, whatever `fn`
 * makes of its error. So `until` ends within `ms + REQUEST_MS` and a stuck request cannot pass.
 */
export async function until(fn, ms = 8000, step = 100) {
	const end = Date.now() + ms;
	for (;;) {
		const v = await fn();
		if (v) return v;
		if (Date.now() > end) return v;
		await sleep(step);
	}
}
/**
 * The error of a request that has to fail; null when it did not. A request that was never answered
 * was not refused: that error goes on to the caller rather than passing as a refusal.
 */
export async function refused(promise) {
	try { await promise; return null; } catch (err) {
		if (err.lost) throw err;
		return err;
	}
}

/**
 * How long a request may go unanswered before it is lost. It may only ever turn a hang into a
 * failure. Five minutes by default, so that no suite that was never sized against a tighter bound
 * fails on a busy host; a suite that has been sets its own through {@link bounds}.
 */
export let REQUEST_MS = 300_000;
/**
 * Tighter bounds for one suite, set before its instances start: what a request may take
 * (`requestMs`), and the ceiling of a section (`sectionMs`).
 */
export function bounds({ requestMs, sectionMs }) {
	if (requestMs !== undefined) REQUEST_MS = requestMs;
	if (sectionMs !== undefined) SECTION_MS = sectionMs;
}
/** The database of the knowd on each port, for saying what it was waiting on when a request is lost. */
const databaseOf = new Map();

/** A request that was never answered: never a refusal, whatever a caller's `catch` makes of it. */
function lostRequest(message) {
	return Object.assign(new Error(message), { code: "lost", lost: true });
}

/**
 * Every lock wait in `database` with what blocks it, as `pg_locks` and `pg_stat_activity` have them.
 * Bounded itself, so a Postgres that stalls makes it say so rather than hang the report.
 */
export async function lockWaits(database) {
	const sql = new SQL(database);
	try {
		const query = sql.begin(async tx => {
			await tx.unsafe("set local statement_timeout = '5s'");
			return tx`
				select l.pid, l.locktype, l.mode, l.classid, l.objid, l.objsubid, l.relation::regclass::text as relation,
					a.state, a.wait_event_type, a.wait_event, now() - a.query_start as waited, left(a.query, 200) as query,
					pg_blocking_pids(l.pid) as blocked_by,
					(select json_agg(json_build_object('pid', b.pid, 'state', b.state, 'xact_for', now() - b.xact_start, 'query', left(b.query, 200)))
						from pg_stat_activity b where b.pid = any(pg_blocking_pids(l.pid))) as blockers
				from pg_locks l join pg_stat_activity a on a.pid = l.pid
				where not l.granted and a.datname = current_database()`;
		});
		// Given up on, it may still fail later; that must not count as an uncaught error of the run.
		query.catch(() => {});
		return await Promise.race([query, sleep(8_000).then(() => "the lock query itself had no answer in 8 s")]);
	} catch (err) {
		return `the lock query failed: ${err.message}`;
	} finally {
		sql.close().catch(() => {});
	}
}

export class Client {
	constructor(port) { this.port = port; this.next = 1; this.waiting = new Map(); this.pushes = []; this.raw = []; }
	async hello(identity, extra = {}) {
		const ws = new WebSocket(`ws://127.0.0.1:${this.port}/ws`);
		this.ws = ws;
		await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error(`cannot connect to :${this.port}`)); });
		ws.onmessage = ev => {
			this.raw.push(String(ev.data));
			const frame = JSON.parse(ev.data);
			if ("push" in frame) { this.pushes.push(frame); return; }
			const w = this.waiting.get(frame.id);
			// One that ran out was answered after all: it has been reported, and nobody waits.
			if (w === undefined) return;
			this.waiting.delete(frame.id);
			if (frame.ok) w.resolve(frame.result);
			else w.reject(Object.assign(new Error(frame.error), { code: frame.code, op: w.op }));
		};
		// Only what was sent on this socket: after a restart the client has a new one, and the old
		// one's close must not take the new one's requests with it.
		ws.onclose = () => {
			const lost = [...this.waiting].filter(([, w]) => w.ws === ws);
			if (lost.length === 0) return;
			const ops = lost.map(([, w]) => w.op).join(", ");
			for (const [id, w] of lost) {
				this.waiting.delete(id);
				w.reject(lostRequest(`the connection to :${this.port} closed with ${ops} unanswered`));
			}
		};
		const hello = await this.req({ op: "hello", session: `s-${Math.random().toString(36).slice(2)}`, identity, ...extra });
		this.me = hello.principal;
		this.helloResult = hello;
		return this;
	}
	/**
	 * Sends `req` and answers with its result. Unanswered after `ms`, it is lost: that is a FAIL
	 * here and now, with the lock waits of that knowd's database, so that no caller's `catch` can
	 * read it as a refusal or as "not there" and pass.
	 */
	req(req, ms = REQUEST_MS) {
		const id = this.next++;
		const ws = this.ws;
		return new Promise((resolve, reject) => {
			if (ws.readyState !== WebSocket.OPEN) {
				const err = lostRequest(`${req.op} was sent on a connection to :${this.port} that is not open`);
				check(`request ${req.op} to :${this.port} could be sent`, false, err.message);
				reject(err);
				return;
			}
			const timer = setTimeout(async () => {
				this.waiting.delete(id);
				const database = databaseOf.get(this.port);
				const locks = database === undefined ? "no database is known for this port" : await lockWaits(database);
				const err = lostRequest(`${req.op} to :${this.port} had no answer in ${seconds(ms)}`);
				check(`request ${req.op} to :${this.port} is answered within ${seconds(ms)}`, false, { op: req.op, lockWaits: locks });
				reject(err);
			}, ms);
			const settle = then => value => {
				clearTimeout(timer);
				then(value);
			};
			this.waiting.set(id, { op: req.op, ws, resolve: settle(resolve), reject: settle(reject) });
			ws.send(JSON.stringify({ id, req }));
		});
	}
	/** Waits for a push that `match` accepts among those not yet taken; takes it. */
	async push(match, ms = 8000) {
		const found = await until(() => {
			const i = this.pushes.findIndex(match);
			return i < 0 ? null : this.pushes.splice(i, 1)[0];
		}, ms, 50);
		return found ?? null;
	}
	close() { this.ws.close(); }
}
export const connect = (port, identity, extra) => new Client(port).hello(identity, extra);

/** The database of this run's instance `letter`; `KNOW_TEST_DB_PREFIX` keeps two runs apart. */
function databaseName(letter) {
	return `${DB_PREFIX}_${letter}`;
}

/** The databases this run made, so that they go even when it is killed. */
const made = new Set();

/** Drops that database if a run left it behind, and makes it anew. */
async function freshDatabase(letter) {
	const name = databaseName(letter);
	const admin = new SQL(DATABASE_URL);
	try {
		await admin.unsafe(`drop database if exists ${name} with (force)`);
		await admin.unsafe(`create database ${name}`);
		made.add(name);
	} finally {
		await admin.close();
	}
	return databaseUrl(name);
}

/**
 * A database of this run's for a suite that drives the daemon's modules in its own process instead
 * of booting a knowd: named and made as an instance's is, and dropped with them by `dropMade`, or
 * when the suite throws or is told to stop.
 */
export async function scratchDatabase(name) {
	cleanUpOnExit();
	return freshDatabase(name);
}

/** Drops what this run made and nothing else; safe to call twice. */
export async function dropMade() {
	if (made.size === 0) return;
	const names = [...made];
	made.clear();
	const admin = new SQL(DATABASE_URL);
	try {
		for (const name of names) await admin.unsafe(`drop database if exists ${name} with (force)`);
	} finally {
		await admin.close();
	}
}

/** `like` reads `_` and `%` as wildcards, so a run tagged `ci` would also match `know_t_ci2_…`. */
function likeLiteral(text) {
	return text.replace(/([\\%_])/g, "\\$1");
}

/**
 * Drops every database whose name begins with `prefix` and an underscore: what a run, or one suite
 * of it, made. The runner calls this when a suite was killed before it could drop its own, which
 * is the one case where nothing else ever would.
 */
export async function dropPrefix(prefix) {
	const admin = new SQL(DATABASE_URL);
	const dropped = [];
	try {
		// Twice, a moment apart: a create the suite had already sent can land after the first pass
		// reads the catalogue, and a database left on a shared Postgres is what this is all for.
		for (let pass = 0; pass < 2; pass++) {
			if (pass > 0) await sleep(500);
			const pattern = `${likeLiteral(prefix)}\\_%`;
			// The backslash is the escape character the pattern above uses; `'\\'` is one backslash.
			const rows = await admin`select datname from pg_database where datname like ${pattern} escape '\\'`;
			for (const { datname } of rows) {
				await admin.unsafe(`drop database if exists ${datname} with (force)`);
				dropped.push(datname);
			}
		}
	} finally {
		await admin.close();
	}
	return dropped;
}

/** How long a database of another run is left alone: a run of the suites is minutes, never a day. */
const STALE_MS = 24 * 60 * 60 * 1000;
/**
 * What a database of this harness looks like and nothing else: the `know_t_` prefix, the time the
 * run began in base 36, four random characters, then the suite and the instance letter. The live
 * `know` and a database of anybody's instance fail to match, and so does a pinned run, whose
 * databases carry the `pin_` mark where the time would be.
 */
const HARNESS_DB = /^know_t_([0-9a-z]{8})[0-9a-z]{4}(?:_[0-9a-z]+)+$/;

/** When the run that made `name` began, or null when `name` is not a harness database of a dated run. */
function startedAt(name) {
	const match = HARNESS_DB.exec(name);
	if (match === null) return null;
	const began = Number.parseInt(match[1], 36);
	// Only a plausible time counts, so that a name of the right shape but another meaning is left.
	return began > Date.parse("2025-01-01T00:00:00Z") && began < Date.now() + STALE_MS ? began : null;
}

/**
 * Drops harness databases of runs that began over a day ago: a suite killed outright leaves its
 * databases, and with a name of its own no later run would otherwise come near them. A run of the
 * suites takes minutes, so a day's grace cannot reach one that is going on now, and the pattern
 * can match nothing but this harness's own names.
 */
export async function sweepStale() {
	const admin = new SQL(DATABASE_URL);
	const dropped = [];
	try {
		const rows = await admin`select datname from pg_database where datname like ${"know\\_t\\_%"} escape '\\'`;
		for (const { datname } of rows) {
			const began = startedAt(datname);
			if (began === null || Date.now() - began < STALE_MS) continue;
			await admin.unsafe(`drop database if exists ${datname} with (force)`);
			dropped.push(datname);
		}
	} finally {
		await admin.close();
	}
	return dropped;
}

function databaseUrl(name) {
	const url = new URL(DATABASE_URL);
	url.pathname = `/${name}`;
	return url.toString();
}

/** Every daemon this process started, so that one that throws leaves nothing listening. */
const started = new Set();
let hookInstalled = false;
function cleanUpOnExit() {
	if (hookInstalled) return;
	hookInstalled = true;
	const killAll = () => {
		for (const daemon of started) stopDaemon(daemon);
		started.clear();
	};
	process.on("exit", killAll);
	// A killed run must leave no databases behind: the daemons go first, then what they were on.
	for (const signal of ["SIGINT", "SIGTERM"]) {
		process.on(signal, () => {
			killAll();
			dropMade().finally(() => process.exit(1));
		});
	}
	// A suite that throws between its first instance and `stopAll` would otherwise hold its ports,
	// and leave its databases: with a name of this run's own, no later run would ever clear them.
	const fail = err => {
		console.error(`uncaught at t=${sinceStart()}:`, err);
		dumpLogs("after an uncaught error");
		sectionTable();
		killAll();
		dropMade().catch(() => {}).finally(() => process.exit(1));
	};
	process.on("uncaughtException", fail);
	process.on("unhandledRejection", fail);
}

/** Waits until the knowd just started on `port` answers `/healthz`, or says what its log held. */
async function healthy(port, daemon, log) {
	const deadline = Date.now() + 60_000;
	const giveUp = () => {
		// Giving up is not leaving it running: it would hold the port for the next run.
		stopDaemon(daemon);
		throw new Error(`knowd on :${port} did not come up:\n${log.join("")}`);
	};
	const exited = () => {
		if (daemon.proc.exitCode === null) return;
		throw new Error(`knowd on :${port} exited with ${daemon.proc.exitCode}:\n${log.join("")}`);
	};
	// knowd prints this once it has the port. Waiting for it, rather than for any answer on the
	// port, is what tells this run's daemon from another run's: a daemon of another run would answer
	// `/healthz` just as readily, and this one, having lost the port, exits instead.
	while (!log.join("").includes(`listening on :${port}`)) {
		exited();
		if (Date.now() > deadline) giveUp();
		await sleep(100);
	}
	while (true) {
		try {
			// With a timeout of its own: a listener that takes the connection and says nothing would
			// otherwise hold this fetch open and the run would hang rather than fail.
			const response = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(2000) });
			if (response.ok) return;
		} catch { /* not answering yet */ }
		exited();
		if (Date.now() > deadline) giveUp();
		await sleep(250);
	}
}

/**
 * Starts one knowd of `source` (a working tree) on `port`, against `database`, with `env` on top.
 * The environment is built rather than inherited: a `KNOW_LINK_SECRET_FILE` or a
 * `KNOW_MIN_PEER_PROTOCOL` exported in the shell would otherwise outrank what a suite sets and
 * quietly test something else.
 */
async function startDaemon({ letter, port, source, database, env }) {
	const log = [];
	const proc = spawn(process.execPath, [join(source, "daemon/src/main.ts")], {
		cwd: source,
		env: {
			PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
			HOME: process.env.HOME ?? tmpdir(),
			DATABASE_URL: database,
			PORT: String(port),
			KNOW_DB_POOL: "3",
			KNOW_LINK_SECRET: `secret-${letter}`,
			...env,
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	const daemon = { proc, log, letter, port };
	started.add(daemon);
	databaseOf.set(port, database);
	for (const stream of [proc.stdout, proc.stderr]) stream.on("data", chunk => log.push(String(chunk)));
	await healthy(port, daemon, log);
	return daemon;
}

function stopDaemon(daemon) {
	if (daemon === null) return;
	started.delete(daemon);
	if (daemon.proc.exitCode === null) daemon.proc.kill("SIGKILL");
}

/**
 * The instances of a run: one knowd each, from this working tree unless `sources` names another
 * for that instance (the compatibility check runs one from an older commit), each with its
 * endpoint. `names` is what each instance calls itself; the ports run from `KNOW_TEST_PORT`.
 */
export async function instances(names, { sources = {} } = {}) {
	cleanUpOnExit();
	PORT ??= await reserveBlock();
	const net = new Network();
	const out = [];
	if (REAL) rmSync(LINK_HOME, { recursive: true, force: true });
	for (const [i, name] of names.entries()) {
		const letter = "abcd"[i];
		const port = PORT + i;
		const database = await freshDatabase(letter);
		// The port has been this run's since the block was taken; the daemon can have it now.
		await releasePort(port);
		const daemon = await startDaemon({ letter, port, source: sources[name] ?? ROOT, database, env: {} });
		const instance = { name, letter, port, database, daemon, source: sources[name] ?? ROOT };
		if (REAL) {
			mkdirSync(join(LINK_HOME, letter), { recursive: true });
			const link = new RealLink({
				bin: LINK_BIN,
				home: join(LINK_HOME, letter),
				knowd: `ws://127.0.0.1:${port}/link`,
				bind: `127.0.0.1:${40000 + port}`,
				name,
				log: join(LINK_HOME, `${letter}.log`),
			});
			await link.start();
			Object.assign(instance, { id: link.id, link, hint: `127.0.0.1:${40000 + port}` });
		} else {
			const id = generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
			const link = new FakeLink(net, { url: `ws://127.0.0.1:${port}/link`, secret: `secret-${letter}`, id, name, hints: [`10.0.0.${i + 1}:4433`], requestMs: REQUEST_MS });
			await link.attach();
			Object.assign(instance, { id, link });
		}
		out.push(instance);
	}
	return { net, list: out };
}

/**
 * Starts one instance's knowd again, with `env` on top of what it was started with: what the
 * compatibility check needs to raise a minimum protocol on a running instance. Its database and
 * its endpoint are kept, so what it knows survives; the caller re-attaches the endpoint.
 */
export async function restart(instance, env = {}) {
	stopDaemon(instance.daemon);
	instance.daemon = await startDaemon({ letter: instance.letter, port: instance.port, source: instance.source, database: instance.database, env });
}

/** Takes an instance off the network, and back: the stand-in flips a flag, a real link is stopped and started. */
export async function setDown(instance, down) {
	if (!REAL) { instance.link.down = down; return; }
	if (down) await instance.link.stop();
	else await instance.link.start();
}

/** Stops the endpoints and the daemons of a run and drops the databases it made. */
export async function stopAll(list) {
	for (const instance of list) {
		if (REAL) await instance.link.stop();
		else instance.link.detach();
		stopDaemon(instance.daemon);
	}
	// After the daemons are gone, so that nothing holds a connection to them.
	await dropMade();
	if (REAL) rmSync(LINK_HOME, { recursive: true, force: true });
}

/** Links `from`'s instance to `to`'s by a single-use invite of `to`'s person, with what the invite gives. */
export async function linkBy(inviter, joiner, gives = {}, tier = "peer") {
	const { url } = await inviter.req({ op: "invite.create", tier, ...gives });
	return joiner.req({ op: "peer.connect", url, tier });
}

/**
 * A working tree of `ref` (a tag or commit) beside this one: an older build has to run as it was,
 * with the dependencies it had. It is made with git and `bun install`; `prepared` names one made
 * already, for running a suite where git is not (a bun container, say).
 *
 * `prepared` has **no default**: each caller names the tree it wants, and a caller with none gets
 * the ref it asked for archived, which fails plainly where git is not. A missing fixture must look
 * like a missing fixture — a wrong tree answers every question convincingly and none of them
 * truthfully.
 */
export function baseline(ref, prepared) {
	if (prepared) return prepared;
	const dir = join(tmpdir(), `know-baseline-${ref.replace(/[^\w.-]/g, "-")}`);
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(dir, { recursive: true });
	execFileSync("sh", ["-c", `git -C ${JSON.stringify(ROOT)} archive ${JSON.stringify(ref)} | tar -x -C ${JSON.stringify(dir)}`]);
	execFileSync(process.execPath, ["install", "--frozen-lockfile"], { cwd: dir, stdio: "inherit" });
	return dir;
}
