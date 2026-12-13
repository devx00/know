// What a curator makes of a note belongs to whoever wrote the note: `entry.put { from_note }`,
// what it refuses, how a query by author finds curated knowledge, what a put that changes nothing
// says, that the note is read in the transaction that writes the revision, and that migration 044
// attributes nothing recorded before it. One instance, alpha.
// Run with `bun daemon/test/run.mjs curation`.
import { SQL } from "bun";
import { check, connect, done, instances, refused, restart, section, stopAll } from "../harness/lib.mjs";

const { list } = await instances(["alpha"]);
const [A] = list;
const sql = new SQL(A.database);
const sam = await connect(A.port, { kind: "user", name: "sam" });
const dana = await connect(A.port, { kind: "agent", project: "api", name: "dana" }, { owner: "sam" });
const pat = await connect(A.port, { kind: "agent", project: "webapp", name: "pat" }, { owner: "sam" });
const curator = await connect(A.port, { kind: "agent", project: "know", name: "curator" }, { owner: "sam" });

await sam.req({
	op: "type.define",
	name: "finding",
	description: "something observed about one particular thing",
	schema: { type: "object", properties: { statement: { type: "string" }, detail: { type: "string" } }, required: ["statement"] },
});
await sam.req({ op: "note.curator", principal: curator.me.id, curator: true });

/** The current revision of an entry as the database holds it, with the handles of its principals. */
async function attribution(id) {
	const [row] = await sql`
		select en.created_by, cp.handle as creator, rp.handle as reviser, up.handle as curator, r.note_id, r.revision
		from entries en
		join entry_revisions r on r.entry_id = en.id and r.current
		join principals cp on cp.id = en.created_by
		join principals rp on rp.id = r.revised_by
		left join principals up on up.id = r.curated_by
		where en.id = ${id}::uuid`;
	return row;
}

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a note promoted by the curator is the note writer's knowledge");
const note = await dana.req({ op: "note.add", text: "the api gateway drops a connection it has held open for an hour, with no error in its log" });
check("the note is the writer's and stays in its project", note.created_by.handle === "api/dana" && note.scope.join() === "api/*", note);
const promoted = await curator.req({
	op: "entry.put",
	type: "finding",
	topic: "api.gateway",
	title: "the api gateway drops hour-old connections",
	data: { statement: "a connection held open for an hour is dropped without a line in the log" },
	scope: ["*"],
	from_note: note.id,
});
check("the put says whom it was attributed to", promoted.attributed_to?.handle === "api/dana", promoted);
const made = await curator.req({ op: "entry.get", id: promoted.id });
check("the entry was created by the note's writer", made.created_by.handle === "api/dana", made.created_by);
check("its revision is the writer's too", made.revised_by.handle === "api/dana", made.revised_by);
check("the curator is beside it, with the note it came from", made.curated_by?.handle === "know/curator" && made.note === note.id, {
	curated_by: made.curated_by,
	note: made.note,
});
const history = await curator.req({ op: "entry.history", id: promoted.id });
check("the history says the same of revision 1", history[0]?.revised_by.handle === "api/dana" && history[0]?.curated_by?.handle === "know/curator", history[0]);
check("the history names the note", history[0]?.note === note.id, history[0]?.note);

section("the writer of the note finds what became of it");
const byWriter = await sam.req({ op: "entry.query", by: "api/dana", type: "finding" });
check("a query by the writer finds the curated entry", byWriter.some(entry => entry.id === promoted.id), byWriter.map(entry => entry.id));
const byCurator = await sam.req({ op: "entry.query", by: "know/curator", type: "finding" });
check("a query by the curator does not", !byCurator.some(entry => entry.id === promoted.id), byCurator.map(entry => entry.id));
// know_admits takes the author, so the entry is the writer's to read and to revise whatever
// scope the curator chose for it.
const asWriter = await dana.req({ op: "entry.get", id: promoted.id });
check("the writer reads the entry made from its note", asWriter.restricted !== true && asWriter.created_by.handle === "api/dana", asWriter.restricted);

section("a merge leaves the entry's creator alone");
const standing = await sam.req({
	op: "entry.put",
	type: "finding",
	topic: "api.gateway",
	title: "the api gateway closes idle connections",
	data: { statement: "an idle connection is closed" },
	scope: ["*"],
});
const second = await dana.req({ op: "note.add", text: "it is an hour of being open, not of being idle, that ends an api gateway connection" });
const merged = await curator.req({
	op: "entry.put",
	type: "finding",
	topic: "api.gateway",
	title: "the api gateway closes idle connections",
	data: { statement: "an idle connection is closed", detail: "and one open for an hour, idle or not" },
	update: true,
	id: standing.id,
	change: "what a note adds: the hour applies to open connections, not idle ones",
	from_note: second.id,
});
check("the merge made a revision", merged.outcome === "updated" && merged.revision === 2, merged);
const after = await attribution(standing.id);
check("the entry keeps the creator it had", after.creator === sam.me.handle, after);
check("the revision is the note writer's", after.reviser === "api/dana", after);
check("the curator and the note are on the revision", after.curator === "know/curator" && after.note_id === second.id, after);

section("what `from_note` refuses");
const ownNote = await pat.req({ op: "note.add", text: "the webapp build fails on a clean checkout until the cache is warmed" });
const notCurator = await refused(
	pat.req({
		op: "entry.put",
		type: "finding",
		topic: "webapp.build",
		title: "the webapp build needs a warm cache",
		data: { statement: "a clean checkout fails until the cache is warmed" },
		scope: ["*"],
		from_note: ownNote.id,
	}),
);
check("an agent that is not a curator is refused, and told what a curator is", /only a curator/.test(notCurator?.message ?? ""), notCurator?.message);
// Dana's note is its project's; pat is of another, so for pat it is no note at all.
const cannotRead = await refused(
	pat.req({
		op: "entry.put",
		type: "finding",
		topic: "webapp.build",
		title: "something from a note pat cannot read",
		data: { statement: "whatever the note says" },
		scope: ["*"],
		from_note: note.id,
	}),
);
check("a note the caller cannot read is answered as an unknown one", /unknown note/.test(cannotRead?.message ?? ""), cannotRead?.message);
await curator.req({ op: "note.resolve", id: note.id, outcome: "promoted", entries: [promoted.id], reason: "recorded as a finding about the gateway" });
const alreadyResolved = await refused(
	curator.req({
		op: "entry.put",
		type: "finding",
		topic: "api.gateway",
		title: "a second entry from a note that is done",
		data: { statement: "the note was resolved before this" },
		scope: ["*"],
		from_note: note.id,
	}),
);
check("a resolved note is refused, with what to do instead", /resolved already/.test(alreadyResolved?.message ?? ""), alreadyResolved?.message);
const notANote = await refused(
	curator.req({
		op: "entry.put",
		type: "finding",
		topic: "api.gateway",
		title: "a finding from an id that is no note",
		data: { statement: "the id names an entry of another type" },
		scope: ["*"],
		from_note: standing.id,
	}),
);
check("an id that is no note's is refused as unknown", /unknown note/.test(notANote?.message ?? ""), notANote?.message);
const nothingRecorded = await sam.req({ op: "entry.query", topic: "webapp.build" });
check("a refused put records nothing", nothingRecorded.length === 0, nothingRecorded.map(entry => entry.title));

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a put that changes nothing attributes nothing");
// Repeating what the entry already says records no revision, so nobody was recorded as anything:
// the answer has to say whose the revision that is there is, not whom the write asked for.
const sameAgain = await curator.req({
	op: "entry.put",
	type: "finding",
	topic: "api.gateway",
	title: "the api gateway closes idle connections",
	data: { statement: "an idle connection is closed", detail: "and one open for an hour, idle or not" },
	update: true,
	id: standing.id,
	change: "the same again, from a note of pat's",
	from_note: ownNote.id,
});
check("the put changed nothing", sameAgain.outcome === "unchanged" && sameAgain.revision === 2, sameAgain);
check("and is answered with whose the revision that is there is", sameAgain.attributed_to?.handle === "api/dana", sameAgain.attributed_to);
const stillTheMerge = await attribution(standing.id);
check("pat's note was not recorded on it", stillTheMerge.note_id === second.id && stillTheMerge.reviser === "api/dana", stillTheMerge);
const patPending = await curator.req({ op: "note.list", status: "pending" });
check("and pat's note is still pending", patPending.some(one => one.id === ownNote.id), patPending.map(one => one.id));

// ───────────────────────────────────────────────────────────────────────────────────────────
section("the note is read in the transaction that writes the revision");
// A resolution and an attribution that queue for the same lock: whichever commits first, the
// other must see it. Read outside that transaction, the author lookup was a snapshot the write no
// longer stood on, and an entry was recorded from a note that had just been discarded.
const racing = await dana.req({ op: "note.add", text: "the api gateway keeps a connection in its pool after the backend has closed it" });
const alsoCurator = await connect(A.port, { kind: "agent", project: "know", name: "curator" }, { owner: "sam" });
/** `ENTRY_LOCK` of `daemon/src/db.ts`: the advisory lock every writer of a revision takes. */
const ENTRY_LOCK = 75_750_002;
/** Resolves once `n` connections of this database wait for that lock, so that the order they queued in is known. */
async function queued(n) {
	for (let tries = 0; tries < 400; tries++) {
		const [row] = await sql`
			select count(*)::int as n from pg_locks
			where locktype = 'advisory' and objid = ${ENTRY_LOCK} and not granted
				and database = (select oid from pg_database where datname = current_database())`;
		if (row.n >= n) return;
		await new Promise(wake => setTimeout(wake, 25));
	}
	throw new Error(`only ${n - 1} request(s) ever queued for the entry lock`);
}
const settled = promise => promise.then(value => ({ value }), error => ({ error }));
const holder = new SQL(A.database);
let resolving;
let attributing;
await holder.begin(async tx => {
	await tx`select pg_advisory_xact_lock(${ENTRY_LOCK})`;
	resolving = settled(curator.req({ op: "note.resolve", id: racing.id, outcome: "discarded", reason: "it is the backend's behaviour, not the gateway's" }));
	await queued(1);
	// A session of its own: knowd answers one connection's requests in order, so the attribution
	// has to come from a second one to queue behind the resolution rather than after it.
	attributing = settled(
		alsoCurator.req({
			op: "entry.put",
			type: "finding",
			topic: "api.race",
			title: "a finding from a note that was discarded meanwhile",
			data: { statement: "the note was resolved while this was queued" },
			scope: ["*"],
			from_note: racing.id,
		}),
	);
	await queued(2);
});
const resolved = await resolving;
const attributed = await attributing;
check("the resolution that queued first went through", resolved.value?.status === "resolved", resolved.value?.status ?? resolved.error?.message);
check("the attribution behind it is refused, as for any resolved note", /resolved already/.test(attributed.error?.message ?? ""), attributed.error?.message ?? attributed.value);
const fromDiscarded = await sam.req({ op: "entry.query", topic: "api.race" });
check("nothing was recorded from the discarded note", fromDiscarded.length === 0, fromDiscarded.map(entry => entry.title));
await holder.close();
alsoCurator.close();

// ───────────────────────────────────────────────────────────────────────────────────────────
section("migration 044 attributes nothing that was recorded before it");
// The two shapes a back-fill would have rewritten, recorded through the ordinary API as an
// instance from before this feature would hold them: an entry the curator created and then
// resolved two notes into, and an entry whose writer resolved their own note into it. Neither
// says whether anyone curated anything, so the migration must leave both exactly as they are.
const fromDana = await dana.req({ op: "note.add", text: "the api deploy job needs the migration to have run, or it starts against a database a version behind" });
const fromPat = await pat.req({ op: "note.add", text: "a deploy that starts before the migration leaves the webapp reading a schema that is gone" });
const twoNotes = await curator.req({
	op: "entry.put",
	type: "finding",
	topic: "api.deploy",
	title: "the api deploy job needs the migration to have run first",
	data: { statement: "started before the migration, it runs against a database a version behind" },
	// Readable by know's agents alone: whoever the creator is may read it, so a back-fill that
	// moved the creator would move read access as well.
	scope: ["know/*"],
});
await curator.req({ op: "note.resolve", id: fromDana.id, outcome: "promoted", entries: [twoNotes.id], reason: "recorded as a finding about the deploy job" });
await curator.req({ op: "note.resolve", id: fromPat.id, outcome: "promoted", entries: [twoNotes.id], reason: "the same finding, from the webapp side" });
const ownNoteOwnEntry = await dana.req({ op: "note.add", text: "the api test suite leaves its scratch database behind when it is interrupted" });
const byItsWriter = await dana.req({
	op: "entry.put",
	type: "finding",
	topic: "api.testing",
	title: "the api test suite leaves its scratch database behind",
	data: { statement: "an interrupted run drops nothing" },
	scope: ["api/*"],
});
await dana.req({ op: "note.resolve", id: ownNoteOwnEntry.id, outcome: "promoted", entries: [byItsWriter.id], reason: "recorded as a finding about the test suite" });
const ownWork = await curator.req({
	op: "entry.put",
	type: "finding",
	topic: "know.curation",
	title: "a pass leaves a note it cannot type",
	data: { statement: "a note that fits no type stays pending" },
	scope: ["*"],
});
/** Everything a back-fill could have moved: who the entry and its revision are, the curation columns, and who may read it. */
async function standingOf(id) {
	const row = await attribution(id);
	const [acl] = await sql`
		select know_can_read_entry(en.scope, en.created_by, en.id, en.type_name, ${dana.me.id}::uuid) as dana,
			know_can_read_entry(en.scope, en.created_by, en.id, en.type_name, ${pat.me.id}::uuid) as pat
		from entries en where en.id = ${id}::uuid`;
	return { ...row, created_by: String(row.created_by), ...acl };
}
const fixtures = [twoNotes.id, byItsWriter.id, ownWork.id];
const beforeMigration = await Promise.all(fixtures.map(standingOf));
check(
	"before it, each entry is whoever recorded it, with no curation on it",
	beforeMigration.every(one => one.curator === null && one.note_id === null) && beforeMigration[0].creator === "know/curator" && beforeMigration[1].creator === "api/dana",
	beforeMigration,
);

// The schema of before the migration, with the data as it stood: the daemon applies 044 again
// when it starts, now against rows two promoted notes and a writer's own resolution reach.
await sql`alter table entry_revisions drop column curated_by, drop column note_id`;
await sql`delete from schema_migrations where name = '044_curated_attribution.sql'`;
await restart(A);
const afterMigration = await Promise.all(fixtures.map(standingOf));
check("the migration leaves every author, revision, curation column and reader as it found them", JSON.stringify(afterMigration) === JSON.stringify(beforeMigration), {
	before: beforeMigration,
	after: afterMigration,
});
// Dropping the columns took what this run's own curated writes had put in them, so what is left
// after the migration re-runs is whatever the migration itself attributes: nothing at all.
const touched = await sql`select count(*)::int as n from entry_revisions where curated_by is not null or note_id is not null`;
check("and the migration attributed nothing of its own", touched[0].n === 0, touched[0]);

for (const client of [sam, dana, pat, curator]) client.close();
await sql.close();
await stopAll(list);
done();
