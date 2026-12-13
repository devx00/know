// The harness itself: what a pinned `KNOW_TEST_DB_PREFIX` may name, and what the sweep may drop.
// Both end in databases being dropped on a Postgres other agents run against, so each is exercised
// as a run exercises it — the harness imported in a process of its own, with the variables pinned —
// against databases planted here and dropped again.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { SQL } from "bun";
import { check, done, section } from "../harness/lib.mjs";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://know:know@127.0.0.1:5432/postgres";
const LIVE_DB = decodeURIComponent(new URL(DATABASE_URL).pathname.slice(1)) || "postgres";
const LIB = new URL("../harness/lib.mjs", import.meta.url).pathname;
const admin = new SQL(DATABASE_URL);
const planted = new Set();

/** A database of this check's own, planted so that something is there for a drop to reach. */
async function plant(name) {
	await admin.unsafe(`drop database if exists ${name} with (force)`);
	await admin.unsafe(`create database ${name}`);
	planted.add(name);
	return name;
}

async function exists(name) {
	const rows = await admin`select 1 from pg_database where datname = ${name}`;
	return rows.length === 1;
}

/** Imports the harness in a process of its own with `env` pinned, and runs `code` over it as `lib`. */
function harness(env, code) {
	const base = { ...process.env };
	delete base.KNOW_TEST_RUN;
	delete base.KNOW_TEST_DB_PREFIX;
	const result = spawnSync(process.execPath, ["-e", `const lib = await import(${JSON.stringify(LIB)});\n${code}`], {
		env: { ...base, ...env },
		encoding: "utf8",
	});
	return { status: result.status, out: `${result.stdout ?? ""}${result.stderr ?? ""}`.trim() };
}

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a pinned prefix that would reach databases that are not this harness's");
// A run ends by dropping everything matching `<prefix>_%`, so `know` pinned as the prefix would
// take every `know_*` database on a shared Postgres with it, live instances and all.
const bystander = await plant(`know_zz_${randomBytes(4).toString("hex")}`);
const asKnow = harness({ KNOW_TEST_DB_PREFIX: "know" }, "await lib.dropPrefix(lib.DB_PREFIX);");
check("pinning the prefix to `know` is refused", asKnow.status !== 0 && /KNOW_TEST_DB_PREFIX/.test(asKnow.out), asKnow.out.slice(0, 200));
check("and a `know_` database that is nobody's test is still there", (await exists(bystander)) === true, bystander);
const asLive = harness({ KNOW_TEST_DB_PREFIX: LIVE_DB.slice(0, 4) }, "console.log(lib.DB_PREFIX);");
check("so is a prefix the live database's name begins with", asLive.status !== 0 && new RegExp(LIVE_DB).test(asLive.out), asLive.out.slice(0, 200));
const asTest = harness({ KNOW_TEST_DB_PREFIX: "know_t_pinned_here" }, "console.log(lib.DB_PREFIX);");
check("a prefix of this harness's own is taken", asTest.status === 0 && asTest.out === "know_t_pinned_here", asTest.out.slice(0, 200));

section("a mixed-case pinned prefix");
// Postgres folds the unquoted identifier a database is created under, so a mixed-case prefix would
// create `know_t_…` and then look for `Know_T_…`, finding nothing to drop at the end of the run.
const mixedTag = randomBytes(3).toString("hex");
const mixed = `Know_T_Mixed_${mixedTag}`;
const folded = harness({ KNOW_TEST_DB_PREFIX: mixed }, "console.log(lib.DB_PREFIX);");
check("it is folded to what Postgres would make of it", folded.status === 0 && folded.out === mixed.toLowerCase(), folded.out.slice(0, 200));
const asFolded = await plant(`${mixed.toLowerCase()}_a`);
const droppedMixed = harness({ KNOW_TEST_DB_PREFIX: mixed }, "console.log((await lib.dropPrefix(lib.DB_PREFIX)).join(','));");
check("so the databases of such a run are found and dropped", droppedMixed.status === 0 && droppedMixed.out.includes(asFolded), droppedMixed.out.slice(0, 200));
check("and nothing of it is left on the Postgres", (await exists(asFolded)) === false, asFolded);

section("a pinned run is left alone by the sweep");
// The sweep drops harness databases of runs that began over a day ago. A pinned tag may be
// anything, including the shape a generated one has, and the documentation promises that a pinned
// run is never swept: the mark on its databases is what holds that promise.
const threeDaysAgo = Date.now() - 3 * 24 * 60 * 60 * 1000;
const oldLooking = `${threeDaysAgo.toString(36)}${randomBytes(2).toString("hex")}`;
const pinned = harness({ KNOW_TEST_RUN: oldLooking }, "console.log(lib.DB_PREFIX);");
check("a pinned run's databases are marked", pinned.status === 0 && pinned.out === `know_t_pin_${oldLooking}`, pinned.out.slice(0, 200));
const pinnedDb = await plant(`${pinned.out}_sweep_a`);
const staleDb = await plant(`know_t_${oldLooking}_sweep_a`);
const swept = harness({ KNOW_TEST_RUN: oldLooking }, "console.log((await lib.sweepStale()).join(','));");
check("a dated database of a run three days old is swept", swept.status === 0 && swept.out.includes(staleDb), swept.out.slice(0, 200));
check("the pinned run's database of the same age is not", (await exists(pinnedDb)) === true, pinnedDb);

for (const name of planted) await admin.unsafe(`drop database if exists ${name} with (force)`);
await admin.close();
done();
