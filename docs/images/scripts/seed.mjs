// Seeds a scratch instance with invented data for the README screenshots: people sam and dana,
// projects api, webapp and infra, entries with references, messages and tasks with a dependency.
// B optionally names a second scratch instance with a link endpoint; omit it for a local-only
// fixture. Never point this at a live daemon.
const A = process.env.A;
const B = process.env.B;
if (!A) throw new Error("Set A to the scratch daemon WebSocket URL");
for (const value of [A, B].filter(Boolean)) {
	const url = new URL(value);
	if (url.port === "7575")
		throw new Error("Refusing port 7575; choose an explicitly isolated scratch port");
}

function client(url) {
	let next = 1;
	const waiting = new Map();
	const ws = new WebSocket(url);
	const ready = new Promise((res, rej) => {
		ws.onopen = res;
		ws.onerror = () => rej(new Error(`cannot reach ${url}`));
	});
	ws.onmessage = ev => {
		const frame = JSON.parse(ev.data);
		if (!("id" in frame)) return;
		const one = waiting.get(frame.id);
		if (one === undefined) return;
		waiting.delete(frame.id);
		frame.ok ? one.res(frame.result) : one.rej(new Error(frame.error));
	};
	return {
		ready,
		req: req =>
			new Promise((res, rej) => {
				const id = next++;
				waiting.set(id, { res, rej });
				ws.send(JSON.stringify({ id, req }));
			}),
		close: () => ws.close(),
	};
}

const sam = client(A);
await sam.ready;
await sam.req({ op: "hello", session: "seed-sam", identity: { kind: "user", name: "sam" }, client: { kind: "seed", protocol: 2 } });

const agent = (project, name) => {
	const one = client(A);
	return one.ready
		.then(() => one.req({ op: "hello", session: `seed-${project}-${name ?? "main"}`, identity: { kind: "agent", project, ...(name ? { name } : {}) }, owner: "sam", client: { kind: "seed", protocol: 2 } }))
		.then(() => one);
};
const api = await agent("api");
const review = await agent("api", "review");
const webapp = await agent("webapp");
const infra = await agent("infra");
await infra.req({ op: "session.update", title: "nightly deploy", state: { status: "working", detail: "rolling out 2.4.0 to staging" } });
await api.req({ op: "session.update", title: "retry path", state: { status: "working", detail: "reading the gateway log" } });
await review.req({ op: "session.update", title: "review queue", state: { status: "waiting", detail: "the api branch to be pushed" } });

await api.req({
	op: "type.define",
	name: "finding",
	description: "something that turned out to be so, with the evidence for it",
	// `answered_by` and `rests_on` make the graph a graph: a finding points at the decision that
	// answers it and at the facts it rests on, so the picture has edges and not only dots.
	schema: { type: "object", properties: { observation: { type: "string" }, evidence: { type: "string" }, answered_by: { type: "string", "x-know-ref": "*" }, rests_on: { type: "array", items: { type: "string", "x-know-ref": "*" } } }, required: ["observation"] },
});
await api.req({
	op: "type.define",
	name: "decision",
	description: "a choice that is now in force, and why",
	schema: { type: "object", properties: { decision: { type: "string" }, context: { type: "string" }, because_of: { type: "array", items: { type: "string", "x-know-ref": "*" } } }, required: ["decision"] },
});
await api.req({
	op: "type.define",
	name: "fact",
	description: "something that is so",
	schema: { type: "object", properties: { subject: { type: "string" }, statement: { type: "string" }, source: { type: "string" } }, required: ["statement"] },
});

const recorded = {};
const record = async (who, key, entry) => {
	const put = await who.req({ op: "entry.put", scope: ["*"], ...entry });
	recorded[key] = put.id;
	return put.id;
};
// Recorded in the order they refer to one another: the facts first, then what rests on them.
await record(infra, "schedule", { type: "fact", topic: "infra.deploys", title: "Staging rolls out at 02:00", data: { subject: "staging deploys", statement: "Staging takes the newest tag at 02:00 UTC, one service at a time.", source: "infra/deploy.yaml" } });
await record(api, "retryDecision", { type: "decision", topic: "api.retries", title: "Retries carry an idempotency key", tags: ["adr"], data: { decision: "Every retried write carries an idempotency key.", context: "A retried write without one landed twice." } });
await record(infra, "oneAtATime", { type: "decision", topic: "infra.deploys", title: "One service at a time", tags: ["adr"], data: { decision: "A deploy rolls one service at a time and stops on the first failure.", context: "A parallel roll-out took the whole of staging down for an hour.", because_of: [recorded.schedule] } });
await record(api, "duplicate", { type: "finding", topic: "api.retries", title: "Retries send no idempotency key", tags: ["retries"], data: { observation: "A retried write carries no idempotency key, so it lands twice.", evidence: "src/retry.ts line 41 resends without the key; retries.test.ts shows the duplicate.", answered_by: recorded.retryDecision } });
await record(webapp, "cookie", { type: "finding", topic: "webapp.api.auth", title: "The session cookie outlives its token", data: { observation: "The cookie is kept for thirty days while the token it carries lasts an hour.", evidence: "web/src/session.ts: maxAge is 30d, the token's exp is 1h." } });
await record(review, "scope", { type: "finding", topic: "api.search.auth", title: "Search ignores the scope filter", data: { observation: "A search with a scope returns entries outside it when the text matches a title.", evidence: "The title branch of the query joins before the scope check.", rests_on: [recorded.retryDecision] } });
await record(infra, "nightly", { type: "finding", topic: "infra.deploys", title: "The nightly roll-out stops on the first failure", data: { observation: "A failed service leaves the rest on the old tag until morning.", evidence: "The deploy log ends at the first non-zero exit.", answered_by: recorded.oneAtATime, rests_on: [recorded.schedule] } });

await api.req({ op: "channel.create", name: "deploys", description: "What is going out, and what went wrong" });
for (const who of [api, infra, webapp, review]) await who.req({ op: "channel.join", channel: "deploys" });
await infra.req({ op: "channel.post", channel: "deploys", body: "Rolling 2.4.0 to staging now, one service at a time." });
await api.req({ op: "channel.post", channel: "deploys", body: "The retry fix is in it: writes carry an idempotency key from this tag on." });
await review.req({ op: "channel.post", channel: "deploys", body: "Reviewed and merged. Watching the duplicate-write count tonight." });
await infra.req({ op: "channel.post", channel: "deploys", body: "Staging is green. Production tomorrow at 09:00 unless something turns up." });

const first = await sam.req({ op: "task.create", title: "Retries without an idempotency key", description: "The retry path sends no idempotency key, so a retried write lands twice. Done when retries.test.ts passes.", areas: ["api/retries"], scope: ["*"] });
const second = await sam.req({ op: "task.create", title: "Roll the retry fix to production", description: "Once the fix is in staging overnight and the duplicate-write count is flat.", blocked_by: [first.id], areas: ["infra/deploys"], scope: ["*"] });
await sam.req({ op: "task.create", title: "Session cookie outlives its token", description: "The cookie is kept for thirty days, the token lasts an hour. Decide which wins.", areas: ["webapp/auth"], scope: ["*"] });
const claimed = await sam.req({ op: "task.create", title: "Search ignores the scope filter", description: "A search with a scope returns entries outside it when the text matches a title.", areas: ["api/search"], scope: ["*"] });
await api.req({ op: "task.claim", id: claimed.id });
const done = await sam.req({ op: "task.create", title: "Deploy one service at a time", description: "A parallel roll-out took staging down for an hour.", areas: ["infra/deploys"], scope: ["*"] });
await infra.req({ op: "task.claim", id: done.id });
await infra.req({ op: "task.complete", id: done.id, result: "The deploy rolls one service at a time and stops on the first failure." });

// An instance has exactly one local owner. Only create Dana when a second scratch daemon
// was supplied; a single-daemon capture still shows Sam's real directory of invented agents.
let dana, theirApi, linked;
if (B) {
	dana = client(B);
	await dana.ready;
	await dana.req({ op: "hello", session: "seed-dana", identity: { kind: "user", name: "dana" }, client: { kind: "seed", protocol: 2 } });
	theirApi = client(B);
	await theirApi.ready;
	await theirApi.req({ op: "hello", session: "seed-their-api", identity: { kind: "agent", project: "design" }, owner: "dana", client: { kind: "seed", protocol: 2 } });
	await theirApi.req({ op: "session.update", title: "design review", state: { status: "working", detail: "reviewing the shared retry schema" } });
	const invite = await sam.req({ op: "invite.create", contact: true, agents: "all", read: "all" });
	linked = await dana.req({ op: "peer.connect", url: invite.url });
	await dana.req({ op: "peer.grant", peer: linked.peer.id, contact: true, agents: "all" });
}

// Messages addressed to sam, so that the inbox has something waiting in it: the Messaging page
// pins the inbox at the top of the conversation list with that count.
for (const [who, body] of [
	[review, "The retry branch is pushed and green; it needs your eye on the migration before I merge it."],
	[infra, "Staging is on 2.4.0 since 02:00 and the duplicate-write count is flat. Production tomorrow?"],
]) {
	const direct = await who.req({ op: "channel.direct", with: ["user/sam"] });
	await who.req({ op: "channel.post", channel: direct.name, body });
}

console.log(JSON.stringify({ seeded: true, linked: linked?.accepted ?? false }));
// Keep the invented agents online while photographing the directory. Bound the lifetime even
// when the capture operator forgets to stop the seed process.
if (process.env.HOLD_SECONDS) {
	await new Promise(resolve => setTimeout(resolve, Number(process.env.HOLD_SECONDS) * 1000));
}
for (const one of [sam, api, review, webapp, infra, dana, theirApi]) one?.close();
