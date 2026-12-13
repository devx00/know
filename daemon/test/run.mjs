/**
 * Runs the daemon suites under `daemon/test/suites`, each in a process of its own, and prints what
 * each one counted:
 *
 *   DATABASE_URL=postgres://know:know@127.0.0.1:5432/postgres bun daemon/test/run.mjs
 *   bun daemon/test/run.mjs people finding      # only those
 *   LINK=real bun daemon/test/run.mjs           # over real know-link endpoints
 *
 * Each suite boots its own daemons from this working tree on databases it creates (see
 * `harness/lib.mjs`); nothing but Postgres has to be there, and no instance of anybody's is
 * touched. Ollama is not needed: none of these checks uses semantic search.
 *
 * `compat` is left out unless it is named or `KNOW_TEST_COMPAT=1`: it builds a working tree of the
 * baseline tag and installs its dependencies, which takes minutes.
 */
import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { SQL } from "bun";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");
const all = readdirSync(join(here, "suites")).filter(name => name.endsWith(".mjs")).map(name => name.replace(/\.mjs$/, "")).sort();
const asked = process.argv.slice(2);
const slow = new Set(["compat"]);
const chosen = asked.length > 0 ? asked : all.filter(name => !slow.has(name) || process.env.KNOW_TEST_COMPAT === "1");
const unknown = chosen.filter(name => !all.includes(name));
if (unknown.length > 0) {
	console.error(`no such suite: ${unknown.join(", ")}. There are: ${all.join(", ")}`);
	process.exit(2);
}

/** Each suite gets ports of its own, so that a failed run leaves nothing in the way of the next. */
const PORT_SPAN = 10;
/**
 * What tells this run from another agent's on the same Postgres. Fixed names were the whole of the
 * trouble: two runs dropped and created each other's databases and both sets of results were
 * worthless. `KNOW_TEST_RUN` pins it; `KNOW_TEST_PORT`, when it is set, still fixes the ports, and
 * when it is not each suite's harness takes a free block of its own.
 */
const run = process.env.KNOW_TEST_RUN ?? `${process.pid.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const given = process.env.KNOW_TEST_PORT;
/** The suite that is running now, so that a signal reaches it rather than only this process. */
let running = null;
/** Set by a signal: no further suite is started, or the loop would race the cleanup. */
let stopping = false;

/**
 * Drops every database of this run. The harness drops what a suite made when the suite is told to
 * stop, but a signal usually reaches this process, and its child is killed without running its own
 * handler: without this, an interrupted run leaves its databases on a shared Postgres.
 */
async function dropRun() {
	const admin = new SQL(process.env.DATABASE_URL ?? "postgres://know:know@127.0.0.1:5432/postgres");
	try {
		// Twice, a moment apart: a create the suite had already sent can land after the first pass
		// reads the catalogue, and a database left on a shared Postgres is what this is all for.
		for (let pass = 0; pass < 2; pass++) {
			if (pass > 0) await new Promise(wait => setTimeout(wait, 500));
			const rows = await admin`select datname from pg_database where datname like ${`know_t_${run}_%`}`;
			for (const { datname } of rows) await admin.unsafe(`drop database if exists ${datname} with (force)`);
		}
	} finally {
		await admin.close();
	}
}

for (const signal of ["SIGINT", "SIGTERM"]) {
	process.on(signal, () => {
		if (stopping) return;
		stopping = true;
		// Only the suite is signalled here, and the cleanup is left to the main flow below: a
		// handler racing it would be cut short by the loop's own `process.exit`.
		const child = running;
		child?.kill(signal);
		setTimeout(() => child?.kill("SIGKILL"), 1500).unref();
	});
}

const results = [];
for (const [i, name] of chosen.entries()) {
	if (stopping) break;
	console.log(`\n═══ ${name}`);
	const started = Date.now();
	const code = await new Promise(resolve => {
		const proc = spawn(process.execPath, [join(here, "suites", `${name}.mjs`)], {
			cwd: root,
			env: {
				...process.env,
				...(given === undefined ? {} : { KNOW_TEST_PORT: String(Number(given) + i * PORT_SPAN) }),
				KNOW_TEST_DB_PREFIX: `know_t_${run}_${name}`,
				KNOW_TEST_LINK_HOME: `/tmp/know-test-link-${run}-${name}`,
			},
			stdio: "inherit",
		});
		running = proc;
		proc.on("exit", code => {
			running = null;
			resolve(code ?? 1);
		});
	});
	results.push({ name, code, seconds: Math.round((Date.now() - started) / 1000) });
}

if (stopping) {
	// Interrupted: the suite is gone, so nothing holds a connection, and what it made is dropped
	// here rather than left on a Postgres other agents are running against.
	await dropRun();
	console.log("\ninterrupted; the databases of this run are dropped");
	process.exit(1);
}

console.log("\n═══ summary");
for (const { name, code, seconds } of results) console.log(`${code === 0 ? "ok  " : "FAIL"} ${name} (${seconds}s)`);
const failed = results.filter(result => result.code !== 0);
console.log(failed.length === 0 ? `${results.length} suites passed.` : `${failed.length} of ${results.length} suites failed.`);
process.exit(failed.length === 0 ? 0 : 1);
