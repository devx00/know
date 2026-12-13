/**
 * What the daemon suites under `daemon/test/suites` are written against: a knowd client over
 * `/ws`, check counting, and the instances of a run.
 *
 * A run boots its own daemons from this working tree, one per instance, each on a database of its
 * own that it creates and drops again, and attaches an endpoint to each (the stand-in in
 * `relay.mjs`, or a real `know-link` with `LINK=real`). Nothing of a particular machine is in
 * here: the Postgres to use comes from `DATABASE_URL`, and the databases and ports are this run's
 * own — several agents share one Postgres, so a run names its databases after itself and takes a
 * block of ports nothing is listening on. `KNOW_TEST_DB_PREFIX`, `KNOW_TEST_PORT` and
 * `KNOW_TEST_RUN` pin them where that is wanted. The same suites run locally and in CI.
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
 * and a reviewer could trust neither a green set nor a red one. `KNOW_TEST_RUN` pins it where a
 * run has to be found again (CI logs, a debugger).
 */
const RUN = process.env.KNOW_TEST_RUN ?? `${process.pid.toString(36)}${randomBytes(2).toString("hex")}`;

/** Whether anything is listening on `port` of this machine. */
function taken(port) {
	return new Promise(resolve => {
		const server = createServer();
		server.once("error", () => resolve(true));
		server.once("listening", () => server.close(() => resolve(false)));
		server.listen(port, "127.0.0.1");
	});
}

/** A run of four instances plus their endpoints: a block that is free from end to end. */
const PORTS_PER_RUN = 8;

/** The first instance's port; the next instances take the ones after it. */
async function freePort() {
	const given = process.env.KNOW_TEST_PORT;
	if (given !== undefined) return Number(given);
	// From a different place per process, so two runs starting together do not probe the same block.
	const first = 7600 + (process.pid % 200) * PORTS_PER_RUN;
	for (let base = first; base < first + 200 * PORTS_PER_RUN; base += PORTS_PER_RUN) {
		const block = [...Array(PORTS_PER_RUN).keys()].map(i => (base + i > 65_000 ? 7600 + i : base + i));
		const used = await Promise.all(block.map(taken));
		if (!used.some(Boolean)) return block[0];
	}
	throw new Error("no free block of ports for a test run");
}

const PORT = await freePort();
/** Where a real `know-link` keeps its home and where its log goes; one directory per run. */
const LINK_HOME = process.env.KNOW_TEST_LINK_HOME ?? join(tmpdir(), `know-test-link-${RUN}`);
const LINK_BIN = process.env.KNOW_TEST_LINK_BIN ?? join(ROOT, "link/target/release/know-link");
/** The Postgres the run makes its databases in. The suites never touch a database that was there. */
const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://know:know@127.0.0.1:5432/postgres";
/** Prefix of the databases a run creates, so that two runs on one Postgres do not share one. */
const DB_PREFIX = process.env.KNOW_TEST_DB_PREFIX ?? `know_test_${RUN}`;

let passed = 0;
const failures = [];
export function check(name, ok, detail) {
	if (ok) passed++;
	else {
		failures.push(name);
		console.log(`FAIL ${name}${detail === undefined ? "" : `: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`}`);
	}
}
export function section(name) { console.log(`── ${name}`); }
export function done() {
	console.log(`\n${passed} passed, ${failures.length} failed${failures.length ? `:\n  ${failures.join("\n  ")}` : ""}`);
	process.exit(failures.length ? 1 : 0);
}
export const sleep = ms => new Promise(r => setTimeout(r, ms));
export async function until(fn, ms = 8000, step = 100) {
	const end = Date.now() + ms;
	for (;;) {
		const v = await fn();
		if (v) return v;
		if (Date.now() > end) return v;
		await sleep(step);
	}
}
/** The error of a request that has to fail; null when it did not. */
export async function refused(promise) {
	try { await promise; return null; } catch (err) { return err; }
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
			this.waiting.delete(frame.id);
			if (frame.ok) w.resolve(frame.result);
			else w.reject(Object.assign(new Error(frame.error), { code: frame.code }));
		};
		const hello = await this.req({ op: "hello", session: `s-${Math.random().toString(36).slice(2)}`, identity, ...extra });
		this.me = hello.principal;
		this.helloResult = hello;
		return this;
	}
	req(req) {
		const id = this.next++;
		return new Promise((resolve, reject) => {
			this.waiting.set(id, { resolve, reject });
			this.ws.send(JSON.stringify({ id, req }));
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

/** Drops what this run made and nothing else; safe to call twice. */
async function dropMade() {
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
	// A suite that throws between its first instance and `stopAll` would otherwise hold its ports.
	process.on("uncaughtException", err => { killAll(); console.error(err); process.exit(1); });
	process.on("unhandledRejection", err => { killAll(); console.error(err); process.exit(1); });
}

/** Waits until knowd on `port` answers `/healthz`, or says what its log held when it never did. */
async function healthy(port, daemon, log) {
	for (let i = 0; i < 120; i++) {
		if (daemon.proc.exitCode !== null) throw new Error(`knowd on :${port} exited with ${daemon.proc.exitCode}:\n${log.join("")}`);
		try {
			const response = await fetch(`http://127.0.0.1:${port}/healthz`);
			if (response.ok) return;
		} catch { /* not up yet */ }
		await sleep(250);
	}
	// Giving up is not leaving it running: it would hold the port for the next run.
	stopDaemon(daemon);
	throw new Error(`knowd on :${port} did not come up:\n${log.join("")}`);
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
	const daemon = { proc, log };
	started.add(daemon);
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
	const net = new Network();
	const out = [];
	if (REAL) rmSync(LINK_HOME, { recursive: true, force: true });
	for (const [i, name] of names.entries()) {
		const letter = "abcd"[i];
		const port = PORT + i;
		const database = await freshDatabase(letter);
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
			const link = new FakeLink(net, { url: `ws://127.0.0.1:${port}/link`, secret: `secret-${letter}`, id, name, hints: [`10.0.0.${i + 1}:4433`] });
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
 * A working tree of `ref` (a tag or commit) beside this one, for the compatibility check: the
 * baseline of the compatibility window has to run as it was, with the dependencies it had. It is
 * made with git and `bun install`; `KNOW_TEST_BASELINE_DIR` names one that was prepared already,
 * for running the suite where git is not (a bun container, say).
 */
export function baseline(ref) {
	const prepared = process.env.KNOW_TEST_BASELINE_DIR;
	if (prepared) return prepared;
	const dir = join(tmpdir(), `know-baseline-${ref.replace(/[^\w.-]/g, "-")}`);
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(dir, { recursive: true });
	execFileSync("sh", ["-c", `git -C ${JSON.stringify(ROOT)} archive ${JSON.stringify(ref)} | tar -x -C ${JSON.stringify(dir)}`]);
	execFileSync(process.execPath, ["install", "--frozen-lockfile"], { cwd: dir, stdio: "inherit" });
	return dir;
}
