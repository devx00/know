/**
 * Notes: free text left in passing, stored as entries of the built-in type `note` (migration
 * 018) and so scoped, linked and searched like any entry. What is particular to them is here:
 * writing one without choosing anything, the state between written and resolved, and what a
 * resolution records. That reads leave notes out unless asked is the store's doing (`notes` of
 * its entry filter).
 */
import { type Entry, NOTE_TYPE, type Note, type NoteResolution, type NoteStatus, type Principal, type Request } from "@know/protocol";
import type { SQL } from "bun";
import type { Caller } from "./caller.ts";
import { ENTRY_LOCK } from "./db.ts";
import { record } from "./recording.ts";
import { normalizeScope, principalsMatching, resolvePrincipal } from "./scopes.ts";
import {
	countEntries,
	currentRevision,
	type EntryFilter,
	getType,
	KnowError,
	readableRevisions,
	retireRevisions,
	selectEntries,
	toDraft,
} from "./store.ts";

type Req<O extends Request["op"]> = Extract<Request, { op: O }>;

/** How long a note's title, its first line, may be. */
const TITLE_CHARS = 120;

/**
 * The similarity a note has to reach to count as matching a search by meaning that states no
 * floor of its own: unrelated text scores around 0.45, so without one every note would match.
 */
const PLAUSIBLY_RELATED = 0.55;

/** Row shape of the resolution lookup in {@link toNotes}. */
interface ResolutionRow {
	note_id: string;
	outcome: NoteResolution["outcome"];
	reason: string;
	resolved_at: Date;
	entries: string[];
	by: Principal;
}

/** Entries of type `note` as notes, in the order given, each with its resolution if it has one. */
async function toNotes(sql: SQL, entries: Entry[]): Promise<Note[]> {
	const resolved = entries.filter(entry => entry.retired).map(entry => entry.id);
	const rows: ResolutionRow[] =
		resolved.length === 0
			? []
			: await sql`
				select r.note_id, r.outcome, r.reason, r.resolved_at, know_principal(p) as by,
					array(select ne.entry_id from note_entries ne where ne.note_id = r.note_id order by ne.entry_id) as entries
				from note_resolutions r join principals p on p.id = r.resolved_by
				where r.note_id = any(${sql.array(resolved, "TEXT")}::text[]::uuid[])`;
	const resolutions = new Map(rows.map(row => [row.note_id, row]));
	return entries.map((entry): Note => {
		const { text, about, context } = entry.data;
		const resolution = resolutions.get(entry.id);
		return {
			id: entry.id,
			text: typeof text === "string" ? text : "",
			about: Array.isArray(about) ? about.filter(id => typeof id === "string") : [],
			context: typeof context === "string" ? context : null,
			scope: entry.scope,
			topic: entry.topic,
			created_by: entry.created_by,
			created_at: entry.created_at,
			status: entry.retired ? "resolved" : "pending",
			resolution: resolution
				? {
						outcome: resolution.outcome,
						entries: resolution.entries,
						reason: resolution.reason,
						by: resolution.by,
						at: resolution.resolved_at.toISOString(),
					}
				: null,
		};
	});
}

/**
 * Leaves a note. Everything a proper entry makes its writer choose is decided here: the scope is
 * the writer's project (curation decides how widely what comes of it is shared), the topic is the
 * project's notes, and the title is the note's first line.
 */
export async function addNote(sql: SQL, caller: Caller, req: Req<"note.add">): Promise<Note> {
	const { principal } = caller;
	const text = req.text.trim();
	if (text === "") throw new KnowError("a note needs `text`: say what is worth knowing; this one is blank");
	const type = await getType(sql, NOTE_TYPE);
	const project = principal.kind === "agent" ? principal.project : null;
	const scope = await normalizeScope(sql, req.scope ?? (project === null ? ["*"] : [`${project}/*`]));
	// A project may hold dots, which would split the topic into segments, possibly empty ones.
	const topic = req.topic ?? (project === null ? "notes" : `notes.${project.replaceAll(".", "-")}`);
	const [firstLine = ""] = text.split("\n");
	const line = firstLine.trim();
	const title = line.length > TITLE_CHARS ? `${line.slice(0, TITLE_CHARS - 1)}…` : line;
	const about = [...new Set(req.about)];
	if (about.length > 0) {
		// A curator reads what a pending note is about, so a note must not point past what its writer
		// reads. Ids of no entry at all are told apart by the recording's own check of references.
		const unreadable: { id: string }[] = await sql`
			select en.id from entries en
			where en.id = any(${sql.array(about, "TEXT")}::text[]::uuid[])
				and not know_can_read_entry(en.scope, en.created_by, en.id, en.type_name, ${principal.id}::uuid)`;
		if (unreadable.length > 0) {
			throw new KnowError(
				`${unreadable.map(row => row.id).join(", ")} ${unreadable.length > 1 ? "are" : "is"} outside your scope, and a note can only be about entries its writer can read (as with sharing an entry in a channel). Nothing was recorded. Leave ${unreadable.length > 1 ? "them" : "it"} out of \`about\` and say in the text what you mean, or request access first (access.request)`,
			);
		}
	}
	const draft = toDraft(type, 0, "", null, {
		title,
		data: { text, ...(about.length > 0 ? { about } : {}), ...(req.context ? { context: req.context } : {}) },
		topic,
		tags: [],
		summary: null,
	});
	const [written] = await record(sql, caller, {
		type,
		update: false,
		createMissing: false,
		change: null,
		scope,
		relatedScopes: [],
		origin: null,
		confidence: null,
		toUpdate: "leave another note",
		drafts: [draft],
	});
	if (!written) throw new Error("recording a note returned no result");
	const [note] = await toNotes(sql, await readableRevisions(sql, principal, [written.seq]));
	if (!note) throw new Error(`note at seq ${written.seq} was not read back`);
	return note;
}

/** The notes the caller may read, newest first; a resolved note counts from when it was resolved. */
export async function listNotes(sql: SQL, caller: Caller, req: Req<"note.list">): Promise<Note[]> {
	let ids: string[] | undefined;
	if (req.entry !== undefined) {
		const rows: { note_id: string }[] = await sql`select note_id from note_entries where entry_id = ${req.entry}::uuid`;
		if (rows.length === 0) return [];
		ids = rows.map(row => row.note_id);
	}
	const found = await selectEntries(sql, {
		notes: "only",
		ids,
		creators: await principalsMatching(sql, req),
		linksTo: req.about === undefined ? undefined : { via: ["about"], target: { id: req.about } },
		includeRetired: req.status === "all",
		retiredOnly: req.status === "resolved",
		reader: caller.principal,
		readableOnly: true,
		order: "newest",
		limit: req.limit,
	});
	return toNotes(
		sql,
		found.filter((entry): entry is Entry => !entry.restricted),
	);
}

/** One note by id, pending or resolved. Unreadable and unknown are one answer, as for a note left out of a list. */
export async function getNote(sql: SQL, caller: Caller, id: string): Promise<Note> {
	const found = await selectEntries(sql, {
		notes: "only",
		ids: [id],
		includeRetired: true,
		reader: caller.principal,
		readableOnly: true,
		order: "newest",
		limit: 1,
	});
	const [note] = await toNotes(
		sql,
		found.filter((entry): entry is Entry => !entry.restricted),
	);
	if (!note) throw new KnowError(`unknown note ${id}; list the notes you may read (note.list with \`status: "all"\`) to find the right id`);
	return note;
}

/** Row shape of the lookup of a resolution's entries in {@link resolveNote}. */
interface NamedEntryRow {
	id: string;
	type_name: string;
}

/**
 * Resolves a pending note: its entry is retired and the outcome, the reason and the entries that
 * came of it are recorded, all or nothing.
 */
export async function resolveNote(sql: SQL, caller: Caller, req: Req<"note.resolve">): Promise<Note> {
	const entries = [...new Set(req.entries)];
	if (req.outcome === "discarded" && entries.length > 0) {
		throw new KnowError(
			"a discarded note leads to no entries: leave `entries` out, or if these entries hold what the note said, the outcome is `promoted` (they were recorded from it) or `merged` (it was added to them)",
		);
	}
	if (req.outcome !== "discarded" && entries.length === 0) {
		throw new KnowError(
			`a note that was ${req.outcome} needs \`entries\`: the ids of the entries ${req.outcome === "promoted" ? "recorded from it" : "it was added to"}, so that they can be traced back to it. Record or update those entries first (entry.put), then resolve the note`,
		);
	}
	const seq: number = await sql.begin(async tx => {
		await tx`select pg_advisory_xact_lock(${ENTRY_LOCK})`;
		const current = await currentRevision(tx, req.id, caller.principal);
		if (current.type !== NOTE_TYPE) {
			throw new KnowError(`entry ${req.id} is a ${current.type}, not a note; list notes (note.list) for the id of the note you mean`);
		}
		if (!current.readable) {
			throw new KnowError(`note ${req.id} is outside your scope, so you cannot resolve it; leave it to someone who can read it`);
		}
		if (current.retired) {
			const done: { outcome: string }[] = await tx`select outcome from note_resolutions where note_id = ${req.id}::uuid`;
			throw new KnowError(
				`note ${req.id} is resolved already (${done[0]?.outcome ?? "retired"}), and a resolution cannot be changed; list pending notes (note.list) for those that still wait`,
			);
		}
		if (entries.length > 0) {
			const named: NamedEntryRow[] = await tx`
				select id, type_name from entries where id = any(${sql.array(entries, "TEXT")}::text[]::uuid[])`;
			const missing = entries.filter(id => !named.some(row => row.id === id));
			if (missing.length > 0) {
				throw new KnowError(`unknown entry ${missing.join(", ")} in \`entries\`; give the ids of the entries the note was ${req.outcome} into, as entry.put returned them`);
			}
			const notes = named.filter(row => row.type_name === NOTE_TYPE);
			if (notes.length > 0) {
				throw new KnowError(
					`${notes.map(row => row.id).join(", ")} ${notes.length > 1 ? "are notes themselves" : "is a note itself"}: a note is ${req.outcome} into proper entries, not into other notes`,
				);
			}
		}
		const [retired] = await retireRevisions(tx, caller, [{ id: req.id, revision: current.revision }], `${req.outcome}: ${req.reason}`);
		if (!retired) throw new Error(`resolving note ${req.id} inserted no revision`);
		await tx`
			insert into note_resolutions (note_id, outcome, reason, resolved_by)
			values (${req.id}::uuid, ${req.outcome}, ${req.reason}, ${caller.principal.id}::uuid)`;
		if (entries.length > 0) {
			await tx`
				insert into note_entries (note_id, entry_id)
				select ${req.id}::uuid, e.id from unnest(${sql.array(entries, "TEXT")}::text[]::uuid[]) as e (id)`;
		}
		return Number(retired.seq);
	});
	const [note] = await toNotes(sql, await readableRevisions(sql, caller.principal, [seq]));
	if (!note) throw new Error(`resolution of note ${req.id} was not read back`);
	return note;
}

/**
 * How many pending notes that the caller may read match what a search asked for. `filter` is the
 * search's own, whatever it said about types, notes and retired entries.
 */
export async function countMatchingNotes(sql: SQL, filter: EntryFilter, req: Req<"note.matching">): Promise<number> {
	return countEntries(sql, {
		...filter,
		types: undefined,
		notes: "only",
		includeRetired: false,
		readableOnly: true,
		semantic: req.semantic,
		minSimilarity: req.semantic === undefined ? undefined : (req.min_similarity ?? PLAUSIBLY_RELATED),
	});
}

/** Row shape of the count in {@link noteStatus}. */
interface PendingRow {
	pending: number;
	oldest: Date | null;
}

/** The pending notes the principal with this id may read: how many, and since when the oldest waits. */
export async function noteStatus(sql: SQL, reader: string): Promise<NoteStatus> {
	const rows: PendingRow[] = await sql`
		select count(*)::int as pending, min(en.created_at) as oldest
		from entry_revisions r join entries en on en.id = r.entry_id
		-- The type as a literal, so that the index of pending notes (018) serves the count.
		where r.type_name = 'note' and r.current and not r.retired
			and know_can_read_entry(en.scope, en.created_by, en.id, en.type_name, ${reader}::uuid)`;
	const [row] = rows;
	return { pending: row?.pending ?? 0, oldest: row?.oldest?.toISOString() ?? null };
}

/**
 * Makes an agent of this instance a curator or an ordinary agent again; returns its id. What a
 * curator may read is `know_curates` in the database (018): every note, and what a pending note
 * is about.
 */
export async function setCurator(sql: SQL, caller: Caller, req: Req<"note.curator">): Promise<string> {
	if (caller.principal.kind !== "user" || caller.principal.home !== null) {
		throw new KnowError(
			"only the person this instance belongs to can say who is a curator: a curator reads every note, whatever its scope. Send the person you work for a direct message to ask",
		);
	}
	const target = await resolvePrincipal(sql, req.principal);
	if (target.kind !== "agent" || target.home !== null) {
		throw new KnowError(
			target.home !== null
				? `${target.handle} is a principal of another instance; a curator is an agent of this one`
				: `${target.handle} is the person this instance belongs to, who reads every note already; a curator is an agent, e.g. the one that runs curation (know/curator)`,
		);
	}
	await sql`update principals set curator = ${req.curator} where id = ${target.id}::uuid`;
	return target.id;
}
