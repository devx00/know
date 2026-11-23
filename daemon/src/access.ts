import type { AccessRequest, DirectMessage, Principal, Request } from "@know/protocol";
import type { SQL } from "bun";
import type { Caller } from "./caller.ts";
import { sendDirect } from "./dms.ts";
import { type EntryHeadRow, entryAccess, KnowError, toEntryHead } from "./store.ts";

type Req<O extends Request["op"]> = Extract<Request, { op: O }>;

/** A request and the direct message that announces it or its answer; the caller publishes the message. */
export interface Announced {
	request: AccessRequest;
	notice: DirectMessage;
}

/**
 * Row shape of the select list in {@link selectRequests}: the request, its two principals and the
 * head of the entry as of its current revision.
 */
interface RequestRow extends EntryHeadRow {
	request_id: string;
	reason: string;
	status: AccessRequest["status"];
	requested_at: Date;
	resolved_at: Date | null;
	requester_id: string;
	requester_kind: Principal["kind"];
	requester_project: string | null;
	requester_name: string;
	resolver_id: string | null;
	resolver_kind: Principal["kind"] | null;
	resolver_project: string | null;
	resolver_name: string | null;
}

function toRequest(r: RequestRow): AccessRequest {
	return {
		id: r.request_id,
		// Always the head only, whoever reads the request and whatever became of it.
		entry: { ...toEntryHead(r), restricted: true },
		requester: { id: r.requester_id, kind: r.requester_kind, project: r.requester_project, name: r.requester_name },
		reason: r.reason,
		status: r.status,
		created_at: r.requested_at.toISOString(),
		resolved_by:
			r.resolver_id !== null && r.resolver_kind !== null && r.resolver_name !== null
				? { id: r.resolver_id, kind: r.resolver_kind, project: r.resolver_project, name: r.resolver_name }
				: null,
		resolved_at: r.resolved_at?.toISOString() ?? null,
	};
}

interface RequestSelect {
	/** Only this request. */
	id?: string;
	/** Only requests this principal id made or may answer as the entry's creator. */
	party?: string;
	pendingOnly: boolean;
}

/** Newest first. */
async function selectRequests(sql: SQL, q: RequestSelect): Promise<AccessRequest[]> {
	const id = q.id ?? null;
	const party = q.party ?? null;
	const rows: RequestRow[] = await sql`
		select r.id as request_id, r.reason, r.status, r.created_at as requested_at, r.resolved_at,
			q.id as requester_id, q.kind as requester_kind, q.project as requester_project, q.name as requester_name,
			v.id as resolver_id, v.kind as resolver_kind, v.project as resolver_project, v.name as resolver_name,
			en.id, e.seq, e.revision, e.type_name, e.type_version, e.topic, e.tags, en.created_at, e.revised_at,
			e.session_id, e.retired, en.scope, e.summary,
			p.id as principal_id, p.kind as principal_kind, p.project as principal_project, p.name as principal_name,
			rp.id as reviser_id, rp.kind as reviser_kind, rp.project as reviser_project, rp.name as reviser_name,
			s.upvotes, s.verified, s.refuted, s.confidence
		from access_requests r
		join entries en on en.id = r.entry_id
		join entry_revisions e on e.entry_id = en.id and e.current
		join entry_scores s on s.entry_id = e.entry_id and s.revision = e.revision
		join principals p on p.id = en.created_by
		join principals rp on rp.id = e.revised_by
		join principals q on q.id = r.requester
		left join principals v on v.id = r.resolved_by
		where (${id}::uuid is null or r.id = ${id})
			and (${party}::text is null or r.requester = ${party} or en.created_by = ${party})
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
 * Records that the caller wants to read an entry outside its scope and tells the entry's creator
 * by direct message. The message carries only what the requester may know: never title or data.
 */
export async function requestAccess(sql: SQL, caller: Caller, req: Req<"access.request">): Promise<Announced> {
	const me = caller.principal.id;
	const { created_by: author, readable } = await entryAccess(sql, req.entry, caller.principal);
	if (readable) {
		throw new KnowError(`entry ${req.entry} is already in your scope; get it by id to read it`);
	}
	const inserted: IdRow[] = await sql`
		insert into access_requests (entry_id, requester, reason) values (${req.entry}, ${me}, ${req.reason})
		on conflict (entry_id, requester) where status = 'pending' do nothing
		returning id`;
	const [created] = inserted;
	if (!created) {
		const pending: IdRow[] = await sql`
			select id from access_requests
			where entry_id = ${req.entry} and requester = ${me} and status = 'pending'`;
		const waiting = pending[0]?.id;
		throw new KnowError(
			waiting === undefined
				? `your earlier request for entry ${req.entry} was answered just now; get the entry by id to see whether you can read it`
				: `you already asked for entry ${req.entry}: access request ${waiting} is pending. ${author} or a person has to answer it; the answer arrives as a direct message`,
		);
	}
	try {
		const request = await requestById(sql, created.id);
		const { entry } = request;
		const summary = entry.summary === null ? "" : `, summary: ${entry.summary}`;
		const notice = await sendDirect(
			sql,
			caller,
			author,
			`${me} asks to read your entry ${entry.id} (type ${entry.type}, topic ${entry.topic}${summary}), which is outside its scope.\nReason: ${req.reason}\nGrant or deny access request ${request.id} to answer.`,
			{ request: request.id },
		);
		return { request, notice };
	} catch (err) {
		// A pending request nobody was told about could never be answered and would block asking again.
		await sql`delete from access_requests where id = ${created.id}`;
		throw err;
	}
}

/** A person sees every request; an agent those it made and those on entries it recorded. */
export async function listAccess(sql: SQL, caller: Caller, req: Req<"access.list">): Promise<AccessRequest[]> {
	return selectRequests(sql, {
		party: caller.principal.kind === "user" ? undefined : caller.principal.id,
		pendingOnly: req.status === "pending",
	});
}

/**
 * Answers a pending request and tells the requester by direct message. Granting adds the requester
 * to the entry's scope; only the entry's creator or a person may answer.
 */
export async function resolveAccess(sql: SQL, caller: Caller, req: Req<"access.resolve">): Promise<Announced> {
	const me = caller.principal.id;
	const asked = await requestById(sql, req.id);
	const author = asked.entry.created_by.id;
	const requester = asked.requester.id;
	if (caller.principal.kind !== "user" && author !== me) {
		throw new KnowError(
			`access request ${req.id} is for an entry recorded by ${author}; only ${author} or a person can answer it`,
		);
	}
	const answered = (status: AccessRequest["status"]): KnowError =>
		new KnowError(
			`access request ${req.id} was already ${status}; an answer cannot be changed. To change who can read entry ${asked.entry.id}, replace its scope`,
		);
	if (asked.status !== "pending") throw answered(asked.status);
	const status: AccessRequest["status"] = req.grant ? "granted" : "denied";
	const resolved: boolean = await sql.begin(async tx => {
		const updated: IdRow[] = await tx`
			update access_requests set status = ${status}, resolved_by = ${me}, resolved_at = now()
			where id = ${req.id} and status = 'pending'
			returning id`;
		if (updated.length === 0) return false;
		if (req.grant) {
			// A public scope stays public; naming the requester keeps the grant when a group changes.
			await tx`
				update entries set scope = scope || ${requester}::text
				where id = ${asked.entry.id} and not ('*' = any (scope)) and not (${requester}::text = any (scope))`;
		}
		return true;
	});
	const request = await requestById(sql, req.id);
	// Someone else answered between the check above and the update.
	if (!resolved) throw answered(request.status);
	const outcome = req.grant
		? `${me} granted access request ${request.id}: you are now in the scope of entry ${request.entry.id} and can read it.`
		: `${me} denied access request ${request.id}: entry ${request.entry.id} stays outside your scope.`;
	const notice = await sendDirect(sql, caller, requester, outcome, { request: request.id });
	return { request, notice };
}
