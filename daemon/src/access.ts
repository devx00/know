import type { AccessRequest, Principal, Request } from "@know/protocol";
import type { SQL } from "bun";
import type { Caller } from "./caller.ts";
import { sendDirect } from "./channels.ts";
import { ENTRY_LOCK } from "./db.ts";
import type { Posted } from "./hub.ts";
import { admit, requireGroups, scopeReach } from "./scopes.ts";
import { type EntryHeadRow, entryAccess, KnowError, toEntryHead } from "./store.ts";
import { knowd } from "./tasks.ts";

type Req<O extends Request["op"]> = Extract<Request, { op: O }>;

/**
 * A request and the message that announces its answer, posted by knowd in its direct channel with
 * the requester; the caller publishes the message.
 */
export interface Announced {
	request: AccessRequest;
	notice: Posted;
}

/**
 * A new request and the direct message that tells the entry's creator, posted by knowd; the caller
 * publishes the message. Null for a scope request: only people answer those, and they see requests
 * in their clients.
 */
export interface Requested {
	request: AccessRequest;
	notice: Posted | null;
}

/** The request's own columns and its two principals in {@link selectRequests}. */
interface RequestColumns {
	request_id: string;
	reason: string;
	status: AccessRequest["status"];
	requested_at: Date;
	resolved_at: Date | null;
	requester_id: string;
	requester_handle: string;
	requester_kind: Principal["kind"];
	requester_project: string | null;
	requester_name: string;
	requester_owner: string | null;
	requester_home: string | null;
	resolver_id: string | null;
	resolver_handle: string | null;
	resolver_kind: Principal["kind"] | null;
	resolver_project: string | null;
	resolver_name: string | null;
	resolver_owner: string | null;
	resolver_home: string | null;
}

/**
 * Row shape of the select list in {@link selectRequests}. What was asked for is either an entry,
 * with its head as of its current revision, or a scope, by its selector; the entry columns of a
 * scope request are null and not read.
 */
type RequestRow = RequestColumns & (({ target: "entry" } & EntryHeadRow) | { target: "scope"; selector: string });

function toRequest(r: RequestRow): AccessRequest {
	return {
		id: r.request_id,
		// Always the head only, whoever reads the request and whatever became of it.
		entry: r.target === "entry" ? { ...toEntryHead(r), restricted: true } : null,
		scope: r.target === "scope" ? r.selector : null,
		requester: {
			id: r.requester_id,
			handle: r.requester_handle,
			kind: r.requester_kind,
			project: r.requester_project,
			name: r.requester_name,
			owner: r.requester_owner,
			home: r.requester_home,
		},
		reason: r.reason,
		status: r.status,
		created_at: r.requested_at.toISOString(),
		resolved_by:
			r.resolver_id !== null && r.resolver_handle !== null && r.resolver_kind !== null && r.resolver_name !== null
				? {
						id: r.resolver_id,
						handle: r.resolver_handle,
						kind: r.resolver_kind,
						project: r.resolver_project,
						name: r.resolver_name,
						owner: r.resolver_owner,
						home: r.resolver_home,
					}
				: null,
		resolved_at: r.resolved_at?.toISOString() ?? null,
	};
}

interface RequestSelect {
	/** Only this request. */
	id?: string;
	/** Only requests the principal with this id made or may answer as the entry's creator. */
	party?: string;
	pendingOnly: boolean;
}

/** Newest first. */
async function selectRequests(sql: SQL, q: RequestSelect): Promise<AccessRequest[]> {
	const id = q.id ?? null;
	const party = q.party ?? null;
	const rows: RequestRow[] = await sql`
		select r.id as request_id, r.reason, r.status, r.created_at as requested_at, r.resolved_at,
			case when r.entry_id is null then 'scope' else 'entry' end as target, r.scope as selector,
			q.id as requester_id, q.handle as requester_handle, q.kind as requester_kind,
			q.home as requester_home,
			q.project as requester_project, q.name as requester_name, q.owner as requester_owner,
			v.id as resolver_id, v.handle as resolver_handle, v.kind as resolver_kind,
			v.home as resolver_home,
			v.project as resolver_project, v.name as resolver_name, v.owner as resolver_owner,
			en.id, e.seq, e.revision, e.type_name, e.type_version, e.topic, e.tags, en.created_at, e.revised_at,
			e.session_id, e.retired, en.scope, en.related_scopes, e.branch_project, e.branch_name, e.branch_commit,
			e.summary,
			p.id as principal_id, p.handle as principal_handle, p.kind as principal_kind,
			p.home as principal_home,
			p.project as principal_project, p.name as principal_name, p.owner as principal_owner,
			rp.id as reviser_id, rp.handle as reviser_handle, rp.kind as reviser_kind,
			rp.home as reviser_home,
			rp.project as reviser_project, rp.name as reviser_name, rp.owner as reviser_owner,
			s.upvotes, s.verified, s.refuted, s.stated, s.confidence,
			o.instance as imported_instance, o.revision as imported_revision, o.imported_at, o.stopped_reason as imported_stopped,
			o.source_author as imported_author, o.source_reviser as imported_reviser
		from access_requests r
		join principals q on q.id = r.requester
		left join principals v on v.id = r.resolved_by
		left join (
			entries en
			join entry_revisions e on e.entry_id = en.id and e.current
			join entry_scores s on s.entry_id = e.entry_id and s.revision = e.revision
			join principals p on p.id = en.created_by
			join principals rp on rp.id = e.revised_by
			left join entry_origins o on o.entry_id = en.id
		) on en.id = r.entry_id
		where (${id}::uuid is null or r.id = ${id})
			and (${party}::uuid is null or r.requester = ${party}::uuid or en.created_by = ${party}::uuid)
			and (not ${q.pendingOnly}::boolean or r.status = 'pending')
		order by r.created_at desc, r.id`;
	return rows.map(toRequest);
}

async function requestById(sql: SQL, id: string): Promise<AccessRequest> {
	const [request] = await selectRequests(sql, { id, pendingOnly: false });
	if (!request) throw new KnowError(`unknown access request ${id}; list access requests to find the id`);
	return request;
}

/** Row shape of the `returning id` / id lookups on `access_requests`. */
interface IdRow {
	id: string;
}

/**
 * Records that the caller wants to read an entry it cannot read and tells the entry's creator by
 * direct message. The message carries only what the requester may know: never title or data.
 */
async function requestEntry(sql: SQL, caller: Caller, id: string, reason: string): Promise<Requested> {
	const me = caller.principal;
	const { created_by: creator, author, readable } = await entryAccess(sql, id, caller.principal);
	if (readable) {
		throw new KnowError(`entry ${id} is already in your scope; get it by id to read it`);
	}
	const inserted: IdRow[] = await sql`
		insert into access_requests (entry_id, requester, reason) values (${id}, ${me.id}::uuid, ${reason})
		on conflict (entry_id, requester) where status = 'pending' do nothing
		returning id`;
	const [created] = inserted;
	if (!created) {
		const pending: IdRow[] = await sql`
			select id from access_requests
			where entry_id = ${id} and requester = ${me.id}::uuid and status = 'pending'`;
		const waiting = pending[0]?.id;
		throw new KnowError(
			waiting === undefined
				? `your earlier request for entry ${id} was answered just now; get the entry by id to see whether you can read it`
				: `you already asked for entry ${id}: access request ${waiting} is pending. ${author} or a person has to answer it; the answer arrives as a direct message`,
		);
	}
	try {
		const request = await requestById(sql, created.id);
		const { entry } = request;
		if (entry === null) throw new Error(`access request ${created.id} for entry ${id} was read back without it`);
		// An event, not a message from the asker: posted as knowd, which names who asks in its text.
		const notice = await sendDirect(
			sql,
			await knowd(sql),
			creator,
			`${me.handle} asks to read your entry ${entry.id} (${entry.type}, ${entry.topic}): ${reason} Answer with know_access grant/deny, request ${request.id}.`,
			{ request: request.id },
		);
		return { request, notice };
	} catch (err) {
		// A pending request nobody was told about could never be answered and would block asking again.
		await sql`delete from access_requests where id = ${created.id}`;
		throw err;
	}
}

/**
 * Records that the caller wants to be admitted to a restricted scope. Nobody is told by direct
 * message: a scope has no creator, and the people who decide see pending requests in their clients.
 */
async function requestScope(sql: SQL, caller: Caller, scope: string, reason: string): Promise<AccessRequest> {
	const me = caller.principal.id;
	await requireGroups(sql, [scope]);
	const { restricted } = await scopeReach(sql, me, [scope]);
	if (restricted.length === 0) {
		throw new KnowError(
			`scope ${scope} is open or already admits you, so there is nothing to request: search it now by naming it in \`scopes\` or \`add_scopes\` of entry.query`,
		);
	}
	const inserted: IdRow[] = await sql`
		insert into access_requests (scope, requester, reason) values (${scope}, ${me}::uuid, ${reason})
		on conflict (scope, requester) where status = 'pending' do nothing
		returning id`;
	const [created] = inserted;
	if (!created) {
		const pending: IdRow[] = await sql`
			select id from access_requests
			where scope = ${scope} and requester = ${me}::uuid and status = 'pending'`;
		const waiting = pending[0]?.id;
		throw new KnowError(
			waiting === undefined
				? `your earlier request for scope ${scope} was answered just now; read your direct messages for the answer`
				: `you already asked for scope ${scope}: access request ${waiting} is pending. A person has to answer it and the answer arrives as a direct message; do not wait for it, carry on without that scope`,
		);
	}
	return requestById(sql, created.id);
}

/** Asks for one entry or for one scope; see {@link requestEntry} and {@link requestScope}. */
export async function requestAccess(sql: SQL, caller: Caller, req: Req<"access.request">): Promise<Requested> {
	const { entry, scope, reason } = req;
	if (entry !== undefined && scope === undefined) return requestEntry(sql, caller, entry, reason);
	if (scope !== undefined && entry === undefined) {
		return { request: await requestScope(sql, caller, scope, reason), notice: null };
	}
	throw new KnowError(
		"an access request is for exactly one thing: give `entry` (the id of an entry you cannot read) or `scope` (a restricted selector), not both and not neither. Nothing was requested",
	);
}

/**
 * The owner sees every request; an agent those it made and those for entries it recorded.
 * Requests for a scope are answered by the owner only, so an agent sees just its own.
 */
export async function listAccess(sql: SQL, caller: Caller, req: Req<"access.list">): Promise<AccessRequest[]> {
	return selectRequests(sql, {
		party: caller.principal.kind === "user" ? undefined : caller.principal.id,
		pendingOnly: req.status === "pending",
	});
}

/**
 * Answers a pending request and tells the requester by direct message. For an entry, granting adds
 * the requester to the entry's scope, and the entry's creator or the owner may answer. For a
 * scope, granting records a grant of it, and only the owner may answer.
 */
export async function resolveAccess(sql: SQL, caller: Caller, req: Req<"access.resolve">): Promise<Announced> {
	const me = caller.principal;
	const asked = await requestById(sql, req.id);
	const { entry, scope } = asked;
	const requester = asked.requester.id;
	if (me.kind !== "user") {
		if (entry === null) {
			throw new KnowError(
				`access request ${req.id} is for scope ${scope}; only the person this instance belongs to can admit someone to a scope, so leave it to them`,
			);
		}
		const author = entry.created_by;
		if (author.id !== me.id) {
			throw new KnowError(
				`access request ${req.id} is for an entry recorded by ${author.handle}; only ${author.handle} or the person this instance belongs to can answer it`,
			);
		}
	}
	const toChange =
		entry !== null
			? `To change who can read entry ${entry.id}, replace its scope`
			: `To change who scope ${scope} admits, grant or revoke access to it (scope.grant, scope.revoke)`;
	const answered = (status: AccessRequest["status"]): KnowError =>
		new KnowError(`access request ${req.id} was already ${status}; an answer cannot be changed. ${toChange}`);
	if (asked.status !== "pending") throw answered(asked.status);
	const status: AccessRequest["status"] = req.grant ? "granted" : "denied";
	const resolved: boolean = await sql.begin(async tx => {
		// Granting widens the entry's scope, which is a change a feed has to carry: the lock and the
		// position come from the same sequence as a revision's, so both kinds of change are one order.
		await tx`select pg_advisory_xact_lock(${ENTRY_LOCK})`;
		const updated: IdRow[] = await tx`
			update access_requests set status = ${status}, resolved_by = ${me.id}::uuid, resolved_at = now()
			where id = ${req.id} and status = 'pending'
			returning id`;
		if (updated.length === 0) return false;
		if (!req.grant) return true;
		if (entry !== null) {
			// A public scope stays public; naming the requester, by the handle it has now, keeps the
			// grant when a group changes.
			await tx`
				update entries en set scope = en.scope || p.handle, scope_seq = nextval('entry_revisions_seq_seq')
				from principals p
				where en.id = ${entry.id} and p.id = ${requester}::uuid
					and not ('*' = any (en.scope)) and not (p.handle = any (en.scope))`;
		} else if (scope !== null) {
			await admit(tx, scope, requester, me.id);
		}
		return true;
	});
	const request = await requestById(sql, req.id);
	// Someone else answered between the check above and the update.
	if (!resolved) throw answered(request.status);
	let outcome: string;
	if (entry !== null) {
		outcome = req.grant
			? `Access request ${request.id} granted: entry ${entry.id} is in your scope (know_get id "${entry.id}").`
			: `Access request ${request.id} denied: entry ${entry.id} stays outside your scope.`;
	} else {
		outcome = req.grant
			? `Access request ${request.id} granted: scope ${scope} is among your search scopes; run your query again.`
			: `Access request ${request.id} denied: scope ${scope} stays restricted for you.`;
	}
	const notice = await sendDirect(sql, await knowd(sql), requester, outcome, { request: request.id });
	return { request, notice };
}
