import { parseRequest, type Request, type ResponseFrame, type Results, type Task } from "@know/protocol";
import type { ServerWebSocket } from "bun";
import * as access from "./access.ts";
import * as channels from "./channels.ts";
import { connect, migrate } from "./db.ts";
import * as dms from "./dms.ts";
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
		const caller = await store.identify(sql, req);
		const subscriptions = await store.listSubscriptions(sql, caller);
		const memberships = await channels.listMemberships(sql, caller);
		const session: Session = {
			caller,
			send: push => ws.send(JSON.stringify(push)),
			feeds: new Map(),
			closed: false,
			watching: false,
		};
		ws.data.session = session;
		hub.add(session, [
			...subscriptions.map(sub => subscriptionFeed(sql, caller, sub)),
			...memberships.map(membership => channelFeed(sql, caller, membership)),
			await inboxFeed(sql, caller),
		]);
		return { principal: caller.principal, subscriptions, channels: memberships };
	}
	const session = ws.data.session;
	if (!session) throw new store.KnowError("send hello first");
	return execute(session, req);
}

/**
 * One request of an MCP client. MCP is request/response only, so its session is never registered
 * with the hub: it receives no pushes, and whatever it follows is simply not delivered.
 */
async function executeDetached(hello: Extract<Request, { op: "hello" }>, req: SessionRequest): Promise<unknown> {
	const caller = await store.identify(sql, hello);
	return execute({ caller, send: () => {}, feeds: new Map(), closed: true, watching: false }, req);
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

		case "entry.put": {
			const entry = await store.putEntry(sql, caller, req);
			hub.publish({ kind: "entry", entry });
			return { id: entry.id, seq: entry.seq };
		}
		case "entry.query": {
			const { op: _op, min_confidence: minConfidence, order, ...filter } = req;
			const ranked = filter.semantic !== undefined || filter.text !== undefined;
			return store.selectEntries(sql, {
				...filter,
				minConfidence,
				reader: caller.principal,
				order: order ?? (ranked ? "relevance" : "newest"),
			});
		}
		case "entry.get":
			return store.getEntry(sql, caller, req.id);
		case "entry.upvote":
			return store.upvoteEntry(sql, caller, req);
		case "entry.assess":
			return store.assessEntry(sql, caller, req);
		case "entry.scope":
			return store.setEntryScope(sql, caller, req);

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
		case "channel.post": {
			const message = await channels.postMessage(sql, caller, req);
			hub.publish({ kind: "message", message });
			return { id: message.id, seq: message.seq };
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

		case "dm.send": {
			const message = await dms.sendDirect(sql, caller, req.to, req.body);
			hub.publish({ kind: "dm", message });
			return { id: message.id, seq: message.seq, thread: message.thread };
		}
		case "dm.threads":
			return dms.listThreads(sql, caller);
		case "dm.history":
			return dms.directHistory(sql, caller, req);
		case "dm.search":
			return dms.searchDirect(sql, caller, req);
		case "dm.ack":
			await dms.ackInbox(sql, caller, req.seq);
			return {};

		case "principal.list": {
			const online = hub.online();
			const principals = await scopes.listPrincipals(sql, req);
			return principals.map(principal => ({ ...principal, online: online.has(principal.id) }));
		}

		case "group.list":
			return scopes.listGroups(sql);
		case "group.put":
			return scopes.putGroup(sql, caller, req);
		case "group.delete":
			return { deleted: await scopes.deleteGroup(sql, caller, req.name) };

		// An access request and its answer are announced by direct message, so they reach the other
		// party through its inbox like any other.
		case "access.request": {
			const { request, notice } = await access.requestAccess(sql, caller, req);
			hub.publish({ kind: "dm", message: notice });
			return request;
		}
		case "access.list":
			return access.listAccess(sql, caller, req);
		case "access.resolve": {
			const { request, notice } = await access.resolveAccess(sql, caller, req);
			hub.publish({ kind: "dm", message: notice });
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

/** Delivers what a committed task change owes: its direct-message notices, and the change itself to watchers. */
function settleTask(change: tasks.TaskChange): Task {
	for (const message of change.notices) hub.publish({ kind: "dm", message });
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
