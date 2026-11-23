import { parseRequest, type Request, type ResponseFrame, type Results } from "@know/protocol";
import type { ServerWebSocket } from "bun";
import * as channels from "./channels.ts";
import { connect, migrate } from "./db.ts";
import { activityFeeds, channelFeed, channelKey, subscriptionFeed, subscriptionKey } from "./feeds.ts";
import { Hub, type Session } from "./hub.ts";
import * as store from "./store.ts";
import { serveWeb } from "./web.ts";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");
const port = Number(process.env.PORT ?? 7575);

const sql = connect(databaseUrl);
await migrate(sql);
const hub = new Hub();

interface Conn {
	/** Set by `hello`. */
	session: Session | null;
	/** Requests on one connection run strictly in arrival order. */
	queue: Promise<void>;
}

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
		};
		ws.data.session = session;
		hub.add(session, [
			...subscriptions.map(sub => subscriptionFeed(sql, caller.session, sub)),
			...memberships.map(membership => channelFeed(sql, caller.session, membership)),
		]);
		return { principal: caller.principal, subscriptions, channels: memberships };
	}
	const session = ws.data.session;
	if (!session) throw new store.KnowError("send hello first");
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
			return store.selectEntries(sql, {
				...filter,
				minConfidence,
				order: order ?? (filter.text === undefined ? "newest" : "relevance"),
			});
		}
		case "entry.get":
			return store.getEntry(sql, req.id);
		case "entry.upvote":
			return store.upvoteEntry(sql, caller, req);
		case "entry.assess":
			return store.assessEntry(sql, caller, req);

		case "sub.create": {
			const sub = await store.createSubscription(sql, caller, req);
			hub.follow(session, subscriptionFeed(sql, caller.session, sub));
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
			hub.follow(session, channelFeed(sql, caller.session, membership));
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
			return channels.channelHistory(sql, req);
		case "channel.search":
			return channels.searchMessages(sql, req);
		case "channel.ack":
			await channels.ackChannel(sql, caller, req.channel, req.seq);
			return {};

		case "watch":
			for (const feed of await activityFeeds(sql)) hub.follow(session, feed);
			return {};
	}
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
