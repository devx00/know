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
	type Granted,
	isUuid,
	LINK_VERSION,
	type LinkAlpn,
	type LinkOrigin,
	type LinkCode,
	LinkRequest,
	type LinkResults,
	type Message,
	type Outdated,
	outOfRange,
	PEER_PROTOCOL,
	type PeerCard,
	type PeerCode,
	type PeerGranted,
	PeerPrincipal,
	PeerRequest,
	type PeerResults,
	type Principal,
	type RemoteCard,
	type Request,
	type Results,
	type SessionStatus,
	SPOKE_NOTHING,
} from "@know/protocol";
import type { SQL } from "bun";
import type { Caller } from "./caller.ts";
import * as channels from "./channels.ts";
import {
	actorOf,
	deliverAllOwed,
	deliverOwed,
	explain,
	FIRST_TRY_MS,
	hasOwed,
	learn,
	linkedPeer,
	owe,
	type Peering,
	requireActor,
	speaksIn,
	takeNotice,
	tell,
	unusable,
	vouchedIn,
} from "./crossing.ts";
import * as desk from "./desk.ts";
import * as federation from "./federation.ts";
import * as inbox from "./inbox.ts";
import * as discovery from "./discovery.ts";
import * as people from "./people.ts";
import * as replication from "./replication.ts";
import type { Posted, Session } from "./hub.ts";
import { LinkFailure, type LinkSocket, PeerRefusal } from "./link.ts";
import * as peers from "./peers.ts";
import { PeerError, type PeerRow } from "./peers.ts";
import { resolvePrincipals } from "./scopes.ts";
import { KnowError } from "./store.ts";
import * as tasklink from "./tasklink.ts";

type Req<O extends Request["op"]> = Extract<Request, { op: O }>;
type PeerReq<O extends PeerRequest["op"]> = Extract<PeerRequest, { op: O }>;

/**
 * The capability of an instance that knows a person is no party to the conversations of their
 * agents but observes them. Towards one without it, a direct channel is opened the way it was
 * before: with the owners of each side's principals among its participants.
 */
const OBSERVING = "channel.observe";

/** Tells the endpoint whom to let in and whom it may dial, as the database has it now. */
async function syncGate(ctx: Peering): Promise<void> {
	ctx.link.peers(await peers.gateList(ctx.sql));
}

// ─── Inbound ────────────────────────────────────────────────────────────────────────────────

const PEER_OPS: readonly string[] = PeerRequest.options.map(option => option.shape.op.value);

/**
 * The door the versions keep. Two instances answer each other while each one's protocol is at or
 * above the other's minimum ({@link COMPAT_WINDOW} holds the minimums within reach of recent
 * versions); outside that, every request is refused with `outdated` and the numbers, whichever
 * side is behind. Nothing is unlinked and no grant is touched: updating the older of the two
 * puts everything back. The people here are told once per peer and per pair of versions.
 */
async function gateVersion(ctx: Peering, me: peers.Instance, from: string, req: PeerRequest): Promise<void> {
	const { sql } = ctx;
	const known = await peers.peerById(sql, from);
	// A request to be linked carries what the sender speaks; for every other op, what it last reported.
	const theirs = ("speaks" in req && req.speaks) || (known ? peers.speaksOf(known) : SPOKE_NOTHING);
	const side = outOfRange({ protocol: PEER_PROTOCOL, min: peers.MIN_PEER }, theirs);
	if (side === null) {
		if (known?.outdated_side != null) await peers.clearOutdated(sql, from);
		return;
	}
	const label = known?.name ?? `${from.slice(0, 12)}…`;
	if (known !== undefined && (await peers.noteOutdated(sql, from, side, theirs))) {
		void inbox.notifyOutdated(ctx, from).catch(err => console.error("telling the people here of an outdated peer failed:", err));
	}
	await peers.logUse(sql, { peer: from, principal: null, op: req.op, detail: null, allowed: false, reason: `outdated: it speaks ${theirs.protocol}, this instance ${PEER_PROTOCOL}` });
	const old = side === "them" ? label : me.name;
	throw new PeerError(
		"outdated",
		`${me.name} speaks version ${PEER_PROTOCOL} of the instance protocol and answers ${peers.MIN_PEER} and up; your instance speaks ${theirs.protocol} and answers ${theirs.min} and up. The two no longer fit, so nothing was acted on. Update Know on ${old} to go on working with ${side === "them" ? me.name : label}; the link and everything granted stay as they are until then`,
		{ protocol: PEER_PROTOCOL, min: peers.MIN_PEER, saw: theirs.protocol, refused_by: me.name, refused: label } satisfies Outdated,
	);
}

// A request to be linked is the one thing a stranger can cause here, so what it may cost is bounded.
const pairsAsked = new Map<string, number[]>();
let pairsAskedInAll: number[] = [];
/** Requests to be linked one instance that is not linked may make in an hour, and all of them together. */
const PAIRS_PER_INSTANCE = 10;
const PAIRS_IN_ALL = 60;

/**
 * Holds how often instances that are not linked may ask to be linked. With `pairing.requests:
 * auto` whoever finds this instance becomes a peer, so the cost of being found has to have a
 * ceiling; a linked instance is not counted, since its asking again is how it is told that it
 * still is one.
 */
async function rateLimitPair(ctx: Peering, me: peers.Instance, from: string): Promise<void> {
	const known = await peers.peerById(ctx.sql, from);
	if (known?.status === "accepted") return;
	const counted = desk.within(pairsAsked, pairsAskedInAll, from, PAIRS_PER_INSTANCE, PAIRS_IN_ALL, Date.now());
	pairsAskedInAll = counted.all;
	if (counted.ok) return;
	await peers.logUse(ctx.sql, { peer: from, principal: null, op: "peer.pair", detail: null, allowed: false, reason: "too many requests to be linked this hour" });
	throw new PeerError(
		"busy",
		`${me.name} has taken as many requests to be linked as it takes in an hour and answers no more for now. Nothing was recorded. Try again later, or ask its owner for a know:// URL with an invite, which is not held back`,
	);
}

/**
 * Answers one request of another instance. `from` is that instance's id as `know-link`
 * authenticated it; everything else in the request is its word. `origin` is what the endpoint
 * says of the connection it came over (undefined from an endpoint that does not report it, which
 * is read as unknown). Throws {@link PeerError} for what is refused.
 */
export async function answerPeer(ctx: Peering, from: string, alpn: LinkAlpn, raw: unknown, origin?: LinkOrigin): Promise<unknown> {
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
	// Before anything else: two instances that no longer fit are told so and nothing is acted on.
	await gateVersion(ctx, me, from, req);
	// A report to the desk comes from an instance that is not linked; the desk keeps its own door.
	if (req.op === "desk.report" || req.op === "desk.follow" || req.op === "desk.status") {
		if (alpn !== "pair") throw new PeerError("unsupported", `${req.op} is asked on know/pair/1`);
		return desk.answer(ctx, me, from, req, origin);
	}
	// At the door: a blocked instance, principal or person gets no further than this, whatever it asks.
	const acting = "as" in req && typeof req.as === "string" ? req.as : null;
	const behind = acting === null || !("principals" in req) ? [] : req.principals.flatMap(p => (p.id === acting && p.owner !== null ? [p.owner] : []));
	const block = await inbox.blockOn(sql, from, acting, behind[0] ?? null);
	if (block !== null) {
		const until = block.until === null ? "" : ` until ${block.until.toISOString()}`;
		await peers.logUse(sql, { peer: from, principal: null, op: req.op, detail: acting, allowed: false, reason: `the ${block.what} is blocked${until}` });
		const whom = block.what === "instance" ? "your instance is" : block.what === "person" ? "the person you are or work for is" : "you are";
		throw new PeerError("blocked", `${me.name} takes nothing from you: ${whom} blocked there${until}. Tell the person you work for; asking again will not change it`);
	}

	if (req.op === "peer.pair") {
		if (alpn !== "pair") throw new PeerError("unsupported", "peer.pair is asked on know/pair/1");
		await rateLimitPair(ctx, me, from);
		return pair(ctx, me, from, req);
	}
	// Anyone may ask what an instance shows; what that is, its owner decides (discovery.configure).
	if (req.op === "peer.cards") {
		if (alpn !== "pair") throw new PeerError("unsupported", "peer.cards is asked on know/pair/1");
		return discovery.answerCards(ctx, me, from, req);
	}
	// The digits this instance gave for a request it holds; nobody has to be linked to send them.
	if (req.op === "peer.confirm") {
		if (alpn !== "pair") throw new PeerError("unsupported", "peer.confirm is asked on know/pair/1");
		return confirmed(ctx, me, from, req);
	}
	// The answer to a request to be linked may be a no, from an instance that then holds no link to say it over.
	if (alpn !== "link" && req.op !== "peer.answered") {
		throw new PeerError("unsupported", `know/pair/1 serves peer.pair and peer.cards; ${req.op} is asked on know/link/1 once linked`);
	}
	const peer = await peers.peerById(sql, from);
	const answering = req.op === "peer.accepted" || req.op === "peer.answered";
	const linked = peer?.status === "accepted" || (answering && peer?.status === "requested");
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
		case "peer.message.remove":
			return removal(ctx, peer, req);
		case "peer.entry":
			return federation.answerEntry(ctx, me, peer, req);
		case "peer.feed":
			return federation.answerFeed(ctx, me, peer, req);
		case "peer.nudge":
			return replication.answerNudge(ctx, peer, req);
		case "peer.proposal":
			return federation.answerProposal(ctx, peer, req);
		case "peer.task":
			return tasklink.answerTask(ctx, me, peer, req);
		case "peer.board":
			return tasklink.answerBoard(ctx, me, peer, req);
		case "peer.board.ready":
			return tasklink.answerReady(ctx, peer, req);
		case "peer.answered":
			return answered(ctx, peer, req);
		case "peer.identity":
			return people.answerIdentity(ctx, peer, req);
		case "peer.certificate":
			return people.answerCertificate(ctx, me, peer, req);
		case "peer.read":
		case "peer.read":
			return inbox.answerRead(ctx, peer, req);
		case "hub.publish":
			return discovery.answerPublish(ctx, me, peer, req);
		case "hub.query":
			return discovery.answerQuery(ctx, me, peer, req);
		case "hub.introduce":
			return discovery.answerIntroduce(ctx, me, peer, req);
		case "hub.introduction": {
			const { result, request } = await discovery.answerIntroduction(ctx, me, peer, req);
			// Nothing to tell a person about when the instance was linked already.
			if (request !== null) await inbox.notifyRequest(ctx, request);
			return result;
		}
	}
}

/** What became of a request to be linked. */
interface Paired {
	peer: PeerRow;
	/** The local principal to describe in the answer, by id. */
	to: string | null;
	/** Recorded for a person to accept; not linked. */
	pending: boolean;
	/** `pending`: the request a person has to answer. */
	request?: string;
	/** `pending`: the instance asks for the digits its person is to give the asking person. */
	code?: boolean;
}

async function pair(ctx: Peering, me: peers.Instance, from: string, req: PeerReq<"peer.pair">): Promise<PeerResults["peer.pair"]> {
	const { sql } = ctx;
	const { as: actor, principals: vouched } = req;
	if (actor !== null) requireActor({ as: actor, principals: vouched });
	let outcome: Paired;
	// A wrong code is counted once the transaction is over: it rolls back, and taking a second
	// connection to count on while it is open would hold two of the pool for one request.
	let wrongCode = false;
	try {
		outcome = await sql.begin(async (tx): Promise<Paired> => {
			const known = await peers.peerById(tx, from);
			if (req.token !== null || req.code !== null) {
				let invite: peers.RedeemedInvite | null;
				try {
					invite = req.token !== null ? await peers.redeemInvite(tx, req.token) : await peers.redeemCode(tx, req.code ?? "");
				} catch (err) {
					if (req.code !== null && err instanceof PeerError) wrongCode = true;
					// An instance that is linked already may be handed the URL it was linked by once more;
					// the spent invite then starts nothing, and the link stands as it is.
					if (!(err instanceof PeerError) || known?.status !== "accepted") throw err;
					// This transaction commits, so the count belongs on it.
					if (wrongCode) {
						await peers.countWrongTry(tx, from);
						wrongCode = false;
					}
					invite = null;
				}
				if (invite !== null) {
					const peer = await peers.recordPeer(tx, { id: from, givenName: req.name, status: "accepted", tier: invite.tier, where: req, speaks: req.speaks, acceptedBy: req.code !== null ? "code" : "invite" });
					await peers.seePrincipals(tx, peer, vouched);
					const grant = await peers.grantOfInvite(tx, invite, peer.id, actor);
					await peers.logUse(tx, { peer: from, principal: actor, op: req.op, detail: `redeemed invite ${invite.id}`, allowed: true, grant });
					return { peer, to: invite.principal_id ?? req.to, pending: false };
				}
			}
			const rule = await discovery.pairingRule(tx);
			const peer = await peers.recordPeer(tx, {
				id: from,
				givenName: req.name,
				status: known?.status === "accepted" ? "accepted" : "pending",
				// Asking each other at the same time is consent enough for a link, but not for one that
				// wants a code: that instance's person still has to hand the digits over.
				unlinked: rule.confirm && known?.status !== "accepted",
				where: req,
				speaks: req.speaks,
				// Both instances asked, so a person here asked for this one.
				acceptedBy: "person",
			});
			await peers.seePrincipals(tx, peer, vouched);
			// Linked already, or this instance had asked it too: both want the link.
			if (peer.status === "accepted") {
				await peers.logUse(tx, { peer: from, principal: actor, op: req.op, detail: "linked without an invite", allowed: true });
				return { peer, to: req.to, pending: false };
			}
			const local = req.to === null ? [] : await peers.principalsById(tx, [req.to]);
			const to = local.find(principal => principal.home === null)?.id ?? null;
			// An agent that takes contact unasked is reason enough to let the instance in for it alone.
			const unasked = to === null ? new Set<string>() : await discovery.autoAccepts(tx, [to]);
			if (rule.requests === "auto" || unasked.has(to ?? "")) {
				const taken = await peers.recordPeer(tx, {
					id: from,
					givenName: req.name,
					status: "accepted",
					where: req,
					speaks: req.speaks,
					acceptedBy: rule.requests === "auto" ? "auto" : "auto_accept",
				});
				const columns = rule.requests === "auto" ? rule.grant : null;
				const reach = [...new Set([...(columns?.reach_all ? [] : (columns?.reach ?? [])), ...(to !== null && unasked.has(to) ? [to] : [])])];
				const grant =
					columns === null && reach.length === 0
						? null
						: await peers.insertGrant(tx, {
								contact: columns?.contact ?? true,
								reach_all: columns?.reach_all ?? false,
								reach,
								read_all: columns?.read_all ?? false,
								read_scopes: columns?.read_scopes ?? [],
								write_all: columns?.write_all ?? false,
								write_scopes: columns?.write_scopes ?? [],
								write_mode: columns?.write_mode ?? "proposed",
								tasks: columns?.tasks ?? false,
								claim_all: columns?.claim_all ?? false,
								claim_scopes: columns?.claim_scopes ?? [],
								peer: taken.id,
								principal: null,
								expiresAt: columns?.expires_in == null ? null : new Date(Date.now() + columns.expires_in * 1000),
								invite: null,
								createdBy: await peers.someone(tx),
							});
				const why = rule.requests === "auto" ? "accepted without being asked (pairing.configure)" : "accepted for an agent that takes contact unasked";
				await peers.logUse(tx, { peer: from, principal: actor, op: req.op, detail: why, allowed: true, grant });
				return { peer: taken, to, pending: false };
			}
			if (rule.requests === "invite") {
				await peers.logUse(tx, { peer: from, principal: actor, op: req.op, detail: null, allowed: false, reason: "no invite: this instance takes none without one" });
				throw new PeerError(
					"refused",
					`${me.name} is linked only by an invite or a pairing code, so nothing was recorded and nobody there was told. Ask the person who runs it for a know:// URL with an invite, or for a pairing code to redeem (peer.connect with \`code\` and \`instance\`)`,
				);
			}
			// Digits for this request, kept here: the person gives them to the person who asked.
			const digits = rule.confirm ? peers.newDigits() : null;
			const request = await peers.recordContactRequest(tx, { peer: from, from: actor, to, note: req.note ?? null, confirmation: digits });
			await peers.logUse(tx, { peer: from, principal: actor, op: req.op, detail: null, allowed: false, reason: "no invite: waits for a person to accept" });
			return { peer, to: null, pending: true, request, code: digits !== null };
		});
	} catch (err) {
		// The transaction has rolled back, so the count survives the refusal; it is taken here, and
		// not inside, for the same reason.
		if (wrongCode) await peers.countWrongTry(sql, from);
		// The transaction is gone, and with it the principals it made known: the refusal is the instance's.
		if (err instanceof PeerError) {
			await peers.logUse(sql, { peer: from, principal: null, op: req.op, detail: null, allowed: false, reason: err.code });
		}
		throw err;
	}
	if (outcome.pending) {
		if (outcome.request !== undefined) await inbox.notifyRequest(ctx, outcome.request);
		if (outcome.code === true) {
			throw new PeerError(
				"code_pending",
				`${me.name} recorded your request to be linked. Its owner has to accept it and to give the person you work for a six-digit code, by whatever way the two of them already have; that person then enters it here (peer.confirm). Nothing is in effect until both have happened. Tell the person you work for and carry on meanwhile`,
			);
		}
		throw new PeerError(
			"approval_pending",
			`${me.name} recorded your request to be linked; its owner has to accept it. Nothing else happened. Tell the person you work for, carry on with other work, and connect again later to see whether it was accepted (a know:// URL with an invite is accepted at once)`,
		);
	}
	// Before the answer: the instance may dial the moment it reads it.
	await syncGate(ctx);
	const granted = await peers.grantedTo(sql, outcome.peer, actor);
	const mentioned = [...(outcome.to === null ? [] : [outcome.to]), ...(granted === null || granted.agents === "all" ? [] : granted.agents)];
	const described = mentioned.length === 0 ? [] : await peers.describePrincipals(sql, me.id, mentioned, true);
	return {
		instance: { id: me.id, name: me.name },
		speaks: peers.ownSpeaks(),
		tier: outcome.peer.tier,
		principals: described.filter(p => p.home === me.id),
		granted,
	};
}


/**
 * Answers `peer.confirm`: the digits a person here gave the person who asked, sent back by their
 * instance. Right digits make the request confirmed, and link the two if a person has accepted
 * it; wrong ones are counted, and five of them close the request. What the digits are is never
 * said, not even in a refusal.
 */
async function confirmed(ctx: Peering, me: peers.Instance, from: string, req: PeerReq<"peer.confirm">): Promise<PeerResults["peer.confirm"]> {
	const { sql } = ctx;
	const asking = (await peers.contactRequests(sql, { pendingOnly: false })).find(
		request =>
			request.peer.id === from && request.confirmation !== null && !request.confirmed && (request.status === "pending" || request.status === "accepted"),
	);
	if (!asking) {
		await peers.logUse(sql, { peer: from, principal: null, op: req.op, detail: null, allowed: false, reason: "no request of yours asks for a code" });
		throw new PeerError(
			"code_closed",
			`${me.name} holds no request of your instance that waits for a code; ask to be linked again (peer.connect there) and its owner will give the person you work for new digits`,
		);
	}
	if (!peers.sameDigits(req.code, asking.confirmation ?? "")) {
		const left = await peers.countWrongCode(sql, asking.id);
		await peers.logUse(sql, { peer: from, principal: null, op: req.op, detail: `${asking.wrong_tries + 1} wrong`, allowed: false, reason: "wrong code" });
		await inbox.notifyRequest(ctx, asking.id);
		// `code_closed` rather than `wrong_code` on the last try: by it the asking side records that nothing here waits for digits any more.
		throw new PeerError(
			left > 0 ? "wrong_code" : "code_closed",
			left > 0
				? `those are not the digits the owner of ${me.name} gave; ${left} ${left === 1 ? "try" : "tries"} left before the request is closed. Ask the person who gave them to read them out again`
				: `those are not the digits the owner of ${me.name} gave, and too many were tried: the request is closed. Ask to be linked again (peer.connect) for a new one`,
		);
	}
	const linked = await peers.confirmRequest(sql, asking.id);
	await inbox.notifyRequest(ctx, asking.id);
	await peers.logUse(sql, { peer: from, principal: null, op: req.op, detail: linked === null ? "confirmed, waiting for a person" : "confirmed and linked", allowed: true });
	if (linked === null) return { accepted: false, instance: { id: me.id, name: me.name }, tier: "peer", principals: [], granted: null };
	await syncGate(ctx);
	const granted = await peers.grantedTo(sql, linked, asking.from?.id ?? null);
	const mentioned = [...(asking.to === null ? [] : [asking.to.id]), ...(granted === null || granted.agents === "all" ? [] : granted.agents)];
	const described = mentioned.length === 0 ? [] : await peers.describePrincipals(sql, me.id, mentioned, true);
	return { accepted: true, instance: { id: me.id, name: me.name }, tier: linked.tier, principals: described.filter(p => p.home === me.id), granted };
}
/** Answers `peer.answered`: what a person on the sender decided about something a local principal asked of it. */
async function answered(ctx: Peering, peer: PeerRow, req: PeerReq<"peer.answered">): Promise<PeerResults["peer.answered"]> {
	const { sql } = ctx;
	const actor = await actorOf(sql, peer, req);
	const detail = `${req.accepted ? "accepted" : "declined"} ${req.about === null ? "the link" : `contact with ${req.about}`}`;
	// Only an answer to a question: without this, the op would let any peer write to any principal here.
	if (!(await peers.takeAsk(sql, { peer: peer.id, principal: req.to, target: req.about }))) {
		await peers.logUse(sql, { peer: peer.id, principal: actor.id, op: req.op, detail, allowed: false, reason: "nobody here waits for that answer" });
		throw new PeerError("refused", `no principal of this instance waits for that answer: ${req.to} asked no such thing of your instance, or was answered already`);
	}
	await takeNotice(ctx, actor, req.to, req.notice, {});
	await peers.logUse(sql, { peer: peer.id, principal: actor.id, op: req.op, detail, allowed: true });
	return {};
}

async function accepted(ctx: Peering, peer: PeerRow, req: PeerReq<"peer.accepted">): Promise<PeerResults["peer.accepted"]> {
	// The other side saying "accepted" must not get past the digits: what it says is recorded, the
	// link is not. It takes effect when the code is entered (`peer.confirm`).
	let owed = true;
	await ctx.sql.begin(async tx => {
		// The row lock first, then the rule: a code entered in between must not leave the row
		// saying one thing and this decision another.
		await peers.lockPeer(tx, peer.id);
		owed = await peers.codeOwed(tx, peer.id);
		await peers.recordPeer(tx, {
			id: peer.id,
			givenName: req.name,
			status: owed ? "requested" : "accepted",
			speaks: req.speaks,
			...(owed ? {} : { acceptedBy: await peers.acceptedByPerson(tx, peer.id) }),
		});
		await peers.logUse(tx, {
			peer: peer.id,
			principal: null,
			op: req.op,
			detail: null,
			allowed: !owed,
			...(owed ? { reason: "a confirmation code this instance asked for has not been entered" } : {}),
		});
	});
	await syncGate(ctx);
	// Nothing of an instance that still owes its digits is in effect here, identities included.
	// Not awaited: the peer waits for this answer, and asks the same of this instance by itself.
	if (!owed) void people.exchangeIdentity(ctx, peer);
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
			reachable: row.reachable,
		}),
	);
	const granted = await peers.grantedTo(sql, peer, req.as);
	const shown = new Set(cards.map(card => card.id));
	const others = [
		...cards.flatMap(card => (card.owner === null ? [] : [card.owner])),
		...(granted === null || granted.agents === "all" ? [] : granted.agents.filter(id => !shown.has(id))),
	];
	await peers.logUse(sql, { peer: peer.id, principal: req.as, op: req.op, detail: `${cards.length} shown`, allowed: true });
	return {
		principals: cards,
		owners: (await peers.describePrincipals(sql, me.id, [...new Set(others)], true)).filter(p => p.home === me.id && !shown.has(p.id)),
		granted,
	};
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
		for (const to of wanted) await inbox.notifyRequest(ctx, await peers.recordContactRequest(sql, { peer: peer.id, from: req.as, to, note: null }));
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
	// A person asked for is one participant on all their instances: the others this instance
	// knows take part too, so that an answer written here reaches them. The person an agent works
	// for is no party to it: they read their agents' conversations and may answer in them, which
	// makes them observe them (`channel.observe`). An instance from before that is given the old
	// shape, owners and all: it accepts a message only from a participant, so dropping them there
	// would stop its people writing in their own agents' conversations.
	const observes = peers.speaksOf(peer).capabilities.includes(OBSERVING);
	const owners = observes ? [] : found.flatMap(principal => (principal.owner === null ? [] : [principal.owner]));
	const selves = (await Promise.all(found.filter(principal => principal.kind === "user").map(principal => people.otherSelves(sql, principal.id)))).flat();
	const channel = await channels.ensureDirect(sql, req.as, [...new Set([...req.between, ...wanted, ...owners, ...selves])]);
	await peers.logUse(sql, { peer: peer.id, principal: req.as, op: req.op, detail: `${handles} in #${channel.name}`, allowed: true, grant: verdict.grant });
	return { channel: channel.name, participants: await peers.describePrincipals(sql, me.id, channel.participants, false) };
}

async function message(ctx: Peering, me: peers.Instance, peer: PeerRow, req: PeerReq<"peer.message">): Promise<PeerResults["peer.message"]> {
	const { sql, hub } = ctx;
	requireActor(req);
	if (req.message.created_by !== req.as) throw new PeerError("bad_request", "a message is delivered by its author: `message.created_by` has to be `as`");
	await peers.seePrincipals(sql, peer, req.principals);
	// Another instance of a person who takes part is that person: it joins where it was not known when the channel was made.
	await sql`
		insert into channel_participants (channel, principal_id)
		select c.name, them.id
		from channels c, principals them
		where c.name = ${req.channel} and c.kind = 'direct' and them.id = ${req.as}::uuid and them.person is not null
			and exists (
				select 1 from channel_participants cp join principals p on p.id = cp.principal_id
				where cp.channel = c.name and p.person = them.person)
		on conflict do nothing`;
	const channel = await channels.directState(sql, req.channel);
	const author = channel?.participants.find(participant => participant.id === req.as);
	// A person of the peer whose agent is a party to the conversation reads it there as a person
	// here reads their agents' conversations, and may answer in it as themselves. Their answer is
	// taken, and they observe this instance's copy from then on; who takes part is not touched.
	const observing =
		channel !== undefined && author === undefined && (await channels.observeAsOwner(sql, req.channel, req.as, peer.id));
	if (!channel || (!observing && (!author || author.home !== peer.id))) {
		await peers.logUse(sql, { peer: peer.id, principal: req.as, op: req.op, detail: `#${req.channel}`, allowed: false, reason: "no such conversation" });
		throw new PeerError(
			"unknown_channel",
			`${me.name} holds no direct channel #${req.channel} that you take part in or read along in; open the conversation first (peer.direct) and post to the channel that names`,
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

/**
 * A person removes a message here. Only this instance's copy goes: a linked instance that is a
 * party to the channel is told that it was removed here and by whom, and its own people decide
 * what to do with their copy. An instance too old to know `message.remove` is told nothing, and
 * the removal here stands either way.
 */
export async function removeMessage(ctx: Peering, caller: Caller, id: string): Promise<Message> {
	const { sql, hub, link } = ctx;
	const message = await channels.removeMessage(sql, caller, id);
	const state = await channels.directState(sql, message.channel);
	hub.removed({ push: "removal", channel: message.channel, message }, state?.participants.map(participant => participant.id) ?? []);
	const homes = await channels.remoteHomes(sql, message.channel);
	if (homes.length > 0) {
		const own = await peers.requireInstance(sql);
		for (const home of homes) {
			const peer = await peers.peerById(sql, home);
			if (!peer || peer.status !== "accepted" || !peers.speaksOf(peer).capabilities.includes("message.remove")) continue;
			const req: PeerReq<"peer.message.remove"> = {
				op: "peer.message.remove",
				channel: message.channel,
				id: message.id,
				at: message.removed?.at ?? new Date().toISOString(),
				as: caller.principal.id,
				principals: await peers.describePrincipals(sql, own.id, [caller.principal.id], true),
			};
			// Something that has already happened here and the peer only has to be told: `tell`
			// sends it now, or queues it so that it goes out when that instance is back.
			await tell(ctx, peer, req);
		}
	}
	return message;
}

/**
 * The notice that the other instance's person removed their copy. Nothing here is erased: what it
 * can do is note, beside a message of a channel it is a party to, that the other side no longer
 * holds the text. Refused from an instance that is not a party to that channel, for a principal
 * that does not take part in it, or for a message of another channel.
 */
async function removal(ctx: Peering, peer: PeerRow, req: PeerReq<"peer.message.remove">): Promise<PeerResults["peer.message.remove"]> {
	const { sql, hub } = ctx;
	requireActor(req);
	await peers.seePrincipals(sql, peer, req.principals);
	const actors = await peers.principalsById(sql, [req.as]);
	const [by] = actors;
	if (!by) throw new PeerError("bad_request", "the principal that removed the message is unknown here");
	if (by.kind !== "user") throw new PeerError("refused", "only the person this instance belongs to removes a message");
	const refuse = async (reason: string, message: string): Promise<never> => {
		await peers.logUse(sql, { peer: peer.id, principal: req.as, op: req.op, detail: `#${req.channel}`, allowed: false, reason });
		throw new PeerError("refused", message);
	};
	const blocked = await inbox.blockOn(sql, peer.id, by.id, by.id);
	if (blocked !== null) await refuse("blocked", "a person of this instance blocked you, so nothing you say about this conversation is taken");
	const channel = (await channels.directState(sql, req.channel)) ?? null;
	if (channel === null) await refuse("no such conversation", `this instance holds no direct channel #${req.channel}`);
	const party = channel?.participants.find(participant => participant.id === req.as) ?? null;
	// The notice is the party's own word about their own copy: their instance has to be the one
	// they are of, and they have to take part in the conversation it is about.
	if (party === null || party.home !== peer.id) {
		await refuse("not a party to the conversation", `${req.as} does not take part in #${req.channel} as a principal of your instance, so nothing about it is taken from you`);
	}
	const noted = await channels.noteRemovedElsewhere(sql, req.channel, req.id, by, new Date(req.at));
	await peers.logUse(sql, { peer: peer.id, principal: req.as, op: req.op, detail: `#${req.channel}${noted === null ? " (nothing held)" : ""}`, allowed: true });
	if (noted !== null && channel !== null) {
		hub.removed({ push: "removal", channel: req.channel, message: noted }, channel.participants.map(participant => participant.id));
	}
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
		// Begun before the endpoint counts as attached, with nothing awaited between: from then on a
		// pass can reach a peer, and a nudge this endpoint carries or a run asked for on a client
		// connection can start one before `startAll` in `linkFrame`, which waits on what is owed.
		void replication.reconcile(ctx);
		conn.attached = true;
		link.attach(conn.socket);
		console.log(`link endpoint attached: instance ${req.instance.name} (${req.instance.id.slice(0, 12)}…)`);
		// Discovery on the local network is off until a person turns it on.
		return { version: LINK_VERSION, peers: await peers.gateList(sql), discovery: await discovery.linkDiscovery(sql) };
	}
	if (!conn.attached) throw new LinkRefusal("unauthorized", "send link.hello first");
	if (req.op === "link.update") {
		const before = await peers.getInstance(sql);
		await peers.reportInstance(sql, req);
		// The name is part of the line announced on the local network and of what linked instances
		// call this one, so a rename travels at once instead of waiting for someone to toggle mdns.
		if (req.name !== undefined && req.name !== before.name) {
			await discovery.applyLocal(ctx);
			void people.tellPeersOfUs(ctx).catch(err => console.error("telling linked instances of the new name failed:", err));
		}
		return {};
	}
	await sql`update peers set last_seen = now() where id = ${req.from}`;
	return answerPeer(ctx, req.from, req.alpn, req.req, req.origin);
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
			if (connected) {
				deliverOwed(ctx, frame.peer);
				// Who each side's people are is said whenever the two come into touch: it may have changed while they were apart.
				const peer = await peers.peerById(ctx.sql, frame.peer);
				if (peer?.status === "accepted") void people.exchangeIdentity(ctx, peer);
			}
		} else if (conn.attached && (frame.push === "link.seen" || frame.push === "link.gone") && "id" in frame && typeof frame.id === "string") {
			// The endpoint reports what it hears on the local network; what an instance announces of itself is a claim.
			if (frame.push === "link.gone") await discovery.gone(ctx, frame.id);
			else {
				const addrs = "addrs" in frame && Array.isArray(frame.addrs) ? frame.addrs.filter((one): one is string => typeof one === "string") : [];
				const data = "data" in frame && typeof frame.data === "string" ? frame.data : null;
				await discovery.seen(ctx, { id: frame.id, addrs, data });
			}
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
	let response:
		| { id: number; ok: true; result: unknown }
		| { id: number; ok: false; error: string; code: LinkCode | PeerCode; detail?: unknown };
	try {
		const wasAttached = conn.attached;
		response = { id, ok: true, result: await linkRequest(ctx, conn, "req" in frame ? frame.req : undefined) };
		conn.socket.send(JSON.stringify(response));
		// What was owed while no endpoint was attached can go out now.
		if (!wasAttached && conn.attached) {
			await deliverAllOwed(ctx);
			// A feed is asked when the endpoint attaches, which is the one moment a machine that
			// sleeps is certainly awake and reachable.
			await replication.startAll(ctx);
		}
		return;
	} catch (err) {
		if (err instanceof PeerError) response = { id, ok: false, error: err.message, code: err.code, detail: err.detail };
		else if (err instanceof LinkRefusal) response = { id, ok: false, error: err.message, code: err.code };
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

/** Tells an instance that had asked to be linked that it is; it can also find out by asking again, so a failure is only logged. */
async function tellAccepted(ctx: Peering, peer: PeerRow): Promise<void> {
	try {
		const own = await peers.requireInstance(ctx.sql);
		await ctx.link.send(peer.id, "link", { op: "peer.accepted", name: own.name, speaks: peers.ownSpeaks() }, peer);
	} catch (err) {
		console.warn(`could not tell ${peer.name} that it was accepted (it learns when it connects again):`, err instanceof Error ? err.message : err);
	}
}

/**
 * Tells the remote principal that asked to be linked, or to contact `about`, what a person here
 * decided: by a direct message from that person, which both instances hold.
 */
async function tellAnswer(ctx: Peering, caller: Caller, peerId: string, asker: string, about: Principal | null, accepted: boolean): Promise<void> {
	const { sql, link, hub } = ctx;
	const peer = await peers.peerById(sql, peerId);
	if (!peer) return;
	const own = await peers.requireInstance(sql);
	const me = caller.principal;
	const what = about === null ? `to link your instance with ${own.name}` : `to contact ${about.handle} on ${own.name}`;
	const then = about === null ? "its directory shows whom you can reach there (peer.directory)" : "open the conversation now (channel.direct)";
	const body = `${me.handle} ${accepted ? "accepted" : "declined"} your request ${what}${accepted ? `: ${then}` : ""}.`;
	const notice = { id: crypto.randomUUID(), body, created_at: new Date().toISOString() };
	hub.publish({ kind: "message", ...(await channels.sendDirect(sql, caller, asker, body, undefined, notice.id)) });
	const answer: PeerReq<"peer.answered"> = {
		op: "peer.answered",
		to: asker,
		about: about?.id ?? null,
		accepted,
		notice,
		as: me.id,
		principals: await peers.describePrincipals(sql, own.id, [me.id], true),
	};
	if (peer.status === "accepted") return tell(ctx, peer, answer);
	// Declined to be linked: there is no link to say it over, so it goes on `know/pair/1`, the way
	// the request came — and into the queue when the asker is away, so that a person who asked is
	// not left waiting for an answer that was sent into nothing.
	try {
		await link.send(peer.id, "pair", answer, peer, FIRST_TRY_MS);
	} catch (err) {
		const later = err instanceof PeerRefusal ? err.code === "internal" : err instanceof LinkFailure && (err.code === "unreachable" || err.maybeDelivered);
		if (later) {
			await owe(ctx, peer.id, answer, "pair");
			return;
		}
		console.warn(`could not tell ${peer.name} that its request was declined:`, err instanceof Error ? err.message : err);
	}
}

/**
 * The digits the other instance's owner gave this instance's owner, entered by the person who
 * was given them. They go to that instance, which alone knows what is right.
 */
export async function confirmPeer(ctx: Peering, caller: Caller, req: Req<"peer.confirm">): Promise<Results["peer.confirm"]> {
	const { sql, link } = ctx;
	peers.requirePerson(caller, "enter the code another instance asks for");
	const peer = await peers.findPeer(sql, req.peer);
	if (peer.status === "accepted" && !peer.wants_code) {
		throw new KnowError(`this instance is linked with ${peer.name} already; nothing there waits for a code`);
	}
	if (peer.code_closed) {
		throw new KnowError(
			`${peer.name} closed the request these digits were for; nothing there waits for a code. Ask to be linked again (peer.connect) and its owner gives the person here new digits`,
		);
	}
	let answer: unknown;
	try {
		answer = await link.send(peer.id, "pair", { op: "peer.confirm", code: req.code }, peer, FIRST_TRY_MS);
	} catch (err) {
		if (err instanceof PeerRefusal && err.code === "wrong_code") throw new KnowError(err.message);
		// It holds the request no longer: nothing here is to go on offering a field for digits it would refuse.
		if (err instanceof PeerRefusal && err.code === "code_closed") {
			// The status it has here is unchanged by this: only what is owed in digits is settled.
			const held = peer.status === "accepted" ? "accepted" : peer.status === "pending" ? "pending" : "requested";
			await sql.begin(tx => peers.recordPeer(tx, { id: peer.id, status: held, wantsCode: false, codeClosed: true }));
			throw new KnowError(err.message);
		}
		throw explain(err, peer.name, "the code you entered");
	}
	const result = answer as Partial<PeerResults["peer.confirm"]> | null;
	let linked = result?.accepted === true;
	const vouched = linked ? vouchedIn(result?.principals, peer.name) : [];
	const row = await sql.begin(async tx => {
		// The digits the other side asked for are entered; the ones this instance asked of them may
		// still be owed, and those are this instance's rule: entering theirs does not stand in for it.
		await peers.lockPeer(tx, peer.id);
		const owed = await peers.codeOwed(tx, peer.id);
		if (owed) linked = false;
		const updated = await peers.recordPeer(tx, {
			id: peer.id,
			givenName: typeof result?.instance?.name === "string" ? result.instance.name : undefined,
			status: linked ? "accepted" : "requested",
			tier: result?.tier === "mine" ? "mine" : undefined,
			wantsCode: false,
			unlinked: owed || undefined,
			speaks: speaksIn(result?.speaks),
			...(linked ? { acceptedBy: await peers.acceptedByPerson(tx, peer.id) } : {}),
		});
		if (linked) await learn(tx, updated, vouched);
		return updated;
	});
	await syncGate(ctx);
	if (linked) await people.exchangeIdentity(ctx, row);
	return { peer: await peers.peerInfo(sql, row.id), linked, granted: await toGranted(sql, result?.granted) };
}

export async function acceptPeer(ctx: Peering, caller: Caller, req: Req<"peer.accept">): Promise<Results["peer.accept"]> {
	const { peer, waited, asked, requests } = await peers.acceptPeer(ctx.sql, caller, req);
	await syncGate(ctx);
	if (waited && peer.status === "accepted") await tellAccepted(ctx, peer);
	for (const asker of asked) await tellAnswer(ctx, caller, peer.id, asker, null, true);
	for (const request of requests) await inbox.notifyRequest(ctx, request);
	// Accepting a known peer as `peer` takes it out of `mine`, which a subscription that keeps the
	// source's scopes cannot outlive.
	await replication.stopLapsed(ctx, peer.id);
	return peers.peerInfo(ctx.sql, peer.id);
}

export async function setPeer(ctx: Peering, caller: Caller, req: Req<"peer.set">): Promise<Results["peer.set"]> {
	const peer = await peers.setPeer(ctx.sql, caller, req);
	await syncGate(ctx);
	// The same for a tier set by hand.
	await replication.stopLapsed(ctx, peer.id);
	return peer;
}

export async function removePeer(ctx: Peering, caller: Caller, req: Req<"peer.remove">): Promise<Results["peer.remove"]> {
	const gone = await peers.findPeer(ctx.sql, req.peer);
	await peers.removePeer(ctx.sql, caller, req.peer);
	// Nothing can be pulled from an instance this one is no longer linked with: the subscriptions
	// stop, keeping their place, and `on_revoke` decides what becomes of what they copied.
	await replication.stopForPeer(ctx, gone.id, `${gone.name} is no longer linked with this instance`);
	await syncGate(ctx);
	return { removed: true };
}

export async function resolveContact(ctx: Peering, caller: Caller, req: Req<"contact.resolve">): Promise<Results["contact.resolve"]> {
	const { request, accepted: linked } = await peers.resolveContact(ctx.sql, caller, req);
	if (linked !== null) {
		await syncGate(ctx);
		await tellAccepted(ctx, linked);
	}
	if (request.from !== null) await tellAnswer(ctx, caller, request.peer.id, request.from.id, request.to, req.accept);
	await inbox.notifyRequest(ctx, request.id);
	return request;
}

/**
 * "Connect me to this": links this instance with the one a `know://` URL names, by the invite
 * it carries or else by asking, and makes the principal it names known here.
 */
export async function connect(ctx: Peering, caller: Caller, req: Req<"peer.connect">): Promise<Results["peer.connect"]> {
	const { sql, link } = ctx;
	// Either a URL someone handed over, or a pairing code read out with the instance it belongs to.
	if ((req.url === undefined) === (req.code === undefined)) {
		throw new KnowError("give either `url` (a know:// URL) or `code` with `instance` (a pairing code and the instance to redeem it at), not both");
	}
	if (req.code !== undefined && req.instance === undefined) {
		throw new KnowError("a pairing code names no instance: give `instance` as well, the id of the instance that read it out (discovery.found shows the instances found here)");
	}
	const url: peers.KnowUrl =
		req.url !== undefined
			? peers.parseKnowUrl(req.url)
			: { instance: req.instance ?? "", principal: null, name: null, hints: req.hints, relays: [], invite: null, code: null };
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
				speaks: peers.ownSpeaks(),
				token: url.invite,
				// A code in the URL is the same thing as one read out: the instance it belongs to
				// is the one the URL names, so nothing else has to be given with it.
				code: url.code ?? req.code ?? null,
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
		const pending = err instanceof PeerRefusal && (err.code === "approval_pending" || err.code === "code_pending");
		if (!pending) throw explain(err, label, "the request to be linked");
		// This instance asked: the other is let in from now on, so that it can say when it accepts.
		// Its answer also says that it does not hold this instance as a peer, whatever was recorded here.
		const wantsCode = err instanceof PeerRefusal && err.code === "code_pending";
		const asked = await sql.begin(tx =>
			// A new request supersedes whatever an earlier one closed: what is owed in digits is what this answer says.
			peers.recordPeer(tx, {
				id: url.instance,
				status: "requested",
				tier: req.tier,
				where,
				// The other side's answer, which was true when it was given; an acceptance that
				// landed while it travelled is newer and stands.
				unlinked: true,
				acceptedSince: known?.accepted_at ?? null,
				wantsCode,
				codeClosed: false,
			}),
		);
		await peers.recordAsk(sql, { peer: asked.id, principal: caller.principal.id, target: url.principal });
		await syncGate(ctx);
		// Only when the other side asked for digits: its people are told to find six digits nobody
		// has when it is simply waiting for its own person. Whether anyone was watching is not part of it.
		if (wantsCode) void inbox.notifyCode(ctx, asked.id);
		return {
			peer: await peers.peerInfo(sql, asked.id),
			principal: null,
			accepted: asked.status === "accepted",
			granted: null,
			confirm: wantsCode,
		};
	}
	const result = answer as Partial<PeerResults["peer.pair"]> | null;
	if (result?.instance?.id !== url.instance || typeof result.instance.name !== "string") {
		throw unusable(label, "it answered as another instance than the URL names");
	}
	const vouched = vouchedIn(result.principals, label);
	const given = result.instance.name;
	// That instance accepted this one; a code this instance asked of IT is still owed, and until
	// the digits arrive nothing of its is in effect here either.
	const owed = (await peers.contactRequests(sql, { pendingOnly: false })).find(
		request => request.peer.id === url.instance && request.confirmation !== null && !request.confirmed && request.status !== "denied",
	);
	const peer = await sql.begin(async tx => {
		const row = await peers.recordPeer(tx, {
			id: url.instance,
			givenName: given,
			status: owed === undefined ? "accepted" : "requested",
			tier: req.tier,
			where,
			// This instance's own rule, not the other side's answer: digits it asked for are owed
			// until they are entered, whatever the other side did meanwhile.
			unlinked: owed !== undefined,
			// It let this instance in rather than asking for digits, so none are owed to it any more:
			// a flag an earlier refusal of its set would otherwise outlive the pairing it belonged to.
			wantsCode: owed === undefined ? false : undefined,
			codeClosed: false,
			speaks: speaksIn(result.speaks),
			acceptedBy: url.invite !== null ? "invite" : url.code !== null || req.code !== undefined ? "code" : "person",
		});
		await learn(tx, row, vouched);
		return row;
	});
	await syncGate(ctx);
	if (owed === undefined) await people.exchangeIdentity(ctx, peer);
	const named = url.principal === null ? [] : await peers.principalsById(sql, [url.principal]);
	return {
		peer: await peers.peerInfo(sql, peer.id),
		principal: named[0] ?? null,
		accepted: owed === undefined,
		granted: await toGranted(sql, result.granted),
		confirm: false,
	};
}

/** What a peer said it grants, with the principals it names as they are known here. Nothing, when it said nothing a `Granted` can be read from. */
async function toGranted(sql: SQL, said: unknown): Promise<Granted | null> {
	if (typeof said !== "object" || said === null) return null;
	const g = said as Partial<PeerGranted>;
	const scopes = (value: unknown): "all" | string[] =>
		value === "all" ? "all" : Array.isArray(value) ? value.filter(scope => typeof scope === "string") : [];
	const ids = (value: unknown): string[] => (Array.isArray(value) ? value.filter(id => typeof id === "string" && isUuid(id)) : []);
	const known = await peers.principalsById(sql, [...new Set([...ids(g.agents), ...ids(g.contactable), ...ids(g.assignable)])]);
	known.sort((a, b) => (a.handle < b.handle ? -1 : 1));
	const named = (value: unknown): "all" | Principal[] => {
		const wanted = ids(value);
		return value === "all" ? "all" : known.filter(principal => wanted.includes(principal.id));
	};
	return {
		tier: g.tier === "mine" ? "mine" : "peer",
		contact: g.contact === true,
		agents: named(g.agents),
		contactable: named(g.contactable),
		assignable: named(g.assignable),
		read: scopes(g.read),
		write: scopes(g.write),
		write_direct: scopes(g.write_direct),
		write_mode: g.write_mode === "direct" ? "direct" : "proposed",
		tasks: g.tasks === true,
		// An instance from before `claim` says nothing of it: it lets nobody take work from its board.
		claim: scopes(g.claim),
		expires: typeof g.expires === "string" ? g.expires : null,
	};
}

/** A peer's directory as it answers it now: the cards, and what it grants the caller. */
async function askDirectory(ctx: Peering, caller: Caller, peer: PeerRow, text: string | undefined): Promise<{ cards: RemoteCard[]; granted: Granted | null }> {
	const { sql, link } = ctx;
	const own = await peers.requireInstance(sql);
	let answer: unknown;
	try {
		answer = await link.send(
			peer.id,
			"link",
			{
				op: "peer.directory",
				text,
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
	return {
		cards: known
			.map((principal): RemoteCard => {
				const card = cards.find(candidate => candidate.id === principal.id);
				return {
					...principal,
					description: typeof card?.description === "string" ? card.description : null,
					online: card?.online === true,
					status: card?.status ?? null,
					detail: typeof card?.detail === "string" ? card.detail : null,
					last_seen: typeof card?.last_seen === "string" ? card.last_seen : null,
					reachable: card?.reachable === true,
				};
			})
			.sort((a, b) => (a.handle < b.handle ? -1 : a.handle > b.handle ? 1 : 0)),
		granted: await toGranted(sql, result?.granted),
	};
}

/** What a peer shows of its principals, each made known here on the way. */
export async function remoteDirectory(ctx: Peering, caller: Caller, req: Req<"peer.directory">): Promise<RemoteCard[]> {
	return (await askDirectory(ctx, caller, await linkedPeer(ctx.sql, req.peer), req.text)).cards;
}

/** What a peer lets the caller do there now. */
export async function remoteGranted(ctx: Peering, caller: Caller, req: Req<"peer.granted">): Promise<Granted | null> {
	return (await askDirectory(ctx, caller, await linkedPeer(ctx.sql, req.peer), undefined)).granted;
}

/**
 * The direct channel between the caller and `with`. Every other instance that holds one of its
 * participants is asked to open its copy first: it decides whether its principals may be
 * contacted, and all then hold a channel of the same name. A person with a key who is named is
 * asked for on every linked instance known for them, and it is enough that one of those takes
 * the conversation: one that refuses is left out, one that is away is asked when it is back.
 */
export async function directChannel(ctx: Peering, caller: Caller, req: Req<"channel.direct">): Promise<ChannelSummary> {
	const { sql, link } = ctx;
	const named = await resolvePrincipals(sql, req.with);
	const selves = (await Promise.all(named.filter(principal => principal.kind === "user").map(principal => people.otherSelves(sql, principal.id)))).flat();
	const added = await peers.principalsById(
		sql,
		selves.filter(id => id !== caller.principal.id && !named.some(principal => principal.id === id)),
	);
	const others = [...named, ...added];
	const remote = others.filter(principal => principal.home !== null);
	if (remote.length === 0) return channels.directChannel(sql, caller, others);
	const parties = await people.partiesOf(
		sql,
		others.map(principal => principal.id),
	);
	const homes = [...new Set(remote.flatMap(principal => (principal.home === null ? [] : [principal.home])))];
	if (homes.length > 1 && new Set(remote.map(principal => parties.get(principal.id))).size > 1) {
		throw new KnowError(
			`${remote.map(principal => principal.handle).join(", ")} belong to more than one other instance. A direct channel spans this instance and one other, or reaches one person on all their instances; open a channel per instance`,
		);
	}
	const own = await peers.requireInstance(sql);
	const locals = [caller.principal, ...others.filter(principal => principal.home === null)].map(principal => principal.id);
	const between = await peers.describePrincipals(sql, own.id, locals, true);
	// The cards describe the owners too, so that the other instance knows whose agents these are;
	// the parties are the principals named. An instance from before observing adds the owners of
	// its own principals to its copy and vouches for them, and `taken` carries them back here, so
	// both sides go on agreeing on the name; towards such an instance this side keeps the old
	// shape as well, or its people could no longer write in their agents' conversations there.
	const known = await Promise.all(homes.map(home => peers.peerById(sql, home)));
	const observes = known.every(peer => peer !== undefined && peers.speaksOf(peer).capabilities.includes(OBSERVING));
	const ours = observes ? [...locals] : between.map(principal => principal.id);
	// As far as this instance knows them; each other instance has the last word on its own side.
	const theirs = await peers.describePrincipals(sql, own.id, remote.map(principal => principal.id), true);
	const everyone = [...ours, ...theirs.map(principal => principal.id)];
	const open = await channels.findDirect(sql, everyone);
	if (open && everyone.every(id => open.participants.includes(id))) return channels.directSummary(sql, caller, open.name);

	const taken: string[] = [];
	const namedBy = new Map<string, string>();
	const away: { peer: PeerRow; ask: PeerReq<"peer.direct"> }[] = [];
	const failures = new Map<string, Error>();
	for (const home of homes) {
		const wanted = remote.filter(principal => principal.home === home);
		const ask: PeerReq<"peer.direct"> = { op: "peer.direct", as: caller.principal.id, principals: between, between: ours, with: wanted.map(principal => principal.id) };
		let peer: PeerRow;
		try {
			peer = await linkedPeer(sql, home);
		} catch (err) {
			failures.set(home, err instanceof Error ? err : new Error(String(err)));
			continue;
		}
		try {
			const result = (await link.send(peer.id, "link", ask, peer)) as Partial<PeerResults["peer.direct"]> | null;
			// Participants of a third instance are that instance's to vouch for; the channel's name shows whether all agree on who takes part.
			const participants = vouchedIn(result?.participants, peer.name).filter(participant => participant.home === peer.id);
			await learn(sql, peer, participants);
			taken.push(...participants.map(participant => participant.id));
			namedBy.set(`${result?.channel}`, peer.name);
		} catch (err) {
			// A person there now has the question: whoever asked is told when it is answered.
			if (err instanceof PeerRefusal && (err.code === "contact_pending" || err.code === "expired")) {
				for (const asked of wanted) await peers.recordAsk(sql, { peer: peer.id, principal: caller.principal.id, target: asked.id });
			}
			if (err instanceof LinkFailure && (err.code === "unreachable" || err.maybeDelivered)) away.push({ peer, ask });
			failures.set(home, explain(err, peer.name, `opening a conversation with ${wanted.map(principal => principal.handle).join(", ")}`));
		}
	}
	// Whoever was named has to be reached somewhere: here, or on an instance that took the conversation.
	const reached = new Set(others.filter(principal => principal.home === null || taken.includes(principal.id)).map(principal => parties.get(principal.id)));
	const lost = remote.find(principal => !reached.has(parties.get(principal.id)));
	if (lost) throw failures.get(lost.home ?? "") ?? new Error(`${lost.handle} was not reached and no instance said why`);
	const waiting = remote.filter(principal => away.some(({ peer }) => peer.id === principal.home)).map(principal => principal.id);
	const channel = await channels.ensureDirect(sql, caller.principal.id, [...ours, ...taken, ...waiting]);
	for (const [name, peer] of namedBy) {
		if (name !== channel.name) throw unusable(peer, `it calls the channel #${name} and this instance #${channel.name}, so the two disagree on who takes part`);
	}
	for (const { peer, ask } of away) await owe(ctx, peer.id, ask);
	return channels.directSummary(sql, caller, channel.name);
}

/**
 * Posts a message. In a direct channel with principals of other instances, those instances get
 * it first: if one refuses, nothing is posted and the poster is told why; if one cannot be
 * reached, the message is posted here and delivered when it can be. An instance that holds only
 * a person who is reached elsewhere too cannot stop the post: what it refuses is theirs to miss there.
 */
export async function postMessage(
	ctx: Peering,
	caller: Caller,
	req: Req<"channel.post">,
	how: { machinery?: boolean } = {},
): Promise<Posted & { undelivered: string[] }> {
	const { sql, link } = ctx;
	const target = await channels.checkPost(sql, caller, req);
	if (target.kind === "direct") {
		const block = await inbox.blockOn(sql, null, caller.principal.id, caller.principal.owner);
		if (block !== null) {
			throw new KnowError(
				`a person of this instance blocked ${block.what === "person" ? "the person you are or work for" : "you"}${block.until === null ? "" : ` until ${block.until.toISOString()}`}, so nothing you write in a direct channel is delivered. Nothing was posted; tell the person you work for`,
			);
		}
	}
	const homes = target.kind === "direct" ? await channels.remoteHomes(sql, req.channel) : [];
	if (homes.length === 0) return { ...(await channels.commitPost(sql, caller, req, target)), ...how, undelivered: [] };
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
	// What one instance of a person does not take, another of theirs may: a party stops the post
	// only when it is reached nowhere. Instances that alone hold a party are asked first, so that
	// their refusal comes before anyone has the message.
	const held = await people.holders(sql, req.channel);
	const here = new Set(held.filter(holder => holder.home === null).map(holder => holder.party));
	const alone = (home: string): boolean =>
		held.some(holder => holder.home === home && !here.has(holder.party) && !held.some(other => other.party === holder.party && other.home !== home));
	const got = new Set<string>();
	const failed = new Map<string, Error>();
	for (const home of [...homes].sort((a, b) => Number(alone(b)) - Number(alone(a)))) {
		const peer = await peers.peerById(sql, home);
		let failure: Error | null = null;
		if (!peer || peer.status !== "accepted") {
			failure = new KnowError(
				`the link with ${peer?.name ?? home.slice(0, 12)} was ended, so nothing can be delivered to its principals in this channel. Nothing was posted`,
			);
		} else if (await hasOwed(sql, peer.id)) {
			// Behind what is already waiting for it, so that its copy keeps the order.
			owed.push(peer);
		} else {
			try {
				await link.send(peer.id, "link", delivery, peer, FIRST_TRY_MS);
			} catch (err) {
				if (err instanceof LinkFailure && (err.code === "unreachable" || err.maybeDelivered)) owed.push(peer);
				else {
					const why = explain(err, peer.name, "the delivery of your message");
					failure = why instanceof KnowError ? new KnowError(`${why.message.replace(/\.?$/, ".")} Nothing was posted`) : why;
				}
			}
		}
		if (failure === null) got.add(home);
		else if (alone(home)) throw failure;
		else failed.set(home, failure);
	}
	const lost = held.find(
		holder =>
			holder.home !== null &&
			failed.has(holder.home) &&
			!here.has(holder.party) &&
			!held.some(other => other.party === holder.party && other.home !== null && got.has(other.home)),
	);
	const why = lost?.home ? failed.get(lost.home) : undefined;
	if (why) throw why;
	const posted = await channels.commitPost(sql, caller, req, target, id);
	for (const peer of owed) await owe(ctx, peer.id, delivery);
	return { ...posted, ...how, undelivered: owed.map(peer => peer.id) };
}
