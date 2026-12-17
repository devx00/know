import {
	CLIENT_PROTOCOL,
	type Identity,
	KNOWD_HANDLE,
	MAIN_AGENT,
	MIN_CLIENT_PROTOCOL,
	NOTE_TYPE,
	type PrincipalInfo,
	parseRequest,
	principalHandle,
	type Request,
	saidLine,
	type ResponseFrame,
	type Results,
	type Task,
} from "@know/protocol";
import type { ServerWebSocket } from "bun";
import * as access from "./access.ts";
import { listActivity } from "./activity.ts";
import * as branches from "./branches.ts";
import type { Caller } from "./caller.ts";
import * as channels from "./channels.ts";
import type { Peering } from "./crossing.ts";
import { connect, migrate } from "./db.ts";
import * as desk from "./desk.ts";
import { startEmbedding } from "./embed.ts";
import * as federation from "./federation.ts";
import { activityFeeds, channelFeed, channelKey, inboxFeed, subscriptionFeed, subscriptionKey } from "./feeds.ts";
import { Hub, type Posted, type Session, sessionClient, sessionState } from "./hub.ts";
import { Link } from "./link.ts";
import { handleMcp } from "./mcp.ts";
import { refusedOrigin, refusedPage } from "./origin.ts";
import * as inbox from "./inbox.ts";
import * as notes from "./notes.ts";
import * as owner from "./owner.ts";
import * as discovery from "./discovery.ts";
import * as nudging from "./nudging.ts";
import * as peering from "./peering.ts";
import * as people from "./people.ts";
import * as peers from "./peers.ts";
import * as replication from "./replication.ts";
import * as scopes from "./scopes.ts";
import * as store from "./store.ts";
import * as tasks from "./tasks.ts";
import * as tasklink from "./tasklink.ts";
import { serveWeb } from "./web.ts";

// Before 1.4, bun hands a `uuid[]` column back as the text `{a,b}` instead of an array, which
// corrupts every row that holds one (channel participants above all). Refuse rather than run.
const MIN_BUN = "1.4.0";
/** Major.minor.patch as one number, so versions compare as numbers rather than as text. */
const ordinal = (version: string): number => {
	const [major = 0, minor = 0, patch = 0] = version.replace(/-.*$/, "").split(".").map(Number);
	return major * 1_000_000 + minor * 1_000 + patch;
};
if (ordinal(Bun.version) < ordinal(MIN_BUN)) {
	throw new Error(`knowd needs bun ${MIN_BUN} or newer; this is ${Bun.version}. Older versions read uuid[] columns wrongly, which breaks channels and the inbox.`);
}

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");
const port = Number(process.env.PORT ?? 7575);

const sql = connect(databaseUrl);
await migrate(sql);
const hub = new Hub();
const link = new Link();
const crossing: Peering = { sql, link, hub };
// Every direct message that commits, by whatever path, is weighed for the inbox of whom it is for.
hub.onDirect = posted => {
	inbox.arrived(crossing, posted).catch(err => console.error("filing a message in the inbox failed:", err));
};
startEmbedding(sql);
// What a stop promised is carried out here, at startup, and not when the link endpoint attaches:
// putting a copy away asks nothing of the instance it came from, and a `hide` subscription that
// stopped while the machine was shutting down would otherwise leave its copies readable by every
// agent here until some peer happened to come back. In this order: certificates that ran out while
// the daemon was down lapse their peers' tier first; then every subscription whose peer is no
// longer linked, or no longer one of the owner's own, is stopped, since the removal or revocation
// that called for it can have committed with the daemon going down before the stop; then copies a
// stop, resume or removal marked and did not finish are brought into line. Begun before knowd
// listens, so that every pass — whoever starts it — is held back until it has succeeded. A
// certificate that could not be settled fails it like any other step: a tier that ought to have
// lapsed is a trust nothing has withdrawn yet, so it is owed again by the reconciling that retries.
// Passes a daemon that went down was in the middle of are forgotten first: nothing is running them.
void replication.reconcile(crossing, async () => {
	await replication.forgetPasses(crossing);
	await people.settleCertificates(crossing);
});

interface Conn {
	/** Set by `hello`. */
	session: Session | null;
	/** Requests on one connection run strictly in arrival order. */
	queue: Promise<void>;
	/** Whether this is `know-link`'s socket (`/link`) rather than a client's. */
	endpoint: boolean;
	/** For `know-link`'s socket, from its first frame on: the state of its attachment. */
	link: peering.LinkConn | null;
}

/**
 * The oldest client protocol this knowd answers. `KNOW_MIN_CLIENT_PROTOCOL` raises it, which the
 * compatibility check uses to show a client being turned away; it can only raise it, never lower
 * it, so the window every interface has to keep ({@link COMPAT_WINDOW}, held by the guard in the
 * protocol) cannot be escaped by an environment variable. Nothing but a check should set it.
 */
const MIN_CLIENT = Math.max(MIN_CLIENT_PROTOCOL, Number(process.env.KNOW_MIN_CLIENT_PROTOCOL) || 0);
/** A request from an identified client. */
type SessionRequest = Exclude<Request, { op: "hello" }>;

async function dispatch(ws: ServerWebSocket<Conn>, req: Request): Promise<Results[Request["op"]]> {
	if (req.op === "hello") {
		if (ws.data.session) throw new store.KnowError("connection is already identified");
		// The version door. A client that sends nothing is every build from before the field: 1.
		const spoken = req.client?.protocol ?? 1;
		if (spoken < MIN_CLIENT) {
			throw new store.KnowError(
				`this knowd speaks version ${CLIENT_PROTOCOL} of the client protocol and answers ${MIN_CLIENT} and up; ${req.client === undefined ? "your client sent no version, which counts as 1" : `your client speaks ${spoken}`}. Nothing was connected. Update the client and try again: the omp extension by updating omp and starting the session again (\`omp --continue\`), the CLI by rebuilding it (\`bun run build:cli\`), the web UI by reloading the page`,
			);
		}
		// A session that names the principal it was given before is that principal under whatever
		// handle it has now; the exclusive rule then starts from that handle, not the declared one.
		const held = await store.heldPrincipal(sql, req);
		const declared: Identity =
			held === null
				? req.identity
				: held.kind === "agent" && held.project !== null
					? { kind: "agent", project: held.project, name: held.name }
					: { kind: "user", name: held.name };
		const identity = req.exclusive ? freeIdentity(declared, req.session) : declared;
		const claimed = principalHandle(identity);
		// Held until the session is registered: two sessions identifying at once must not both get it.
		claiming.add(claimed);
		try {
			// Moved to another handle by the exclusive rule, the session is whoever has that handle.
			const kept = held !== null && claimed === held.handle ? held.id : null;
			const caller = await store.identify(sql, { ...req, identity }, kept);
			const subscriptions = await store.listSubscriptions(sql, caller);
			const memberships = await channels.listMemberships(sql, caller);
			const now = new Date().toISOString();
			const session: Session = {
				caller,
				title: req.title || null,
				cwd: req.cwd ?? null,
				client: sessionClient(req.client, caller.principal.kind),
				workqueue: req.workqueue ?? null,
				workqueueOpen: req.workqueue_open === true,
				state: sessionState(req.state, null, now),
				connectedAt: now,
				send: push => ws.send(JSON.stringify(push)),
				feeds: new Map(),
				closed: false,
				watching: false,
				notifying: false,
				starting: false,
				notes: null,
			};
			ws.data.session = session;
			// A reconnect that carries no title must not erase the one the session gave earlier.
			if (session.title !== null) await scopes.setSessionTitle(sql, caller.session, session.title);
			hub.add(session, [
				...subscriptions.map(sub => subscriptionFeed(sql, caller, sub)),
				...memberships.map(membership => channelFeed(sql, caller, membership)),
				// People are not pushed direct messages: they watch, and see what is unread in the channel list.
				...(caller.principal.kind === "agent" ? [inboxFeed(sql, caller)] : []),
			]);
			await announcePresence(caller.principal.id);
			return {
				principal: caller.principal,
				subscriptions,
				channels: memberships,
				scopes: await scopes.searchScopes(sql, caller.principal),
				protocol: { version: CLIENT_PROTOCOL, min: MIN_CLIENT, client: spoken, stale: spoken < CLIENT_PROTOCOL },
			};
		} finally {
			claiming.delete(claimed);
		}
	}
	const session = ws.data.session;
	if (!session) throw new store.KnowError("send hello first");
	return execute(session, req);
}

/** Handles being given to a session whose `hello` has not finished. */
const claiming = new Set<string>();

/**
 * `identity` itself if no other connected session holds it, else another agent of the project:
 * for the main agent the lowest free number as its name (`know/2`), for any other its name with
 * the lowest free numeric suffix. People are never given another name: a person is one principal on every device.
 */
function freeIdentity(identity: Identity, session: string): Identity {
	if (identity.kind !== "agent") return identity;
	const held = new Set<string>();
	for (const sessions of hub.online().values()) {
		for (const other of sessions) {
			if (other.caller.session !== session) held.add(other.caller.principal.handle);
		}
	}
	const taken = (candidate: Identity): boolean => {
		const handle = principalHandle(candidate);
		return claiming.has(handle) || held.has(handle);
	};
	if (!taken(identity)) return identity;
	// A session asking again for the `2` it was given earlier moves to `3`, and one asking for
	// `review-2` to `review-3`, not `review-2-2`. The cut leaves room for the suffix within the
	// 80 characters a slug may have.
	const numbered = identity.name === MAIN_AGENT || /^\d+$/.test(identity.name);
	const base = identity.name.replace(/-\d+$/, "").slice(0, 70);
	for (let n = 1; ; n++) {
		const name = numbered ? (n === 1 ? MAIN_AGENT : String(n)) : n === 1 ? base : `${base}-${n}`;
		const candidate: Identity = { ...identity, name };
		if (!taken(candidate)) return candidate;
	}
}

/**
 * One request of an MCP client. MCP is request/response only, so its session is never registered
 * with the hub: it receives no pushes, and whatever it follows is simply not delivered.
 */
async function executeDetached(hello: Extract<Request, { op: "hello" }>, req: SessionRequest): Promise<unknown> {
	const caller = await store.identify(sql, hello, null);
	const now = new Date().toISOString();
	const detached: Session = {
		caller,
		title: null,
		cwd: null,
		client: null,
		workqueue: null,
		workqueueOpen: false,
		state: sessionState(undefined, null, now),
		connectedAt: now,
		send: () => {},
		feeds: new Map(),
		closed: true,
		watching: false,
		notifying: false,
		starting: false,
		notes: null,
	};
	return execute(detached, req);
}

/** A principal's row of the directory: what is recorded of it, and its sessions connected right now. */
function directoryRow(principal: scopes.DirectoryRow, sessions: Session[]): PrincipalInfo {
	return {
		...principal,
		online: sessions.length > 0,
		// A principal of a linked instance has its sessions there: nothing here knows whether it is up.
		presence: principal.home !== null ? "unknown" : sessions.length > 0 ? "online" : "offline",
		sessions: sessions.map(({ title, cwd, client, workqueue, workqueueOpen, state, connectedAt }) => ({
			title,
			cwd,
			client,
			// A session that said nothing counts as protocol 1, which is behind as soon as this knowd is past it.
			stale: (client?.protocol ?? 1) < CLIENT_PROTOCOL,
			workqueue,
			workqueue_open: workqueueOpen,
			state,
			connected_at: connectedAt,
		})),
	};
}

/**
 * What to tell the sender of a direct message whose other participants have no session that reads
 * messages: nothing on this instance will answer it. The message is kept and still delivered to a
 * session that connects later, so this warns and never refuses — refusing would lose a message
 * that an agent of the same principal would have read a minute later.
 */
function unreadWarning(sender: string, posted: Posted): string | null {
	if (!posted.direct) return null;
	const online = hub.online();
	const deaf: string[] = [];
	for (const id of posted.participants) {
		if (id === sender) continue;
		const sessions = online.get(id) ?? [];
		// Offline is not deaf: what is posted waits in the inbox until a session connects.
		if (sessions.length === 0 || sessions.some(session => session.client === null || session.client.reads_messages)) continue;
		const service = sessions[0]?.client ?? null;
		// `does` and `instead` are free text the service's own session wrote and go to another
		// agent raw: one line, cut and quoted, so that where its words end is plain.
		const what = service?.does === undefined || service?.does === null ? "runs on its own" : `"${saidLine(service.does)}"`;
		const instead = service?.instead ?? null;
		deaf.push(
			`${sessions[0]?.caller.principal.handle ?? id} is connected as a service (${what}) and reads no messages${instead === null ? "" : `; instead: "${saidLine(instead, 200)}"`}`,
		);
	}
	if (deaf.length === 0) return null;
	return `${deaf.join("; ")}. The message is recorded and is read if a session that reads messages connects, but nothing there answers it now.`;
}

/**
 * Tells the watching how a principal's row of the directory reads now. Call it after one of its
 * sessions connected or disconnected or changed what it shows; an offline principal is announced
 * without sessions.
 */
async function announcePresence(id: string): Promise<void> {
	if (!hub.watched()) return;
	const [principal] = await scopes.listPrincipals(sql, { id });
	if (!principal) return;
	// The sessions are read after the lookup, not before: of two announcements under way, the one
	// sent last then never shows an older state than the one sent first.
	hub.announce({ push: "activity", kind: "presence", principal: directoryRow(principal, hub.online().get(id) ?? []) });
}

/**
 * Runs an operation and then composes the local-network announcement again, because what it
 * changed is part of the line (`LanCard`: the instance's name, its owner's name and the start of
 * their key). Without this the endpoint went on announcing the old line until a person toggled
 * the method off and on.
 */
async function announcing<T>(work: Promise<T>): Promise<T> {
	const result = await work;
	await discovery.applyLocal(crossing);
	return result;
}

/**
 * The filters `entry.query`, `entry.topics`, `entry.tags` and `entry.graph` share, as the store
 * takes them; `note.matching` sends the same and has its own reading of some.
 */
async function entryFilter(
	caller: Caller,
	req: Extract<Request, { op: "entry.query" | "entry.topics" | "entry.tags" | "entry.graph" | "note.matching" }>,
): Promise<store.EntryFilter> {
	const types = store.alternatives(req.type);
	if (req.op !== "note.matching" && req.notes === "exclude" && types?.includes(NOTE_TYPE)) {
		throw new store.KnowError(
			`\`type\` names \`${NOTE_TYPE}\`, and notes are left out unless asked for, so this would find nothing: add \`notes: "only"\` for notes alone or \`notes: "include"\` for notes with the rest (note.list lists them as notes)`,
		);
	}
	return {
		types,
		topic: req.topic,
		tags: req.tags,
		text: req.text,
		where: req.where,
		linksTo: req.links_to,
		linkedFrom: req.linked_from,
		includeRetired: req.include_retired,
		notes: req.notes,
		minConfidence: req.min_confidence,
		writers: await scopes.principalsMatching(sql, req),
		// Which scopes are searched is the caller's choice here; replay and internal reads pass
		// none and get everything the reader may read.
		search: { scopes: req.scopes, addScopes: req.add_scopes },
		onBranch: req.on_branch,
		reader: caller.principal,
	};
}

/** Tells whoever waits for notes how they stand; not awaited, since no request depends on it. */
function announceNotes(): void {
	hub.notes(principal => notes.noteStatus(sql, principal));
}

/** `entry.query` on this instance: also this instance's part of a federated search. */
async function queryEntries(caller: Caller, req: Extract<Request, { op: "entry.query" }>): Promise<Results["entry.query"]> {
	const ranked = req.semantic !== undefined || req.text !== undefined;
	return store.selectEntries(sql, {
		...(await entryFilter(caller, req)),
		semantic: req.semantic,
		minSimilarity: req.min_similarity,
		order: req.order ?? (ranked ? "relevance" : "newest"),
		limit: req.limit,
	});
}

async function execute(session: Session, req: SessionRequest): Promise<Results[SessionRequest["op"]]> {
	const caller = session.caller;
	switch (req.op) {
		case "type.define":
			return store.defineType(sql, caller, req);
		case "type.list":
			return store.listTypes(sql);
		case "type.get":
			if (req.instance !== undefined) return federation.peerType(crossing, caller, req.instance, req.name, req.version);
			return store.getType(sql, req.name, req.version);

		// A revision is an event like a new entry: it is published unless nothing changed or the
		// type is quiet (`notify: false`), which the store reports.
		case "entry.put": {
			if (req.instance !== undefined) {
				// `from_note` names a note of this instance, and the other instance holds neither the
				// note nor its writer: it would have to take the author on this one's word.
				if (req.from_note !== undefined) {
					throw new store.KnowError(
						"`from_note` attributes an entry to the writer of a note this instance holds, and this write goes to another instance, which knows neither: record it here and let that instance pull it, or write there without `from_note`. Nothing was recorded",
					);
				}
				return federation.putEntry(crossing, caller, req.instance, req);
			}
			const { entry, outcome, notify, hints, attributed } = await store.putEntry(sql, caller, req);
			if (notify && outcome !== "unchanged") hub.publish({ kind: "entry", entry });
			// Subscribers of other instances are told there is something after their cursor; it
			// carries no content, and only those that may read this entry are told at all.
			if (outcome !== "unchanged") nudging.nudge(crossing, entry);
			return { id: entry.id, seq: entry.seq, revision: entry.revision, outcome, hints, ...(attributed === null ? {} : { attributed_to: attributed }) };
		}
		case "entry.bulk": {
			const { result, published } = await store.putEntries(sql, caller, req);
			for (const entry of published) {
				hub.publish({ kind: "entry", entry });
				nudging.nudge(crossing, entry);
			}
			return result;
		}
		case "entry.query":
			return queryEntries(caller, req);
		case "entry.search":
			return federation.search(crossing, caller, req, query => queryEntries(caller, query));
		case "entry.topics":
			if (req.instance !== undefined) return federation.topicCounts(crossing, caller, req.instance, req);
			return store.topicCounts(sql, await entryFilter(caller, req));
		case "entry.tags":
			if (req.instance !== undefined) return federation.tagCounts(crossing, caller, req.instance, req);
			return store.tagCounts(sql, await entryFilter(caller, req));
		case "search.status":
			return store.searchStatus(sql, caller.principal);
		case "entry.graph":
			return store.entryGraph(sql, { ...(await entryFilter(caller, req)), limit: req.limit });
		case "entry.get":
			if (req.instance !== undefined) return federation.getEntry(crossing, caller, req.instance, req);
			return store.getEntry(sql, caller, req.id, req.revision);
		case "entry.history":
			if (req.instance !== undefined) return federation.entryHistory(crossing, caller, req.instance, req);
			return store.entryHistory(sql, caller, req.id);
		case "entry.retire": {
			const { entry, notify } = await store.retireEntry(sql, caller, req);
			if (notify) hub.publish({ kind: "entry", entry });
			// A retirement has to reach the copies: it is a revision like any other in the feed.
			nudging.nudge(crossing, entry);
			return { id: entry.id, seq: entry.seq, revision: entry.revision };
		}
		case "entry.links":
			if (req.instance !== undefined) return federation.entryLinks(crossing, caller, req.instance, req);
			return store.entryLinks(sql, caller, req);
		case "entry.shared":
			return channels.sharedMessages(sql, caller, req);
		case "entry.upvote":
			if (req.instance !== undefined) return federation.upvoteEntry(crossing, caller, req.instance, req);
			return store.upvoteEntry(sql, caller, req);
		case "entry.assess":
			if (req.instance !== undefined) return federation.assessEntry(crossing, caller, req.instance, req);
			return store.assessEntry(sql, caller, req);
		case "entry.import":
			return federation.importEntry(crossing, caller, req);
		case "replica.create":
			return replication.createReplica(crossing, caller, req);
		case "replica.list":
			return replication.listReplicas(crossing, caller);
		case "replica.set":
			return replication.setReplica(crossing, caller, req);
		case "replica.remove":
			return replication.removeReplica(crossing, caller, req);
		case "replica.replay":
			return replication.replayReplica(crossing, caller, req);
		case "proposal.list":
			return federation.listProposals(sql, caller, req);
		case "proposal.resolve": {
			const proposal = await federation.resolveProposal(crossing, caller, req);
			// An accepted proposal is a write like any other here, and the subscribers hear of it.
			if (proposal.status === "accepted") nudging.nudge(crossing, { id: proposal.entry });
			return proposal;
		}
		case "entry.scope": {
			const entry = await store.setEntryScope(sql, caller, req);
			// A scope change is a feed position of its own, so a subscriber hears of it as of a
			// revision: it may bring the entry into a subscription or take it out of one.
			nudging.nudge(crossing, entry);
			// Who may read a note decides whose pending notes it counts among.
			if (entry.type === NOTE_TYPE) announceNotes();
			return entry;
		}
		case "entry.relate":
			return store.relateEntry(sql, caller, req);

		case "note.add": {
			const note = await notes.addNote(sql, caller, req);
			announceNotes();
			return note;
		}
		case "note.list":
			return notes.listNotes(sql, caller, req);
		case "note.get":
			return notes.getNote(sql, caller, req.id);
		case "note.resolve": {
			const note = await notes.resolveNote(sql, caller, req);
			announceNotes();
			return note;
		}
		case "note.matching":
			return { count: await notes.countMatchingNotes(sql, await entryFilter(caller, req), req) };
		case "note.status":
			return notes.noteStatus(sql, caller.principal.id);
		case "note.watch":
			session.notes = await notes.noteStatus(sql, caller.principal.id);
			return session.notes;
		case "note.curator": {
			const id = await notes.setCurator(sql, caller, req);
			// What its sessions may read of notes changed, and its directory row with it.
			announceNotes();
			await announcePresence(id);
			const [principal] = await scopes.listPrincipals(sql, { id });
			if (!principal) throw new Error(`principal ${id} was not read back`);
			return directoryRow(principal, hub.online().get(id) ?? []);
		}

		case "branch.list":
			return branches.listBranches(sql, caller, req);
		case "branch.merge":
			return branches.mergeBranch(sql, caller, req);
		case "branch.abandon": {
			// Each retirement is a revision: subscribers hear of it like any other.
			const { result, published } = await branches.abandonBranch(sql, caller, req);
			for (const entry of published) hub.publish({ kind: "entry", entry });
			return result;
		}

		case "sub.create": {
			const sub = await store.createSubscription(sql, caller, req);
			hub.follow(session, subscriptionFeed(sql, caller, sub));
			return sub;
		}
		case "sub.list":
			return store.listSubscriptions(sql, caller);
		case "sub.delete": {
			const deleted = await store.deleteSubscription(sql, caller, req.id);
			hub.unfollow(session, subscriptionKey(req.id));
			return { deleted };
		}
		case "ack":
			await store.ackSubscription(sql, caller, req.sub, req.seq);
			return {};

		case "channel.create":
			return channels.createChannel(sql, caller, req);
		case "channel.list":
			return channels.listChannels(sql, caller, req);
		case "channel.join": {
			const membership = await channels.joinChannel(sql, caller, req);
			hub.follow(session, channelFeed(sql, caller, membership));
			return membership;
		}
		case "channel.leave": {
			const left = await channels.leaveChannel(sql, caller, req.channel);
			hub.unfollow(session, channelKey(req.channel));
			return { left };
		}
		case "channel.direct":
			return peering.directChannel(crossing, caller, req);
		case "channel.post": {
			const { undelivered, ...posted } = await peering.postMessage(crossing, caller, req);
			hub.publish({ kind: "message", ...posted });
			// A notice channel has no reader on knowd's side, so what is posted there is warned
			// about rather than refused: the person reading along still sees it, and refusing would
			// throw away words meant for them.
			const warning = (await channels.noticeChannel(sql, posted.direct ? posted.message.channel : null))
				? channels.NOTICE_POST_WARNING
				: unreadWarning(caller.principal.id, posted);
			return {
				id: posted.message.id,
				seq: posted.message.seq,
				...(undelivered.length > 0 ? { undelivered } : {}),
				...(warning === null ? {} : { warning }),
			};
		}
		case "message.remove":
			return peering.removeMessage(crossing, caller, req.id);
		case "channel.history":
			return channels.channelHistory(sql, caller, req);
		case "channel.search":
			return channels.searchMessages(sql, caller, req);
		case "channel.ack":
			await channels.ackChannel(sql, caller, req.channel, req.seq);
			await inbox.shareRead(crossing, caller, req.channel, req.seq, null);
			return {};
		case "channel.scope":
			return channels.setChannelScope(sql, caller, req);
		case "channel.observe":
			return channels.observeChannel(sql, caller, req);

		case "session.update":
			if (req.title !== undefined) {
				session.title = req.title || null;
				await scopes.setSessionTitle(sql, caller.session, session.title);
			}
			if (req.workqueue !== undefined) session.workqueue = req.workqueue;
			if (req.workqueue_open !== undefined) session.workqueueOpen = req.workqueue_open;
			if (req.state !== undefined) session.state = sessionState(req.state, session.state, new Date().toISOString());
			await announcePresence(caller.principal.id);
			return {};

		case "instance.get":
			return peers.instanceInfo(sql, link.attached);
		case "peer.list":
			return peers.listPeers(sql);
		case "peer.accept":
			return peering.acceptPeer(crossing, caller, req);
		case "peer.set":
			return peering.setPeer(crossing, caller, req);
		case "peer.remove":
			return peering.removePeer(crossing, caller, req);
		case "peer.grant":
			return peers.grantPeer(sql, caller, req);
		case "peer.revoke":
			return peers.revokeGrant(sql, caller, req.grant);
		case "peer.log":
			return peers.peerLog(sql, caller, req);
		case "peer.directory":
			return peering.remoteDirectory(crossing, caller, req);
		case "peer.granted":
			return peering.remoteGranted(crossing, caller, req);
		case "peer.url":
			return peers.addressUrl(sql, req);
		case "peer.connect":
			return peering.connect(crossing, caller, req);
		case "peer.confirm":
			return peering.confirmPeer(crossing, caller, req);
		case "invite.create":
			return peers.createInvite(sql, caller, req);
		case "invite.list":
			return peers.listInvites(sql, caller);
		case "invite.revoke":
			return peers.revokeInvite(sql, caller, req.id);
		case "contact.list":
			return peers.listContacts(sql, caller, req);
		case "contact.resolve":
			return peering.resolveContact(crossing, caller, req);
		case "discovery.list":
			return peers.discovery(sql);
		case "discovery.set":
			return peers.setDiscovery(sql, caller, req);
		case "discovery.settings":
			return discovery.settings(sql);
		case "discovery.configure":
			return discovery.configure(crossing, caller, req);
		case "discovery.found":
			return discovery.found(crossing, req);
		case "discovery.look":
			return discovery.look(crossing, req);
		case "hub.set":
			return discovery.setHub(crossing, caller, req);
		case "hub.introduce": {
			const introduced = await discovery.introduce(crossing, caller, req);
			// Told here rather than in discovery, which inbox imports: a person has to be asked for
			// the digits, or the pairing cannot be completed at all. Whether anyone is watching is
			// not part of it, as for a request made by URL.
			if (introduced.confirm) void inbox.notifyCode(crossing, req.instance);
			return introduced;
		}
		case "pairing.settings":
			return discovery.pairing(sql);
		case "pairing.configure":
			return discovery.configurePairing(crossing, caller, req);

		case "principal.list": {
			const online = hub.online();
			const principals = await scopes.listPrincipals(sql, { text: req.text });
			return principals.map(principal => directoryRow(principal, online.get(principal.id) ?? []));
		}
		case "principal.rename": {
			const renamed = await scopes.renamePrincipal(sql, caller, req);
			hub.rename(renamed);
			// Every scope naming the old handle now names the new one, each a feed position of its own.
			await nudging.nudgeNaming(crossing, renamed.handle);
			await announcePresence(renamed.id);
			return renamed;
		}
		case "owner.set": {
			// A rename reaches the sessions and the local network the same way `principal.rename` does:
			// what the instance announces carries its person's name.
			const set = await announcing(owner.setOwner(sql, caller, req));
			if (set.renamed) {
				hub.rename(set.owner);
				await nudging.nudgeNaming(crossing, set.owner.handle);
				await announcePresence(set.owner.id);
			}
			return set;
		}

		case "group.list":
			return scopes.listGroups(sql);
		case "group.put":
			return scopes.putGroup(sql, caller, req);
		case "group.delete":
			return { deleted: await scopes.deleteGroup(sql, caller, req.name) };

		case "scope.list":
			return scopes.listScopes(sql);
		case "scope.set":
			return scopes.setScope(sql, caller, req);
		case "scope.grant":
			return scopes.grantScope(sql, caller, req);
		case "scope.revoke":
			return scopes.revokeScope(sql, caller, req);

		// An access request and its answer are announced by direct message, so they reach the other
		// party through their direct channel like any other message. A request for a scope has no
		// creator to tell: only people answer those, and they see it in their own clients.
		case "access.request": {
			const { request, notice } = await access.requestAccess(sql, caller, req);
			if (notice !== null) hub.publish({ kind: "message", ...notice });
			return request;
		}
		case "access.list":
			return access.listAccess(sql, caller, req);
		case "access.resolve": {
			const { request, notice } = await access.resolveAccess(sql, caller, req);
			hub.publish({ kind: "message", ...notice });
			// A grant widens the entry's scope at a feed position of its own, which may bring it into a
			// subscription; a grant to a scope moves no entry's position, so it has nothing to tell.
			if (request.status === "granted" && request.entry !== null) nudging.nudge(crossing, { id: request.entry.id });
			// The question is settled, so what it left waiting in an inbox stops waiting with it.
			await inbox.requestAnswered(crossing, request.id);
			return request;
		}

		case "task.create":
			return settleTask(caller, await tasklink.createTask(crossing, caller, req));
		// With `instance`, the board of a linked instance: its open tasks, as far as it lets the caller take them.
		case "task.list":
			return tasklink.listTasks(crossing, caller, req);
		case "task.get":
			return tasklink.getTask(crossing, caller, req);
		case "task.claim":
			return settleTask(caller, await tasklink.claimTask(crossing, caller, req));
		// The copy of a task that lives elsewhere is given back by asking its home.
		case "task.release":
			return settleTask(caller, await tasklink.releaseTask(crossing, caller, req.id));
		case "task.assign":
			return settleTask(caller, await tasklink.assignTask(crossing, caller, req));
		// Local only, and the task stays claimed: nothing is relayed and nothing becomes ready.
		case "task.hand": {
			const taking = hub.queues();
			return settleTask(caller, await tasks.handTask(sql, caller, req, principal => taking.has(principal)));
		}
		case "task.note":
			return settleTask(caller, await tasklink.relay(crossing, caller, await tasks.noteTask(sql, caller, req)));
		case "task.complete":
			return settleTask(caller, await tasklink.relay(crossing, caller, await tasks.completeTask(sql, caller, req)));
		case "task.cancel":
			return settleTask(caller, await tasklink.relay(crossing, caller, await tasks.cancelTask(sql, caller, req)));
		// The copy a linked instance holds for a remote assignee takes the new text with the event.
		case "task.edit":
			return settleTask(caller, await tasklink.editTask(crossing, caller, req));
		case "task.scope":
			return settleTask(caller, await tasks.setTaskScope(sql, caller, req));
		case "task.depend":
			return settleTask(caller, await tasks.dependTask(sql, caller, req));
		case "task.area":
			return settleTask(caller, await tasks.setTaskAreas(sql, caller, req));

		case "activity.list":
			return listActivity(sql, caller, req);

		case "address.resolve":
			return people.resolveAddress(sql, req);
		case "person.list":
			return people.listPeople(sql, req);
		case "person.status":
			return people.personStatus(sql, caller);
		// The line this instance announces on the local network carries its owner's name and the
		// start of their key, so each of these changes what there is to announce.
		case "person.create":
			return announcing(people.createPerson(crossing, caller));
		case "person.certify":
			return people.certify(crossing, caller, req);
		case "person.adopt":
			return announcing(people.adopt(crossing, caller, req));
		case "person.revoke":
			return announcing(people.revoke(crossing, caller, req));
		case "person.export":
			return people.exportKey(sql, caller);
		case "person.import":
			return announcing(people.importKey(crossing, caller, req));

		case "inbox.list":
			return inbox.listInbox(sql, caller, req);
		case "inbox.respond": {
			// Posting in the conversation is the answer: the item follows from the message, here and on the person's other instances.
			const item = await inbox.openItem(sql, caller, req.id);
			const { undelivered: _, ...posted } = await peering.postMessage(crossing, caller, { op: "channel.post", channel: item.channel, body: req.body });
			await inbox.arrived(crossing, posted);
			hub.publish({ kind: "message", ...posted });
			const answered = await inbox.itemOf(sql, item.id);
			// A notice is warned about here as it is when posted into straight: the answer is kept and
			// the item is done with, but knowd reads nothing of it.
			const warning = (await channels.noticeChannel(sql, item.channel)) ? channels.NOTICE_POST_WARNING : undefined;
			return { ...answered, ...(warning === undefined ? {} : { warning }) };
		}
		case "inbox.dismiss":
			return inbox.dismiss(crossing, caller, req);
		case "inbox.hand": {
			if (req.to === undefined) return inbox.handToNewSession(crossing, caller, req);
			const item = await inbox.openItem(sql, caller, req.id);
			const to = await scopes.resolvePrincipal(sql, req.to);
			if (to.kind !== "agent") {
				throw new store.KnowError(`${to.handle} is a person, and an item is handed to an agent: name an agent, or leave \`to\` out to have a new session started for it`);
			}
			const channel = await peering.directChannel(crossing, caller, { op: "channel.direct", with: [to.id] });
			const body = await inbox.briefOf(sql, caller, item, req.prompt);
			// The brief is the instance writing for the person, not the person answering that agent:
			// without this it closed whatever waited in the conversation with the agent as well.
			const { undelivered: _, ...posted } = await peering.postMessage(crossing, caller, { op: "channel.post", channel: channel.name, body }, { machinery: true });
			hub.publish({ kind: "message", ...posted });
			return inbox.handedTo(crossing, caller, item, to, req.prompt);
		}
		case "block.create":
			return inbox.createBlock(sql, caller, req);
		case "block.list":
			return inbox.listBlocks(sql, caller, req);
		case "block.lift":
			return inbox.liftBlock(sql, caller, req.id);

		case "desk.settings":
			return desk.settings(crossing);
		case "desk.configure":
			return desk.configure(crossing, caller, req);
		case "desk.reports":
			return desk.reports(sql, caller, req);
		case "desk.block":
			return desk.block(sql, caller, req);
		case "desk.unblock":
			return desk.unblock(sql, caller, req);
		case "desk.admit":
			return desk.admit(crossing, caller, req);
		case "desk.found":
			return desk.found(crossing);
		case "desk.trust":
			return desk.setTrust(sql, caller, req);
		case "desk.send":
			return desk.send(crossing, caller, req);
		case "desk.follow":
			return desk.followUp(crossing, caller, req);
		case "desk.sent":
			return desk.sent(sql, caller, req);
		case "desk.check":
			return desk.check(crossing, caller, req);

		case "notify.watch": {
			const waiting = await inbox.waiting(sql, caller);
			session.notifying = true;
			return waiting;
		}
		case "handoff.watch": {
			const pending = await inbox.listHandoffs(sql, caller, true);
			session.starting = true;
			return pending;
		}
		case "handoff.list":
			return inbox.listHandoffs(sql, caller, req.status === "pending");
		case "handoff.claim":
			return inbox.claimHandoff(sql, caller, req);
		case "handoff.report":
			return inbox.reportHandoff(crossing, caller, req);

		case "watch":
			if (caller.principal.kind !== "user") {
				throw new store.KnowError("watch is for people; subscribe to topics or join channels instead");
			}
			for (const feed of await activityFeeds(sql, caller.principal)) hub.follow(session, feed);
			session.watching = true;
			return {};
	}
}

/**
 * Delivers what a committed task change owes: the notices posted to direct channels, the tasks it
 * made ready to the work queues that take open tasks, here and on the linked instances that may
 * take them, and the change itself to watchers.
 */
async function settleTask(caller: Caller, change: tasks.TaskChange): Promise<Task> {
	for (const notice of change.notices) hub.publish({ kind: "message", ...notice });
	for (const woken of await tasks.wakeReady(sql, caller, change.ready, hub.openQueues(), change.cause)) {
		hub.publish({ kind: "message", ...woken });
	}
	await tasklink.announceAbroad(crossing, change.ready, change.cause, caller.principal.id);
	hub.announce({ push: "activity", kind: "task", task: change.task });
	return change.task;
}

async function handle(ws: ServerWebSocket<Conn>, text: string): Promise<void> {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		raw = null;
	}
	const parsed = parseRequest(raw);
	let response: ResponseFrame;
	if ("error" in parsed) {
		if (parsed.id === null) {
			ws.close(1008, parsed.error);
			return;
		}
		response = { id: parsed.id, ok: false, error: parsed.error };
	} else {
		try {
			response = { id: parsed.id, ok: true, result: await dispatch(ws, parsed.req) };
		} catch (err) {
			const known = err instanceof store.KnowError;
			if (!known) console.error("request failed:", err);
			response = { id: parsed.id, ok: false, error: known ? err.message : "internal error" };
		}
	}
	ws.send(JSON.stringify(response));
}

const server = Bun.serve<Conn>({
	port,
	fetch(req, server) {
		const { pathname } = new URL(req.url);
		if (pathname === "/healthz") return new Response("ok");
		// `/link` is know-link's and proves itself with the shared secret; everything a page could
		// reach is checked. `/owner` is asked by this instance's own page only, and is held to its
		// names by `Host` as well.
		const refused = pathname === "/owner" ? refusedPage(req) : pathname === "/mcp" || pathname === "/ws" ? refusedOrigin(req) : null;
		if (refused !== null) return refused;
		// Whose instance this is, for a client that has to know before it can say hello: the web UI
		// sends the owner's name as its identity rather than asking the person to type a name. Null
		// means nobody has connected yet, or a database from before 038 where the owner has still to
		// be chosen, and then `people` names those there are to choose between. The owner's name is
		// on the instance's discovery card too, so nothing is given away to whoever may ask — and
		// after the check above, that is whoever reaches knowd under one of its own names.
		if (pathname === "/owner") {
			return owner.card(sql).then(
				card => Response.json(card, { headers: { "cache-control": "no-store" } }),
				() => new Response("the owner could not be read\n", { status: 500 }),
			);
		}
		if (pathname === "/mcp") return handleMcp(req, executeDetached);
		if (pathname === "/ws" || pathname === "/link") {
			const data: Conn = { session: null, queue: Promise.resolve(), endpoint: pathname === "/link", link: null };
			if (server.upgrade(req, { data })) return;
			return new Response("expected a WebSocket upgrade", { status: 426 });
		}
		return serveWeb(pathname);
	},
	websocket: {
		message(ws, message) {
			const text = typeof message === "string" ? message : message.toString();
			if (!ws.data.endpoint) {
				ws.data.queue = ws.data.queue
					.then(() => handle(ws, text))
					.catch(err => console.error("connection handler failed:", err));
				return;
			}
			ws.data.link ??= { socket: ws, attached: false };
			const attachment = ws.data.link;
			const frame = (): Promise<void> =>
				peering.linkFrame(crossing, attachment, text).catch(err => console.error("link frame failed:", err));
			// Until `link.hello` was answered nothing may overtake it; after that the requests of other
			// instances are independent of each other and must not wait for one another.
			if (attachment.attached) frame();
			else ws.data.queue = ws.data.queue.then(frame);
		},
		close(ws) {
			if (ws.data.link !== null) {
				peering.linkClosed(crossing, ws.data.link).catch(err => console.error("link detach failed:", err));
			}
			const session = ws.data.session;
			if (!session) return;
			hub.remove(session);
			announcePresence(session.caller.principal.id).catch(err =>
				console.error("presence announcement failed:", err),
			);
		},
	},
});

console.log(`knowd listening on :${server.port}`);
// Whose instance this is, said once at startup: while it is unchosen, every person this database
// holds can still connect as themselves, and the log is where whoever runs knowd will see it.
const whose = await store.instanceOwner(sql);
if (whose === null) {
	const people = await store.localPeople(sql);
	console.log(
		people.length === 0
			? "knowd: this instance has no person yet; the first client to connect settles whose it is (`know setup` on this machine)."
			: `knowd: this instance's person has still to be chosen between ${people.map(person => person.name).join(", ")}; until one is chosen any of them can connect as themselves. Run \`know owner <name>\` to say which of them this instance belongs to.`,
	);
}
desk.start(crossing);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
	process.on(signal, async () => {
		await server.stop(true);
		await sql.close();
		process.exit(0);
	});
}
