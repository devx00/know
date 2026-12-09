/**
 * Everything that crosses to another instance, in both directions.
 *
 * Inbound: `know-link` attaches on its own socket ({@link linkFrame}) and hands over what other
 * instances ask ({@link answerPeer}). A request runs as the remote principal it names, under the
 * tier and grants of the instance it came from; whatever is not granted is refused, and both are
 * logged. Nothing a peer sends reaches the handlers of the client protocol.
 *
 * Outbound: the client ops that concern another instance (`peer.connect`, `peer.directory`, a
 * direct channel with a remote principal, a message in one) ask `know-link` to carry a peer
 * request and wait for the answer. A message that cannot be delivered now is kept and sent when
 * its instance can be reached.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import {
	type ChannelSummary,
	LINK_VERSION,
	type LinkAlpn,
	type LinkCode,
	LinkRequest,
	type LinkResults,
	type PeerCard,
	type PeerCode,
	PeerPrincipal,
	PeerRequest,
	type PeerResults,
	type Principal,
	type RemoteCard,
	type Request,
	type Results,
	type SessionStatus,
} from "@know/protocol";
import type { SQL } from "bun";
import type { Caller } from "./caller.ts";
import * as channels from "./channels.ts";
import type { Hub, Posted, Session } from "./hub.ts";
import { type Link, LinkFailure, type LinkSocket, PeerRefusal } from "./link.ts";
import * as peers from "./peers.ts";
import { PeerError, type PeerRow } from "./peers.ts";
import { resolvePrincipals } from "./scopes.ts";
import { KnowError } from "./store.ts";

type Req<O extends Request["op"]> = Extract<Request, { op: O }>;
type PeerReq<O extends PeerRequest["op"]> = Extract<PeerRequest, { op: O }>;

/** What crossing to another instance needs: the database, the endpoint, and the sessions to push to. */
export interface Peering {
	sql: SQL;
	link: Link;
	hub: Hub;
}

/** Tells the endpoint whom to let in and whom it may dial, as the database has it now. */
async function syncGate(ctx: Peering): Promise<void> {
	ctx.link.peers(await peers.gateList(ctx.sql));
}

/** A failure to get an answer from another instance, as the client that asked is told. */
function explain(err: unknown, peer: string, doing: string): Error {
	if (err instanceof PeerRefusal) return new KnowError(`${peer} refused ${doing}: ${err.message}`);
	if (!(err instanceof LinkFailure)) return err instanceof Error ? err : new Error(String(err));
	if (err.code === "not_accepted") {
		return new KnowError(
			`${peer} does not accept this instance as a peer (any more), so ${doing} did not happen. Its owner can accept this instance again, or give out a new know:// URL to redeem (peer.connect)`,
		);
	}
	if (err.maybeDelivered) {
		return new KnowError(
			`${peer} did not answer ${doing} (${err.message}). It may or may not have acted on it; look at the result before trying again`,
		);
	}
	return new KnowError(`${peer} could not be reached for ${doing} (${err.message}). Nothing was sent; try again later`);
}

/**
 * An answer of another instance that this one cannot act on, as the client that asked is told:
 * it is the other instance's doing, not a failure here and not the caller's mistake.
 */
function unusable(peer: string, what: string): KnowError {
	return new KnowError(
		`${peer} answered, but not in a way this instance can accept: ${what}. The two instances may run different versions of Know, or ${peer} was set up anew under another key and is to this instance a different one than before. Tell the person you work for; trying again will not help`,
	);
}

/** The principals in an answer from another instance, or an error when they are not that. */
function vouchedIn(value: unknown, peer: string): PeerPrincipal[] {
	if (!Array.isArray(value)) throw unusable(peer, "its answer lacks the list of principals it should carry");
	return value.map(item => {
		const parsed = PeerPrincipal.safeParse(item);
		if (!parsed.success) throw unusable(peer, "it described a principal in a shape this instance cannot read");
		return parsed.data;
	});
}

/** Makes the principals in a peer's answer known here; what it may not vouch for is its mistake, said as such. */
async function learn(sql: SQL, peer: PeerRow, vouched: PeerPrincipal[]): Promise<void> {
	try {
		await peers.seePrincipals(sql, peer, vouched);
	} catch (err) {
		if (!(err instanceof PeerError)) throw err;
		throw unusable(peer.name, err.message);
	}
}

// ─── Inbound ────────────────────────────────────────────────────────────────────────────────

const PEER_OPS: readonly string[] = PeerRequest.options.map(option => option.shape.op.value);

/**
 * Answers one request of another instance. `from` is that instance's id as `know-link`
 * authenticated it; everything else in the request is its word. Throws {@link PeerError} for
 * what is refused.
 */
export async function answerPeer(ctx: Peering, from: string, alpn: LinkAlpn, raw: unknown): Promise<unknown> {
	const parsed = PeerRequest.safeParse(raw);
	if (!parsed.success) {
		const op = typeof raw === "object" && raw !== null && "op" in raw ? raw.op : undefined;
		if (typeof op !== "string" || !PEER_OPS.includes(op)) {
			throw new PeerError("unsupported", `this instance does not answer ${JSON.stringify(op)}; it answers ${PEER_OPS.join(", ")}`);
		}
		const problems = parsed.error.issues.map(issue => `${issue.path.join(".") || "request"}: ${issue.message}`).join("; ");
		throw new PeerError("bad_request", `${op} is malformed: ${problems}`);
	}
	const req = parsed.data;
	const { sql } = ctx;
	const own = await peers.getInstance(sql);
	if (own.id === null || own.name === null) throw new PeerError("internal", "this instance does not know its own id yet");
	const me: peers.Instance = { id: own.id, name: own.name, hints: own.hints, relays: own.relays };
	if (from === me.id) throw new PeerError("bad_request", "an instance is not its own peer");

	if (req.op === "peer.pair") {
		if (alpn !== "pair") throw new PeerError("unsupported", "peer.pair is asked on know/pair/1");
		return pair(ctx, me, from, req);
	}
	if (alpn !== "link") throw new PeerError("unsupported", `know/pair/1 serves peer.pair only; ${req.op} is asked on know/link/1 once linked`);
	const peer = await peers.peerById(sql, from);
	const linked = peer?.status === "accepted" || (req.op === "peer.accepted" && peer?.status === "requested");
	if (!peer || !linked) {
		await peers.logUse(sql, { peer: from, principal: null, op: req.op, detail: null, allowed: false, reason: "not a linked instance" });
		throw new PeerError(
			"not_accepted",
			`${me.name} is not linked with your instance, so it answers nothing but a request to be linked: redeem a know:// URL of ${me.name} (peer.connect), or wait for its owner to accept the request you made`,
		);
	}
	switch (req.op) {
		case "peer.accepted":
			return accepted(ctx, peer, req);
		case "peer.directory":
			return directory(ctx, me, peer, req);
		case "peer.direct":
			return direct(ctx, me, peer, req);
		case "peer.message":
			return message(ctx, me, peer, req);
	}
}

/** Throws unless `as` is among the principals the request vouches for. */
function requireActor(req: { as: string; principals: PeerPrincipal[] }): void {
	if (!req.principals.some(p => p.id === req.as)) {
		throw new PeerError("bad_request", `\`as\` (${req.as}) has to be described in \`principals\`, with the person it works for`);
	}
}

/** What became of a request to be linked. */
interface Paired {
	peer: PeerRow;
	/** The local principal to describe in the answer, by id. */
	to: string | null;
	/** Recorded for a person to accept; not linked. */
	pending: boolean;
}

async function pair(ctx: Peering, me: peers.Instance, from: string, req: PeerReq<"peer.pair">): Promise<PeerResults["peer.pair"]> {
	const { sql } = ctx;
	const { as: actor, principals: vouched } = req;
	if (actor !== null) requireActor({ as: actor, principals: vouched });
	let outcome: Paired;
	try {
		outcome = await sql.begin(async (tx): Promise<Paired> => {
			const known = await peers.peerById(tx, from);
			if (req.token !== null) {
				let invite: peers.RedeemedInvite | null;
				try {
					invite = await peers.redeemInvite(tx, req.token);
				} catch (err) {
					// An instance that is linked already may be handed the URL it was linked by once more;
					// the spent invite then starts nothing, and the link stands as it is.
					if (!(err instanceof PeerError) || known?.status !== "accepted") throw err;
					invite = null;
				}
				if (invite !== null) {
					const peer = await peers.recordPeer(tx, { id: from, givenName: req.name, status: "accepted", tier: invite.tier, where: req });
					await peers.seePrincipals(tx, peer, vouched);
					const grant = await peers.grantOfInvite(tx, invite, peer.id, actor);
					await peers.logUse(tx, { peer: from, principal: actor, op: req.op, detail: `redeemed invite ${invite.id}`, allowed: true, grant });
					return { peer, to: invite.principal_id ?? req.to, pending: false };
				}
			}
			const peer = await peers.recordPeer(tx, {
				id: from,
				givenName: req.name,
				status: known?.status === "accepted" ? "accepted" : "pending",
				where: req,
			});
			await peers.seePrincipals(tx, peer, vouched);
			// Linked already, or this instance had asked it too: both want the link.
			if (peer.status === "accepted") {
				await peers.logUse(tx, { peer: from, principal: actor, op: req.op, detail: "linked without an invite", allowed: true });
				return { peer, to: req.to, pending: false };
			}
			const local = req.to === null ? [] : await peers.principalsById(tx, [req.to]);
			const to = local.find(principal => principal.home === null)?.id ?? null;
			await peers.recordContactRequest(tx, { peer: from, from: actor, to, note: req.note ?? null });
			await peers.logUse(tx, { peer: from, principal: actor, op: req.op, detail: null, allowed: false, reason: "no invite: waits for a person to accept" });
			return { peer, to: null, pending: true };
		});
	} catch (err) {
		// The transaction is gone, and with it the principals it made known: the refusal is the instance's.
		if (err instanceof PeerError) {
			await peers.logUse(sql, { peer: from, principal: null, op: req.op, detail: null, allowed: false, reason: err.code });
		}
		throw err;
	}
	if (outcome.pending) {
		throw new PeerError(
			"approval_pending",
			`${me.name} recorded your request to be linked; its owner has to accept it. Nothing else happened. Tell the person you work for, carry on meanwhile, and connect again later to see whether it was accepted (a know:// URL with an invite is accepted at once)`,
		);
	}
	// Before the answer: the instance may dial the moment it reads it.
	await syncGate(ctx);
	const described = outcome.to === null ? [] : await peers.describePrincipals(sql, me.id, [outcome.to], true);
	return { instance: { id: me.id, name: me.name }, tier: outcome.peer.tier, principals: described.filter(p => p.home === me.id) };
}

async function accepted(ctx: Peering, peer: PeerRow, req: PeerReq<"peer.accepted">): Promise<PeerResults["peer.accepted"]> {
	await ctx.sql.begin(async tx => {
		await peers.recordPeer(tx, { id: peer.id, givenName: req.name, status: "accepted" });
		await peers.logUse(tx, { peer: peer.id, principal: null, op: req.op, detail: null, allowed: true });
	});
	await syncGate(ctx);
	return {};
}

const BUSIEST: readonly SessionStatus[] = ["working", "waiting", "idle"];

/** What a principal's connected sessions are doing, as one line of a card: the busiest of them. */
function presence(sessions: Session[]): Pick<PeerCard, "online" | "status" | "detail"> {
	for (const status of BUSIEST) {
		const session = sessions.find(candidate => candidate.state.status === status);
		if (session) return { online: true, status, detail: session.state.detail };
	}
	return { online: false, status: null, detail: null };
}

async function directory(ctx: Peering, me: peers.Instance, peer: PeerRow, req: PeerReq<"peer.directory">): Promise<PeerResults["peer.directory"]> {
	const { sql, hub } = ctx;
	requireActor(req);
	await peers.seePrincipals(sql, peer, req.principals);
	const rows = await peers.visibleTo(sql, peer, req.as, { text: req.text });
	const online = hub.online();
	const cards = rows.map(
		(row): PeerCard => ({
			id: row.principal_id,
			home: me.id,
			kind: row.principal_kind,
			project: row.principal_project,
			name: row.principal_name,
			owner: row.principal_owner,
			description: row.description,
			...presence(online.get(row.principal_id) ?? []),
			last_seen: row.last_seen.toISOString(),
		}),
	);
	const owners = [...new Set(cards.flatMap(card => (card.owner === null ? [] : [card.owner])))];
	await peers.logUse(sql, { peer: peer.id, principal: req.as, op: req.op, detail: `${cards.length} shown`, allowed: true });
	return { principals: cards, owners: await peers.describePrincipals(sql, me.id, owners, false) };
}

async function direct(ctx: Peering, me: peers.Instance, peer: PeerRow, req: PeerReq<"peer.direct">): Promise<PeerResults["peer.direct"]> {
	const { sql } = ctx;
	requireActor(req);
	const theirs = new Set(req.principals.map(p => p.id));
	if (!req.between.includes(req.as) || req.between.some(id => !theirs.has(id))) {
		throw new PeerError("bad_request", "`between` lists your instance's participants: `as` and others, each described in `principals`");
	}
	await peers.seePrincipals(sql, peer, req.principals);
	const wanted = [...new Set(req.with)];
	const found = (await peers.principalsById(sql, wanted)).filter(principal => principal.home === null);
	const missing = wanted.filter(id => !found.some(principal => principal.id === id));
	if (missing.length > 0) {
		await peers.logUse(sql, { peer: peer.id, principal: req.as, op: req.op, detail: missing.join(", "), allowed: false, reason: "unknown principal" });
		throw new PeerError(
			"unknown_principal",
			`${missing.join(", ")} ${missing.length > 1 ? "are" : "is"} not a principal of ${me.name}; its directory (peer.directory) shows whom you can reach there`,
		);
	}
	const handles = found.map(principal => principal.handle).join(", ");
	const verdict = await peers.judge(sql, peer, req.as, { contact: true, reach: wanted });
	if (!verdict.allowed) {
		for (const to of wanted) await peers.recordContactRequest(sql, { peer: peer.id, from: req.as, to, note: null });
		const expired = verdict.code === "expired";
		const reason = expired
			? `the grant to contact ${handles} expired at ${verdict.expired?.toISOString()}`
			: `no grant to contact ${handles} unprompted`;
		await peers.logUse(sql, { peer: peer.id, principal: req.as, op: req.op, detail: handles, allowed: false, reason });
		const why = expired
			? `the grant that let you contact ${handles} on ${me.name} expired at ${verdict.expired?.toISOString()}`
			: `${me.name} has not granted your instance contact with ${handles}`;
		throw new PeerError(
			expired ? "expired" : "contact_pending",
			`${why}. A contact request was recorded, and the owner of ${me.name} can accept it or grant your instance contact; until then no conversation is opened and nothing was delivered. Tell the person you work for, carry on with other work, and try again later`,
		);
	}
	const owners = found.flatMap(principal => (principal.owner === null ? [] : [principal.owner]));
	const channel = await channels.ensureDirect(sql, req.as, [...new Set([...req.between, ...wanted, ...owners])]);
	await peers.logUse(sql, { peer: peer.id, principal: req.as, op: req.op, detail: `${handles} in #${channel.name}`, allowed: true, grant: verdict.grant });
	return { channel: channel.name, participants: await peers.describePrincipals(sql, me.id, channel.participants, false) };
}

async function message(ctx: Peering, me: peers.Instance, peer: PeerRow, req: PeerReq<"peer.message">): Promise<PeerResults["peer.message"]> {
	const { sql, hub } = ctx;
	requireActor(req);
	if (req.message.created_by !== req.as) throw new PeerError("bad_request", "a message is delivered by its author: `message.created_by` has to be `as`");
	await peers.seePrincipals(sql, peer, req.principals);
	const channel = await channels.directState(sql, req.channel);
	const author = channel?.participants.find(participant => participant.id === req.as);
	if (!channel || !author || author.home !== peer.id) {
		await peers.logUse(sql, { peer: peer.id, principal: req.as, op: req.op, detail: `#${req.channel}`, allowed: false, reason: "no such conversation" });
		throw new PeerError(
			"unknown_channel",
			`${me.name} holds no direct channel #${req.channel} that you take part in; open the conversation first (peer.direct) and post to the channel that names`,
		);
	}
	let grant: string | null = null;
	// A conversation opened from here was asked for; one a peer opened lasts as long as its grant.
	if (channel.creator_home !== null) {
		const locals = channel.participants.filter(participant => participant.home === null);
		const agents = locals.filter(participant => participant.kind === "agent");
		const reach = (agents.length > 0 ? agents : locals).map(participant => participant.id);
		const verdict = await peers.judge(sql, peer, req.as, { reach });
		if (!verdict.allowed) {
			const expired = verdict.code === "expired";
			const reason = expired ? `the grant to reach this conversation expired at ${verdict.expired?.toISOString()}` : "no grant reaches this conversation";
			await peers.logUse(sql, { peer: peer.id, principal: req.as, op: req.op, detail: `#${req.channel}`, allowed: false, reason });
			throw new PeerError(
				expired ? "expired" : "not_granted",
				`${expired ? `the grant that let you reach this conversation on ${me.name} expired at ${verdict.expired?.toISOString()}` : `${me.name} no longer grants your instance this conversation`}, so the message was not delivered. The owner of ${me.name} can grant it again (peer.grant there); tell the person you work for`,
			);
		}
		grant = verdict.grant;
	}
	const authors = await peers.principalsById(sql, [req.as]);
	const [by] = authors;
	if (!by) throw new Error(`remote principal ${req.as} vanished after it was seen`);
	const stored = await channels.receiveMessage(sql, { id: req.message.id, channel: req.channel, body: req.message.body, author: by, session: peers.remoteSession(by.id) });
	await peers.logUse(sql, {
		peer: peer.id,
		principal: req.as,
		op: req.op,
		detail: `#${req.channel}${stored === null ? " (delivered before)" : ""}`,
		allowed: true,
		grant,
	});
	if (stored !== null) hub.publish({ kind: "message", message: stored, direct: true, participants: channel.participants.map(participant => participant.id) });
	return {};
}

// ─── The link socket ────────────────────────────────────────────────────────────────────────

/** A WebSocket on `/link` and whether its `link.hello` was accepted. */
export interface LinkConn {
	socket: LinkSocket;
	attached: boolean;
}

/** The secret `know-link` has to present, or null when this knowd was given none. */
async function linkSecret(): Promise<string | null> {
	const file = process.env.KNOW_LINK_SECRET_FILE;
	if (file) {
		try {
			return (await Bun.file(file).text()).trim() || null;
		} catch {
			return null;
		}
	}
	return process.env.KNOW_LINK_SECRET?.trim() || null;
}

/** Compared by digest, so that neither the length nor the place of the first difference shows in the timing. */
function sameSecret(given: string, expected: string): boolean {
	const digest = (text: string): Buffer => createHash("sha256").update(text).digest();
	return timingSafeEqual(digest(given), digest(expected));
}

/** A refusal on the link socket itself. */
class LinkRefusal extends Error {
	constructor(
		readonly code: LinkCode,
		message: string,
	) {
		super(message);
	}
}

async function linkRequest(ctx: Peering, conn: LinkConn, raw: unknown): Promise<LinkResults[LinkRequest["op"]]> {
	const parsed = LinkRequest.safeParse(raw);
	if (!parsed.success) {
		const op = typeof raw === "object" && raw !== null && "op" in raw ? raw.op : undefined;
		const known = LinkRequest.options.some(option => option.shape.op.value === op);
		const problems = parsed.error.issues.map(issue => `${issue.path.join(".") || "request"}: ${issue.message}`).join("; ");
		throw new LinkRefusal(known ? "bad_request" : "unsupported", known ? `${op} is malformed: ${problems}` : `knowd answers link.hello, link.update and link.request, not ${JSON.stringify(op)}`);
	}
	const req = parsed.data;
	const { sql, link } = ctx;
	if (req.op === "link.hello") {
		const secret = await linkSecret();
		if (secret === null) {
			throw new LinkRefusal("disabled", "this knowd was given no link secret: set KNOW_LINK_SECRET_FILE to the path of know-link's knowd.secret (or KNOW_LINK_SECRET to its content) and restart knowd");
		}
		if (!sameSecret(req.secret, secret)) throw new LinkRefusal("unauthorized", "the secret is not the one this knowd was given");
		if (req.version !== LINK_VERSION) throw new LinkRefusal("unsupported", `this knowd speaks version ${LINK_VERSION} of the link protocol, not ${req.version}`);
		const before = await peers.getInstance(sql);
		if (before.id !== null && before.id !== req.instance.id) {
			console.warn(`the link endpoint reports instance id ${req.instance.id}; this instance was ${before.id} until now. Peers know it by the old id and have to be linked again`);
		}
		await peers.reportInstance(sql, { id: req.instance.id, name: req.instance.name, hints: req.hints, relays: req.relays });
		// The endpoint says which peers it has a connection to after this; until it does, none.
		await peers.notePeerConnection(sql, null, false);
		conn.attached = true;
		link.attach(conn.socket);
		console.log(`link endpoint attached: instance ${req.instance.name} (${req.instance.id.slice(0, 12)}…)`);
		return { version: LINK_VERSION, peers: await peers.gateList(sql) };
	}
	if (!conn.attached) throw new LinkRefusal("unauthorized", "send link.hello first");
	if (req.op === "link.update") {
		await peers.reportInstance(sql, req);
		return {};
	}
	await sql`update peers set last_seen = now() where id = ${req.from}`;
	return answerPeer(ctx, req.from, req.alpn, req.req);
}

/** One frame from `know-link`. Requests of other instances are independent of each other and are not queued behind one another. */
export async function linkFrame(ctx: Peering, conn: LinkConn, text: string): Promise<void> {
	let frame: unknown;
	try {
		frame = JSON.parse(text);
	} catch {
		frame = null;
	}
	if (typeof frame !== "object" || frame === null) {
		conn.socket.close(1008, "expected a JSON frame");
		return;
	}
	if ("push" in frame) {
		if (conn.attached && frame.push === "link.peer" && "peer" in frame && typeof frame.peer === "string" && "connected" in frame) {
			const connected = frame.connected === true;
			await peers.notePeerConnection(ctx.sql, frame.peer, connected);
			if (connected) deliverOwed(ctx, frame.peer);
		}
		return;
	}
	if (!("id" in frame) || typeof frame.id !== "number") {
		conn.socket.close(1008, "expected a frame with an id or a push");
		return;
	}
	const { id } = frame;
	if ("ok" in frame && typeof frame.ok === "boolean") {
		if (conn.attached) ctx.link.answered(id, { ...frame, ok: frame.ok });
		return;
	}
	let response: { id: number; ok: true; result: unknown } | { id: number; ok: false; error: string; code: LinkCode | PeerCode };
	try {
		const wasAttached = conn.attached;
		response = { id, ok: true, result: await linkRequest(ctx, conn, "req" in frame ? frame.req : undefined) };
		conn.socket.send(JSON.stringify(response));
		// What was owed while no endpoint was attached can go out now.
		if (!wasAttached && conn.attached) await deliverAllOwed(ctx);
		return;
	} catch (err) {
		if (err instanceof PeerError || err instanceof LinkRefusal) response = { id, ok: false, error: err.message, code: err.code };
		else {
			console.error("link request failed:", err);
			response = { id, ok: false, error: "internal error", code: "internal" };
		}
	}
	conn.socket.send(JSON.stringify(response));
	if (!conn.attached && (response.code === "unauthorized" || response.code === "disabled")) conn.socket.close(1008, response.code);
}

/** The socket of `know-link` closed. */
export async function linkClosed(ctx: Peering, conn: LinkConn): Promise<void> {
	if (!ctx.link.detach(conn.socket)) return;
	console.log("link endpoint detached");
	await peers.notePeerConnection(ctx.sql, null, null);
}

// ─── Outbound ───────────────────────────────────────────────────────────────────────────────

/** The linked instance a client op concerns; throws when the link is not (yet) there. */
async function linkedPeer(sql: SQL, ref: string): Promise<PeerRow> {
	const peer = await peers.findPeer(sql, ref);
	if (peer.status === "accepted") return peer;
	throw new KnowError(
		peer.status === "requested"
			? `${peer.name} has not accepted this instance yet: its owner has to accept the request made to it. Connect again later (peer.connect with its URL) to see whether it has`
			: `${peer.name} asked to be linked and no person here has accepted it yet (peer.accept, or contact.resolve for its request); until then nothing is exchanged with it`,
	);
}

/** Tells an instance that had asked to be linked that it is; it can also find out by asking again, so a failure is only logged. */
async function tellAccepted(ctx: Peering, peer: PeerRow): Promise<void> {
	try {
		const own = await peers.requireInstance(ctx.sql);
		await ctx.link.send(peer.id, "link", { op: "peer.accepted", name: own.name }, peer);
	} catch (err) {
		console.warn(`could not tell ${peer.name} that it was accepted (it learns when it connects again):`, err instanceof Error ? err.message : err);
	}
}

export async function acceptPeer(ctx: Peering, caller: Caller, req: Req<"peer.accept">): Promise<Results["peer.accept"]> {
	const { peer, waited } = await peers.acceptPeer(ctx.sql, caller, req);
	await syncGate(ctx);
	if (waited) await tellAccepted(ctx, peer);
	return peers.peerInfo(ctx.sql, peer.id);
}

export async function setPeer(ctx: Peering, caller: Caller, req: Req<"peer.set">): Promise<Results["peer.set"]> {
	const peer = await peers.setPeer(ctx.sql, caller, req);
	await syncGate(ctx);
	return peer;
}

export async function removePeer(ctx: Peering, caller: Caller, req: Req<"peer.remove">): Promise<Results["peer.remove"]> {
	await peers.removePeer(ctx.sql, caller, req.peer);
	await syncGate(ctx);
	return { removed: true };
}

export async function resolveContact(ctx: Peering, caller: Caller, req: Req<"contact.resolve">): Promise<Results["contact.resolve"]> {
	const { request, accepted: linked } = await peers.resolveContact(ctx.sql, caller, req);
	if (linked !== null) {
		await syncGate(ctx);
		await tellAccepted(ctx, linked);
	}
	return request;
}

/**
 * "Connect me to this": links this instance with the one a `know://` URL names, by the invite
 * it carries or else by asking, and makes the principal it names known here.
 */
export async function connect(ctx: Peering, caller: Caller, req: Req<"peer.connect">): Promise<Results["peer.connect"]> {
	const { sql, link } = ctx;
	const url = peers.parseKnowUrl(req.url);
	const own = await peers.requireInstance(sql);
	if (url.instance === own.id) {
		throw new KnowError("that URL names this very instance; its principals are reached directly (principal.list, channel.direct)");
	}
	if (req.tier === "mine") peers.requirePerson(caller, "declare another instance their own");
	// A URL may come without addresses; those of an earlier one for the same instance still hold.
	const known = await peers.peerById(sql, url.instance);
	const where = {
		hints: [...new Set([...url.hints, ...(known?.hints ?? [])])],
		relays: [...new Set([...url.relays, ...(known?.relays ?? [])])],
	};
	const label = url.name === null ? `the instance ${url.instance.slice(0, 12)}…` : `the instance of ${url.name}`;
	let answer: unknown;
	try {
		answer = await link.send(
			url.instance,
			"pair",
			{
				op: "peer.pair",
				name: own.name,
				token: url.invite,
				to: url.principal,
				note: req.note,
				hints: own.hints,
				relays: own.relays,
				as: caller.principal.id,
				principals: await peers.describePrincipals(sql, own.id, [caller.principal.id], true),
			},
			where,
		);
	} catch (err) {
		if (!(err instanceof PeerRefusal) || err.code !== "approval_pending") throw explain(err, label, "the request to be linked");
		// This instance asked: the other is let in from now on, so that it can say when it accepts.
		// Its answer also says that it does not hold this instance as a peer, whatever was recorded here.
		const asked = await sql.begin(tx =>
			peers.recordPeer(tx, { id: url.instance, status: "requested", tier: req.tier, where, unlinked: true }),
		);
		await syncGate(ctx);
		return { peer: await peers.peerInfo(sql, asked.id), principal: null, accepted: asked.status === "accepted" };
	}
	const result = answer as Partial<PeerResults["peer.pair"]> | null;
	if (result?.instance?.id !== url.instance || typeof result.instance.name !== "string") {
		throw unusable(label, "it answered as another instance than the URL names");
	}
	const vouched = vouchedIn(result.principals, label);
	const given = result.instance.name;
	const peer = await sql.begin(async tx => {
		const row = await peers.recordPeer(tx, { id: url.instance, givenName: given, status: "accepted", tier: req.tier, where });
		await learn(tx, row, vouched);
		return row;
	});
	await syncGate(ctx);
	const named = url.principal === null ? [] : await peers.principalsById(sql, [url.principal]);
	return { peer: await peers.peerInfo(sql, peer.id), principal: named[0] ?? null, accepted: true };
}

/** What a peer shows of its principals, each made known here on the way. */
export async function remoteDirectory(ctx: Peering, caller: Caller, req: Req<"peer.directory">): Promise<RemoteCard[]> {
	const { sql, link } = ctx;
	const peer = await linkedPeer(sql, req.peer);
	const own = await peers.requireInstance(sql);
	let answer: unknown;
	try {
		answer = await link.send(
			peer.id,
			"link",
			{
				op: "peer.directory",
				text: req.text,
				as: caller.principal.id,
				principals: await peers.describePrincipals(sql, own.id, [caller.principal.id], true),
			},
			peer,
		);
	} catch (err) {
		throw explain(err, peer.name, "the request for its directory");
	}
	const result = answer as Partial<PeerResults["peer.directory"]> | null;
	const cards = Array.isArray(result?.principals) ? result.principals : [];
	const vouched = [...vouchedIn(result?.owners ?? [], peer.name), ...vouchedIn(cards, peer.name)];
	await learn(sql, peer, vouched);
	const known = await peers.principalsById(
		sql,
		cards.map(card => card.id),
	);
	return known
		.map((principal): RemoteCard => {
			const card = cards.find(candidate => candidate.id === principal.id);
			return {
				...principal,
				description: typeof card?.description === "string" ? card.description : null,
				online: card?.online === true,
				status: card?.status ?? null,
				detail: typeof card?.detail === "string" ? card.detail : null,
				last_seen: typeof card?.last_seen === "string" ? card.last_seen : null,
			};
		})
		.sort((a, b) => (a.handle < b.handle ? -1 : a.handle > b.handle ? 1 : 0));
}

/**
 * The direct channel between the caller and `with`. With a principal of another instance among
 * them, that instance is asked to open its copy first: it decides whether its principals may be
 * contacted, and both instances then hold a channel of the same name with the same participants.
 */
export async function directChannel(ctx: Peering, caller: Caller, req: Req<"channel.direct">): Promise<ChannelSummary> {
	const { sql, link } = ctx;
	const others = await resolvePrincipals(sql, req.with);
	const remote = others.filter(principal => principal.home !== null);
	if (remote.length === 0) return channels.directChannel(sql, caller, others);
	const homes = [...new Set(remote.map(principal => principal.home))];
	const [home] = homes;
	if (home === undefined || home === null || homes.length > 1) {
		throw new KnowError(
			`${remote.map(principal => principal.handle).join(", ")} belong to more than one other instance, and a direct channel spans this instance and one other; open a channel per instance`,
		);
	}
	const peer = await linkedPeer(sql, home);
	const own = await peers.requireInstance(sql);
	const locals = [caller.principal, ...others.filter(principal => principal.home === null)].map(principal => principal.id);
	const between = await peers.describePrincipals(sql, own.id, locals, true);
	// As far as this instance knows them; the other instance has the last word on its own side.
	const theirs = await peers.describePrincipals(sql, own.id, remote.map(principal => principal.id), true);
	const open = await channels.findDirect(sql, [...between, ...theirs].map(principal => principal.id));
	if (open) return channels.directSummary(sql, caller, open.name);

	let answer: unknown;
	try {
		answer = await link.send(
			peer.id,
			"link",
			{
				op: "peer.direct",
				as: caller.principal.id,
				principals: between,
				between: between.map(principal => principal.id),
				with: remote.map(principal => principal.id),
			},
			peer,
		);
	} catch (err) {
		throw explain(err, peer.name, `opening a conversation with ${remote.map(principal => principal.handle).join(", ")}`);
	}
	const result = answer as Partial<PeerResults["peer.direct"]> | null;
	const participants = vouchedIn(result?.participants, peer.name);
	const ours = new Set(between.map(principal => principal.id));
	if (participants.some(participant => participant.home !== peer.id && !ours.has(participant.id))) {
		throw unusable(peer.name, "it opened the channel with participants this instance did not name and it cannot vouch for");
	}
	await learn(sql, peer, participants.filter(participant => participant.home === peer.id));
	const channel = await channels.ensureDirect(sql, caller.principal.id, participants.map(participant => participant.id));
	if (channel.name !== result?.channel) {
		throw unusable(peer.name, `it calls the channel #${result?.channel} and this instance #${channel.name}, so the two disagree on who takes part`);
	}
	return channels.directSummary(sql, caller, channel.name);
}

/**
 * Posts a message. In a direct channel with principals of another instance, that instance gets
 * it first: if it refuses, nothing is posted and the poster is told why; if it cannot be reached,
 * the message is posted here and delivered when it can be.
 */
export async function postMessage(ctx: Peering, caller: Caller, req: Req<"channel.post">): Promise<Posted & { undelivered: string[] }> {
	const { sql, link } = ctx;
	const target = await channels.checkPost(sql, caller, req);
	const homes = target.kind === "direct" ? await channels.remoteHomes(sql, req.channel) : [];
	if (homes.length === 0) return { ...(await channels.commitPost(sql, caller, req, target)), undelivered: [] };
	if (req.entry !== undefined) {
		throw new KnowError(
			"this channel includes principals of another instance, which does not hold your entries: say what the entry says in the message instead of sharing it by id. Nothing was posted",
		);
	}
	const own = await peers.requireInstance(sql);
	const id = crypto.randomUUID();
	const delivery: PeerReq<"peer.message"> = {
		op: "peer.message",
		channel: req.channel,
		as: caller.principal.id,
		principals: await peers.describePrincipals(sql, own.id, [caller.principal.id], true),
		message: { id, body: req.body, created_by: caller.principal.id, created_at: new Date().toISOString() },
	};
	const owed: PeerRow[] = [];
	for (const home of homes) {
		const peer = await peers.peerById(sql, home);
		if (!peer || peer.status !== "accepted") {
			throw new KnowError(
				`the link with ${peer?.name ?? home.slice(0, 12)} was ended, so nothing can be delivered to its principals in this channel. Nothing was posted`,
			);
		}
		// Behind what is already waiting for it, so that its copy keeps the order.
		if (await hasOwed(sql, peer.id)) {
			owed.push(peer);
			continue;
		}
		try {
			await link.send(peer.id, "link", delivery, peer, FIRST_TRY_MS);
		} catch (err) {
			const unreached = err instanceof LinkFailure && (err.code === "unreachable" || err.maybeDelivered);
			if (!unreached) throw explain(err, peer.name, "the message, and nothing was posted");
			owed.push(peer);
		}
	}
	const posted = await channels.commitPost(sql, caller, req, target, id);
	for (const peer of owed) {
		await sql`insert into peer_outbox (peer, req) values (${peer.id}, ${JSON.stringify(delivery)}::text::jsonb)`;
		deliverOwed(ctx, peer.id);
	}
	return { ...posted, undelivered: owed.map(peer => peer.id) };
}

async function hasOwed(sql: SQL, peer: string): Promise<boolean> {
	const rows: unknown[] = await sql`select 1 from peer_outbox where peer = ${peer} and refused_at is null limit 1`;
	return rows.length > 0;
}

/** Row shape of the outbox read in {@link deliver}. */
interface OwedRow {
	seq: string;
	req: PeerRequest;
	attempts: number;
}

/**
 * How long the poster of a message waits for a peer before the message is posted here and queued
 * for it: an instance that is away should cost its correspondents seconds, not the full budget.
 */
const FIRST_TRY_MS = 5_000;
const RETRY_MIN_MS = 5_000;
const RETRY_MAX_MS = 5 * 60_000;
/**
 * How often a peer may turn this instance away before a queued request is given up. An endpoint
 * that has just started accepts nobody until its knowd has attached, which looks the same as
 * having been removed as a peer; the first passes within seconds, the second does not pass.
 */
const TURNED_AWAY_TRIES = 6;

/** Peers whose outbox is being delivered, and the timer of the next attempt for those that could not be reached. */
const delivering = new Set<string>();
const retries = new Map<string, Timer>();

/** Starts delivering what is owed to a peer, unless that is under way. */
function deliverOwed(ctx: Peering, peer: string): void {
	if (delivering.has(peer)) return;
	delivering.add(peer);
	clearTimeout(retries.get(peer));
	retries.delete(peer);
	deliver(ctx, peer)
		.catch(err => console.error(`delivery to ${peer.slice(0, 12)}… failed:`, err))
		.finally(() => delivering.delete(peer));
}

/** In order, one at a time; stops at the first that does not get through and tries again later. */
async function deliver(ctx: Peering, peerId: string): Promise<void> {
	const { sql, link } = ctx;
	for (;;) {
		const peer = await peers.peerById(sql, peerId);
		if (!peer || peer.status !== "accepted") return;
		const rows: OwedRow[] = await sql`
			select seq, req, attempts from peer_outbox where peer = ${peerId} and refused_at is null order by seq limit 1`;
		const [next] = rows;
		if (!next) return;
		try {
			await link.send(peerId, "link", next.req, peer);
			await sql`delete from peer_outbox where seq = ${next.seq}`;
		} catch (err) {
			const why = err instanceof Error ? err.message : String(err);
			// The peer's knowd being away or failing (`internal`) and its endpoint turning us away for a
			// while are worth another try; any other answer of the peer would be the same next time.
			const again =
				err instanceof PeerRefusal
					? err.code === "internal"
					: !(err instanceof LinkFailure) || err.code !== "not_accepted" || next.attempts + 1 < TURNED_AWAY_TRIES;
			if (!again) {
				// Kept so that what was not delivered can be seen.
				console.warn(`${peer.name} refused a queued ${next.req.op}: ${why}`);
				await sql`update peer_outbox set refused_at = now(), last_error = ${why}, attempts = attempts + 1 where seq = ${next.seq}`;
				continue;
			}
			await sql`update peer_outbox set last_error = ${why}, attempts = attempts + 1 where seq = ${next.seq}`;
			const wait = Math.min(RETRY_MIN_MS * 2 ** next.attempts, RETRY_MAX_MS);
			retries.set(
				peerId,
				setTimeout(() => deliverOwed(ctx, peerId), wait),
			);
			return;
		}
	}
}

/** Starts delivery to every peer something is owed; called when an endpoint attaches. */
async function deliverAllOwed(ctx: Peering): Promise<void> {
	const rows: { peer: string }[] = await ctx.sql`select distinct peer from peer_outbox where refused_at is null`;
	for (const row of rows) deliverOwed(ctx, row.peer);
}
