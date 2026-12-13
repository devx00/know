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
 * `compat` and `upgrade` are left out unless named or `KNOW_TEST_COMPAT=1`: each needs a working
 * tree of the baseline tag with its dependencies installed, which takes minutes.
 */
import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DB_PREFIX, RUN, dropPrefix, sweepStale } from "./harness/lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");
const all = readdirSync(join(here, "suites")).filter(name => name.endsWith(".mjs")).map(name => name.replace(/\.mjs$/, "")).sort();
const asked = process.argv.slice(2);
// Each needs a working tree of the baseline tag, which takes minutes to make and install.
const slow = new Set(["compat", "upgrade"]);
const chosen = asked.length > 0 ? asked : all.filter(name => !slow.has(name) || process.env.KNOW_TEST_COMPAT === "1");
const unknown = chosen.filter(name => !all.includes(name));
if (unknown.length > 0) {
	console.error(`no such suite: ${unknown.join(", ")}. There are: ${all.join(", ")}`);
	process.exit(2);
}

/** Each suite gets ports of its own, so that a failed run leaves nothing in the way of the next. */
const PORT_SPAN = 10;
// What tells this run from another agent's on the same Postgres comes from the harness: fixed
// names were the whole of the trouble, since two runs dropped and created each other's databases
// and both sets of results were worthless. `DB_PREFIX` is what `KNOW_TEST_RUN` or
// `KNOW_TEST_DB_PREFIX` settled, or this run's own tag, and each suite is given a name under it,
// so that what those two variables promise holds for a whole run and not only for a suite run on
// its own.
/** Set, it fixes the ports; unset, each suite's harness takes a free block of its own. */
const given = process.env.KNOW_TEST_PORT;
/** The suite that is running now, so that a signal reaches it rather than only this process. */
let running = null;
/** Set by a signal: no further suite is started, or the loop would race the cleanup. */
let stopping = false;

/**
 * Drops every database of this run. The harness drops what a suite made when the suite is told to
 * stop, but a signal usually reaches this process, and its child is killed without running its own
 * handler; a suite that threw outright can leave its own behind as well. Without this, a run
 * leaves its databases on a shared Postgres, where nothing else would ever come near them.
 */
async function dropRun() {
	const dropped = await dropPrefix(DB_PREFIX);
	if (dropped.length > 0) console.log(`dropped what was left of this run: ${dropped.join(", ")}`);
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
// Databases of runs that began over a day ago: a run killed outright leaves its own behind, and
// nothing else on a shared Postgres ever clears them.
const swept = await sweepStale();
if (swept.length > 0) console.log(`swept stale test databases: ${swept.join(", ")}`);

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
				KNOW_TEST_DB_PREFIX: `${DB_PREFIX}_${name}`,
				KNOW_TEST_LINK_HOME: `/tmp/know-test-link-${RUN}-${name}`,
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

// Whatever a suite could not drop for itself — one that threw, or was killed — goes here, before
// the summary, so that a run leaves nothing behind however it ended.
await dropRun();

console.log("\n═══ summary");
for (const { name, code, seconds } of results) console.log(`${code === 0 ? "ok  " : "FAIL"} ${name} (${seconds}s)`);
const failed = results.filter(result => result.code !== 0);
console.log(failed.length === 0 ? `${results.length} suites passed.` : `${failed.length} of ${results.length} suites failed.`);
process.exit(failed.length === 0 ? 0 : 1);
