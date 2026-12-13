// The harness itself: what a pinned `KNOW_TEST_DB_PREFIX` and `KNOW_TEST_RUN` may name, and what
// the sweep may drop. Both end in databases being dropped on a Postgres other agents run against,
// so each is exercised as a run exercises it — the harness imported in a process of its own, with
// the variables pinned — against databases planted here and dropped again. A refusal is read off
// the prefix the harness settles on, never by letting a drop run with the prefix in question: a
// check that proves a refusal by doing the damage when the refusal regresses is worse than none.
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
	// Every variable a case is about is taken out of the inherited environment first: a check whose
	// result depends on what the shell happens to export is not a check, and these cases are about
	// variables an agent running the compat set has exported anyway.
	for (const name of ["KNOW_TEST_RUN", "KNOW_TEST_DB_PREFIX", "KNOW_TEST_BASELINE_DIR", "KNOW_TEST_PRE040_DIR"]) delete base[name];
	const result = spawnSync(process.execPath, ["-e", `const lib = await import(${JSON.stringify(LIB)});\n${code}`], {
		env: { ...base, ...env },
		encoding: "utf8",
	});
	return { status: result.status, out: `${result.stdout ?? ""}${result.stderr ?? ""}`.trim() };
}

// ───────────────────────────────────────────────────────────────────────────────────────────
section("one fixture is never served in another's place");
// The fixture a caller gets is the one it named, and there is no ambient fallback: a caller whose
// own variable is unset must fail, not be handed another fixture's tree. A missing fixture has to
// look like a missing fixture — a wrong tree answers every question convincingly and none of them
// truthfully.
// Unrepresentable as a ref — it has spaces — rather than merely absent today: a name nothing
// currently matches is a name waiting for something to match it, and a case that resolves one day
// would archive whatever it found and pass for the wrong reason.
const NO_SUCH_REF = "not a valid git ref";
const served = harness(
	{ KNOW_TEST_BASELINE_DIR: "/tmp/know-fixture-baseline" },
	// What `upgrade` does for its second side: a ref of its own, its own variable unset.
	`console.log(lib.baseline(${JSON.stringify(NO_SUCH_REF)}, process.env.KNOW_TEST_PRE040_DIR));`,
);
// Not merely "something other than the baseline": with no fixture of its own there is nothing to
// answer with, so the caller has to **fail**. Any successful value here is a wrong one.
check(
	"a caller with no fixture of its own fails rather than being served another's",
	served.status !== 0 && served.out.trim() !== "/tmp/know-fixture-baseline",
	{ status: served.status, out: served.out.slice(0, 200) },
);
const own = harness(
	{ KNOW_TEST_BASELINE_DIR: "/tmp/know-fixture-baseline", KNOW_TEST_PRE040_DIR: "/tmp/know-fixture-pre040" },
	`console.log(lib.baseline(${JSON.stringify(NO_SUCH_REF)}, process.env.KNOW_TEST_PRE040_DIR));`,
);
check("and the tree prepared for it is", own.status === 0 && own.out.trim() === "/tmp/know-fixture-pre040", own.out.slice(0, 300));
const first = harness(
	{ KNOW_TEST_BASELINE_DIR: "/tmp/know-fixture-baseline" },
	"console.log(lib.baseline('peer-protocol-1', process.env.KNOW_TEST_BASELINE_DIR));",
);
check("while a caller that asks for its own prepared tree still gets it", first.status === 0 && first.out.trim() === "/tmp/know-fixture-baseline", first.out.slice(0, 300));

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a pinned prefix that would reach databases that are not this run's");
// A run ends by dropping everything matching `<prefix>_%`, so `know` pinned as the prefix would
// take every `know_*` database on a shared Postgres with it, live instances and all, and `know_t`
// every other session's harness databases. Each of these imports the harness and prints what it
// settled on; none of them drops anything.
const asKnow = harness({ KNOW_TEST_DB_PREFIX: "know" }, "console.log(lib.DB_PREFIX);");
check("pinning the prefix to `know` is refused", asKnow.status !== 0 && /KNOW_TEST_DB_PREFIX/.test(asKnow.out), asKnow.out.slice(0, 200));
const asBase = harness({ KNOW_TEST_DB_PREFIX: "know_t" }, "console.log(lib.DB_PREFIX);");
check("so is `know_t`, the base every run's databases are named under", asBase.status !== 0 && /KNOW_TEST_DB_PREFIX/.test(asBase.out), asBase.out.slice(0, 200));
const asLive = harness({ KNOW_TEST_DB_PREFIX: LIVE_DB.slice(0, 4) }, "console.log(lib.DB_PREFIX);");
check("so is a prefix the live database's name begins with", asLive.status !== 0 && new RegExp(LIVE_DB).test(asLive.out), asLive.out.slice(0, 200));
const asPin = harness({ KNOW_TEST_DB_PREFIX: "know_t_pin" }, "console.log(lib.DB_PREFIX);");
check("so is `know_t_pin`, the roof every pinned run sits under", asPin.status !== 0 && /KNOW_TEST_DB_PREFIX/.test(asPin.out), asPin.out.slice(0, 200));
const asTest = harness({ KNOW_TEST_DB_PREFIX: "know_t_pinned_here" }, "console.log(lib.DB_PREFIX);");
check("a prefix of this harness's own is taken", asTest.status === 0 && asTest.out === "know_t_pinned_here", asTest.out.slice(0, 200));

section("how far a drop reaches");
// Shown under a decoy prefix of this check's own, with both databases planted here: the drop
// pattern is `<prefix>_%`, so a name that merely begins with the same letters is left standing.
const decoy = `know_t_decoy_${randomBytes(4).toString("hex")}`;
const under = await plant(`${decoy}_a`);
const beside = await plant(`${decoy}x_a`);
const droppedDecoy = harness({ KNOW_TEST_DB_PREFIX: decoy }, "console.log((await lib.dropPrefix(lib.DB_PREFIX)).join(','));");
check(
	"a drop takes the databases under the prefix it was given",
	droppedDecoy.status === 0 && droppedDecoy.out.includes(under) && (await exists(under)) === false,
	droppedDecoy.out.slice(0, 200),
);
check("and not one whose name merely begins with it", (await exists(beside)) === true, beside);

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

section("a mixed-case run tag");
// The same fold, on the other variable: `KNOW_TEST_RUN=CI7` created `know_t_pin_ci7_…` while the
// end of the run dropped `know_t_pin_CI7_%`, so a suite killed under an upper-case tag left its
// databases on the Postgres — and the sweep never comes for a pinned run.
const mixedRun = `Ci${randomBytes(3).toString("hex")}`;
const foldedRun = harness({ KNOW_TEST_RUN: mixedRun }, "console.log(lib.DB_PREFIX);");
check(
	"an upper-case run tag is folded to the name a database is created under",
	foldedRun.status === 0 && foldedRun.out === `know_t_pin_${mixedRun.toLowerCase()}`,
	foldedRun.out.slice(0, 200),
);
const leftByRun = await plant(`know_t_pin_${mixedRun.toLowerCase()}_zzexit_a`);
const droppedRun = harness({ KNOW_TEST_RUN: mixedRun }, "console.log((await lib.dropPrefix(lib.DB_PREFIX)).join(','));");
check(
	"so what a killed suite of such a run left is found and dropped",
	droppedRun.status === 0 && (await exists(leftByRun)) === false,
	droppedRun.out.slice(0, 200),
);

section("a pinned run is left alone by the sweep");
// The sweep drops harness databases of runs that began over a day ago. A pinned tag may be
// anything, including the shape a generated one has, and the documentation promises that a pinned
// run is never swept: the mark on its databases is what holds that promise.
const threeDaysAgo = Date.now() - 3 * 24 * 60 * 60 * 1000;
const oldLooking = `${threeDaysAgo.toString(36)}${randomBytes(2).toString("hex")}`;
const pinned = harness({ KNOW_TEST_RUN: oldLooking }, "console.log(lib.DB_PREFIX);");
check("a pinned run's databases are marked", pinned.status === 0 && pinned.out === `know_t_pin_${oldLooking}`, pinned.out.slice(0, 200));
const pinnedDb = await plant(`${pinned.out}_sweep_a`);
// Every run's sweep matches every dated name, so the planted database is not this run's alone: an
// agent sweeping in this moment takes it first, and then this sweep naming nothing proves nothing.
// A sweep that leaves it standing is the regression and is read as one; a database gone without
// this sweep naming it is another run's doing, so plant a fresh one and sweep again. Three such
// losses in a row are reported rather than read either way.
let swept = null;
for (let attempt = 1; attempt <= 3 && swept === null; attempt++) {
	const staleDb = await plant(`know_t_${oldLooking}_sweep${attempt}_a`);
	const sweep = harness({ KNOW_TEST_RUN: oldLooking }, "console.log((await lib.sweepStale()).join(','));");
	const named = sweep.status === 0 && sweep.out.includes(staleDb);
	const gone = (await exists(staleDb)) === false;
	if (named) swept = { ok: gone, detail: gone ? staleDb : `${staleDb} was named as swept and is still there` };
	else if (!gone) swept = { ok: false, detail: sweep.out.slice(0, 200) };
}
if (swept === null) console.log("  another run's sweep took the planted database all three times; this run's own sweep was not seen at work");
check("a dated database of a run three days old is swept", swept === null || swept.ok, swept?.detail);
check("the pinned run's database of the same age is not", (await exists(pinnedDb)) === true, pinnedDb);

for (const name of planted) await admin.unsafe(`drop database if exists ${name} with (force)`);
await admin.close();
done();
