import {
	type Identity,
	parseRequest,
	principalId,
	type Request,
	type ResponseFrame,
	type Results,
	type Task,
} from "@know/protocol";
import type { ServerWebSocket } from "bun";
import * as access from "./access.ts";
import * as branches from "./branches.ts";
import * as channels from "./channels.ts";
import { connect, migrate } from "./db.ts";
import { startEmbedding } from "./embed.ts";
import { activityFeeds, channelFeed, channelKey, inboxFeed, subscriptionFeed, subscriptionKey } from "./feeds.ts";
import { Hub, type Session } from "./hub.ts";
import { handleMcp } from "./mcp.ts";
import * as scopes from "./scopes.ts";
import * as store from "./store.ts";
import * as tasks from "./tasks.ts";
import { serveWeb } from "./web.ts";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");
const port = Number(process.env.PORT ?? 7575);

const sql = connect(databaseUrl);
await migrate(sql);
const hub = new Hub();
startEmbedding(sql);

interface Conn {
	/** Set by `hello`. */
	session: Session | null;
	/** Requests on one connection run strictly in arrival order. */
	queue: Promise<void>;
}

/** A request from an identified client. */
type SessionRequest = Exclude<Request, { op: "hello" }>;

async function dispatch(ws: ServerWebSocket<Conn>, req: Request): Promise<Results[Request["op"]]> {
	if (req.op === "hello") {
		if (ws.data.session) throw new store.KnowError("connection is already identified");
		const identity = req.exclusive ? freeIdentity(req.identity, req.session) : req.identity;
		const claimed = principalId(identity);
		// Held until the session is registered: two sessions identifying at once must not both get it.
		claiming.add(claimed);
		try {
			const caller = await store.identify(sql, { ...req, identity });
			const subscriptions = await store.listSubscriptions(sql, caller);
			const memberships = await channels.listMemberships(sql, caller);
			const session: Session = {
				caller,
				title: req.title || null,
				cwd: req.cwd ?? null,
				workqueue: req.workqueue ?? null,
				send: push => ws.send(JSON.stringify(push)),
				feeds: new Map(),
				closed: false,
				watching: false,
			};
			ws.data.session = session;
			// A reconnect that carries no title must not erase the one the session gave earlier.
			if (session.title !== null) await scopes.setSessionTitle(sql, caller.session, session.title);
			hub.add(session, [
				...subscriptions.map(sub => subscriptionFeed(sql, caller, sub)),
				...memberships.map(membership => channelFeed(sql, caller, membership)),
				await inboxFeed(sql, caller),
			]);
			return {
				principal: caller.principal,
				subscriptions,
				channels: memberships,
				scopes: await scopes.searchScopes(sql, caller.principal),
			};
		} finally {
			claiming.delete(claimed);
		}
	}
	const session = ws.data.session;
	if (!session) throw new store.KnowError("send hello first");
	return execute(session, req);
}

/** Principal ids being given to a session whose `hello` has not finished. */
const claiming = new Set<string>();

/**
 * `identity` itself if no other connected session holds it, else the same agent name with the
 * lowest free numeric suffix. People are never renamed: a person is one principal on every device.
 */
function freeIdentity(identity: Identity, session: string): Identity {
	if (identity.kind !== "agent") return identity;
	const online = hub.online();
	const taken = (candidate: Identity): boolean => {
		const id = principalId(candidate);
		return claiming.has(id) || (online.get(id) ?? []).some(held => held.caller.session !== session);
	};
	if (!taken(identity)) return identity;
	// A session asking again for the `main-2` it was given earlier moves to `main-3`, not `main-2-2`.
	// The cut leaves room for the suffix within the 80 characters a slug may have.
	const base = identity.name.replace(/-\d+$/, "").slice(0, 70);
	for (let n = 1; ; n++) {
		const candidate: Identity = { ...identity, name: n === 1 ? base : `${base}-${n}` };
		if (!taken(candidate)) return candidate;
	}
}

/**
 * One request of an MCP client. MCP is request/response only, so its session is never registered
 * with the hub: it receives no pushes, and whatever it follows is simply not delivered.
 */
async function executeDetached(hello: Extract<Request, { op: "hello" }>, req: SessionRequest): Promise<unknown> {
	const caller = await store.identify(sql, hello);
	const detached: Session = {
		caller,
		title: null,
		cwd: null,
		workqueue: null,
		send: () => {},
		feeds: new Map(),
		closed: true,
		watching: false,
	};
	return execute(detached, req);
}

async function execute(session: Session, req: SessionRequest): Promise<Results[SessionRequest["op"]]> {
	const caller = session.caller;
	switch (req.op) {
		case "type.define":
			return store.defineType(sql, caller, req);
		case "type.list":
			return store.listTypes(sql);
		case "type.get":
			return store.getType(sql, req.name, req.version);

		// A revision is an event like a new entry: it is published unless nothing changed or the
		// type is quiet (`notify: false`), which the store reports.
		case "entry.put": {
			const { entry, outcome, notify } = await store.putEntry(sql, caller, req);
			if (notify && outcome !== "unchanged") hub.publish({ kind: "entry", entry });
			return { id: entry.id, seq: entry.seq, revision: entry.revision, outcome };
		}
		case "entry.bulk": {
			const { result, published } = await store.putEntries(sql, caller, req);
			for (const entry of published) hub.publish({ kind: "entry", entry });
			return result;
		}
		case "entry.query": {
			const {
				op: _op,
				min_confidence: minConfidence,
				links_to: linksTo,
				linked_from: linkedFrom,
				include_retired: includeRetired,
				scopes: searchIn,
				add_scopes: addScopes,
				on_branch: onBranch,
				order,
				...filter
			} = req;
			const ranked = filter.semantic !== undefined || filter.text !== undefined;
			return store.selectEntries(sql, {
				...filter,
				minConfidence,
				linksTo,
				linkedFrom,
				includeRetired,
				// Which scopes are searched is the caller's choice here; replay and internal reads
				// pass none and get everything the reader may read.
				search: { scopes: searchIn, addScopes },
				onBranch,
				reader: caller.principal,
				order: order ?? (ranked ? "relevance" : "newest"),
			});
		}
		case "entry.get":
			return store.getEntry(sql, caller, req.id, req.revision);
		case "entry.history":
			return store.entryHistory(sql, caller, req.id);
		case "entry.retire": {
			const { entry, notify } = await store.retireEntry(sql, caller, req);
			if (notify) hub.publish({ kind: "entry", entry });
			return { id: entry.id, seq: entry.seq, revision: entry.revision };
		}
		case "entry.links":
			return store.entryLinks(sql, caller, req);
		case "entry.upvote":
			return store.upvoteEntry(sql, caller, req);
		case "entry.assess":
			return store.assessEntry(sql, caller, req);
		case "entry.scope":
			return store.setEntryScope(sql, caller, req);
		case "entry.relate":
			return store.relateEntry(sql, caller, req);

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
			return channels.directChannel(sql, caller, req);
		case "channel.post": {
			const posted = await channels.postMessage(sql, caller, req);
			hub.publish({ kind: "message", ...posted });
			return { id: posted.message.id, seq: posted.message.seq };
		}
		case "channel.history":
			return channels.channelHistory(sql, caller, req);
		case "channel.search":
			return channels.searchMessages(sql, caller, req);
		case "channel.ack":
			await channels.ackChannel(sql, caller, req.channel, req.seq);
			return {};
		case "channel.scope":
			return channels.setChannelScope(sql, caller, req);

		case "session.update":
			if (req.title !== undefined) {
				session.title = req.title || null;
				await scopes.setSessionTitle(sql, caller.session, session.title);
			}
			if (req.workqueue !== undefined) session.workqueue = req.workqueue;
			return {};

		case "principal.list": {
			const online = hub.online();
			const principals = await scopes.listPrincipals(sql, req);
			return principals.map(principal => {
				const sessions = online.get(principal.id) ?? [];
				return {
					...principal,
					online: sessions.length > 0,
					sessions: sessions.map(({ title, cwd, workqueue }) => ({ title, cwd, workqueue })),
				};
			});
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
			return request;
		}

		case "task.create":
			return settleTask(await tasks.createTask(sql, caller, req));
		case "task.list":
			return tasks.listTasks(sql, caller, req);
		case "task.get":
			return tasks.getTask(sql, caller, req.id);
		case "task.claim":
			return settleTask(await tasks.claimTask(sql, caller, req.id));
		case "task.release":
			return settleTask(await tasks.releaseTask(sql, caller, req.id));
		case "task.assign":
			return settleTask(await tasks.assignTask(sql, caller, req));
		case "task.note":
			return settleTask(await tasks.noteTask(sql, caller, req));
		case "task.complete":
			return settleTask(await tasks.completeTask(sql, caller, req));
		case "task.cancel":
			return settleTask(await tasks.cancelTask(sql, caller, req));
		case "task.scope":
			return settleTask(await tasks.setTaskScope(sql, caller, req));

		case "watch":
			if (caller.principal.kind !== "user") {
				throw new store.KnowError("watch is for people; subscribe to topics or join channels instead");
			}
			for (const feed of await activityFeeds(sql, caller.principal)) hub.follow(session, feed);
			session.watching = true;
			return {};
	}
}

/** Delivers what a committed task change owes: the notices posted to direct channels, and the change itself to watchers. */
function settleTask(change: tasks.TaskChange): Task {
	for (const notice of change.notices) hub.publish({ kind: "message", ...notice });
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
		if (pathname === "/mcp") return handleMcp(req, executeDetached);
		if (pathname === "/ws") {
			if (server.upgrade(req, { data: { session: null, queue: Promise.resolve() } })) return;
			return new Response("expected a WebSocket upgrade", { status: 426 });
		}
		return serveWeb(pathname);
	},
	websocket: {
		message(ws, message) {
			const text = typeof message === "string" ? message : message.toString();
			ws.data.queue = ws.data.queue
				.then(() => handle(ws, text))
				.catch(err => console.error("connection handler failed:", err));
		},
		close(ws) {
			if (ws.data.session) hub.remove(ws.data.session);
		},
	},
});

console.log(`knowd listening on :${server.port}`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
	process.on(signal, async () => {
		await server.stop(true);
		await sql.close();
		process.exit(0);
	});
}
