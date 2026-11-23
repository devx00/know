import { parseRequest, type Request, type ResponseFrame, type Results } from "@know/protocol";
import type { ServerWebSocket } from "bun";
import { connect, migrate } from "./db.ts";
import { Hub, type Session } from "./hub.ts";
import * as store from "./store.ts";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");
const port = Number(process.env.PORT ?? 7575);

const sql = connect(databaseUrl);
await migrate(sql);
const hub = new Hub(sql);

interface Conn {
	/** Set by `hello`. */
	session: Session | null;
	/** Requests on one connection run strictly in arrival order. */
	queue: Promise<void>;
}

async function dispatch(ws: ServerWebSocket<Conn>, req: Request): Promise<Results[Request["op"]]> {
	if (req.op === "hello") {
		if (ws.data.session) throw new store.KnowError("connection is already identified");
		await store.upsertAgent(sql, req.agent);
		const subs = await store.listSubscriptions(sql, req.agent.id);
		const session: Session = {
			agent: req.agent,
			send: frame => ws.send(JSON.stringify(frame)),
			subs: new Map(),
			closed: false,
		};
		ws.data.session = session;
		hub.add(session, subs);
		return { subscriptions: subs };
	}
	const session = ws.data.session;
	if (!session) throw new store.KnowError("send hello first");
	const agent = session.agent;
	switch (req.op) {
		case "type.define":
			return store.defineType(sql, agent.id, req);
		case "type.list":
			return store.listTypes(sql);
		case "type.get":
			return store.getType(sql, req.name, req.version);
		case "entry.put": {
			const entry = await store.putEntry(sql, agent, req);
			hub.publish(entry);
			return { id: entry.id, seq: entry.seq };
		}
		case "entry.query": {
			const { op: _op, ...filter } = req;
			return store.selectEntries(sql, { ...filter, oldestFirst: false });
		}
		case "sub.create": {
			const sub = await store.createSubscription(sql, agent.id, req);
			hub.subscribe(session, sub);
			return sub;
		}
		case "sub.list":
			return store.listSubscriptions(sql, agent.id);
		case "sub.delete": {
			const deleted = await store.deleteSubscription(sql, agent.id, req.id);
			hub.unsubscribe(session, req.id);
			return { deleted };
		}
		case "ack":
			await store.ackSubscription(sql, agent.id, req.sub, req.seq);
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
		return new Response("not found", { status: 404 });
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
