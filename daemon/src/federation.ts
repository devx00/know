/**
 * Knowledge across instances. Nothing is replicated: an instance answers what the principals of a
 * linked instance ask of its entries, under its own tier and grants for them, and asks the same of
 * others on behalf of its own. An entry lives on one instance (its home); a copy made by import is
 * a separate entry that remembers where it came from.
 */

import {
	ANY_TYPE,
	type Entry,
	type EntryDetail,
	type EntryHead,
	type EntryResult,
	type EntryRevision,
	type EntryScore,
	type EntryStub,
	type InstanceAnswer,
	isUuid,
	type LinkedEntry,
	PEER_ENTRY_OPS,
	principalHandle,
	type PeerEntryRequest,
	type PeerNotice,
	type PeerPrincipal,
	type PeerRequest,
	type PeerResults,
	type Principal,
	type Proposal,
	type Request,
	type Results,
	type TagCount,
	type TopicCount,
	type TypeDef,
} from "@know/protocol";
import type { SQL } from "bun";
import type { Caller } from "./caller.ts";
import * as channels from "./channels.ts";
import { actorOf, explain, learn, linkedPeer, type Peering, takeNotice, tell, unusable, vouchedIn } from "./crossing.ts";
import * as inbox from "./inbox.ts";
import { LinkFailure, PeerRefusal } from "./link.ts";
import { nudge } from "./nudging.ts";
import * as peers from "./peers.ts";
import { PeerError, type PeerRow } from "./peers.ts";
import { record } from "./recording.ts";
import { normalizeScope, principalsMatching } from "./scopes.ts";
import * as store from "./store.ts";
import { KnowError } from "./store.ts";

type Req<O extends Request["op"]> = Extract<Request, { op: O }>;
type PeerReq<O extends PeerRequest["op"]> = Extract<PeerRequest, { op: O }>;

// ─── Answering a peer ───────────────────────────────────────────────────────────────────────

const CARRIED: readonly string[] = PEER_ENTRY_OPS;

/** What answering a carried request needs to know about who asks. */
interface Asker {
	me: peers.Instance;
	peer: PeerRow;
	actor: Principal;
	/** The peer op being answered, which is what a refusal of it is logged as. */
	wire: PeerRequest["op"];
	/** The client op carried, for the log. */
	op: string;
}

/** The grant that covers `need`, or the refusal for want of it; `what` completes "... to <what>". */
async function requireGrant(sql: SQL, asker: Asker, need: peers.Need, what: string): Promise<Extract<peers.Verdict, { allowed: true }>> {
	const { me, peer, actor } = asker;
	const verdict = await peers.judge(sql, peer, actor.id, need);
	if (verdict.allowed) return verdict;
	const expired = verdict.code === "expired";
	const at = verdict.expired?.toISOString();
	await peers.logUse(sql, {
		peer: peer.id,
		principal: actor.id,
		op: asker.wire,
		detail: asker.op,
		allowed: false,
		reason: expired ? `the grant to ${what} expired at ${at}` : `no grant to ${what}`,
	});
	throw new PeerError(
		expired ? "expired" : "not_granted",
		`${expired ? `the grant that let you ${what} on ${me.name} expired at ${at}` : `${me.name} has not granted your instance to ${what}`}. Its owner can grant it (peer.grant there); peer.granted shows what it lets you do now. Tell the person you work for`,
	);
}

/**
 * Refuses an entry a peer's principal named and may not read. One answer for an entry outside its
 * grant and for no entry at all, so that an id tells it nothing.
 */
async function hidden(sql: SQL, asker: Asker, id: string): Promise<never> {
	await peers.logUse(sql, {
		peer: asker.peer.id,
		principal: asker.actor.id,
		op: asker.wire,
		detail: `${asker.op} ${id}`,
		allowed: false,
		reason: "no such entry in the granted scopes",
	});
	throw new PeerError(
		"not_granted",
		`${asker.me.name} holds no entry ${id} that it lets you read: there is none, or it is outside the scopes granted to you (peer.granted shows them)`,
	);
}

/** Row shape of the lookup in {@link standingOf}. */
interface StandingRow {
	scope: string[];
	revision: number;
	readable: boolean;
}

/** An entry's scope and current revision and whether the asker may read it; refuses when it may not. */
async function standingOf(sql: SQL, asker: Asker, id: string): Promise<StandingRow> {
	const rows: StandingRow[] = await sql`
		select en.scope, e.revision,
			know_can_read_entry(en.scope, en.created_by, en.id, en.type_name, ${asker.actor.id}::uuid) as readable
		from entries en join entry_revisions e on e.entry_id = en.id and e.current
		where en.id = ${id}::uuid`;
	const [row] = rows;
	// A `mine` peer is told apart what a local principal is: unknown, or outside its scope.
	if (!row?.readable && asker.peer.tier !== "mine") return hidden(sql, asker, id);
	if (!row) throw store.unknownEntry(id);
	return row;
}

/**
 * The filters of a carried search, for the asker: a `mine` peer searches by scope as a local
 * principal does; any other finds exactly what its grants let it read, and names only those scopes.
 */
async function filterFor(
	sql: SQL,
	asker: Asker,
	r: Extract<PeerEntryRequest, { op: "entry.query" | "entry.topics" | "entry.tags" }>,
): Promise<store.EntryFilter> {
	const { me, peer, actor } = asker;
	const filter: store.EntryFilter = {
		types: store.alternatives(r.type),
		topic: r.topic,
		tags: r.tags,
		text: r.text,
		where: r.where,
		linksTo: r.links_to,
		linkedFrom: r.linked_from,
		includeRetired: r.include_retired,
		notes: r.notes,
		minConfidence: r.min_confidence,
		writers: await principalsMatching(sql, r),
		onBranch: r.on_branch,
		reader: actor,
	};
	if (peer.tier === "mine") return { ...filter, search: { scopes: r.scopes, addScopes: r.add_scopes } };
	await requireGrantedScopes(sql, asker, r.scopes ?? r.add_scopes ?? []);
	// Out of its grant nothing exists for it: no stubs, no counts.
	return { ...filter, inScopes: r.scopes, readableOnly: true, readableWalks: true };
}

/** Refuses a request that names scopes the asker's grant does not cover; a `mine` peer names none of this. */
async function requireGrantedScopes(sql: SQL, asker: Asker, named: string[]): Promise<void> {
	const { me, peer, actor } = asker;
	const readable = (await peers.grantedTo(sql, peer, actor.id))?.read ?? [];
	const missing = readable === "all" ? [] : named.filter(scope => !readable.includes(scope));
	if (missing.length === 0) return;
	await peers.logUse(sql, {
		peer: peer.id,
		principal: actor.id,
		op: asker.wire,
		detail: `${asker.op} in ${missing.join(", ")}`,
		allowed: false,
		reason: "scopes outside the grant",
	});
	throw new PeerError(
		"not_granted",
		`${me.name} does not let you read ${missing.join(", ")}: the scopes granted to you there are ${readable === "all" ? "all" : readable.join(", ")}. Leave \`scopes\` out to search everything you may read there`,
	);
}

/** What became of a carried write. */
interface Written {
	put: Results["entry.put"];
	/** The grant that allowed it; null for a `mine` peer. */
	grant: string | null;
	/** What was posted in the writer's name: a proposal, announced to who may decide it. */
	notices: PeerNotice[];
}

/** Row shape of the lookup in {@link answerPut}. */
interface DeciderRow {
	decider: string | null;
}

async function answerPut(ctx: Peering, asker: Asker, caller: Caller, r: Req<"entry.put">): Promise<Written> {
	const { sql, hub } = ctx;
	const { me, peer, actor } = asker;
	// A branch mark and pointers to other scopes are the writer's instance's matters.
	const put: Req<"entry.put"> = { ...r, origin: undefined, related_scopes: undefined };
	let proposed = false;
	let grant: string | null = null;
	let base: number | null = null;
	let proposalScope: string[] = [];
	if (peer.tier !== "mine") {
		if (r.update) {
			if (r.id === undefined) {
				throw new PeerError("refused", `name the entry to revise on ${me.name} by its \`id\`; a key in \`data\` finds entries only on your own instance`);
			}
			const target = await standingOf(sql, asker, r.id);
			const verdict = await requireGrant(sql, asker, { writeAny: target.scope }, `revise entries in ${target.scope.join(", ")}`);
			proposed = verdict.mode === "proposed";
			grant = verdict.grant;
			base = target.revision;
			proposalScope = target.scope;
		} else {
			const writable = (await peers.grantedTo(sql, peer, actor.id))?.write ?? [];
			if (r.scope === undefined && writable !== "all" && writable.length !== 1) {
				if (writable.length === 0) await requireGrant(sql, asker, { writeAll: ["*"] }, "record entries");
				throw new PeerError(
					"refused",
					`say which scope of ${me.name} the entry is for: it lets you record in ${writable.join(", ")}, so pass \`scope\` with one or more of these`,
				);
			}
			put.scope = await normalizeScope(sql, r.scope ?? (writable === "all" ? ["*"] : writable));
			const verdict = await requireGrant(sql, asker, { writeAll: put.scope }, `record entries in ${put.scope.join(", ")}`);
			proposed = verdict.mode === "proposed";
			grant = verdict.grant;
			proposalScope = put.scope;
		}
	}
	if (!proposed) {
		const { entry, outcome, notify, hints } = await store.putEntry(sql, caller, put);
		if (notify && outcome !== "unchanged") hub.publish({ kind: "entry", entry });
		// A write carried from a peer is a write here, and this instance's own subscribers hear of it.
		if (outcome !== "unchanged") nudge(ctx, entry);
		return { put: { id: entry.id, seq: entry.seq, revision: entry.revision, outcome, hints }, grant, notices: [] };
	}
	// Checked now, so that the proposer learns at once what could never be accepted.
	await store.putDraft(sql, put);
	const id = crypto.randomUUID();
	const entry = r.id ?? crypto.randomUUID();
	await sql`
		insert into proposals (id, peer, incoming, proposer, entry_id, base_revision, put, scope)
		values (${id}::uuid, ${peer.id}, true, ${actor.id}::uuid, ${entry}::uuid, ${base}, ${JSON.stringify(put)}::text::jsonb,
			${sql.array(proposalScope, "TEXT")})`;
	// Told to one who may decide it: whoever first recorded the entry, if that is a principal of
	// this instance, and else the person whose grant asks for proposals.
	const deciders: DeciderRow[] = await sql`
		select coalesce(
			(select en.created_by from entries en join principals p on p.id = en.created_by
				where en.id = ${entry}::uuid and p.home is null),
			(select g.created_by from peer_grants g where g.id = ${grant}::uuid)) as decider`;
	const decider = deciders[0]?.decider ?? null;
	const notices: PeerNotice[] = [];
	if (decider !== null) {
		const what = r.update ? `a change to entry ${entry} "${r.title}": ${r.change}` : `a new entry "${r.title}" in ${proposalScope.join(", ")}`;
		const body = `${actor.handle} proposes ${what}. Nothing is recorded until it is accepted: read it (proposal.list${r.update ? ", and entry.get for the entry as it is" : ""}) and answer with proposal.resolve, id ${id}.`;
		const notice = { to: decider, id: crypto.randomUUID(), body };
		await takeNotice(ctx, actor, decider, notice, {});
		notices.push(notice);
	}
	inbox.notifyProposal(ctx, { id, from: actor, entry, title: r.title, change: r.update ? (r.change ?? "") : null, pending: true, at: new Date().toISOString() });
	return { put: { id: entry, seq: 0, revision: (base ?? 0) + 1, outcome: "proposed", hints: [], proposal: id }, grant, notices };
}

/** Answers `peer.entry`: one request of the client protocol, for a principal of a linked instance. */
export async function answerEntry(ctx: Peering, me: peers.Instance, peer: PeerRow, req: PeerReq<"peer.entry">): Promise<PeerResults["peer.entry"]> {
	const { sql } = ctx;
	const actor = await actorOf(sql, peer, req);
	if (!CARRIED.includes(req.request.op)) {
		throw new PeerError("unsupported", `peer.entry carries ${CARRIED.join(", ")}, not ${req.request.op}`);
	}
	const r = req.request as PeerEntryRequest;
	if ("instance" in r && r.instance !== undefined) {
		throw new PeerError("bad_request", "a carried request is answered by the instance it is sent to and names no `instance`: nothing is forwarded on");
	}
	const asker: Asker = { me, peer, actor, wire: req.op, op: r.op };
	const caller: Caller = { session: peers.remoteSession(actor.id), principal: actor };
	const writes = r.op === "entry.put";
	let grant = writes ? null : (await requireGrant(sql, asker, { read: true }, "read its entries")).grant;
	let result: unknown;
	let mentioned: Principal[] = [];
	let notices: PeerNotice[] = [];
	let detail: string = r.op;
	try {
		switch (r.op) {
			case "type.get":
				result = await store.getType(sql, r.name, r.version);
				break;
			case "entry.query": {
				const ranked = r.semantic !== undefined || r.text !== undefined;
				const entries = await store.selectEntries(sql, {
					...(await filterFor(sql, asker, r)),
					semantic: r.semantic,
					minSimilarity: r.min_similarity,
					order: r.order ?? (ranked ? "relevance" : "newest"),
					limit: r.limit,
				});
				mentioned = entries.flatMap(entry => [entry.created_by, entry.revised_by]);
				detail = `${r.op}: ${entries.length} returned`;
				result = entries;
				break;
			}
			case "entry.topics":
				result = await store.topicCounts(sql, await filterFor(sql, asker, r));
				break;
			case "entry.tags":
				result = await store.tagCounts(sql, await filterFor(sql, asker, r));
				break;
			case "entry.get": {
				await standingOf(sql, asker, r.id);
				const entry = await store.getEntry(sql, caller, r.id, r.revision);
				mentioned = [entry.created_by, entry.revised_by, ...(entry.restricted ? [] : entry.assessments.map(assessment => assessment.by))];
				detail = `${r.op} ${r.id}`;
				result = entry;
				break;
			}
			case "entry.history": {
				// History has no stub shape. Check current entry visibility and read entitlement
				// in the retrieval snapshot, not just in the earlier request-level grant check.
				const revisions = await store.entryHistory(sql, caller, r.id, peer.id);
				if (revisions.length === 0) return hidden(sql, asker, r.id);
				mentioned = revisions.flatMap(revision => [revision.revised_by, ...(revision.curated_by ? [revision.curated_by] : [])]);
				detail = `${r.op} ${r.id}`;
				result = revisions;
				break;
			}
			case "entry.links": {
				await standingOf(sql, asker, r.id);
				const links = await store.entryLinks(sql, caller, r);
				const shown = peer.tier === "mine" ? links : links.filter(link => !link.entry.restricted);
				mentioned = shown.flatMap(link => [link.entry.created_by, link.entry.revised_by]);
				detail = `${r.op} ${r.id}`;
				result = shown;
				break;
			}
			case "entry.upvote":
				await standingOf(sql, asker, r.id);
				detail = `${r.op} ${r.id}`;
				result = await store.upvoteEntry(sql, caller, r);
				break;
			case "entry.assess":
				await standingOf(sql, asker, r.id);
				detail = `${r.op} ${r.id}: ${r.verdict}`;
				result = await store.assessEntry(sql, caller, r);
				break;
			case "entry.put": {
				const written = await answerPut(ctx, asker, caller, r);
				detail = `${r.op} ${written.put.id}: ${written.put.outcome}`;
				grant = written.grant;
				notices = written.notices;
				result = written.put;
				break;
			}
		}
	} catch (err) {
		if (!(err instanceof KnowError)) throw err;
		// Allowed, and turned down by the rules every writer and reader here is under.
		await peers.logUse(sql, { peer: peer.id, principal: actor.id, op: req.op, detail, allowed: false, reason: err.message.slice(0, 300) });
		throw new PeerError("refused", err.message);
	}
	await peers.logUse(sql, { peer: peer.id, principal: actor.id, op: req.op, detail, allowed: true, grant });
	const named = [...mentioned.map(principal => principal.id), ...notices.map(notice => notice.to)];
	return { result, principals: await peers.describePrincipals(sql, me.id, [...new Set(named)], true), notices };
}

/**
 * Answers `peer.feed`: the next page of this instance's entry log for one subscription of the
 * asking instance, in one order over new revisions and scope changes alike.
 *
 * A page holds up to `limit` entries the asker gets. It is empty only when nothing it may read is
 * left behind its cursor, and then `more` is false; `more: true` says the next request carries at
 * least one entry. A withdrawal is content of a page like an entry is, so a page may carry
 * nothing but `withdrawn` ids. When nothing readable changed the cursor stays where it was:
 * moving it over changes the asker may not read would tell it that they happened, and at which
 * position.
 *
 * The feed narrows the read filter itself rather than inheriting a search's, and the first part of
 * that is what made the design's first draft unsafe:
 *
 * - `readableOnly`, for **every** tier: `filterFor` returns for a `mine` peer without it, which
 *   for a search only decides stub or content, but for a feed would decide what is copied. An
 *   entry the asker may see only as a stub is left out of the page altogether, since a copy
 *   carries content and a stub is not something to write one from.
 * - `readableOnly` is a **no-op for a principal of kind `user`**, and deliberately so:
 *   `know_reader_keys` answers null for a person (`019_federation.sql`), so `know_admits` holds
 *   for every entry. A restricted entry therefore is in a `mine` feed asked on a person's behalf,
 *   as it is in `entry.get` and `know import` for that person today. What keeps it restricted is
 *   the scope the copy is written with on the receiver, which keeps the source's selectors
 *   verbatim — not this filter.
 * - a copy (an entry with an `entry_origins` row) is never served on: two subscriptions pointing
 *   each way would otherwise feed an entry back to the instance it came from, where the import
 *   path refuses it for ever.
 * - a note is not served at all: notes do not replicate (`docs/replication.md`).
 */
export async function answerFeed(ctx: Peering, me: peers.Instance, peer: PeerRow, req: PeerReq<"peer.feed">): Promise<PeerResults["peer.feed"]> {
	const { sql } = ctx;
	const actor = await actorOf(sql, peer, req);
	const asker: Asker = { me, peer, actor, wire: req.op, op: req.op };
	// A feed is a standing arrangement, not one read: the source keeps a record of what it served
	// this subscription and will nudge the instance that asked. It serves one only to an instance
	// that reports it does replication, and says which capability is missing when it does not.
	const lacks = peers.lacking(peer, "peer.feed");
	if (lacks !== null) {
		await peers.logUse(sql, { peer: peer.id, principal: actor.id, op: req.op, detail: null, allowed: false, reason: `it does not report \`${lacks}\`` });
		throw new PeerError(
			"unsupported",
			`${me.name} serves a feed only to an instance that does \`${lacks}\`, and yours last reported that it does not: it runs a build from before replication, or the two have not told each other what they speak since it was updated (peer.identity does that). Nothing was served`,
		);
	}
	const grant = (await requireGrant(sql, asker, { read: true }, "read its entries")).grant;
	// `scopes` left out is everything the asker may read, which is what the filter below answers
	// anyway; naming scopes outside the grant is refused as it is for a search.
	if (peer.tier !== "mine") await requireGrantedScopes(sql, asker, req.scopes ?? []);
	const scopes = req.scopes ?? null;
	const since = req.since ?? 0;
	// One answer is one transaction: what the page serves, what it withdraws and where the cursor
	// lands are read and written under one snapshot, so a grant changing while this runs is
	// weighed whole by this answer or whole by the next.
	const served = await sql.begin(async tx => {
		const feed = await peers.feedRecord(tx, peer.id, actor.id, req.subscription, scopes);
		// One more than asked for, to tell whether anything is behind the page.
		const window = await store.feedWindow(tx, { reader: actor, scopes: req.scopes, since, limit: req.limit + 1 });
		const more = window.length > req.limit;
		const page = more ? window.slice(0, req.limit) : window;
		const cursor = page.at(-1)?.position ?? since;
		// What the subscription holds and may no longer read, or no longer asks for: a scope change
		// moves a position and a grant ending moves none, so the served set is weighed, not the log.
		const withdrawn = await peers.servedLost(tx, feed.id, actor.id, scopes);
		await peers.forgetServed(tx, feed.id, withdrawn);
		await peers.recordServed(tx, feed.id, page.map(row => row.id));
		await peers.feedServed(tx, feed.id, cursor);
		const found =
			page.length === 0
				? []
				: await store.selectEntries(tx, { reader: actor, readableOnly: true, seqs: page.map(row => row.seq), order: "newest", limit: page.length });
		const order = new Map(page.map((row, at) => [row.id, at]));
		const entries = found
			.filter((entry): entry is Entry => !entry.restricted)
			.sort((one, other) => (order.get(one.id) ?? 0) - (order.get(other.id) ?? 0));
		return { entries, withdrawn, cursor, more };
	});
	const { entries, withdrawn, cursor, more } = served;
	const named = entries.flatMap(entry => [entry.created_by.id, entry.revised_by.id]);
	await peers.logUse(sql, {
		peer: peer.id,
		principal: actor.id,
		op: req.op,
		detail: `${entries.length} served, ${withdrawn.length} withdrawn, to ${cursor}`,
		allowed: true,
		grant,
	});
	return { entries, withdrawn, cursor, more, principals: await peers.describePrincipals(sql, me.id, [...new Set(named)], true) };
}

// ─── Asking a peer ──────────────────────────────────────────────────────────────────────────

/** A peer's answer to a carried request, and how the principals in it read here. */
interface Answer {
	result: unknown;
	/** A principal as this instance knows it; one it cannot know (of a third instance) as the peer described it. */
	local: (principal: Principal) => Principal;
	/** What the peer posted in the caller's name, to principals of its own that are known here now. */
	notices: PeerNotice[];
}

/**
 * Sends one request of the client protocol to a peer, as the caller. The principals of the peer
 * that its answer mentions become known here. Throws what `link.send` throws.
 */
async function ask(ctx: Peering, caller: Caller, peer: PeerRow, request: PeerEntryRequest, budgetMs?: number): Promise<Answer> {
	const { sql, link } = ctx;
	const own = await peers.requireInstance(sql);
	const answer = (await link.send(
		peer.id,
		"link",
		{
			op: "peer.entry",
			request,
			as: caller.principal.id,
			principals: await peers.describePrincipals(sql, own.id, [caller.principal.id], true),
		},
		peer,
		budgetMs,
	)) as Partial<PeerResults["peer.entry"]> | null;
	const described = vouchedIn(answer?.principals ?? [], peer.name);
	await learn(
		sql,
		peer,
		described.filter(principal => principal.home === peer.id),
	);
	const known = new Map((await peers.principalsById(sql, described.map(principal => principal.id))).map(principal => [principal.id, principal]));
	const told = new Map(described.map((principal): [string, PeerPrincipal] => [principal.id, principal]));
	const posted: unknown[] = Array.isArray(answer?.notices) ? answer.notices : [];
	return {
		result: answer?.result,
		// Only to principals of the peer itself: it speaks for nobody else's.
		notices: posted.filter(
			(notice): notice is PeerNotice =>
				typeof notice === "object" &&
				notice !== null &&
				"to" in notice &&
				typeof notice.to === "string" &&
				known.get(notice.to)?.home === peer.id &&
				"id" in notice &&
				typeof notice.id === "string" &&
				isUuid(notice.id) &&
				"body" in notice &&
				typeof notice.body === "string" &&
				notice.body !== "",
		),
		local: principal => {
			const here = known.get(principal.id);
			if (here) return here;
			const said = told.get(principal.id);
			// Never as one of this instance's own: a principal it does not know is not that.
			const home = said === undefined || said.home === own.id ? peer.id : said.home;
			const at = home === peer.id ? peer.name : home.slice(0, 12);
			const kind = said?.kind ?? principal.kind;
			const project = said?.project ?? principal.project;
			const name = said?.name ?? principal.name;
			return {
				id: principal.id,
				handle: `${principalHandle(kind === "agent" && project !== null ? { kind, project, name } : { kind: "user", name })}@${at}`,
				kind,
				project,
				name,
				owner: said?.owner ?? principal.owner,
				home,
			};
		},
	};
}

/** An entry of a peer's answer as this instance shows it: at home there, written by principals as known here. */
function abroad<E extends EntryHead>(entry: E, peer: PeerRow, answer: Answer): E {
	return { ...entry, home: peer.id, created_by: answer.local(entry.created_by), revised_by: answer.local(entry.revised_by) };
}

/** The list a peer's answer should be, or an error when it is not one. */
function listOf<T>(result: unknown, peer: PeerRow): T[] {
	if (!Array.isArray(result)) throw unusable(peer.name, "its answer is not the list that was asked for");
	return result;
}

/** The object a peer's answer should be, or an error when it is not one. */
function objectOf<T>(result: unknown, peer: PeerRow): T {
	if (typeof result !== "object" || result === null || Array.isArray(result)) {
		throw unusable(peer.name, "its answer is not of the shape that was asked for");
	}
	return result as T;
}

/** Asks the linked instance `instance`, for a client op that names one; failures are put as the client is told them. */
async function carry(ctx: Peering, caller: Caller, instance: string, request: PeerEntryRequest, doing: string): Promise<Answer & { peer: PeerRow }> {
	const peer = await linkedPeer(ctx.sql, instance);
	try {
		return { ...(await ask(ctx, caller, peer, request)), peer };
	} catch (err) {
		throw explain(err, peer.name, doing);
	}
}

export async function getEntry(ctx: Peering, caller: Caller, instance: string, req: Req<"entry.get">): Promise<EntryDetail | EntryStub> {
	const answer = await carry(ctx, caller, instance, { ...req, instance: undefined }, `reading entry ${req.id}`);
	const entry = abroad(objectOf<EntryDetail | EntryStub>(answer.result, answer.peer), answer.peer, answer);
	if (entry.restricted) return entry;
	return { ...entry, assessments: entry.assessments.map(assessment => ({ ...assessment, by: answer.local(assessment.by) })) };
}

export async function entryHistory(ctx: Peering, caller: Caller, instance: string, req: Req<"entry.history">): Promise<EntryRevision[]> {
	const answer = await carry(ctx, caller, instance, { ...req, instance: undefined }, `reading the history of entry ${req.id}`);
	return listOf<EntryRevision>(answer.result, answer.peer).map(revision => ({
		...revision,
		revised_by: answer.local(revision.revised_by),
		...(revision.curated_by ? { curated_by: answer.local(revision.curated_by) } : {}),
	}));
}

export async function entryLinks(ctx: Peering, caller: Caller, instance: string, req: Req<"entry.links">): Promise<LinkedEntry[]> {
	const answer = await carry(ctx, caller, instance, { ...req, instance: undefined }, `reading the links of entry ${req.id}`);
	return listOf<LinkedEntry>(answer.result, answer.peer).map(link => ({ ...link, entry: abroad(link.entry, answer.peer, answer) }));
}

export async function topicCounts(ctx: Peering, caller: Caller, instance: string, req: Req<"entry.topics">): Promise<TopicCount[]> {
	const answer = await carry(ctx, caller, instance, { ...req, instance: undefined }, "counting its topics");
	return listOf<TopicCount>(answer.result, answer.peer);
}

export async function tagCounts(ctx: Peering, caller: Caller, instance: string, req: Req<"entry.tags">): Promise<TagCount[]> {
	const answer = await carry(ctx, caller, instance, { ...req, instance: undefined }, "counting its tags");
	return listOf<TagCount>(answer.result, answer.peer);
}

export async function upvoteEntry(ctx: Peering, caller: Caller, instance: string, req: Req<"entry.upvote">): Promise<EntryScore> {
	const answer = await carry(ctx, caller, instance, { ...req, instance: undefined }, `the upvote of entry ${req.id}`);
	return objectOf<EntryScore>(answer.result, answer.peer);
}

export async function assessEntry(ctx: Peering, caller: Caller, instance: string, req: Req<"entry.assess">): Promise<EntryScore> {
	const answer = await carry(ctx, caller, instance, { ...req, instance: undefined }, `the assessment of entry ${req.id}`);
	return objectOf<EntryScore>(answer.result, answer.peer);
}

/**
 * Records on another instance. What it holds as a proposal is remembered here, so that the
 * proposer can see where it stands and the answer to it can be believed.
 */
export async function putEntry(ctx: Peering, caller: Caller, instance: string, req: Req<"entry.put">): Promise<Results["entry.put"]> {
	const { sql, hub } = ctx;
	const put: Req<"entry.put"> = { ...req, instance: undefined, origin: undefined, related_scopes: undefined };
	const answer = await carry(ctx, caller, instance, put, req.update ? `the update of entry ${req.id ?? "(by key)"}` : "recording the entry");
	const result = objectOf<Results["entry.put"]>(answer.result, answer.peer);
	if (result.outcome === "proposed" && typeof result.proposal === "string") {
		await sql`
			insert into proposals (id, peer, incoming, proposer, entry_id, base_revision, put)
			values (${result.proposal}::uuid, ${answer.peer.id}, false, ${caller.principal.id}::uuid, ${result.id}::uuid,
				${req.update ? result.revision - 1 : null}, ${JSON.stringify(put)}::text::jsonb)
			on conflict (id) do nothing`;
	}
	// This instance's copy of what the other one posted in the caller's name, so that an answer
	// in that conversation has a channel to arrive in.
	for (const notice of answer.notices) {
		hub.publish({ kind: "message", ...(await channels.sendDirect(sql, caller, notice.to, notice.body, undefined, notice.id)) });
	}
	return result;
}

// ─── The federated query ────────────────────────────────────────────────────────────────────

/** How long an instance that did not answer is left out of searches that did not name it. */
const AWAY_MS = 60_000;
/** Until when, by instance id. In memory: it is a courtesy to the next searches, not a fact worth keeping. */
const away = new Map<string, number>();

/** One instance's part in a federated query. */
interface Part {
	answer: InstanceAnswer;
	entries: EntryResult[];
}

async function askPart(ctx: Peering, caller: Caller, peer: PeerRow, query: Req<"entry.query">, waitMs: number, named: boolean): Promise<Part> {
	const part = (status: InstanceAnswer["status"], error: string | null, entries: EntryResult[], ms: number): Part => ({
		answer: { instance: peer.id, name: peer.name, status, entries: entries.length, error, ms },
		entries,
	});
	if (!named && (away.get(peer.id) ?? 0) > Date.now()) {
		return part("skipped", "it could not be reached a moment ago; name it in `instances` to ask it now", [], 0);
	}
	const started = Date.now();
	// The endpoint keeps its own time and may take longer than asked: the search does not.
	const late = Promise.withResolvers<null>();
	const timer = setTimeout(() => late.resolve(null), waitMs + 250);
	const asking = ask(ctx, caller, peer, query, waitMs);
	// Whatever it ends in after the search stopped waiting for it interests nobody.
	asking.catch(() => {});
	try {
		const answer = await Promise.race([asking, late.promise]);
		if (answer === null) {
			away.set(peer.id, Date.now() + AWAY_MS);
			return part("timeout", `no answer within ${waitMs} ms`, [], Date.now() - started);
		}
		away.delete(peer.id);
		const entries = listOf<EntryResult>(answer.result, peer).map(entry => abroad(entry, peer, answer));
		return part("answered", null, entries, Date.now() - started);
	} catch (err) {
		const ms = Date.now() - started;
		if (err instanceof PeerRefusal) return part("refused", err.message, [], ms);
		if (err instanceof LinkFailure) {
			away.set(peer.id, Date.now() + AWAY_MS);
			return part(err.maybeDelivered ? "timeout" : "unreachable", err.message, [], ms);
		}
		// An answer this instance cannot read is that instance's, like a refusal.
		if (err instanceof KnowError) return part("refused", err.message, [], ms);
		throw err;
	} finally {
		clearTimeout(timer);
	}
}

/** `(1 + ln(1 + upvotes)) * (0.5 + confidence)`, as the store ranks by it. */
function weight(entry: EntryResult): number {
	return (1 + Math.log(1 + entry.upvotes)) * (0.5 + entry.confidence);
}

/**
 * `entry.query` here (`here`, which the caller supplies with its own rules) and on linked
 * instances at once; see the op for what is asked of whom and how the answers are merged.
 */
export async function search(
	ctx: Peering,
	caller: Caller,
	req: Req<"entry.search">,
	here: (query: Req<"entry.query">) => Promise<EntryResult[]>,
): Promise<Results["entry.search"]> {
	const { sql } = ctx;
	const { instances, local, wait_ms: waitMs, ...filters } = req;
	const query: Req<"entry.query"> = { ...filters, op: "entry.query" };
	const named = Array.isArray(instances);
	const targets = new Map<string, PeerRow>();
	if (Array.isArray(instances)) {
		for (const ref of instances) {
			const peer = await linkedPeer(sql, ref);
			targets.set(peer.id, peer);
		}
	} else {
		for (const peer of await peers.linkedPeers(sql, instances === "mine" ? "mine" : null)) targets.set(peer.id, peer);
	}
	const [mine, parts] = await Promise.all([
		local ? here(query) : [],
		Promise.all([...targets.values()].map(peer => askPart(ctx, caller, peer, query, waitMs, named))),
	]);
	const lists = [mine, ...parts.map(part => part.entries)];
	let entries: EntryResult[];
	if (req.order === undefined && req.semantic === undefined && req.text !== undefined) {
		// Text ranks are each instance's own and say nothing across instances: they take turns.
		entries = [];
		for (let i = 0; entries.length < req.limit && lists.some(list => i < list.length); i++) {
			for (const list of lists) {
				const entry = list[i];
				if (entry !== undefined) entries.push(entry);
			}
		}
	} else {
		const by: (entry: EntryResult) => number =
			req.order === "top" ? weight : req.order === undefined && req.semantic !== undefined ? entry => entry.similarity ?? -1 : entry => Date.parse(entry.revised_at);
		entries = lists.flat().sort((a, b) => by(b) - by(a));
	}
	return { entries: entries.slice(0, req.limit), instances: parts.map(part => part.answer) };
}

// ─── Import ─────────────────────────────────────────────────────────────────────────────────

/** Row shape of the lookup in {@link importEntry}. */
interface CopyRow {
	instance: string | null;
}

/**
 * The type `name` as this instance has it, defined from the peer's if it has none: after the
 * types its reference fields name, which have to exist before it can be defined. `under`: the
 * types on whose behalf this one is wanted.
 */
export async function adoptType(ctx: Peering, caller: Caller, peer: PeerRow, name: string, version: number | undefined, under: string[]): Promise<TypeDef> {
	const { sql } = ctx;
	try {
		return await store.getType(sql, name);
	} catch (err) {
		if (!(err instanceof KnowError)) throw err;
	}
	if (under.includes(name)) {
		throw new KnowError(
			`the types ${[...under, name].join(" -> ")} of ${peer.name} reference each other in a circle, which cannot be defined here in one step: define them here yourself (type.define, adding the reference in a second version), then import again. Nothing was imported`,
		);
	}
	const asked = await carry(ctx, caller, peer.id, { op: "type.get", name, version }, `reading the type ${name}`);
	const theirs = objectOf<TypeDef>(asked.result, peer);
	for (const ref of Array.isArray(theirs.refs) ? theirs.refs : []) {
		if (ref.type !== ANY_TYPE && ref.type !== name) await adoptType(ctx, caller, peer, ref.type, undefined, [...under, name]);
	}
	await store.defineType(sql, caller, {
		op: "type.define",
		name: theirs.name,
		description: theirs.description,
		schema: theirs.schema,
		key: theirs.key ?? undefined,
		embed: theirs.embed,
		notify: theirs.notify,
	});
	return store.getType(sql, name);
}

/** A peer's definition of a type, to compare with this instance's before anything of it is written. */
export async function peerType(ctx: Peering, caller: Caller, instance: string, name: string, version: number | undefined): Promise<TypeDef> {
	const asked = await carry(ctx, caller, instance, { op: "type.get", name, version }, `reading the type ${name}`);
	return objectOf<TypeDef>(asked.result, asked.peer);
}

/** Copies an entry of a peer here, or brings the copy made earlier up to date. */
export async function importEntry(ctx: Peering, caller: Caller, req: Req<"entry.import">): Promise<Results["entry.import"]> {
	const { sql, hub } = ctx;
	const fetched = await carry(ctx, caller, req.instance, { op: "entry.get", id: req.id }, `reading entry ${req.id}`);
	const { peer } = fetched;
	const original = objectOf<EntryDetail | EntryStub>(fetched.result, peer);
	if (original.restricted) {
		throw new KnowError(`${peer.name} shows you only a stub of entry ${req.id}, and a copy needs its content; ask for access to it there first`);
	}
	if (original.retired) {
		throw new KnowError(`entry ${req.id} is retired on ${peer.name}: what it says no longer holds there, so it is not copied`);
	}
	const type = await adoptType(ctx, caller, peer, original.type, original.version, []);
	const copies: CopyRow[] = await sql`
		select o.instance from entries en left join entry_origins o on o.entry_id = en.id where en.id = ${req.id}::uuid`;
	const [copy] = copies;
	if (copy && copy.instance !== peer.id) {
		throw new KnowError(
			copy.instance === null
				? `entry ${req.id} exists here already and is not a copy of ${peer.name}'s; nothing was imported`
				: `entry ${req.id} is here as a copy from another instance than ${peer.name}; nothing was imported`,
		);
	}
	const update = copy !== undefined;
	if (update && req.scope !== undefined) {
		throw new KnowError(`entry ${req.id} was imported before and keeps the scope it has here: leave \`scope\` out to bring it up to date, and change its scope separately (entry.scope)`);
	}
	const me = caller.principal;
	const scope = update ? [] : await normalizeScope(sql, req.scope ?? (me.kind === "user" || me.project === null ? ["*"] : [`${me.project}/*`]));
	const draft = {
		...store.toDraft(type, 0, "", update ? req.id : null, {
			title: original.title,
			data: original.data,
			topic: original.topic,
			tags: original.tags,
			summary: original.summary,
		}),
		createAs: req.id,
	};
	// Said in the terms of an import; the recording's own check would send the caller looking for
	// entries that are simply not here yet.
	const referenced = [...new Set(draft.links.map(link => link.target))].filter(id => id !== req.id);
	const present: { id: string }[] =
		referenced.length === 0 ? [] : await sql`select id from entries where id = any(${sql.array(referenced, "TEXT")}::text[]::uuid[])`;
	const missing = referenced.filter(id => !present.some(row => row.id === id));
	if (missing.length > 0) {
		const [they, them] = missing.length > 1 ? ["which are", "those"] : ["which is", "that one"];
		throw new KnowError(
			`entry ${req.id} references ${missing.join(", ")}, ${they} not here yet: import ${them} from ${peer.name} first (entry.import with the same \`instance\`), then this one. Nothing was imported`,
		);
	}
	const [written] = await record(sql, caller, {
		type,
		update,
		createMissing: false,
		change: update ? `brought up to date with revision ${original.revision} on ${peer.name}` : null,
		scope,
		relatedScopes: [],
		origin: null,
		// The original writer's word, not the importer's: the importer checked nothing.
		confidence: original.stated,
		toUpdate: `revise that entry instead (entry.put with \`update: true\`), or retire it if ${peer.name}'s is to take its place`,
		drafts: [draft],
	});
	if (!written) throw new Error("recording one draft returned no result");
	// The author and reviser travel with the revision: a re-import of a copy a subscription brought
	// would otherwise show that pass's reviser against this revision.
	await sql`
		insert into entry_origins (entry_id, instance, revision, imported_by, source_author, source_reviser)
		values (${written.id}::uuid, ${peer.id}, ${original.revision}, ${me.id}::uuid, ${original.created_by.handle}, ${original.revised_by.handle})
		on conflict (entry_id) do update
			set revision = excluded.revision, imported_by = excluded.imported_by, imported_at = now(),
				source_author = excluded.source_author, source_reviser = excluded.source_reviser`;
	if (type.notify && written.outcome !== "unchanged") {
		const [entry] = await store.readableRevisions(sql, me, [written.seq]);
		if (entry) hub.publish({ kind: "entry", entry });
	}
	return { id: written.id, seq: written.seq, revision: written.revision, outcome: written.outcome };
}

// ─── Proposals ──────────────────────────────────────────────────────────────────────────────

/** Row shape of the select list in {@link selectProposals}. */
interface ProposalRow {
	id: string;
	peer: string;
	peer_name: string;
	incoming: boolean;
	proposer: Principal;
	entry_id: string;
	base_revision: number | null;
	put: Req<"entry.put">;
	status: Proposal["status"];
	reason: string | null;
	created_at: Date;
	resolver: Principal | null;
	resolved_at: Date | null;
	revision: number | null;
}

function toProposal(r: ProposalRow): Proposal {
	return {
		id: r.id,
		direction: r.incoming ? "received" : "sent",
		peer: { id: r.peer, name: r.peer_name },
		proposer: r.proposer,
		entry: r.entry_id,
		base_revision: r.base_revision,
		put: {
			type: r.put.type,
			topic: r.put.topic,
			// An update that left them out keeps the entry's: the proposal states no tags of its own.
			tags: r.put.tags ?? [],
			title: r.put.title,
			data: r.put.data,
			summary: r.put.summary ?? null,
			scope: r.put.scope ?? null,
			change: r.put.change ?? null,
		},
		status: r.status,
		reason: r.reason,
		created_at: r.created_at.toISOString(),
		resolved_by: r.resolver,
		resolved_at: r.resolved_at?.toISOString() ?? null,
		revision: r.revision,
	};
}

interface ProposalSelection {
	id?: string;
	incoming?: boolean;
	pendingOnly: boolean;
	entry?: string;
	/** Whose view: a person sees all; an agent what it could read of the entry, or what it proposed. Absent: no limit. */
	reader?: Principal;
	limit: number;
}

async function selectProposals(sql: SQL, q: ProposalSelection): Promise<ProposalRow[]> {
	const reader = q.reader === undefined || q.reader.kind === "user" ? null : q.reader.id;
	return sql`
		select o.id, o.peer, pe.name as peer_name, o.incoming, know_principal(p) as proposer, o.entry_id, o.base_revision,
			o.put, o.status, o.reason, o.created_at, case when v.id is not null then know_principal(v) end as resolver,
			o.resolved_at, o.revision
		from proposals o
			join peers pe on pe.id = o.peer
			join principals p on p.id = o.proposer
			left join principals v on v.id = o.resolved_by
		where (${q.id ?? null}::uuid is null or o.id = ${q.id ?? null}::uuid)
			and (${q.incoming ?? null}::boolean is null or o.incoming = ${q.incoming ?? null}::boolean)
			and (not ${q.pendingOnly}::boolean or o.status = 'pending')
			and (${q.entry ?? null}::uuid is null or o.entry_id = ${q.entry ?? null}::uuid)
			and (${reader}::uuid is null
				or (o.incoming and know_can_read(o.scope, null, ${reader}::uuid))
				or (not o.incoming and o.proposer = ${reader}::uuid))
		order by o.created_at desc, o.id
		limit ${q.limit}`;
}

export async function listProposals(sql: SQL, caller: Caller, req: Req<"proposal.list">): Promise<Proposal[]> {
	const rows = await selectProposals(sql, {
		incoming: req.direction === "received",
		pendingOnly: req.status === "pending",
		entry: req.entry,
		reader: caller.principal,
		limit: req.limit,
	});
	return rows.map(toProposal);
}

/** Row shape of the lookup in {@link resolveProposal}. */
interface TargetRow {
	created_by: string;
	revision: number;
}

/**
 * Accepts or rejects a proposal made here, and tells the proposer. Accepting records the write
 * as the proposer's, on the word of the caller, who can read the entry where the proposer might not.
 */
export async function resolveProposal(ctx: Peering, caller: Caller, req: Req<"proposal.resolve">): Promise<Proposal> {
	const { sql, hub } = ctx;
	const me = caller.principal;
	const [row] = await selectProposals(sql, { id: req.id, incoming: true, pendingOnly: false, limit: 1 });
	if (!row) {
		throw new KnowError(`unknown proposal ${req.id}; list the proposals made here (proposal.list) to find the right id. A proposal you sent to another instance is answered there`);
	}
	if (row.status !== "pending") {
		throw new KnowError(`proposal ${req.id} was already ${row.status}${row.resolver ? ` by ${row.resolver.handle}` : ""}; nothing to do`);
	}
	const targets: TargetRow[] = await sql`
		select en.created_by, e.revision from entries en join entry_revisions e on e.entry_id = en.id and e.current
		where en.id = ${row.entry_id}::uuid`;
	const target = row.put.update ? targets[0] : undefined;
	if (me.kind !== "user" && target?.created_by !== me.id) {
		throw new KnowError(
			row.put.update
				? `proposal ${req.id} revises entry ${row.entry_id}, which you did not first record; only its creator or a person can answer it`
				: `proposal ${req.id} would record a new entry, which only a person can accept or reject`,
		);
	}
	if (!req.accept && req.reason === undefined) {
		throw new KnowError("rejecting a proposal needs a `reason`: the proposer is told it, and can only do better knowing why");
	}
	if (req.accept && row.put.update && target?.revision !== row.base_revision) {
		throw new KnowError(
			target === undefined
				? `entry ${row.entry_id} is no longer here, so proposal ${req.id} cannot be applied; reject it with that as the reason`
				: `entry ${row.entry_id} was revised since proposal ${req.id} was written (it is at revision ${target.revision}, the proposal was made against ${row.base_revision}), and accepting it would undo that. Reject it with that as the reason, so that the proposer can redo it on the current revision; or record what you want to keep of it yourself`,
		);
	}
	// Claimed first: of two answers to the same proposal only one applies anything.
	const claimed: unknown[] = await sql`
		update proposals
		set status = ${req.accept ? "accepted" : "rejected"}, reason = ${req.reason ?? null}, resolved_by = ${me.id}::uuid,
			resolved_at = now()
		where id = ${req.id}::uuid and status = 'pending'
		returning id`;
	if (claimed.length === 0) throw new KnowError(`proposal ${req.id} was answered by someone else just now; list proposals to see how`);
	let revision: number | null = null;
	if (req.accept) {
		try {
			const proposer: Caller = { session: peers.remoteSession(row.proposer.id), principal: row.proposer };
			const { entry, outcome, notify } = await store.putEntry(sql, proposer, row.put, {
				createAs: row.put.update ? undefined : row.entry_id,
				acceptedBy: me,
			});
			if (notify && outcome !== "unchanged") hub.publish({ kind: "entry", entry });
			revision = entry.revision;
			await sql`update proposals set revision = ${revision} where id = ${req.id}::uuid`;
		} catch (err) {
			await sql`
				update proposals set status = 'pending', reason = null, resolved_by = null, resolved_at = null
				where id = ${req.id}::uuid`;
			throw err;
		}
	}
	const own = await peers.requireInstance(sql);
	const what = `your proposal for entry ${row.entry_id} "${row.put.title}" on ${own.name}`;
	const body = req.accept
		? `${me.handle} accepted ${what}: it is revision ${revision} of the entry now.${req.reason === undefined ? "" : `\n${req.reason}`}`
		: `${me.handle} rejected ${what}.\nReason: ${req.reason}`;
	const notice = { id: crypto.randomUUID(), body, created_at: new Date().toISOString() };
	// This instance's copy of the conversation; the proposer's instance stores the same message.
	hub.publish({ kind: "message", ...(await channels.sendDirect(sql, caller, row.proposer.id, body, undefined, notice.id)) });
	const peer = await peers.peerById(sql, row.peer);
	if (peer?.status === "accepted") {
		await tell(ctx, peer, {
			op: "peer.proposal",
			proposal: req.id,
			to: row.proposer.id,
			accepted: req.accept,
			reason: req.reason ?? null,
			revision,
			notice,
			as: me.id,
			principals: await peers.describePrincipals(sql, own.id, [me.id], true),
		});
	}
	const [resolved] = await selectProposals(sql, { id: req.id, pendingOnly: false, limit: 1 });
	if (!resolved) throw new Error(`proposal ${req.id} was not read back`);
	inbox.notifyProposal(ctx, {
		id: req.id,
		from: row.proposer,
		entry: row.entry_id,
		title: row.put.title,
		change: row.put.update ? (row.put.change ?? "") : null,
		pending: false,
		at: new Date().toISOString(),
	});
	return toProposal(resolved);
}

/** Answers `peer.proposal`: what became of a proposal a principal of this instance made on the sender. */
export async function answerProposal(ctx: Peering, peer: PeerRow, req: PeerReq<"peer.proposal">): Promise<PeerResults["peer.proposal"]> {
	const { sql } = ctx;
	const actor = await actorOf(sql, peer, req);
	const known: unknown[] = await sql`
		select 1 from proposals
		where id = ${req.proposal}::uuid and not incoming and peer = ${peer.id} and proposer = ${req.to}::uuid`;
	if (known.length === 0) {
		await peers.logUse(sql, { peer: peer.id, principal: actor.id, op: req.op, detail: req.proposal, allowed: false, reason: "no such proposal was sent" });
		throw new PeerError("refused", `this instance sent you no proposal ${req.proposal} by ${req.to}, so there is no outcome to take`);
	}
	await sql`
		update proposals
		set status = ${req.accepted ? "accepted" : "rejected"}, reason = ${req.reason}, resolved_by = ${actor.id}::uuid,
			resolved_at = now(), revision = ${req.revision}
		where id = ${req.proposal}::uuid and status = 'pending'`;
	await takeNotice(ctx, actor, req.to, req.notice, {});
	await peers.logUse(sql, { peer: peer.id, principal: actor.id, op: req.op, detail: `${req.proposal}: ${req.accepted ? "accepted" : "rejected"}`, allowed: true });
	return {};
}
