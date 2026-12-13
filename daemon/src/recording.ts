/**
 * The one write path for entries and their revisions, for a single recording or a batch. The store
 * turns requests into drafts and calls {@link record}; nothing else inserts into `entries`,
 * `entry_revisions` or `entry_links`, except a retirement, which repeats a revision.
 */
import { ANY_TYPE, NOTE_TYPE, type Origin, type Results, type TypeDef } from "@know/protocol";
import type { SQL } from "bun";
import type { Caller } from "./caller.ts";
import { ENTRY_LOCK } from "./db.ts";
import { nudgeEmbedding } from "./embed.ts";
import { type DataLink, describeKey } from "./refs.ts";
import { KnowError, refuseWriteToCopy } from "./store.ts";

export type Outcome = "created" | "updated" | "unchanged";

/** What a revision consists of, besides who made it and why. */
export interface Content {
	title: string;
	data: Record<string, unknown>;
	topic: string;
	tags: string[];
	summary: string | null;
}

/** One entry of a recording request, checked against its type. */
export interface Draft extends Content {
	/** Position in the request. */
	index: number;
	/** Starts every error about this draft: names its position in a batch, empty otherwise. */
	where: string;
	/** The entry to revise when the caller named it; otherwise the key finds it. */
	id: string | null;
	/** The values of the type's key fields; null for a type without key. */
	key: unknown[] | null;
	links: DataLink[];
	/** The id the entry gets if this draft creates one, when it is not a fresh one: an import keeps the original's, an accepted proposal the one it was promised. */
	createAs?: string;
	/**
	 * Fields an update left out, which keep the values of the revision it revises. An update that
	 * does not mention them must not lose them; giving them empty clears them. Ignored when the
	 * draft creates an entry.
	 */
	keep?: { summary?: boolean; tags?: boolean };
}

export interface Recording {
	type: TypeDef;
	/** False: every draft is a new entry. True: a draft revises the entry it names or its key finds. */
	update: boolean;
	/** With `update`: a draft whose key has no entry yet creates it (a batch's upsert) instead of being refused. */
	createMissing: boolean;
	/** Why the revisions are made; required with `update`. */
	change: string | null;
	/** Of the entries created. */
	scope: string[];
	/** Of the entries created: where else related knowledge is. */
	relatedScopes: string[];
	/** The unmerged branch the content was written on; marks every revision made. Null on the main line. */
	origin: Origin | null;
	/** How sure the writer is of every revision made; null: the default of the writer's kind. */
	confidence: number | null;
	/** Completes "if this should replace its content, ...": how the caller asks for an update instead of a creation. */
	toUpdate: string;
	/** The writer need not be able to read what it revises: someone who can accepted the write for it. */
	trusted?: boolean;
	/** The subscription writing its own copies, which is the only writer a copy accepts. */
	ontoCopies?: boolean;
	/**
	 * Curation: what is recorded is the knowledge of whoever wrote `note`, and the caller is kept
	 * as the curator of every revision made. An entry that already exists keeps its creator: only
	 * the revision is the note writer's. The writer is read from the note by {@link record}
	 * itself, under the lock that keeps the note from being resolved meanwhile.
	 */
	curated?: { note: string };
	drafts: Draft[];
}

/** What became of one draft; `seq` and `revision` are those of the entry's current revision afterwards. */
export interface Recorded {
	id: string;
	seq: number;
	revision: number;
	outcome: Outcome;
}

/**
 * Row shape of the lookup in {@link record}: the current revision of the entry a draft names
 * (`found_by: "id"`) or of the entry that holds the draft's key (`found_by: "key"`).
 */
interface ExistingRow {
	i: number;
	found_by: "id" | "key";
	id: string;
	type_name: string;
	seq: string;
	revision: number;
	type_version: number;
	retired: boolean;
	readable: boolean;
	/** What this revision holds, for the fields an update may leave out: see {@link Draft.keep}. */
	summary: string | null;
	tags: string[];
	/** Whether the draft repeats this revision exactly, a confidence the request states included. */
	same: boolean;
}

/** What {@link record} does with one draft. */
interface Decision {
	draft: Draft;
	/** The entry revised or left alone, or the id the new entry gets. */
	id: string;
	/** The entry's current revision once the recording is done. */
	revision: number;
	outcome: Outcome;
	/** Log position of the current revision when it is left alone; null when this recording writes it. */
	seq: number | null;
	/** The update gives the entry another key. */
	rekey: boolean;
}

/** Row shape of the reference check in {@link checkReferences}. */
interface BadReferenceRow {
	id: string;
	type: string;
	/** The type the referenced entry has instead; null when there is no such entry. */
	actual: string | null;
}

/** Row shape of the revision insert in {@link record}. */
interface InsertedRow {
	entry_id: string;
	seq: string;
}

/**
 * Throws unless every reference in the drafts names an existing entry of the declared type.
 * Entries are never deleted and never change type, so what holds here holds when the links are written.
 */
async function checkReferences(sql: SQL, drafts: Draft[]): Promise<void> {
	const wanted = new Map<string, { id: string; type: string }>();
	for (const draft of drafts) {
		for (const link of draft.links) wanted.set(`${link.type}\n${link.target}`, { id: link.target, type: link.type });
	}
	if (wanted.size === 0) return;
	const bad: BadReferenceRow[] = await sql`
		select v.id, v.type, en.type_name as actual
		from jsonb_to_recordset(${JSON.stringify([...wanted.values()])}::text::jsonb) as v (id uuid, type text)
		left join entries en on en.id = v.id
		where en.id is null or (v.type <> ${ANY_TYPE} and en.type_name <> v.type)
		limit 1`;
	const first = bad[0];
	if (!first) return;
	for (const draft of drafts) {
		const link = draft.links.find(l => l.target === first.id && l.type === first.type);
		if (!link) continue;
		const found = first.actual === null ? "there is no such entry" : `that entry is a ${first.actual}, not a ${link.type}`;
		const wanted = link.type === ANY_TYPE ? "the entry" : `the ${link.type} entry`;
		throw new KnowError(`${draft.where}data.${link.field} references ${link.target}, but ${found}; query for ${wanted} and use its id`);
	}
	throw new Error(`reference ${first.id} failed the check but belongs to no draft`);
}

/** The draft as it is recorded: the fields its update left out take the values of the revision it revises. */
function kept(draft: Draft, current: ExistingRow): Draft {
	if (draft.keep === undefined) return draft;
	return {
		...draft,
		summary: draft.keep.summary === true ? current.summary : draft.summary,
		tags: draft.keep.tags === true ? current.tags : draft.tags,
	};
}

/**
 * What to do with a draft, given the current revision of the entry it names (`named`) and of the
 * entry holding its key (`keyed`). Throws when the draft may neither create nor revise.
 */
function decide(rec: Recording, draft: Draft, named: ExistingRow | undefined, keyed: ExistingRow | undefined): Decision {
	const { type } = rec;
	const key = type.key === null || draft.key === null ? "" : describeKey(type.key, draft.key);
	const create: Decision = { draft, id: draft.createAs ?? crypto.randomUUID(), revision: 1, outcome: "created", seq: null, rekey: false };
	let target: ExistingRow;
	if (!rec.update) {
		if (keyed === undefined) return create;
		const state = keyed.retired ? ", retired" : "";
		const revive = keyed.retired ? " (that also brings it back)" : "";
		throw new KnowError(
			`${draft.where}a ${type.name} entry for ${key} already exists: entry ${keyed.id}, revision ${keyed.revision}${state}. Nothing was recorded. Read that entry; if this should replace its content, ${rec.toUpdate}${revive}`,
		);
	}
	if (draft.id !== null) {
		if (named === undefined) {
			throw new KnowError(
				`${draft.where}unknown entry ${draft.id}, so there is nothing to update; query for the entry you mean, or record without \`update\` to create a new one`,
			);
		}
		if (named.type_name !== type.name) {
			throw new KnowError(
				`${draft.where}entry ${named.id} is a ${named.type_name}; an update can move it to a newer version of ${named.type_name} but not make it a ${type.name}. Record a new ${type.name} entry and retire this one`,
			);
		}
		if (keyed !== undefined && keyed.id !== named.id) {
			throw new KnowError(
				`${draft.where}${key} is the key of another ${type.name} entry, ${keyed.id}; two entries cannot describe the same thing. Update that entry instead, or correct the key fields in \`data\``,
			);
		}
		target = named;
	} else if (keyed !== undefined) {
		target = keyed;
	} else if (rec.createMissing) {
		return create;
	} else {
		throw new KnowError(
			`${draft.where}there is no ${type.name} entry for ${key}, so there is nothing to update; record it without \`update\` to create it`,
		);
	}
	if (!target.readable && rec.trusted !== true) {
		throw new KnowError(
			`${draft.where}entry ${target.id} is outside your scope, so you cannot update it; request access to it and wait for the answer`,
		);
	}
	if (type.version < target.type_version) {
		throw new KnowError(
			`${draft.where}entry ${target.id} is recorded as ${type.name}@${target.type_version}; an update keeps that version or moves to a newer one, it cannot go back to @${type.version}`,
		);
	}
	if (target.same) {
		return { draft, id: target.id, revision: target.revision, outcome: "unchanged", seq: Number(target.seq), rekey: false };
	}
	return {
		draft: kept(draft, target),
		id: target.id,
		revision: target.revision + 1,
		outcome: "updated",
		seq: null,
		// Named by id with a key that no entry holds: the update corrects this entry's key.
		rekey: draft.id !== null && draft.key !== null && keyed === undefined,
	};
}

/** Row shape of the lookup in {@link curationAuthor}: the caller's standing, and the note if it has one it may read. */
interface CuratedNoteRow {
	curator: boolean;
	writer: string | null;
	retired: boolean | null;
	readable: boolean | null;
}

/**
 * Who a write with `from_note` is attributed to: the writer of that note. Only a curator may ask
 * for it, and only for a pending note the caller may read, so that the field cannot be used to
 * record anything in another principal's name — the author is read from the note here, never
 * taken from the request.
 *
 * A note the caller may not read is answered as an unknown one, before the caller's standing is
 * considered, so that a principal that is no curator learns nothing about what notes exist.
 * `know_curates` lets every curator read every note, so what this turns away is an id that is no
 * pending note's, and anyone who is not a curator yet.
 *
 * Called with the transaction of {@link record}, which holds ENTRY_LOCK: `note.resolve` takes the
 * same lock, so the note cannot be resolved between this reading it as pending and the revision
 * that names it being written. Read outside, it was a snapshot the write no longer stood on, and
 * an entry could be attributed to a note that had just been discarded.
 */
async function curationAuthor(tx: SQL, caller: Caller, note: string): Promise<string> {
	const [row]: CuratedNoteRow[] = await tx`
		select p.curator, n.writer, n.retired, n.readable
		from principals p
		left join lateral (
			select en.created_by as writer, r.retired,
				know_can_read_entry(en.scope, en.created_by, en.id, en.type_name, p.id) as readable
			from entries en join entry_revisions r on r.entry_id = en.id and r.current
			where en.id = ${note}::uuid and en.type_name = ${NOTE_TYPE}
		) n on true
		where p.id = ${caller.principal.id}::uuid`;
	if (row === undefined || row.writer === null || row.readable !== true) {
		throw new KnowError(`unknown note ${note}; \`from_note\` names the note you are curating, as note.list with \`status: "pending"\` gives it. Nothing was recorded`);
	}
	if (!row.curator) {
		throw new KnowError(
			"`from_note` records an entry in the name of the note's writer, and only a curator does that. Leave it out to record this as your own, or ask the person this instance belongs to to make you a curator (note.curator). Nothing was recorded",
		);
	}
	if (row.retired === true) {
		throw new KnowError(
			`note ${note} is resolved already, and \`from_note\` is for the note being curated, which has to be pending: record the entry without it, or name the pending note it comes from. Nothing was recorded`,
		);
	}
	return row.writer;
}

/**
 * Records the drafts in one transaction: all of them or, with the error of the first draft that
 * may neither create nor revise, none. Each draft creates an entry, adds a revision to one, or
 * repeats the current revision and changes nothing. Results are in draft order.
 */
export async function record(sql: SQL, caller: Caller, rec: Recording): Promise<Recorded[]> {
	const recorded = await sql.begin(tx => recordWithin(tx, caller, rec));
	if (rec.type.embed && recorded.some(r => r.outcome !== "unchanged")) nudgeEmbedding();
	return recorded;
}

/**
 * The same recording, in a transaction the caller owns rather than in one of its own.
 *
 * Replication brings a put-away copy back while holding ENTRY_LOCK over its reading of the copy's
 * holders: recording on a connection of its own from inside that transaction would wait on the
 * lock its own caller holds, and with a pool of one would wait for a connection that never comes.
 * Embeddings are the caller's to nudge, once what this wrote is committed and can be read.
 */
export async function recordWithin(tx: SQL, caller: Caller, rec: Recording): Promise<Recorded[]> {
	const { type, drafts } = rec;
	const me = caller.principal.id;
	const curator = rec.curated === undefined ? null : me;
	await checkReferences(tx, drafts);
	const lookup = drafts.map(d => ({
		i: d.index,
		id: d.id,
		key: d.key,
		title: d.title,
		data: d.data,
		topic: d.topic,
		tags: d.tags,
		summary: d.summary,
		keep_tags: d.keep?.tags === true,
		keep_summary: d.keep?.summary === true,
	}));
	// Besides ordering the log, this makes the decisions hold until they are written: nothing
	// else records in between.
	await tx`select pg_advisory_xact_lock(${ENTRY_LOCK})`;
	// Whose knowledge this is. The curator writes, the note's writer is the author: read under
	// the lock, with the revision that names the note, so that both hold of the same note.
	const author = rec.curated === undefined ? me : await curationAuthor(tx, caller, rec.curated.note);
	const existing: ExistingRow[] = await tx`
		with v as materialized (
			select * from jsonb_to_recordset(${JSON.stringify(lookup)}::text::jsonb)
				as v (i int, id uuid, key jsonb, title text, data jsonb, topic text, tags text[], summary text,
					keep_tags boolean, keep_summary boolean)
		), found as (
			select v.i, 'id' as found_by, en.id
			from v join entries en on en.id = v.id
			union all
			select v.i, 'key', en.id
			from v join entries en
				on en.type_name = ${type.name} and md5(en.key::text) = md5(v.key::text) and en.key = v.key
		)
		select f.i, f.found_by, en.id, en.type_name, r.seq, r.revision, r.type_version, r.retired, r.summary, r.tags,
			know_can_read_entry(en.scope, en.created_by, en.id, en.type_name, ${me}) as readable,
			(r.type_version = ${type.version}::int and not r.retired and r.title = v.title and r.data = v.data
				and r.topic = v.topic and (v.keep_tags or (r.tags @> v.tags and r.tags <@ v.tags))
				and (v.keep_summary or r.summary is not distinct from v.summary)
				and (${rec.confidence}::float8 is null or r.stated = ${rec.confidence}::float8)) as same
		from found f
		join v on v.i = f.i
		join entries en on en.id = f.id
		join entry_revisions r on r.entry_id = en.id and r.current`;
	const named = new Map<number, ExistingRow>();
	const keyed = new Map<number, ExistingRow>();
	for (const row of existing) (row.found_by === "id" ? named : keyed).set(row.i, row);
	const decided = drafts.map(draft => decide(rec, draft, named.get(draft.index), keyed.get(draft.index)));

	const revised = decided.filter(d => d.outcome === "updated");
	// Checked on what the drafts resolved to, not on what the request named: a keyed type finds
	// its entry by key, and a batch names nothing at all, so a check on `req.id` lets both write
	// to a copy. A copy is the source's and the next pull would overwrite whatever was written.
	if (rec.ontoCopies !== true) {
		for (const one of revised) await refuseWriteToCopy(tx, one.id, "revising it");
	}
	if (revised.length > 0) {
		const ids = tx.array(revised.map(d => d.id), "TEXT");
		// Only current revisions are embedded, so the superseded ones give theirs up.
		await tx`
			update entry_revisions set current = false, embedding = null
			where current and entry_id = any(${ids}::uuid[])`;
		await tx`update entry_links set current = false where current and entry_id = any(${ids}::uuid[])`;
		const rekeyed = revised.filter(d => d.rekey).map(d => ({ id: d.id, key: d.draft.key }));
		if (rekeyed.length > 0) {
			await tx`
				update entries en set key = v.key
				from jsonb_to_recordset(${JSON.stringify(rekeyed)}::text::jsonb) as v (id uuid, key jsonb)
				where en.id = v.id`;
		}
	}
	const created = decided.filter(d => d.outcome === "created").map(d => ({ id: d.id, key: d.draft.key }));
	if (created.length > 0) {
		await tx`
			insert into entries (id, type_name, key, scope, related_scopes, created_by)
			select v.id, ${type.name}::text, v.key, ${tx.array(rec.scope, "TEXT")}::text[],
				${tx.array(rec.relatedScopes, "TEXT")}::text[], ${author}::uuid
			from jsonb_to_recordset(${JSON.stringify(created)}::text::jsonb) as v (id uuid, key jsonb)`;
	}
	const written = decided.filter(d => d.outcome !== "unchanged");
	const seqs = new Map<string, number>();
	if (written.length > 0) {
		const origin = rec.origin;
		const stated = rec.confidence ?? (caller.principal.kind === "user" ? 1 : 0.9);
		const revisions = written.map(({ draft: d, id, revision }) => ({
			i: d.index,
			id,
			revision,
			title: d.title,
			data: d.data,
			topic: d.topic,
			tags: d.tags,
			summary: d.summary,
		}));
		const inserted: InsertedRow[] = await tx`
			insert into entry_revisions (entry_id, revision, type_name, type_version, topic, tags, title, data, summary,
				change, revised_by, curated_by, note_id, session_id, embed, notify, branch_project, branch_name, branch_commit, stated)
			select v.id, v.revision, ${type.name}::text, ${type.version}::int, v.topic, v.tags, v.title, v.data, v.summary,
				case when v.revision > 1 then ${rec.change}::text end, ${author}::uuid, ${curator}::uuid,
				${rec.curated?.note ?? null}::uuid, ${caller.session}::text,
				${type.embed}::boolean, ${type.notify}::boolean,
				${origin?.project ?? null}::text, ${origin?.branch ?? null}::text, ${origin?.commit ?? null}::text,
				${stated}::float8
			from jsonb_to_recordset(${JSON.stringify(revisions)}::text::jsonb)
				as v (i int, id uuid, revision int, title text, data jsonb, topic text, tags text[], summary text)
			order by v.i
			returning entry_id, seq`;
		for (const row of inserted) seqs.set(row.entry_id, Number(row.seq));
		const links = written.flatMap(({ draft: d, id, revision }) =>
			d.links.map(link => ({ id, revision, field: link.field, target: link.target })),
		);
		if (links.length > 0) {
			await tx`
				insert into entry_links (entry_id, revision, field, target_id)
				select v.id, v.revision, v.field, v.target
				from jsonb_to_recordset(${JSON.stringify(links)}::text::jsonb)
					as v (id uuid, revision int, field text, target uuid)`;
		}
	}
	return decided.map(({ id, revision, outcome, seq: unchanged }): Recorded => {
		const seq = unchanged ?? seqs.get(id);
		if (seq === undefined) throw new Error(`revision ${revision} of entry ${id} was not inserted`);
		return { id, seq, revision, outcome };
	});
}
