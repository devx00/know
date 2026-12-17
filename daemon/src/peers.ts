/**
 * What this instance keeps about other instances: itself as its link endpoint reports it, its
 * peers, what each may do (tier and grants), invites, the requests that wait for a person, the
 * log of what peers asked, and what peers may discover. Nothing here talks to another instance;
 * `peering.ts` does, and asks this module what is allowed.
 */
import { createHash, randomBytes } from "node:crypto";
import {
	CAPABILITIES,
	type Capability,
	type ContactRequest,
	type DiscoveryCard,
	type Grant,
	InstanceId,
	type InstanceInfo,
	type InviteInfo,
	isUuid,
	type LinkPeer,
	MIN_PEER_PROTOCOL,
	outOfRange,
	PEER_PROTOCOL,
	type PeerCode,
	type PeerGranted,
	type PeerInfo,
	type PeerLogEntry,
	type PeerPrincipal,
	type PeerRequest,
	type Policy,
	type Principal,
	type Request,
	type Results,
	Speaks,
	SPOKE_NOTHING,
	type Tier,
} from "@know/protocol";
import type { SQL } from "bun";
import type { Caller } from "./caller.ts";
import type { Whereabouts } from "./link.ts";
import { requireGroups, resolvePrincipal, resolvePrincipals, slugged } from "./scopes.ts";
import { instanceOwner, KnowError, localPeople, type PrincipalColumns, toPrincipal } from "./store.ts";

type Req<O extends Request["op"]> = Extract<Request, { op: O }>;

/** A refusal of a request from another instance; the message is written for whoever asked there. */
export class PeerError extends Error {
	constructor(
		readonly code: PeerCode,
		message: string,
		/** Carried beside the code, unread by the endpoints between: `outdated` sends the versions this way. */
		readonly detail?: unknown,
	) {
		super(message);
	}
}

/** Peers, grants, invites and discoverability decide who gets in, so only people change them. */
export function requirePerson(caller: Caller, action: string): void {
	if (caller.principal.kind === "user" && caller.principal.home === null) return;
	throw new KnowError(
		`only a person can ${action}: it decides what other instances may see and do here. Send the person you work for a direct message to ask`,
	);
}

/** Row shape of `instance`. */
interface InstanceRow extends Whereabouts {
	id: string | null;
	name: string | null;
	listed_default: boolean;
}

export async function getInstance(sql: SQL): Promise<InstanceRow> {
	const rows: InstanceRow[] = await sql`select id, name, hints, relays, listed_default from instance`;
	const [row] = rows;
	if (!row) throw new Error("the instance row is missing");
	return row;
}

/** This instance once its endpoint has said who it is. */
export interface Instance extends Whereabouts {
	id: string;
	name: string;
}

/** Throws while no endpoint has ever attached: the instance then has no id and cannot be linked. */
export async function requireInstance(sql: SQL): Promise<Instance> {
	const { id, name, hints, relays } = await getInstance(sql);
	if (id === null || name === null) {
		throw new KnowError(
			"this instance has no link endpoint yet, so it has no id and cannot be linked with others: start `know-link run` on this machine (it attaches to knowd by itself), then try again",
		);
	}
	return { id, name, hints, relays };
}

/** What the endpoint says about this instance; a field left out is unchanged. */
export async function reportInstance(
	sql: SQL,
	said: { id?: string; name?: string; hints?: string[]; relays?: string[] },
): Promise<void> {
	const hints = said.hints ? sql.array(said.hints, "TEXT") : null;
	const relays = said.relays ? sql.array(said.relays, "TEXT") : null;
	await sql`
		update instance set id = coalesce(${said.id ?? null}, id), name = coalesce(${said.name ?? null}, name),
			hints = coalesce(${hints}::text[], hints), relays = coalesce(${relays}::text[], relays), updated_at = now()`;
}

export async function instanceInfo(sql: SQL, linked: boolean): Promise<InstanceInfo> {
	const { id, name, hints, relays } = await getInstance(sql);
	const people = await localPeople(sql);
	const settled = await instanceOwner(sql);
	const owner = settled === null ? null : (people.find(person => person.id === settled.id) ?? null);
	// The people of this instance are the owner alone once there is one. A database from before
	// migration 038 may still hold others, and they are not deleted — what they recorded and wrote
	// stays theirs and `principal.list` still has them — but they are not people of this instance
	// any more, and nothing here may connect as them.
	return { id, name, linked, hints, relays, owner, people: owner === null ? people : [owner] };
}

/** Row shape of `peers`. */
export interface PeerRow extends Whereabouts {
	id: string;
	name: string;
	given_name: string;
	tier: Tier;
	status: PeerInfo["status"] | "removed";
	created_at: Date;
	accepted_at: Date | null;
	last_seen: Date | null;
	connected: boolean | null;
	/** That instance wants the digits its person gave this one's person before anything is in effect there. */
	wants_code: boolean;
	/** That instance closed the request that asked for digits: nothing there waits for a code any more. */
	code_closed: boolean;
	/** `mine` by a certificate of a key that a person of this instance holds too. */
	proven: boolean;
	/** How the link came about; null for one made before this was recorded. */
	accepted_by: PeerInfo["accepted_by"];
	/** What it last reported of its peer protocol and features; null for one that has not said. */
	speaks: Speaks | null;
	/** Which side is below the other's minimum while the two are out of range; null when they fit. */
	outdated_side: "us" | "them" | null;
	outdated_at: Date | null;
	/** The version pair the people here were told about, so that one notification is raised per pair. */
	outdated_told: string | null;
}

export async function peerById(sql: SQL, id: string): Promise<PeerRow | undefined> {
	const rows: PeerRow[] = await sql`select * from peers where id = ${id}`;
	return rows[0];
}

/**
 * The oldest peer protocol this instance answers. `KNOW_MIN_PEER_PROTOCOL` raises it, which the
 * compatibility check uses to show an instance being turned away; it can only raise it, never
 * lower it, so the window every interface has to keep (`COMPAT_WINDOW`, held by the guard in the
 * protocol) cannot be escaped by an environment variable. Nothing but a check should set it.
 */
export const MIN_PEER = Math.max(MIN_PEER_PROTOCOL, Number(process.env.KNOW_MIN_PEER_PROTOCOL) || 0);

/** What this instance tells another about itself. */
export function ownSpeaks(): Speaks {
	return { protocol: PEER_PROTOCOL, min: MIN_PEER, capabilities: [...CAPABILITIES] };
}

/**
 * What a peer reported, or what a peer that reported nothing is taken to have. The column comes
 * back from Postgres as text, so it is read here rather than trusted as an object.
 */
export function speaksOf(peer: PeerRow): Speaks {
	if (peer.speaks === null) return SPOKE_NOTHING;
	const said = typeof peer.speaks === "string" ? (JSON.parse(peer.speaks) as unknown) : peer.speaks;
	const parsed = Speaks.safeParse(said);
	return parsed.success ? parsed.data : SPOKE_NOTHING;
}

/** Whether the two are within each other's range, and which side is behind when they are not. */
export function rangeOf(peer: PeerRow): "us" | "them" | null {
	return outOfRange({ protocol: PEER_PROTOCOL, min: MIN_PEER }, speaksOf(peer));
}

/** What an op of the peer protocol needs the other instance to have; an op not listed needs nothing. */
const NEEDS: Partial<Record<PeerRequest["op"], Capability>> = {
	"peer.confirm": "confirm.code",
	"peer.entry": "entries",
	"peer.task": "tasks",
	"peer.board": "tasks.claim",
	"peer.board.ready": "tasks.claim",
	"peer.proposal": "proposals",
	"peer.read": "inbox.read",
	"peer.feed": "replication",
	"peer.nudge": "replication",
	"hub.publish": "hub",
	"hub.query": "hub",
	"hub.introduce": "hub",
	"desk.report": "desk",
	"desk.follow": "desk",
	"desk.status": "desk",
};

/** The capability an op needs that the peer does not report; null when nothing is in the way. */
export function lacking(peer: PeerRow, op: PeerRequest["op"]): Capability | null {
	const needed = NEEDS[op];
	if (needed === undefined || speaksOf(peer).capabilities.includes(needed)) return null;
	return needed;
}

/**
 * Refuses here, before anything is sent, what the other instance cannot take: a protocol outside
 * the range the two still share, or an op whose capability it does not list. Both read as what
 * they are — one of the two instances is of an older build — so that neither owner has to guess.
 */
export function requireCapable(peer: PeerRow, op: PeerRequest["op"]): void {
	const speaks = speaksOf(peer);
	const behind = rangeOf(peer);
	if (behind !== null) {
		const old = behind === "them" ? peer.name : "this instance";
		throw new KnowError(
			`${peer.name} speaks version ${speaks.protocol} of the instance protocol and answers ${speaks.min} and up; this instance speaks ${PEER_PROTOCOL} and answers ${MIN_PEER} and up, so the two no longer fit and nothing was sent. The link and its grants stand: update Know on ${old} and everything works again (docs/backups.md has the steps)`,
		);
	}
	const needed = lacking(peer, op);
	if (needed === null) return;
	throw new KnowError(
		`${peer.name} does not do \`${needed}\`, which ${op} needs: it runs an older build of Know than this one${peer.speaks === null ? " and reports nothing of what it can do" : ""}. Nothing was sent. Updating that instance is what makes this work`,
	);
}

/** Capabilities this instance has that a peer does not, for showing on its card. */
export function missingOf(peer: PeerRow): Capability[] {
	const has = new Set(speaksOf(peer).capabilities);
	return CAPABILITIES.filter(capability => !has.has(capability));
}

/** The linked instances, of one tier or (null) of any, by name. */
export async function linkedPeers(sql: SQL, tier: Tier | null): Promise<PeerRow[]> {
	return sql`select * from peers where status = 'accepted' and (${tier}::text is null or tier = ${tier}) order by name`;
}

/** The peer a request names by id, name or the start of its id; throws when there is none or more than one. */
export async function findPeer(sql: SQL, ref: string): Promise<PeerRow> {
	const wanted = ref.toLowerCase();
	// A few characters of an id are a guess, not a name: the start has to be long enough to mean one.
	const prefix = /^[0-9a-f]{6,63}$/.test(wanted) ? wanted : null;
	const rows: PeerRow[] = await sql`
		select * from peers
		where status <> 'removed'
			and (id = ${wanted} or name = ${wanted} or (${prefix}::text is not null and starts_with(id, ${prefix})))
		order by (id = ${wanted} or name = ${wanted}) desc, name
		limit 3`;
	const [first, second] = rows;
	if (!first) {
		throw new KnowError(
			`unknown instance ${ref}; list the linked instances (peer.list) for its name or id. An instance is linked by redeeming a know:// URL (peer.connect) or by a person accepting it (peer.accept)`,
		);
	}
	if (second && first.id !== wanted && first.name !== wanted) {
		throw new KnowError(`${ref} is the start of more than one instance id (${rows.map(row => row.name).join(", ")}); name the one you mean`);
	}
	return first;
}

/** The instances the endpoint lets in and may dial: those linked, and those this instance asked. */
export async function gateList(sql: SQL): Promise<LinkPeer[]> {
	return sql`select id, name, hints, relays from peers where status in ('accepted', 'requested') order by name`;
}

const P25519 = 2n ** 255n - 19n;
/** The curve constant `d` of Ed25519: -121665/121666 mod p. */
const D25519 = 37095705934669439343138083508754565189542113879843219016388785533085940283555n;

function powMod(base: bigint, exponent: bigint, modulus: bigint): bigint {
	let result = 1n;
	let b = base % modulus;
	for (let e = exponent; e > 0n; e >>= 1n) {
		if (e & 1n) result = (result * b) % modulus;
		b = (b * b) % modulus;
	}
	return result;
}

/**
 * Whether 64 hex characters are an Ed25519 public key, which is what an instance id is: the 32
 * bytes have to be the encoding of a point of the curve, and about half of all values are not.
 * The link endpoint cannot hold an id that is none, so one typed wrong is caught here.
 */
export function isPublicKey(id: string): boolean {
	const bytes = Buffer.from(id, "hex");
	if (bytes.length !== 32) return false;
	// Little-endian y, with the sign of x in the top bit.
	const y = BigInt(`0x${Buffer.from(bytes).reverse().toString("hex")}`) & (2n ** 255n - 1n);
	const yy = (y * y) % P25519;
	const u = (yy - 1n + P25519) % P25519;
	const v = (D25519 * yy + 1n) % P25519;
	// A point with this y exists when x² = u/v has a root: u/v is zero or a square (Euler's criterion).
	const xx = (u * powMod(v, P25519 - 2n, P25519)) % P25519;
	return xx === 0n || powMod(xx, (P25519 - 1n) / 2n, P25519) === 1n;
}

/** `wanted` as a slug, with the lowest numeric suffix that makes it no other peer's name. */
async function freeName(sql: SQL, wanted: string, id: string): Promise<string> {
	const base = slugged(wanted);
	const taken: { name: string }[] = await sql`
		select name from peers where id <> ${id} and (name = ${base} or starts_with(name, ${`${base}-`}))`;
	const names = new Set(taken.map(row => row.name));
	if (!names.has(base)) return base;
	for (let n = 2; ; n++) {
		if (!names.has(`${base}-${n}`)) return `${base}-${n}`;
	}
}

/** What became known about an instance. */
interface Sighting {
	id: string;
	/** What it calls itself, when it said. */
	givenName?: string;
	/**
	 * `pending`: it asked this instance. `requested`: this instance asked it. `accepted`: one side
	 * holds the other's word (an invite, a person's decision).
	 */
	status: PeerInfo["status"];
	/** `mine` raises the tier; nothing here lowers it. */
	tier?: Tier;
	where?: Whereabouts;
	/** The instance itself said it does not hold this one as a peer: a link recorded here is no more. */
	unlinked?: boolean;
	/**
	 * The peer's `accepted_at` as it stood when what `unlinked` says was decided, `null` for a
	 * peer that was not accepted then. A remote answer is only as true as the moment it was given:
	 * while this instance waited for one, the other may have accepted it, and that acceptance
	 * arrives by itself (`peer.accepted`). A different `accepted_at` now means exactly that, and
	 * the older answer does not undo it. Compared value to value, never against a clock: knowd's
	 * clock and Postgres's are not the same one.
	 */
	acceptedSince?: Date | null;
	/** It wants the digits its person gave this one's person before anything it granted is in effect. */
	wantsCode?: boolean;
	/** It closed the request that asked for digits: nothing there waits for a code any more. */
	codeClosed?: boolean;
	/** How the link came about; recorded once, when the peer becomes accepted. */
	acceptedBy?: PeerInfo["accepted_by"];
	/** What it reported of its peer protocol and features, when it said. */
	speaks?: Speaks;
	/**
	 * Only what the instance says about itself (the name it calls itself, what it speaks): its
	 * standing here is whatever is recorded and is not touched. `status` is then only what to
	 * record for an instance that is not known yet.
	 */
	details?: boolean;
}

/** The peer's row, locked for the rest of the transaction: what is decided from it cannot change under it. */
export async function lockPeer(tx: SQL, id: string): Promise<PeerRow | undefined> {
	const rows: PeerRow[] = await tx`select * from peers where id = ${id} for update`;
	return rows[0];
}

/**
 * Records an instance or what changed about it. Two instances that each asked the other are
 * linked; a linked one stays linked whatever it asks. Call in a transaction.
 */
export async function recordPeer(tx: SQL, seen: Sighting): Promise<PeerRow> {
	const before: PeerRow[] = await tx`select * from peers where id = ${seen.id} for update`;
	const [known] = before;
	// Only what the instance says about itself, and it was removed meanwhile: nothing of it is
	// recorded again, least of all a standing. A removed peer comes back by being accepted again.
	if (seen.details === true && known?.status === "removed") return known;
	let status = seen.status;
	// An answer that says "not linked" is kept only while no acceptance has landed since it was given.
	const accepted = known?.accepted_at ?? null;
	const since = seen.acceptedSince;
	const stale = seen.unlinked === true && since !== undefined && accepted !== null && (since === null || accepted.getTime() !== since.getTime());
	const unlinked = seen.unlinked === true && !stale;
	// `removed` is impossible here (returned above); the test is what tells the compiler so.
	if (seen.details === true) status = known === undefined || known.status === "removed" ? seen.status : known.status;
	// A link is never inferred for an instance that is only known to have asked, when `unlinked` says so.
	else if (known?.status === "accepted") status = unlinked ? seen.status : "accepted";
	else if (known && !unlinked && known.status !== "removed" && known.status !== seen.status) status = "accepted";
	const tier: Tier = seen.tier === "mine" || known?.tier === "mine" ? "mine" : "peer";
	const given = seen.givenName ?? known?.given_name ?? seen.id.slice(0, 12);
	// A name made from the id only stood in until the instance said what it calls itself; a name a
	// person chose (peer.set) is not that and stays.
	const placeholder = known !== undefined && known.name === slugged(known.id.slice(0, 12)) && seen.givenName !== undefined;
	const name = known === undefined || placeholder ? await freeName(tx, given, seen.id) : known.name;
	const hints = seen.where && seen.where.hints.length > 0 ? tx.array(seen.where.hints, "TEXT") : null;
	const relays = seen.where && seen.where.relays.length > 0 ? tx.array(seen.where.relays, "TEXT") : null;
	// A fresh answer about the digits settles the matter either way: one that is wanted is not closed.
	const codeClosed = seen.codeClosed ?? (seen.wantsCode === true ? false : null);
	// Recorded once, when the link comes about; a later sighting of the same peer does not rewrite it.
	const acceptedBy = status === "accepted" ? (seen.acceptedBy ?? null) : null;
	const speaks = seen.speaks === undefined ? null : JSON.stringify(seen.speaks);
	const rows: PeerRow[] = await tx`
		insert into peers (id, name, given_name, tier, status, hints, relays, accepted_at, last_seen, wants_code, code_closed, accepted_by, speaks)
		values (${seen.id}, ${name}, ${given}, ${tier}, ${status}, coalesce(${hints}::text[], '{}'),
			coalesce(${relays}::text[], '{}'), case when ${status} = 'accepted' then now() end, now(),
			coalesce(${seen.wantsCode ?? null}::boolean, false), coalesce(${codeClosed}::boolean, false),
			${acceptedBy}::text, ${speaks}::jsonb)
		on conflict (id) do update
			set name = excluded.name, given_name = excluded.given_name, tier = excluded.tier, status = excluded.status,
				hints = coalesce(${hints}::text[], peers.hints), relays = coalesce(${relays}::text[], peers.relays),
				accepted_at = case when excluded.status = 'accepted' then coalesce(peers.accepted_at, now()) end,
				last_seen = now(),
				-- What this instance owes the other in digits is only ever settled by sending them.
				wants_code = coalesce(${seen.wantsCode ?? null}::boolean, peers.wants_code),
				code_closed = coalesce(${codeClosed}::boolean, peers.code_closed),
				accepted_by = case when excluded.status = 'accepted' then coalesce(peers.accepted_by, ${acceptedBy}::text) end,
				speaks = coalesce(${speaks}::jsonb, peers.speaks)
		returning *`;
	const [row] = rows;
	if (!row) throw new Error(`peer ${seen.id} was not read back`);
	// The name is part of every handle of the peer's principals.
	if (known !== undefined && known.name !== row.name) await tx`update principals set home_name = ${row.name} where home = ${row.id}`;
	return row;
}

/** What a version pair is called while it is told about once: side and the two protocols. */
function pairKey(side: "us" | "them", saw: Speaks): string {
	return `${side}:${saw.protocol}:${saw.min}:${PEER_PROTOCOL}:${MIN_PEER}`;
}

/**
 * Records that this instance and a peer are outside each other's range, with which side is
 * behind. True when the people here have not been told of this pair of versions yet, which is
 * the one notification per peer and per pair.
 */
export async function noteOutdated(sql: SQL, id: string, side: "us" | "them", saw: Speaks): Promise<boolean> {
	const key = pairKey(side, saw);
	const before: { outdated_told: string | null }[] = await sql`select outdated_told from peers where id = ${id}`;
	if (before.length === 0) return false;
	await sql`
		update peers set outdated_side = ${side}, outdated_at = now(), outdated_told = ${key}, speaks = ${JSON.stringify(saw)}::jsonb
		where id = ${id}`;
	return before[0]?.outdated_told !== key;
}

/** An exchange went through: the two fit, whatever was recorded before. */
export async function clearOutdated(sql: SQL, id: string): Promise<void> {
	await sql`
		update peers set outdated_side = null, outdated_at = null, outdated_told = null
		where id = ${id} and outdated_side is not null`;
}

/** The endpoint said whether it has a connection to a peer; null for all when the endpoint went away. */
export async function notePeerConnection(sql: SQL, peer: string | null, connected: boolean | null): Promise<void> {
	await sql`
		update peers set connected = ${connected}, last_seen = case when ${connected === true} then now() else last_seen end
		where ${peer}::text is null or id = ${peer}`;
}

/**
 * Makes the principals an instance vouches for known here, or brings what is known of them up
 * to date. Throws when one is not that instance's to vouch for.
 */
export async function seePrincipals(sql: SQL, peer: PeerRow, vouched: PeerPrincipal[]): Promise<void> {
	// People first: an agent's owner has to exist before the agent can refer to it.
	const ordered = [...vouched].sort((a, b) => Number(a.owner !== null) - Number(b.owner !== null));
	for (const p of ordered) {
		if (p.home !== peer.id) {
			throw new PeerError(
				"bad_request",
				`an instance can only vouch for its own principals: ${p.id} is given with home ${p.home.slice(0, 12)}…, and the request comes from ${peer.id.slice(0, 12)}…`,
			);
		}
		if ((p.kind === "user") !== (p.project === null) || (p.kind === "user" && p.owner !== null)) {
			throw new PeerError("bad_request", `principal ${p.id} is malformed: a person has neither project nor owner, an agent has a project`);
		}
		// A principal last seen under this handle that has since been renamed at home and not seen
		// again would collide; it steps aside until its home vouches for it anew.
		await sql`
			update principals set name = name || '.' || left(id::text, 8)
			where home = ${peer.id} and id <> ${p.id}::uuid and project is not distinct from ${p.project} and name = ${p.name}`;
		const rows: unknown[] = await sql`
			insert into principals (id, kind, project, name, owner, home, home_name)
			select ${p.id}::uuid, ${p.kind}, ${p.project}, ${p.name}, o.id, ${peer.id}, ${peer.name}
			from (select ${p.owner}::uuid as wanted) w
				left join principals o on o.id = w.wanted and o.home = ${peer.id} and o.kind = 'user'
			where w.wanted is null or o.id is not null
			on conflict (id) do update
				set project = excluded.project, name = excluded.name, owner = excluded.owner, last_seen = now()
				where principals.home = excluded.home and principals.kind = excluded.kind
			returning id`;
		if (rows.length === 0) {
			throw new PeerError(
				"bad_request",
				`principal ${p.id} cannot be vouched for by this instance: the id belongs to a principal of another instance, or its owner ${p.owner} was not given as a person of the same instance`,
			);
		}
		// What a remote principal posts is recorded under a session like everything else.
		await sql`
			insert into sessions (id, principal_id) values (${remoteSession(p.id)}, ${p.id}::uuid)
			on conflict (id) do nothing`;
	}
}

/** The session under which what a remote principal does here is recorded. */
export function remoteSession(principal: string): string {
	return `remote:${principal}`;
}

/** Row shape of the lookup in {@link describePrincipals}. */
interface DescribedRow {
	id: string;
	home: string | null;
	kind: Principal["kind"];
	project: string | null;
	name: string;
	owner: string | null;
}

/**
 * Principals as another instance is told of them, each with the instance it belongs to spelled
 * out, and with `owners` also the person each agent among them works for.
 */
export async function describePrincipals(sql: SQL, instance: string, ids: string[], owners: boolean): Promise<PeerPrincipal[]> {
	const wanted = sql.array(ids, "TEXT");
	const rows: DescribedRow[] = await sql`
		select p.id, p.home, p.kind, p.project, p.name, p.owner from principals p
		where p.id = any(${wanted}::text[]::uuid[])
			or (${owners}::boolean and p.id in (
				select a.owner from principals a where a.id = any(${wanted}::text[]::uuid[]) and a.owner is not null))
		order by p.id`;
	return rows.map(row => ({ ...row, home: row.home ?? instance }));
}

/** The policy columns `peer_grants` and `invites` share. */
export interface PolicyColumns {
	contact: boolean;
	reach_all: boolean;
	reach: string[];
	read_all: boolean;
	read_scopes: string[];
	write_all: boolean;
	write_scopes: string[];
	write_mode: Policy["write_mode"];
	tasks: boolean;
	claim_all: boolean;
	claim_scopes: string[];
}

/** The policy fields of a request, as `peer.grant` and `invite.create` carry them. */
type PolicyInput = Pick<Req<"peer.grant">, "contact" | "agents" | "read" | "write" | "write_mode" | "tasks" | "claim">;

/** A request's policy as it is stored: the agents it names resolved to local principals. */
export async function policyColumns(sql: SQL, input: PolicyInput): Promise<PolicyColumns> {
	const agents = input.agents === "all" ? [] : await resolvePrincipals(sql, input.agents);
	const remote = agents.find(agent => agent.home !== null);
	if (remote) {
		throw new KnowError(
			`${remote.handle} is a principal of another instance; \`agents\` names the principals of this instance that the grant lets a peer reach`,
		);
	}
	const read = input.read === "all" ? [] : [...new Set(input.read)];
	const write = input.write === "all" ? [] : [...new Set(input.write)];
	const claim = input.claim === "all" ? [] : [...new Set(input.claim)];
	await requireGroups(sql, [...read, ...write, ...claim]);
	return {
		contact: input.contact,
		reach_all: input.agents === "all",
		reach: [...new Set(agents.map(agent => agent.id))],
		read_all: input.read === "all",
		read_scopes: read,
		write_all: input.write === "all",
		write_scopes: write,
		write_mode: input.write_mode,
		tasks: input.tasks,
		claim_all: input.claim === "all",
		claim_scopes: claim,
	};
}

/** What the columns grant, as clients read it; `agents` is the reach as principals. */
export function toPolicy(r: PolicyColumns & { agents: Principal[] }, expires: Date | null): Policy {
	return {
		contact: r.contact,
		agents: r.reach_all ? "all" : r.agents,
		read: r.read_all ? "all" : r.read_scopes,
		write: r.write_all ? "all" : r.write_scopes,
		write_mode: r.write_mode,
		tasks: r.tasks,
		claim: r.claim_all ? "all" : r.claim_scopes,
		expires: expires?.toISOString() ?? null,
	};
}

/** Throws when a request gives both ways of saying when a grant ends. */
function oneExpiry(expires: string | undefined, expiresIn: number | undefined): void {
	if (expires !== undefined && expiresIn !== undefined) {
		throw new KnowError("`expires` is a time and `expires_in` a number of seconds from the start; give one of them, or neither for a grant that does not end");
	}
}

/** Row shape of the select list in {@link selectGrants}. */
interface GrantRow extends PolicyColumns {
	id: string;
	peer: string;
	expires_at: Date | null;
	invite: string | null;
	created_at: Date;
	revoked_at: Date | null;
	live: boolean;
	/** As JSON, each in the shape of a {@link Principal}. */
	agents: Principal[];
	principal: Principal | null;
	created_by: Principal;
}

function toGrant(r: GrantRow): Grant {
	return {
		...toPolicy(r, r.expires_at),
		id: r.id,
		peer: r.peer,
		principal: r.principal,
		created_by: r.created_by,
		created_at: r.created_at.toISOString(),
		invite: r.invite,
		revoked_at: r.revoked_at?.toISOString() ?? null,
		live: r.live,
	};
}

/** Grants of one peer, or one grant, or all; newest first. */
async function selectGrants(sql: SQL, q: { peer?: string; id?: string }): Promise<Grant[]> {
	const peer = q.peer ?? null;
	const id = q.id ?? null;
	const rows: GrantRow[] = await sql`
		select g.id, g.peer, g.contact, g.reach_all, g.reach, g.read_all, g.read_scopes, g.write_all, g.write_scopes,
			g.write_mode, g.tasks, g.claim_all, g.claim_scopes, g.expires_at, g.invite, g.created_at, g.revoked_at,
			(g.revoked_at is null and (g.expires_at is null or g.expires_at > now())) as live,
			coalesce((
				select jsonb_agg(know_principal(a) order by a.handle) from principals a where a.id = any (g.reach)
			), '[]'::jsonb) as agents,
			case when r.id is not null then know_principal(r) end as principal,
			know_principal(c) as created_by
		from peer_grants g
			join principals c on c.id = g.created_by
			left join principals r on r.id = g.principal_id
		where (${peer}::text is null or g.peer = ${peer}) and (${id}::uuid is null or g.id = ${id}::uuid)
		order by g.created_at desc, g.id`;
	return rows.map(toGrant);
}

/** What to record as a new grant. */
interface NewGrant extends PolicyColumns {
	peer: string;
	/** The one remote principal it is for, by id; null: the whole instance. */
	principal: string | null;
	expiresAt: Date | null;
	invite: string | null;
	createdBy: string;
}

/** Records a grant; returns its id. */
export async function insertGrant(sql: SQL, g: NewGrant): Promise<string> {
	const rows: { id: string }[] = await sql`
		insert into peer_grants (peer, principal_id, contact, reach_all, reach, read_all, read_scopes, write_all,
			write_scopes, write_mode, tasks, claim_all, claim_scopes, expires_at, invite, created_by)
		values (${g.peer}, ${g.principal}::uuid, ${g.contact}, ${g.reach_all}, ${sql.array(g.reach, "TEXT")}::text[]::uuid[],
			${g.read_all}, ${sql.array(g.read_scopes, "TEXT")}::text[], ${g.write_all},
			${sql.array(g.write_scopes, "TEXT")}::text[], ${g.write_mode}, ${g.tasks}, ${g.claim_all},
			${sql.array(g.claim_scopes, "TEXT")}::text[], ${g.expiresAt}::timestamptz,
			${g.invite}::uuid, ${g.createdBy}::uuid)
		returning id`;
	const [row] = rows;
	if (!row) throw new Error(`grant for ${g.peer} was not read back`);
	return row.id;
}

/** Whether the policy grants nothing at all, so that recording it would only add noise. */
function grantsNothing(p: PolicyColumns): boolean {
	return (
		!p.contact && !p.reach_all && p.reach.length === 0 && !p.read_all && p.read_scopes.length === 0 &&
		!p.write_all && p.write_scopes.length === 0 && !p.tasks && !p.claim_all && p.claim_scopes.length === 0
	);
}

export async function grantPeer(sql: SQL, caller: Caller, req: Req<"peer.grant">): Promise<Grant> {
	requirePerson(caller, "grant another instance access");
	oneExpiry(req.expires, req.expires_in);
	const peer = await findPeer(sql, req.peer);
	// A grant to an instance that is not linked yet is in force the moment it is accepted, with
	// nobody asked again: that it is meant that way has to be said.
	if (peer.status !== "accepted" && !req.when_accepted) {
		const state =
			peer.status === "pending"
				? `${peer.name} only asked to be linked and nobody here has answered: accept it first (contact.resolve on its request, or peer.accept)`
				: `${peer.name} has not answered this instance's request to be linked, so it is not a peer yet`;
		throw new KnowError(
			`${state}. A grant recorded now would be in force the moment that instance is accepted, without anyone being asked again; set \`when_accepted\` to record it on those terms`,
		);
	}
	const only = req.principal === undefined ? null : await resolvePrincipal(sql, req.principal);
	if (only !== null && only.home !== peer.id) {
		throw new KnowError(
			`${only.handle} is not a principal of ${peer.name}: \`principal\` narrows the grant to one remote principal of that instance (peer.directory shows them). Leave it out to grant the whole instance`,
		);
	}
	const columns = await policyColumns(sql, req);
	if (grantsNothing(columns)) {
		throw new KnowError(
			"this grant would grant nothing: set at least one of `contact`, `agents`, `read`, `write`, `tasks` or `claim`. To take access away, revoke a grant (peer.revoke)",
		);
	}
	const expiresAt =
		req.expires !== undefined ? new Date(req.expires) : req.expires_in !== undefined ? new Date(Date.now() + req.expires_in * 1000) : null;
	const id = await insertGrant(sql, {
		...columns,
		peer: peer.id,
		principal: only?.id ?? null,
		expiresAt,
		invite: null,
		createdBy: caller.principal.id,
	});
	const [grant] = await selectGrants(sql, { id });
	if (!grant) throw new Error(`grant ${id} was not read back`);
	return grant;
}

export async function revokeGrant(sql: SQL, caller: Caller, id: string): Promise<Grant> {
	requirePerson(caller, "revoke a grant");
	await sql`
		update peer_grants set revoked_at = now(), revoked_by = ${caller.principal.id}::uuid
		where id = ${id}::uuid and revoked_at is null`;
	const [grant] = await selectGrants(sql, { id });
	if (!grant) throw new KnowError(`unknown grant ${id}; list the linked instances (peer.list) to see their grants and ids`);
	return grant;
}

// ─── Feeds ──────────────────────────────────────────────────────────────────────────────────

/** How many subscriptions of one peer the source keeps a record of; the least recently asked goes. */
const FEEDS_PER_PEER = 50;

/** A subscription of a peer as the source holds it: how far it was served. */
export interface FeedRecord {
	id: string;
	cursor: number;
}

/** Row shape of the lookups below; `bigint` comes back as text. */
interface FeedRow {
	id: string;
	cursor: string;
	/** Whether this request made the record, rather than finding it: `xmax` is zero on an insert. */
	fresh: boolean;
}

/**
 * The record of a subscription, made on its first request. The scopes asked for are kept with it:
 * the nudge has to know what a subscriber wants before anything is served to it.
 *
 * A subscription id belongs to the principal that first used it. The id is the receiver's and the
 * source cannot tell a new one from another principal's, so letting a second principal of the
 * same instance name it would hand that principal the first one's served record: `withdrawn`
 * naming entries it may not read, and the rightful subscriber's record forgotten under it.
 */
export async function feedRecord(sql: SQL, peer: string, principal: string, subscription: string, scopes: string[] | null): Promise<FeedRecord> {
	const rows: FeedRow[] = await sql`
		insert into peer_feeds (peer, principal_id, subscription, scopes, asked_at)
		values (${peer}, ${principal}::uuid, ${subscription}::uuid, ${scopes === null ? null : sql.array(scopes, "TEXT")}::text[], now())
		on conflict (peer, subscription) do update
			set scopes = excluded.scopes, asked_at = now()
			where peer_feeds.principal_id = excluded.principal_id
		returning id, cursor::text as cursor, xmax = 0 as fresh`;
	const [row] = rows;
	if (!row) {
		throw new PeerError(
			"bad_request",
			`subscription ${subscription} belongs to another principal of your instance: a subscription is one principal's, and the record of what it was served is kept under the principal that opened it. Use an id of your own for this one. Nothing was served`,
		);
	}
	if (row.fresh) await pruneFeeds(sql, peer);
	return { id: row.id, cursor: Number(row.cursor) };
}

/**
 * Keeps one peer's feed records to {@link FEEDS_PER_PEER}, oldest ask first. A receiver that
 * sends a new subscription uuid on every request would otherwise grow a row here and a served row
 * per entry for each, and nothing short of unlinking the peer would clear them. A subscription
 * dropped this way is one the peer stopped asking for; if it comes back it starts from its
 * `since` with nothing recorded as served, which withdraws nothing it still holds — the reason
 * the cap is this far above what a receiver has any reason to run.
 */
async function pruneFeeds(sql: SQL, peer: string): Promise<void> {
	await sql`
		delete from peer_feeds
		where peer = ${peer} and id not in (
			select id from peer_feeds where peer = ${peer}
			order by asked_at desc nulls last, created_at desc
			limit ${FEEDS_PER_PEER})`;
}

/**
 * Of the entries this subscription holds, those it may no longer read or no longer asked for:
 * what the next answer withdraws.
 *
 * It is weighed on every request rather than when a grant changes, because access is lost in ways
 * no write announces: a grant reaching its `expires_at` by the clock alone, a group losing a
 * member, a scope grant revoked, a curator standing down. A flag set where grants change catches
 * the first of those and misses the rest, and the receiver keeps a copy it may not read until
 * someone replays the subscription from the start. The bound is the subscription's own served set
 * — what the receiver already holds — read once per request.
 */
export async function servedLost(sql: SQL, feed: string, reader: string, scopes: string[] | null): Promise<string[]> {
	const wanted = scopes === null ? null : sql.array(scopes, "TEXT");
	const rows: { id: string }[] = await sql`
		select en.id from peer_feed_served s join entries en on en.id = s.entry_id
		where (not know_can_read_entry(en.scope, en.created_by, en.id, en.type_name, ${reader}::uuid)
				or not (${wanted}::text[] is null or en.scope && ${wanted}::text[]))
			and s.feed = ${feed}::uuid`;
	return rows.map(row => row.id);
}

/** Records what a page served, so that it can be withdrawn later. */
export async function recordServed(sql: SQL, feed: string, ids: string[]): Promise<void> {
	if (ids.length === 0) return;
	await sql`
		insert into peer_feed_served (feed, entry_id)
		select ${feed}::uuid, id from unnest(${sql.array(ids, "TEXT")}::text[]::uuid[]) as id
		on conflict (feed, entry_id) do nothing`;
}

/** Forgets what was withdrawn: the subscription no longer holds it, so nothing is owed about it. */
export async function forgetServed(sql: SQL, feed: string, ids: string[]): Promise<void> {
	if (ids.length === 0) return;
	await sql`delete from peer_feed_served where feed = ${feed}::uuid and entry_id = any(${sql.array(ids, "TEXT")}::text[]::uuid[])`;
}

/** Moves the subscription's record on: how far it was served. */
export async function feedServed(sql: SQL, feed: string, cursor: number): Promise<void> {
	await sql`update peer_feeds set cursor = greatest(cursor, ${cursor}) where id = ${feed}::uuid`;
}

/** What a request from a peer needs a grant for. */
export interface Need {
	/** Opening a conversation unprompted. */
	contact?: boolean;
	/** Reaching these local principals, by id. */
	reach?: string[];
	/** Searching and reading entries at all; which ones is `know_can_read_entry`'s to say. */
	read?: boolean;
	/** Recording an entry whose scope is these selectors: the grant has to name every one. */
	writeAll?: string[];
	/** Revising an entry whose scope is these selectors: the grant has to name one. */
	writeAny?: string[];
	/** Assigning tasks. */
	tasks?: boolean;
	/** Asking the board at all; which tasks are on it is `know_board_admits`'s to say. */
	board?: boolean;
	/** Taking a task whose scope is these selectors off the board: the grant has to name one. */
	claim?: string[];
}

/** Whether a peer's request is allowed, and by which grant. `mode`: how a write it allows is applied. */
export type Verdict =
	| { allowed: true; grant: string | null; mode: Policy["write_mode"] }
	| { allowed: false; code: "not_accepted" | "not_granted" | "expired"; expired: Date | null };

/** Row shape of the lookup in {@link judge}. */
interface CoveringRow {
	id: string;
	live: boolean;
	expires_at: Date | null;
	write_mode: Policy["write_mode"];
}

/**
 * The one place a peer's request is weighed against its tier and grants. One grant has to cover
 * the whole need: grants add up across requests, not within one.
 */
export async function judge(sql: SQL, peer: PeerRow, actor: string, need: Need): Promise<Verdict> {
	if (peer.status !== "accepted") return { allowed: false, code: "not_accepted", expired: null };
	if (peer.tier === "mine") return { allowed: true, grant: null, mode: "direct" };
	const reach = sql.array(need.reach ?? [], "TEXT");
	const writeAll = need.writeAll === undefined ? null : sql.array(need.writeAll, "TEXT");
	const writeAny = need.writeAny === undefined ? null : sql.array(need.writeAny, "TEXT");
	const claim = need.claim === undefined ? null : sql.array(need.claim, "TEXT");
	// A live grant before an expired one, and of live ones one that writes directly; of expired
	// ones the latest, which is what the refusal names.
	const rows: CoveringRow[] = await sql`
		select g.id, (g.expires_at is null or g.expires_at > now()) as live, g.expires_at, g.write_mode
		from peer_grants g
		where g.peer = ${peer.id} and (g.principal_id is null or g.principal_id = ${actor}::uuid) and g.revoked_at is null
			and (not ${need.contact ?? false}::boolean or g.contact)
			and (g.reach_all or g.reach @> ${reach}::text[]::uuid[])
			and (not ${need.read ?? false}::boolean or g.read_all or g.write_all
				or cardinality(g.read_scopes) > 0 or cardinality(g.write_scopes) > 0)
			and (${writeAll}::text[] is null or g.write_all or g.write_scopes @> ${writeAll}::text[])
			and (${writeAny}::text[] is null or g.write_all or g.write_scopes && ${writeAny}::text[])
			and (not ${need.tasks ?? false}::boolean or g.tasks)
			and (not ${need.board ?? false}::boolean or g.claim_all or cardinality(g.claim_scopes) > 0)
			and (${claim}::text[] is null or g.claim_all or g.claim_scopes && ${claim}::text[])
		order by live desc, (g.write_mode = 'direct') desc, g.expires_at desc nulls first
		limit 1`;
	const [covering] = rows;
	if (covering?.live) return { allowed: true, grant: covering.id, mode: covering.write_mode };
	return covering ? { allowed: false, code: "expired", expired: covering.expires_at } : { allowed: false, code: "not_granted", expired: null };
}

/** One line of the log of what peers asked. */
interface Use {
	peer: string;
	/** The remote principal that acted, by id; null when the instance did. */
	principal: string | null;
	op: string;
	detail: string | null;
	allowed: boolean;
	reason?: string;
	grant?: string | null;
}

export async function logUse(sql: SQL, use: Use): Promise<void> {
	await sql`
		insert into peer_log (peer, principal_id, op, detail, allowed, reason, grant_id)
		values (${use.peer}, ${use.principal}::uuid, ${use.op}, ${use.detail}, ${use.allowed}, ${use.reason ?? null},
			${use.grant ?? null}::uuid)`;
}

/** Row shape of the select list in {@link peerLog}. */
interface LogRow {
	seq: string;
	at: Date;
	peer: string;
	peer_name: string | null;
	principal: Principal | null;
	op: string;
	detail: string | null;
	allowed: boolean;
	reason: string | null;
	grant_id: string | null;
}

export async function peerLog(sql: SQL, caller: Caller, req: Req<"peer.log">): Promise<PeerLogEntry[]> {
	requirePerson(caller, "read the log of what other instances asked");
	const peer = req.peer === undefined ? null : (await findPeer(sql, req.peer)).id;
	const before = req.before ?? null;
	const rows: LogRow[] = await sql`
		select l.seq, l.at, l.peer, p.name as peer_name, l.op, l.detail, l.allowed, l.reason, l.grant_id,
			case when r.id is not null then know_principal(r) end as principal
		from peer_log l
			left join peers p on p.id = l.peer
			left join principals r on r.id = l.principal_id
		where (${peer}::text is null or l.peer = ${peer}) and (${before}::bigint is null or l.seq < ${before})
		order by l.seq desc
		limit ${req.limit}`;
	return rows.map(r => ({
		seq: Number(r.seq),
		at: r.at.toISOString(),
		peer: r.peer,
		peer_name: r.peer_name,
		principal: r.principal,
		op: r.op,
		detail: r.detail,
		allowed: r.allowed,
		reason: r.reason,
		grant: r.grant_id,
	}));
}

/** A peer as clients read it. */
async function toPeerInfo(sql: SQL, peer: PeerRow): Promise<PeerInfo> {
	if (peer.status === "removed") throw new Error(`peer ${peer.id} was removed and is not shown`);
	const owed: { undelivered: number }[] = await sql`
		select count(*)::int as undelivered from peer_outbox where peer = ${peer.id} and refused_at is null`;
	const people: { id: string; name: string }[] = await sql`
		select s.id, s.name from principals p join persons s on s.id = p.person
		where p.home = ${peer.id} and p.kind = 'user' order by s.name limit 1`;
	return {
		id: peer.id,
		name: peer.name,
		given_name: peer.given_name,
		tier: peer.tier,
		status: peer.status,
		created_at: peer.created_at.toISOString(),
		accepted_at: peer.accepted_at?.toISOString() ?? null,
		last_seen: peer.last_seen?.toISOString() ?? null,
		connected: peer.connected,
		wants_code: peer.wants_code,
		code_closed: peer.code_closed,
		grants: await selectGrants(sql, { peer: peer.id }),
		undelivered: owed[0]?.undelivered ?? 0,
		person: people[0] ?? null,
		proven: peer.proven,
		accepted_by: peer.accepted_by,
		speaks: peer.speaks === null ? null : speaksOf(peer),
		outdated:
			peer.outdated_side === null
				? null
				: {
						side: peer.outdated_side,
						their_protocol: speaksOf(peer).protocol,
						their_min: speaksOf(peer).min,
						our_protocol: PEER_PROTOCOL,
						our_min: MIN_PEER,
						at: (peer.outdated_at ?? peer.last_seen ?? peer.created_at).toISOString(),
					},
		missing: missingOf(peer),
	};
}

export async function peerInfo(sql: SQL, id: string): Promise<PeerInfo> {
	const peer = await peerById(sql, id);
	if (!peer) throw new Error(`peer ${id} was not read back`);
	return toPeerInfo(sql, peer);
}

export async function listPeers(sql: SQL): Promise<PeerInfo[]> {
	const rows: PeerRow[] = await sql`select * from peers where status <> 'removed' order by name`;
	return Promise.all(rows.map(row => toPeerInfo(sql, row)));
}

/**
 * Accepts an instance that asked, or authorises one by its id before it ever asked. Returns the
 * peer and whether it had been waiting for this, in which case it should be told, and `asked`:
 * the remote principals, by id, whose request to be linked this answers.
 */
export async function acceptPeer(
	sql: SQL,
	caller: Caller,
	req: Req<"peer.accept">,
): Promise<{ peer: PeerRow; waited: boolean; asked: string[]; requests: string[] }> {
	requirePerson(caller, "accept another instance");
	const ahead = InstanceId.safeParse(req.peer.toLowerCase());
	return sql.begin(async tx => {
		// Locked at the first read: everything below is decided from this row, and an acceptance
		// arriving from the other instance meanwhile would otherwise undo what is written here.
		const found = ahead.success ? await peerById(tx, ahead.data) : await findPeer(tx, req.peer);
		const known = found === undefined ? undefined : await lockPeer(tx, found.id);
		if (!known && !ahead.success) throw new Error(`peer ${req.peer} was found and lost`);
		const id = known?.id ?? (ahead.success ? ahead.data : "");
		const own = await getInstance(tx);
		if (id === own.id) throw new KnowError("that is this instance's own id; an instance is not its own peer");
		if (!known && !isPublicKey(id)) {
			throw new KnowError(
				`${id} has the length of an instance id but is no public key, so no instance can have it: a character is probably wrong. Copy the id again from the other instance (\`know-link id\` there, or the part after know:// in a URL of it)`,
			);
		}
		const waited = known?.status === "pending";
		// A request that waits for its code is not linked by accepting it: the digits still have to arrive.
		const coded: { id: string }[] = await tx`
			select id from contact_requests
			where peer = ${id} and status in ('pending', 'accepted') and confirmation is not null and confirmed_at is null`;
		const waitingCode = coded.length > 0 && known?.status !== "accepted";
		let peer = waitingCode
			? await recordPeer(tx, {
					id,
					status: known?.status === "requested" ? "requested" : "pending",
					tier: req.tier,
					givenName: known ? undefined : req.name,
					unlinked: true,
				})
			: // A person here pressed Accept, which is how this link came about. Digits asked for of the
				// request being answered are the other half of that same answer, and `coded` above has
				// already looked for an open request that still owes them; this looks for one whose
				// digits are in. Read before the requests below are resolved, since resolving is what
				// takes them out of this question.
				await recordPeer(tx, {
					id,
					status: "accepted",
					tier: req.tier,
					givenName: known ? undefined : req.name,
					acceptedBy: await acceptedByPerson(tx, id),
				});
		if (req.tier === "peer" && peer.tier === "mine") peer = await retier(tx, peer, "peer");
		if (req.name !== undefined && req.name !== peer.name) peer = await renamePeer(tx, peer, req.name);
		// Its request to be accepted is hereby answered; requests to contact someone stay for their own answer.
		const answered: { id: string; from_principal: string | null }[] = await tx`
			update contact_requests set status = 'accepted', resolved_by = ${caller.principal.id}::uuid, resolved_at = now()
			where peer = ${id} and status = 'pending' and to_principal is null
			returning id, from_principal`;
		return {
			peer,
			waited,
			asked: answered.flatMap(row => (row.from_principal === null ? [] : [row.from_principal])),
			requests: answered.map(row => row.id),
		};
	});
}

async function retier(tx: SQL, peer: PeerRow, tier: Tier): Promise<PeerRow> {
	const rows: PeerRow[] = await tx`update peers set tier = ${tier} where id = ${peer.id} returning *`;
	return rows[0] ?? peer;
}

/**
 * The name is part of every handle of the peer's principals, so those follow in the same
 * transaction. What is given is slugged, so that what a peer calls itself can be handed here as
 * it stands (`know peers rename <peer>` adopts its `given_name`).
 */
async function renamePeer(tx: SQL, peer: PeerRow, wanted: string): Promise<PeerRow> {
	const name = slugged(wanted);
	if (name === peer.name) return peer;
	const taken: { id: string; given_name: string }[] = await tx`select id, given_name from peers where name = ${name} and id <> ${peer.id}`;
	const other = taken[0];
	if (other !== undefined) {
		throw new KnowError(
			`${name} is what this instance calls another linked instance (${other.given_name}, ${other.id.slice(0, 12)}…), and a name here names one instance only; choose another, or rename that one first (peer.set)`,
		);
	}
	const rows: PeerRow[] = await tx`update peers set name = ${name} where id = ${peer.id} returning *`;
	await tx`update principals set home_name = ${name} where home = ${peer.id}`;
	return rows[0] ?? peer;
}

export async function setPeer(sql: SQL, caller: Caller, req: Req<"peer.set">): Promise<PeerInfo> {
	requirePerson(caller, "change what another instance is to this one");
	const peer = await sql.begin(async tx => {
		let row = await findPeer(tx, req.peer);
		if (req.tier !== undefined && req.tier !== row.tier) row = await retier(tx, row, req.tier);
		if (req.name !== undefined && req.name !== row.name) row = await renamePeer(tx, row, req.name);
		return row;
	});
	return toPeerInfo(sql, peer);
}

/** Ends the link: nothing the instance sends is acted on from now on, and what was owed to it is dropped. */
export async function removePeer(sql: SQL, caller: Caller, ref: string): Promise<void> {
	requirePerson(caller, "end the link with another instance");
	const peer = await findPeer(sql, ref);
	const me = caller.principal.id;
	await sql.begin(async tx => {
		await tx`update peers set status = 'removed', accepted_at = null, tier = 'peer', connected = null where id = ${peer.id}`;
		await tx`
			update peer_grants set revoked_at = now(), revoked_by = ${me}::uuid where peer = ${peer.id} and revoked_at is null`;
		await tx`
			update contact_requests set status = 'denied', resolved_by = ${me}::uuid, resolved_at = now()
			where peer = ${peer.id} and status = 'pending'`;
		await tx`delete from peer_outbox where peer = ${peer.id}`;
	});
}

const TOKEN_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

/** A new invite token: 160 random bits in lowercase base32, the shape `know-link` used for its own. */
function newToken(): string {
	let bits = 0;
	let held = 0;
	let token = "";
	for (const byte of randomBytes(20)) {
		held = (held << 8) | byte;
		bits += 8;
		while (bits >= 5) {
			bits -= 5;
			token += TOKEN_ALPHABET[(held >> bits) & 31];
		}
	}
	return token;
}

function tokenHash(token: string): string {
	return createHash("sha256").update(token.toLowerCase()).digest("hex");
}

/** A query value with the characters a handle, an address and a relay URL are made of left readable. */
function queryValue(value: string): string {
	return encodeURIComponent(value).replace(/%(2F|3A|40|5B|5D)/g, escaped => decodeURIComponent(escaped));
}

/**
 * `know://<instance id>[/<principal uuid>]?name=&hint=&relay=&invite=`, as the design's URLs
 * section has it, or with `code=` in place of `invite=`: the same invite, carried by the short
 * pairing code instead of the token, so that a code can be handed over as one link rather than
 * read out beside an instance id.
 */
function knowUrl(instance: Instance, principal: Principal | null, token: string | null, code: string | null = null): string {
	const query: string[] = [];
	if (principal !== null) query.push(`name=${queryValue(principal.handle)}`);
	for (const hint of instance.hints) query.push(`hint=${queryValue(hint)}`);
	for (const relay of instance.relays) query.push(`relay=${queryValue(relay)}`);
	if (code !== null) query.push(`code=${code}`);
	else if (token !== null) query.push(`invite=${token}`);
	const path = principal === null ? "" : `/${principal.id}`;
	return `know://${instance.id}${path}${query.length > 0 ? `?${query.join("&")}` : ""}`;
}

/** What a `know://` URL says. */
export interface KnowUrl extends Whereabouts {
	instance: string;
	/** The id of the principal it names, if it names one. */
	principal: string | null;
	/** That principal's handle when the URL was made: a label, not an identity. */
	name: string | null;
	invite: string | null;
	/** A short pairing code the URL carries in place of a token; redeemed exactly as one read out. */
	code: string | null;
}

/**
 * A pairing code as a URL carries it: the shape `newCode` makes, so that a typo is refused here.
 * The dash is optional, as it is for a code typed in: a URL is often retyped by hand too.
 */
function readCode(said: string | null, malformed: (why: string) => KnowError): string | null {
	if (said === null) return null;
	const code = said.toUpperCase().replace(/-/g, "");
	if (!/^[A-Z2-9]{8}$/.test(code)) throw malformed("its `code` is no pairing code: one reads ABCD-EFGH, eight characters");
	return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/** Parameters this version does not know are ignored, so that later ones can add theirs. */
export function parseKnowUrl(text: string): KnowUrl {
	// The URL is not echoed: it carries the invite's token or its pairing code, and this text
	// travels back to whoever asked and into whatever logs them.
	const malformed = (why: string): KnowError =>
		new KnowError(
			`that is not a know:// URL (${why}); expected know://<instance id>[/<principal id>]?name=...&hint=...&relay=...&invite=... (or &code=... in place of the invite), as invite.create or peer.url of the other instance print it. Ask whoever gave it to you for the whole URL`,
		);
	let url: URL;
	try {
		url = new URL(text.trim());
	} catch {
		throw malformed("it does not parse as a URL");
	}
	if (url.protocol !== "know:") throw malformed(`its scheme is ${url.protocol}//`);
	const instance = InstanceId.safeParse(url.hostname.toLowerCase());
	if (!instance.success) throw malformed("what follows know:// is not an instance id of 64 hex characters");
	if (!isPublicKey(instance.data)) throw malformed("its instance id is no public key: a character is probably wrong or missing");
	const path = url.pathname.replace(/^\/+|\/+$/g, "");
	if (path !== "" && !isUuid(path)) throw malformed("its path is not a principal id");
	const invite = url.searchParams.get("invite");
	const code = readCode(url.searchParams.get("code"), malformed);
	// Both would leave it to this side which one links, and the other unspent and uncounted.
	if (invite !== null && code !== null) throw malformed("it carries both an `invite` token and a `code`, and only one of them can be redeemed");
	return {
		instance: instance.data,
		principal: path === "" ? null : path.toLowerCase(),
		name: url.searchParams.get("name"),
		hints: url.searchParams.getAll("hint"),
		relays: url.searchParams.getAll("relay"),
		invite,
		code,
	};
}

/** The local principal a request names for a URL or a card; throws for one of another instance. */
async function localPrincipal(sql: SQL, ref: string, what: string): Promise<Principal> {
	const principal = await resolvePrincipal(sql, ref);
	if (principal.home !== null) {
		throw new KnowError(`${principal.handle} is a principal of another instance; ${what} is for a principal of this one`);
	}
	return principal;
}

export async function addressUrl(sql: SQL, req: Req<"peer.url">): Promise<Results["peer.url"]> {
	const instance = await requireInstance(sql);
	const principal = req.principal === undefined ? null : await localPrincipal(sql, req.principal, "an address");
	return { url: knowUrl(instance, principal, null) };
}

/** Row shape of the select list in {@link selectInvites}. */
interface InviteRow extends PolicyColumns {
	id: string;
	tier: Tier;
	grant_expires_at: Date | null;
	grant_expires_in: number | null;
	per_principal: boolean;
	uses: number;
	used: number;
	valid_until: Date | null;
	note: string | null;
	created_at: Date;
	revoked_at: Date | null;
	usable: boolean;
	code_until: Date | null;
	agents: Principal[];
	principal: Principal | null;
	created_by: Principal;
}

async function selectInvites(sql: SQL, id?: string): Promise<InviteInfo[]> {
	const only = id ?? null;
	const rows: InviteRow[] = await sql`
		select i.id, i.tier, i.contact, i.reach_all, i.reach, i.read_all, i.read_scopes, i.write_all, i.write_scopes,
			i.write_mode, i.tasks, i.claim_all, i.claim_scopes, i.grant_expires_at, i.grant_expires_in, i.per_principal, i.uses, i.used,
			i.valid_until, i.note, i.created_at, i.revoked_at, i.code_until,
			(i.revoked_at is null and i.used < i.uses and (i.valid_until is null or i.valid_until > now())) as usable,
			coalesce((
				select jsonb_agg(know_principal(a) order by a.handle) from principals a where a.id = any (i.reach)
			), '[]'::jsonb) as agents,
			case when p.id is not null then know_principal(p) end as principal,
			know_principal(c) as created_by
		from invites i
			join principals c on c.id = i.created_by
			left join principals p on p.id = i.principal_id
		where ${only}::uuid is null or i.id = ${only}::uuid
		order by i.created_at desc, i.id`;
	return rows.map(r => ({
		...toPolicy(r, r.grant_expires_at),
		id: r.id,
		principal: r.principal,
		tier: r.tier,
		expires_in: r.grant_expires_in,
		per_principal: r.per_principal,
		uses: r.uses,
		used: r.used,
		valid_until: r.valid_until?.toISOString() ?? null,
		note: r.note,
		created_by: r.created_by,
		created_at: r.created_at.toISOString(),
		revoked_at: r.revoked_at?.toISOString() ?? null,
		usable: r.usable,
		code: null,
		code_until: r.code_until?.toISOString() ?? null,
	}));
}

export async function createInvite(sql: SQL, caller: Caller, req: Req<"invite.create">): Promise<Results["invite.create"]> {
	requirePerson(caller, "issue an invite");
	oneExpiry(req.expires, req.expires_in);
	const instance = await requireInstance(sql);
	const principal = req.principal === undefined ? null : await localPrincipal(sql, req.principal, "an invite");
	const p = await policyColumns(sql, req);
	// A URL that names a principal is for reaching it: whatever else the invite grants, that it does.
	if (principal !== null) {
		p.contact = true;
		if (!p.reach_all && !p.reach.includes(principal.id)) p.reach.push(principal.id);
	}
	const token = newToken();
	const rows: { id: string }[] = await sql`
		insert into invites (token_hash, principal_id, tier, contact, reach_all, reach, read_all, read_scopes, write_all,
			write_scopes, write_mode, tasks, claim_all, claim_scopes, grant_expires_at, grant_expires_in, per_principal,
			uses, valid_until, note, created_by)
		values (${tokenHash(token)}, ${principal?.id ?? null}::uuid, ${req.tier}, ${p.contact}, ${p.reach_all},
			${sql.array(p.reach, "TEXT")}::text[]::uuid[], ${p.read_all}, ${sql.array(p.read_scopes, "TEXT")}::text[],
			${p.write_all}, ${sql.array(p.write_scopes, "TEXT")}::text[], ${p.write_mode}, ${p.tasks}, ${p.claim_all},
			${sql.array(p.claim_scopes, "TEXT")}::text[],
			${req.expires ?? null}::text::timestamptz, ${req.expires_in ?? null}::int, ${req.per_principal}, ${req.uses},
			now() + make_interval(secs => ${req.valid_for}::int), ${req.note ?? null}, ${caller.principal.id}::uuid)
		returning id`;
	const [created] = rows;
	if (!created) throw new Error("invite insert returned no row");
	const [invite] = await selectInvites(sql, created.id);
	if (!invite) throw new Error(`invite ${created.id} was not read back`);
	const code = req.short ? await mintCode(sql, invite.id, Math.min(CODE_S, req.valid_for ?? CODE_S)) : null;
	return {
		invite: { ...invite, code, code_until: code === null ? invite.code_until : new Date(Date.now() + CODE_S * 1000).toISOString() },
		url: knowUrl(instance, principal, token),
		// The same invite as one link: handing this over says as much as reading the code out, and
		// it runs out with the code rather than with the invite.
		...(code === null ? {} : { code_url: knowUrl(instance, principal, token, code) }),
	};
}

export async function listInvites(sql: SQL, caller: Caller): Promise<InviteInfo[]> {
	requirePerson(caller, "list invites");
	return selectInvites(sql);
}

export async function revokeInvite(sql: SQL, caller: Caller, id: string): Promise<InviteInfo> {
	requirePerson(caller, "revoke an invite");
	await sql`update invites set revoked_at = now() where id = ${id}::uuid and revoked_at is null`;
	const [invite] = await selectInvites(sql, id);
	if (!invite) throw new KnowError(`unknown invite ${id}; list invites (invite.list) for the id`);
	return invite;
}

/** Row shape of an invite as {@link redeemInvite} needs it. */
export interface RedeemedInvite extends PolicyColumns {
	id: string;
	principal_id: string | null;
	tier: Tier;
	grant_expires_at: Date | null;
	grant_expires_in: number | null;
	per_principal: boolean;
	created_by: string;
}

/** Row shape of the lookup that says why a token does not pair. */
interface SpentRow {
	revoked: boolean;
	expired: boolean;
}

/** Spends one use of the invite the token names; throws with the reason when there is none to spend. */
export async function redeemInvite(tx: SQL, token: string): Promise<RedeemedInvite> {
	const hash = tokenHash(token);
	const rows: RedeemedInvite[] = await tx`
		update invites set used = used + 1
		where token_hash = ${hash} and revoked_at is null and used < uses and (valid_until is null or valid_until > now())
		returning id, principal_id, tier, contact, reach_all, reach, read_all, read_scopes, write_all, write_scopes,
			write_mode, tasks, claim_all, claim_scopes, grant_expires_at, grant_expires_in, per_principal, created_by`;
	const [invite] = rows;
	if (invite) return invite;
	const spent: SpentRow[] = await tx`
		select revoked_at is not null as revoked, (valid_until is not null and valid_until <= now()) as expired
		from invites where token_hash = ${hash}`;
	const [why] = spent;
	const again = "ask whoever gave you the URL for a new one";
	if (!why) throw new PeerError("invite_unknown", `this instance issued no such invite: the URL may be cut short or meant for another instance; ${again}`);
	if (why.revoked) throw new PeerError("invite_revoked", `this invite was revoked; ${again}`);
	if (why.expired) throw new PeerError("invite_expired", `this invite is past the time it could be redeemed; ${again}`);
	throw new PeerError("invite_used", `this invite has been redeemed as often as it allowed; ${again}`);
}

/** The grant a redeemed invite starts for `peer`, redeemed by the remote principal `redeemer`; null when it grants nothing. */
export async function grantOfInvite(tx: SQL, invite: RedeemedInvite, peer: string, redeemer: string | null): Promise<string | null> {
	if (grantsNothing(invite)) return null;
	const expiresAt =
		invite.grant_expires_at ?? (invite.grant_expires_in === null ? null : new Date(Date.now() + invite.grant_expires_in * 1000));
	return insertGrant(tx, {
		...invite,
		peer,
		principal: invite.per_principal ? redeemer : null,
		expiresAt,
		invite: invite.id,
		createdBy: invite.created_by,
	});
}

/**
 * Records that a remote principal (or an instance) waits for a person's answer; asking again is
 * the same request. `confirmation`: digits this instance's person is to hand over before the
 * link takes effect, set when the request is made and kept as it was when it is asked again.
 * Returns the request's id.
 */
export async function recordContactRequest(
	sql: SQL,
	asked: { peer: string; from: string | null; to: string | null; note: string | null; confirmation?: string | null },
): Promise<string> {
	const rows: { id: string }[] = await sql`
		insert into contact_requests (peer, from_principal, to_principal, note, confirmation)
		values (${asked.peer}, ${asked.from}::uuid, ${asked.to}::uuid, ${asked.note}, ${asked.confirmation ?? null})
		on conflict (peer, coalesce(from_principal, '00000000-0000-0000-0000-000000000000'),
			coalesce(to_principal, '00000000-0000-0000-0000-000000000000')) where status = 'pending'
		do update set note = coalesce(excluded.note, contact_requests.note)
		returning id`;
	const [row] = rows;
	if (!row) throw new Error("contact request was not read back");
	return row.id;
}

/** What a local principal asked of a peer and waits to be answered: to be linked (`target` null), or to contact its principal `target`. */
interface Ask {
	peer: string;
	principal: string;
	target: string | null;
}

/** Notes that a local principal waits for a peer's answer; asking again is the same question. */
export async function recordAsk(sql: SQL, ask: Ask): Promise<void> {
	await sql`
		insert into peer_asks (peer, principal_id, target) values (${ask.peer}, ${ask.principal}::uuid, ${ask.target}::uuid)
		on conflict do nothing`;
}

/** Whether the question was open; it no longer is. */
export async function takeAsk(sql: SQL, ask: Ask): Promise<boolean> {
	const taken: unknown[] = await sql`
		delete from peer_asks
		where peer = ${ask.peer} and principal_id = ${ask.principal}::uuid and target is not distinct from ${ask.target}::uuid
		returning peer`;
	return taken.length > 0;
}

/** Row shape of the select list in {@link selectContacts}. */
interface ContactRow {
	id: string;
	peer_id: string;
	peer_name: string;
	peer_status: PeerRow["status"];
	note: string | null;
	status: ContactRequest["status"];
	created_at: Date;
	resolved_at: Date | null;
	confirmation: string | null;
	confirmed_at: Date | null;
	wrong_tries: number;
	from: Principal | null;
	to: Principal | null;
	resolved_by: Principal | null;
}

/** The requests of other instances that a person answers: one by id, or all, newest first. */
/**
 * Whether digits this instance asked of that one are still owed: a request it recorded whose code
 * is open and unentered. While one is, nothing the other side says links the two — the digits are
 * this instance's rule, and no word of theirs may stand in for them. The code the other side asked
 * of this instance is their rule, which their own word cannot get past there, so it is not counted.
 */
export async function codeOwed(sql: SQL, peer: string): Promise<boolean> {
	const requests = await contactRequests(sql, { pendingOnly: false });
	return requests.some(request => request.peer.id === peer && request.confirmation !== null && !request.confirmed && request.status !== "denied");
}

export async function contactRequests(sql: SQL, q: { id?: string; pendingOnly: boolean }): Promise<ContactRequest[]> {
	const id = q.id ?? null;
	const rows: ContactRow[] = await sql`
		select c.id, p.id as peer_id, p.name as peer_name, p.status as peer_status, c.note, c.status, c.created_at,
			c.resolved_at, c.confirmation, c.confirmed_at, c.wrong_tries,
			case when f.id is not null then know_principal(f) end as "from",
			case when t.id is not null then know_principal(t) end as "to",
			case when v.id is not null then know_principal(v) end as resolved_by
		from contact_requests c
			join peers p on p.id = c.peer
			left join principals f on f.id = c.from_principal
			left join principals t on t.id = c.to_principal
			left join principals v on v.id = c.resolved_by
		where (${id}::uuid is null or c.id = ${id}::uuid) and (not ${q.pendingOnly}::boolean or c.status = 'pending')
		order by c.created_at desc, c.id`;
	return rows.map(r => ({
		id: r.id,
		// A removed peer has no pending requests left, and an answered one reads as it was answered.
		peer: { id: r.peer_id, name: r.peer_name, status: r.peer_status === "removed" ? "pending" : r.peer_status },
		from: r.from,
		confirmation: r.confirmation,
		confirmed: r.confirmed_at !== null,
		wrong_tries: r.wrong_tries,
		to: r.to,
		note: r.note,
		status: r.status,
		created_at: r.created_at.toISOString(),
		resolved_by: r.resolved_by,
		resolved_at: r.resolved_at?.toISOString() ?? null,
	}));
}

export async function listContacts(sql: SQL, caller: Caller, req: Req<"contact.list">): Promise<ContactRequest[]> {
	requirePerson(caller, "see the requests of other instances");
	return contactRequests(sql, { pendingOnly: req.status === "pending" });
}

/** A contact request's answer, and whether the instance that asked had been waiting to be accepted at all. */
export interface Resolved {
	request: ContactRequest;
	/** The peer to tell that it is linked now; null when it already was or the answer was no. */
	accepted: PeerRow | null;
}

/**
 * Answers a contact request. Accepting links the instance if it was not, and lets the remote
 * principal that asked contact the local principal it asked for.
 */
export async function resolveContact(sql: SQL, caller: Caller, req: Req<"contact.resolve">): Promise<Resolved> {
	requirePerson(caller, "answer the request of another instance");
	oneExpiry(req.expires, req.expires_in);
	const me = caller.principal.id;
	const [asked] = await contactRequests(sql, { id: req.id, pendingOnly: false });
	if (!asked) throw new KnowError(`unknown contact request ${req.id}; list them (contact.list) for the id`);
	if (asked.status !== "pending") {
		throw new KnowError(
			`contact request ${req.id} was already ${asked.status}; an answer cannot be changed. To change what ${asked.peer.name} may do, grant or revoke (peer.grant, peer.revoke)`,
		);
	}
	const status: ContactRequest["status"] = req.accept ? "accepted" : "denied";
	const accepted = await sql.begin(async tx => {
		const updated: unknown[] = await tx`
			update contact_requests set status = ${status}, resolved_by = ${me}::uuid, resolved_at = now()
			where id = ${req.id}::uuid and status = 'pending'
			returning id`;
		if (updated.length === 0 || !req.accept) return null;
		const before = await peerById(tx, asked.peer.id);
		// With a code asked for, accepting is only half of it: the link waits until the digits arrive.
		const waiting = asked.confirmation !== null && !asked.confirmed;
		// A person pressing Accept on a contact request of an instance that is a peer already is not
		// how that link came about: only an acceptance that makes the link records how it was made.
		// Digits asked for and already entered: the link came about by a person and by digits, the
		// same as when the digits arrive second (`confirmRequest`). The order is not what it records.
		const byPerson = asked.confirmation !== null ? ("person_digits" as const) : ("person" as const);
		const peer = waiting ? before : await recordPeer(tx, { id: asked.peer.id, status: "accepted", acceptedBy: before?.status === "accepted" ? undefined : byPerson });
		if (!peer) throw new Error(`peer ${asked.peer.id} vanished while its request was answered`);
		if (asked.to !== null) {
			const expiresAt =
				req.expires !== undefined ? new Date(req.expires) : req.expires_in !== undefined ? new Date(Date.now() + req.expires_in * 1000) : null;
			await insertGrant(tx, {
				peer: peer.id,
				principal: asked.from?.id ?? null,
				contact: true,
				reach_all: false,
				reach: [asked.to.id],
				read_all: false,
				read_scopes: [],
				write_all: false,
				write_scopes: [],
				write_mode: "proposed",
				tasks: false,
				claim_all: false,
				claim_scopes: [],
				expiresAt,
				invite: null,
				createdBy: me,
			});
		}
		return peer.status === "accepted" && before?.status !== "accepted" ? peer : null;
	});
	const [request] = await contactRequests(sql, { id: req.id, pendingOnly: false });
	if (!request) throw new Error(`contact request ${req.id} was not read back`);
	return { request, accepted };
}
/**
 * Counts a wrong code against a request and returns how many tries are left. At none the
 * request is closed as declined and its digits are gone: asking again makes a new request.
 */
export async function countWrongCode(sql: SQL, request: string): Promise<number> {
	const rows: { wrong_tries: number }[] = await sql`
		update contact_requests set wrong_tries = wrong_tries + 1 where id = ${request}::uuid returning wrong_tries`;
	const wrong = rows[0]?.wrong_tries ?? WRONG_TRIES;
	if (wrong < WRONG_TRIES) return WRONG_TRIES - wrong;
	await sql`
		update contact_requests set status = 'denied', confirmation = null, resolved_at = coalesce(resolved_at, now())
		where id = ${request}::uuid`;
	return 0;
}

/**
 * How a link that a person accepted came about: with confirmation digits or without.
 *
 * The two halves arrive in either order — a person accepts and the digits follow, or the digits
 * arrive and a person accepts afterwards — and the order used to decide what was recorded, so the
 * same pairing read as `person` one way and `person_digits` the other. What is true of it is that
 * digits were asked for, which is the request's own `confirmation`, whenever it came.
 *
 * Only a request that is **still open** counts, which is the correlation that matters: a request
 * of a link that is over stays in the table with `status: "accepted"`, and reading those made a
 * plain pairing of the same peer claim digits it never had. A pairing being made now has exactly
 * one open request, and it is the one being answered.
 */
export async function acceptedByPerson(sql: SQL, peer: string): Promise<"person" | "person_digits"> {
	const rows: unknown[] = await sql`
		select 1 from contact_requests
		where peer = ${peer} and confirmation is not null and status = 'pending'`;
	return rows.length > 0 ? "person_digits" : "person";
}

/**
 * The right digits arrived for a request. Returns the peer when the link is now in effect (a
 * person had accepted the request), and null when it still waits for that person.
 */
export async function confirmRequest(sql: SQL, request: string): Promise<PeerRow | null> {
	return sql.begin(async tx => {
		const rows: { peer: string; status: ContactRequest["status"] }[] = await tx`
			update contact_requests set confirmed_at = coalesce(confirmed_at, now()) where id = ${request}::uuid
			returning peer, status`;
		const [row] = rows;
		if (!row) throw new Error(`contact request ${request} was not read back`);
		if (row.status !== "accepted") return null;
		// A person here accepted the request and the instance that asked then entered the digits its
		// owner gave: confirmation digits of one request, not a pairing code that stands on its own.
		return recordPeer(tx, { id: row.peer, status: "accepted", acceptedBy: "person_digits" });
	});
}


/** Row shape of the select list in {@link discovery}. */
interface CardRow {
	principal: Principal;
	listed: boolean | null;
	description: string | null;
	auto_accept: boolean;
}

/** The default and every local principal's own setting, in handle order. */
export async function discovery(sql: SQL): Promise<Results["discovery.list"]> {
	const { listed_default } = await getInstance(sql);
	const cards: DiscoveryCard[] = await sql<CardRow[]>`
		select know_principal(p) as principal, c.listed, c.description, coalesce(c.auto_accept, false) as auto_accept
		from principals p left join principal_cards c on c.principal_id = p.id
		where p.home is null
		order by p.handle`;
	return { listed_default, cards };
}

export async function setDiscovery(sql: SQL, caller: Caller, req: Req<"discovery.set">): Promise<Results["discovery.set"]> {
	requirePerson(caller, "change what other instances may discover");
	if (req.principal === undefined) {
		if (req.listed === null || req.description !== undefined || req.auto_accept !== undefined) {
			throw new KnowError(
				"without `principal` this sets the default for every principal that has no setting of its own: give `listed` as true or false and nothing else. To describe one principal, or to let one agent take contact unasked, name it",
			);
		}
		await sql`update instance set listed_default = ${req.listed}, updated_at = now()`;
		return discovery(sql);
	}
	const principal = await localPrincipal(sql, req.principal, "a card");
	const keep = req.description === undefined;
	await sql`
		insert into principal_cards (principal_id, listed, description, auto_accept, updated_by)
		values (${principal.id}::uuid, ${req.listed}, nullif(${req.description ?? null}::text, ''), ${req.auto_accept ?? false},
			${caller.principal.id}::uuid)
		on conflict (principal_id) do update
			set listed = excluded.listed,
				description = case when ${keep}::boolean then principal_cards.description else excluded.description end,
				auto_accept = case when ${req.auto_accept === undefined}::boolean then principal_cards.auto_accept else excluded.auto_accept end,
				updated_by = excluded.updated_by, updated_at = now()`;
	return discovery(sql);
}

/** Row shape of the select list in {@link visibleTo}. */
export interface VisibleRow extends PrincipalColumns {
	description: string | null;
	last_seen: Date;
	/** A live grant (or the tier `mine`) lets the asker reach it; false: it is only listed. */
	reachable: boolean;
}

/**
 * The local principals a peer's principal may see: those listed, and those a live grant of the
 * peer lets it reach (all of them for a peer of tier `mine`). `only`: just these ids, for telling
 * whether particular principals are visible.
 */
export async function visibleTo(sql: SQL, peer: PeerRow, actor: string | null, q: { text?: string; only?: string[] }): Promise<VisibleRow[]> {
	const text = q.text?.toLowerCase() ?? null;
	const only = q.only ? sql.array(q.only, "TEXT") : null;
	return sql`
		select v.* from (
			select p.id as principal_id, p.handle as principal_handle, p.kind as principal_kind,
				p.home as principal_home,
				p.project as principal_project, p.name as principal_name, p.owner as principal_owner,
				c.description, p.last_seen, coalesce(c.listed, i.listed_default) as listed,
				(${peer.tier === "mine"}::boolean or exists (
					select 1 from peer_grants g
					where g.peer = ${peer.id} and (g.principal_id is null or g.principal_id = ${actor}::uuid)
						and g.revoked_at is null and (g.expires_at is null or g.expires_at > now())
						and (g.reach_all or p.id = any (g.reach))
				)) as reachable
			from principals p
				left join principal_cards c on c.principal_id = p.id
				cross join instance i
			where p.home is null
				and (${only}::text[] is null or p.id = any(${only}::text[]::uuid[]))
				and (${text}::text is null or position(${text} in p.handle) > 0 or position(${text} in lower(c.description)) > 0)
		) v
		where v.listed or v.reachable
		order by v.principal_handle`;
}

/** Row shape of the lookup in {@link grantedTo}. */
interface LiveGrantRow extends PolicyColumns {
	expires_at: Date | null;
}

/**
 * What this instance lets a peer's principal do right now, all live grants that cover it taken
 * together; null when that is nothing. `actor` null: what the instance as a whole is granted.
 */
export async function grantedTo(sql: SQL, peer: PeerRow, actor: string | null): Promise<PeerGranted | null> {
	if (peer.status !== "accepted") return null;
	if (peer.tier === "mine") {
		return {
			tier: "mine",
			contact: true,
			agents: "all",
			contactable: "all",
			assignable: "all",
			read: "all",
			write: "all",
			write_direct: "all",
			write_mode: "direct",
			tasks: true,
			claim: "all",
			expires: null,
		};
	}
	const grants: LiveGrantRow[] = await sql`
		select g.contact, g.reach_all, g.reach, g.read_all, g.read_scopes, g.write_all, g.write_scopes, g.write_mode,
			g.tasks, g.claim_all, g.claim_scopes, g.expires_at
		from peer_grants g
		where g.peer = ${peer.id} and (g.principal_id is null or g.principal_id = ${actor}::uuid)
			and g.revoked_at is null and (g.expires_at is null or g.expires_at > now())`;
	if (grants.length === 0) return null;
	// One grant has to cover a whole request (see `judge`), so what needs two things at once is
	// summed only over the grants that give both.
	const reached = (among: LiveGrantRow[]): "all" | string[] =>
		among.some(g => g.reach_all) ? "all" : [...new Set(among.flatMap(g => g.reach))];
	const written = (among: LiveGrantRow[]): "all" | string[] =>
		among.some(g => g.write_all) ? "all" : [...new Set(among.flatMap(g => g.write_scopes))];
	const contactable = reached(grants.filter(g => g.contact));
	const assignable = reached(grants.filter(g => g.tasks));
	const write = written(grants);
	const direct = written(grants.filter(g => g.write_mode === "direct"));
	const ends = grants.flatMap(g => (g.expires_at === null ? [] : [g.expires_at.getTime()]));
	return {
		tier: "peer",
		contact: contactable.length > 0,
		agents: reached(grants),
		contactable,
		assignable,
		// Writing a scope includes reading it.
		read: grants.some(g => g.read_all) || write === "all" ? "all" : [...new Set([...grants.flatMap(g => g.read_scopes), ...write])],
		write,
		write_direct: direct,
		write_mode: write.length > 0 && (direct === "all" || (write !== "all" && write.every(scope => direct.includes(scope)))) ? "direct" : "proposed",
		tasks: assignable.length > 0,
		claim: grants.some(g => g.claim_all) ? "all" : [...new Set(grants.flatMap(g => g.claim_scopes))],
		expires: ends.length === 0 ? null : new Date(Math.min(...ends)).toISOString(),
	};
}

/** Principals read back by id, for results that return what was just made known. */
export async function principalsById(sql: SQL, ids: string[]): Promise<Principal[]> {
	const rows: PrincipalColumns[] = await sql`
		select p.id as principal_id, p.handle as principal_handle, p.kind as principal_kind,
			p.home as principal_home,
			p.project as principal_project, p.name as principal_name, p.owner as principal_owner
		from principals p where p.id = any(${sql.array(ids, "TEXT")}::text[]::uuid[])`;
	return rows.map(toPrincipal);
}

// ─── Pairing codes and the confirmation code ────────────────────────────────────────────────

/**
 * Six random digits for one request to be linked. They are kept with the request on this
 * instance; its person gives them to the person who asked, by whatever channel the two already
 * have, and that person's instance sends them back. Nothing about them can be computed from the
 * two instances' ids, so nobody who merely knows the ids can produce them.
 */
export function newDigits(): string {
	const text = (randomBytes(4).readUInt32BE(0) % 1_000_000).toString().padStart(6, "0");
	return `${text.slice(0, 3)} ${text.slice(3)}`;
}

/** True when `given` is `kept`, however it was typed (spaces, dashes). */
export function sameDigits(given: string, kept: string): boolean {
	const bare = (text: string): string => text.replace(/\D/g, "");
	return bare(given).length >= 4 && bare(given) === bare(kept);
}

/** How many wrong codes close a request to be linked. */
export const WRONG_TRIES = 5;

/** Without I, O, 0 and 1: a pairing code is read out and typed in by people. */
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/** How long a pairing code is good for at most. */
export const CODE_S = 600;

function newCode(): string {
	let code = "";
	for (const byte of randomBytes(8)) code += CODE_ALPHABET[byte % CODE_ALPHABET.length];
	return `${code.slice(0, 4)}-${code.slice(4)}`;
}

function codeHash(code: string): string {
	return createHash("sha256").update(code.replace(/-/g, "").toUpperCase()).digest("hex");
}

/** Gives an invite a pairing code for entering by hand; returns it, shown as `ABCD-EFGH`. */
export async function mintCode(sql: SQL, invite: string, seconds: number): Promise<string> {
	const code = newCode();
	await sql`
		update invites set code_hash = ${codeHash(code)}, code_until = now() + make_interval(secs => ${seconds}::int), code_wrong = 0
		where id = ${invite}::uuid`;
	return code;
}

/**
 * Spends one use of the invite a pairing code names. Counting a wrong try is `countWrongTry`'s,
 * and is deliberately not done here: this runs inside the pairing transaction, which rolls back
 * when the code is wrong, and a count taken on a second connection while that transaction is open
 * holds two of the pool at once — enough wrong codes at once and the daemon answers nobody.
 */
export async function redeemCode(tx: SQL, code: string): Promise<RedeemedInvite> {
	const rows: RedeemedInvite[] = await tx`
		update invites set used = used + 1
		where code_hash = ${codeHash(code)} and code_until > now() and revoked_at is null and used < uses
			and (valid_until is null or valid_until > now())
		returning id, principal_id, tier, contact, reach_all, reach, read_all, read_scopes, write_all, write_scopes,
			write_mode, tasks, claim_all, claim_scopes, grant_expires_at, grant_expires_in, per_principal, created_by`;
	const [invite] = rows;
	if (invite) return invite;
	throw new PeerError(
		"invite_unknown",
		"that pairing code is not one this instance is waiting for, or it has run out: a code lasts ten minutes. Ask whoever read it to you for a new one (invite.create there, `short`)",
	);
}

/**
 * Counts a wrong pairing code against every invite with a live code — a wrong code names none of
 * them — and against the instance that sent it: five from one instance, or twenty in all, end the
 * code, so that guessing eight characters is not worth trying. Only the code ends: the invite's
 * token link is unguessable and was never under attack, so a stranger who knows the instance id
 * cannot end an invite by guessing.
 *
 * Call it once the pairing transaction is over, since that transaction rolls back and would take
 * the count with it.
 */
export async function countWrongTry(sql: SQL, from: string): Promise<void> {
	const live: { id: string }[] = await sql`
		select id from invites where code_hash is not null and code_until > now() and revoked_at is null`;
	for (const one of live) {
		const tries: { wrong: number }[] = await sql`
			insert into invite_tries (invite, instance, wrong) values (${one.id}::uuid, ${from}, 1)
			on conflict (invite, instance) do update set wrong = invite_tries.wrong + 1, last_at = now()
			returning wrong`;
		const total: { code_wrong: number }[] = await sql`
			update invites set code_wrong = code_wrong + 1 where id = ${one.id}::uuid returning code_wrong`;
		if ((tries[0]?.wrong ?? 0) >= 5 || (total[0]?.code_wrong ?? 0) >= 20) {
			await sql`update invites set code_hash = null, code_until = null where id = ${one.id}::uuid`;
		}
	}
}

/** A person of this instance to record as the author of what the instance did by itself; its first, when there are several. */
export async function someone(sql: SQL): Promise<string> {
	const rows: { id: string }[] = await sql`select id from principals where home is null and kind = 'user' order by first_seen, name limit 1`;
	const [person] = rows;
	if (!person) throw new KnowError("this instance has no person yet: connect once as a person (hello) before it acts on its own");
	return person.id;
}
