/**
 * People across instances. A person can hold a key; each instance that is theirs holds a
 * certificate signed by it. Then "this instance belongs to that person" is something any
 * instance can check with the key alone: for its own people (which makes another instance
 * `mine`) and for other people's (which says where to deliver what is sent to them).
 *
 * What it rests on, and what it does not address. The key is made by knowd and its secret half
 * is kept in the database of the instances the person chose to keep it on; anyone who can read
 * that database, or act as the person on that machine, can certify instances as theirs. The
 * boundary is therefore the same as everywhere in Know: the machine. A certificate proves that
 * the holder of the key named an instance theirs; it does not prove who that holder is to
 * anybody else, which stays a matter of how the two came to be linked. A lost instance is cut
 * off by a revocation signed with the key, passed on between linked instances, and holds only
 * where it has arrived. A lost secret key cannot be revoked or rotated: the person makes a new
 * key and certifies their instances anew, and those who knew them under the old one have to
 * learn the new one as they learned the old.
 */

import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import {
	addressOf,
	InstanceId,
	type PeerIdentity,
	type PeerRequest,
	type PeerResults,
	type PersonInfo,
	type PersonInstance,
	type PersonStatus,
	type Principal,
	type Request,
	type ResolvedAddress,
	type Results,
	type Speaks,
} from "@know/protocol";
import type { SQL } from "bun";
import type { Caller } from "./caller.ts";
import { rekeyDirect } from "./channels.ts";
import { type Peering, speaksIn, tell } from "./crossing.ts";
import * as peers from "./peers.ts";
import * as replication from "./replication.ts";
import { PeerError, type PeerRow } from "./peers.ts";
import { resolvePrincipal } from "./scopes.ts";
import { KnowError } from "./store.ts";

type Req<O extends Request["op"]> = Extract<Request, { op: O }>;
type PeerReq<O extends PeerRequest["op"]> = Extract<PeerRequest, { op: O }>;

// ─── Keys and signed statements ─────────────────────────────────────────────────────────────

/** DER wrappers of a raw Ed25519 key: what turns 32 bytes into a key `node:crypto` takes. */
const SPKI = Buffer.from("302a300506032b6570032100", "hex");
/** A date and a time with an offset, as `Date.prototype.toISOString` writes one. */
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;

const PKCS8 = Buffer.from("302e020100300506032b657004220420", "hex");
const SECRET_PREFIX = "know-person-1:";

/** What a certificate says. */
interface Certified {
	v: 1;
	t: "know-instance";
	person: string;
	name: string;
	instance: string;
	issued: string;
	expires: string | null;
}

/** What a revocation says. */
interface Revoked {
	v: 1;
	t: "know-revoke";
	person: string;
	instance: string;
	at: string;
}

/** A person's id: a UUID made from their key, so that every instance gives them the same one. */
function personId(key: string): string {
	const hash = createHash("sha256").update(`know-person-v1:${key}`).digest();
	// Marked as a UUID of version 8 (made by the application's own rule) so that it reads as one.
	hash[6] = ((hash[6] ?? 0) & 0x0f) | 0x80;
	hash[8] = ((hash[8] ?? 0) & 0x3f) | 0x80;
	const hex = hash.subarray(0, 16).toString("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The public key of a secret seed, both in hex. */
function publicOf(seed: string): string {
	const secret = createPrivateKey({ key: Buffer.concat([PKCS8, Buffer.from(seed, "hex")]), format: "der", type: "pkcs8" });
	return createPublicKey(secret).export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
}

/** A statement and the key's signature over it, as text: two base64url parts joined by a dot. */
function signed(seed: string, statement: Certified | Revoked): string {
	const payload = Buffer.from(JSON.stringify(statement));
	const secret = createPrivateKey({ key: Buffer.concat([PKCS8, Buffer.from(seed, "hex")]), format: "der", type: "pkcs8" });
	return `${payload.toString("base64url")}.${sign(null, payload, secret).toString("base64url")}`;
}

/** The statement of a signed text if the key it names signed it; null otherwise. */
function verified(text: string): Record<string, unknown> | null {
	const [body, signature] = text.split(".");
	if (body === undefined || signature === undefined) return null;
	try {
		const payload = Buffer.from(body, "base64url");
		const statement: unknown = JSON.parse(payload.toString());
		if (typeof statement !== "object" || statement === null) return null;
		const said = statement as Record<string, unknown>;
		if (said.v !== 1 || typeof said.person !== "string" || !/^[0-9a-f]{64}$/.test(said.person)) return null;
		const key = createPublicKey({ key: Buffer.concat([SPKI, Buffer.from(said.person, "hex")]), format: "der", type: "spki" });
		return verify(null, payload, key, Buffer.from(signature, "base64url")) ? said : null;
	} catch {
		return null;
	}
}

/** A certificate's statement, if it is a validly signed one; whether it still holds is for the caller. */
function readCertificate(text: string): Certified | null {
	const said = verified(text);
	if (said === null || said.t !== "know-instance") return null;
	const { name, instance, issued, expires } = said;
	if (typeof name !== "string" || typeof instance !== "string" || !InstanceId.safeParse(instance).success) return null;
	// A full ISO timestamp, not what Date.parse takes: "2024" is a year, and a certificate that
	// says only that cannot be told from one issued any moment of it.
	if (typeof issued !== "string" || !ISO_TIMESTAMP.test(issued) || Number.isNaN(Date.parse(issued))) return null;
	if (expires !== null && (typeof expires !== "string" || !ISO_TIMESTAMP.test(expires) || Number.isNaN(Date.parse(expires)))) return null;
	return { v: 1, t: "know-instance", person: said.person as string, name, instance, issued, expires };
}

function readRevocation(text: string): Revoked | null {
	const said = verified(text);
	if (said === null || said.t !== "know-revoke") return null;
	const { instance, at } = said;
	if (typeof instance !== "string" || !InstanceId.safeParse(instance).success) return null;
	if (typeof at !== "string" || Number.isNaN(Date.parse(at))) return null;
	return { v: 1, t: "know-revoke", person: said.person as string, instance, at };
}

/**
 * The person a certificate shows `instance` to be an instance of, as far as this instance can
 * tell: signed by the key it names, for that instance, not run out, and not revoked by a
 * revocation that has reached here. Null otherwise. Nothing is kept of it: the desk asks this of
 * an instance that is not linked, whose person is none of this instance's business beyond that.
 */
export async function certifiedOwner(sql: SQL, certificate: string, instance: string): Promise<{ key: string; name: string } | null> {
	const said = readCertificate(certificate);
	if (said === null || said.instance !== instance) return null;
	if (said.expires !== null && Date.parse(said.expires) <= Date.now()) return null;
	const revoked: unknown[] = await sql`
		select 1 from person_revocations
		where person = ${personId(said.person)}::uuid and instance = ${instance} and at >= ${new Date(said.issued)}`;
	return revoked.length > 0 ? null : { key: said.person, name: said.name };
}

// ─── What is known ──────────────────────────────────────────────────────────────────────────

/** Row shape of `persons`. */
interface PersonRow {
	id: string;
	key: string;
	name: string;
	secret: string | null;
}

/** Row shape of the lookup in {@link personInfo}. */
interface InstanceRow {
	instance: string;
	issued_at: Date;
	expires_at: Date | null;
	revoked_at: Date | null;
	peer_name: string | null;
	linked: boolean;
	principal: Principal | null;
}

/** The person a local principal is; undefined while it has no key. */
async function personOf(sql: SQL, principal: string): Promise<PersonRow | undefined> {
	const rows: PersonRow[] = await sql`
		select s.id, s.key, s.name, s.secret from principals p join persons s on s.id = p.person
		where p.id = ${principal}::uuid and p.home is null`;
	return rows[0];
}

/**
 * Whether a certificate row still makes its instance the person's at `at`: not run out, and not
 * revoked since it was issued. In SQL, over `person_instances pi`.
 *
 * `at` is knowd's clock and never Postgres's `now()`. The timer that looks again when a
 * certificate runs out is set on knowd's clock; a database whose clock ran behind it found nothing
 * run out when the timer fired, the next delay came out at nothing or less, and it fired again at
 * once (see {@link lapse}). At `expires_at` itself a certificate no longer holds, as
 * {@link certifiedOwner} and {@link adopt} read a certificate's `expires`.
 */
export function holds(sql: SQL, at: Date): SQL.Query<unknown> {
	return sql`(pi.expires_at is null or pi.expires_at > ${at}::timestamptz) and not exists (
	select 1 from person_revocations rv where rv.person = pi.person and rv.instance = pi.instance and rv.at >= pi.issued_at)`;
}

async function personInfo(sql: SQL, id: string): Promise<PersonInfo> {
	const own = await peers.getInstance(sql);
	const people: (PersonRow & { local: Principal | null })[] = await sql`
		select s.id, s.key, s.name, s.secret,
			(select know_principal(p) from principals p where p.person = s.id and p.home is null limit 1) as local
		from persons s where s.id = ${id}::uuid`;
	const [person] = people;
	if (!person) throw new Error(`person ${id} was not read back`);
	const rows: InstanceRow[] = await sql`
		select pi.instance, pi.issued_at, pi.expires_at,
			(select rv.at from person_revocations rv
				where rv.person = pi.person and rv.instance = pi.instance and rv.at >= pi.issued_at) as revoked_at,
			pe.name as peer_name, coalesce(pe.status = 'accepted', false) as linked,
			(select know_principal(p) from principals p
				where p.person = pi.person and p.home is not distinct from nullif(pi.instance, ${own.id}) limit 1) as principal
		from person_instances pi left join peers pe on pe.id = pi.instance and pe.status <> 'removed'
		where pi.person = ${id}::uuid
		order by (pi.instance = ${own.id}) desc, pe.name nulls last, pi.instance`;
	return {
		id: person.id,
		key: person.key,
		name: person.name,
		local: person.local,
		holds_key: person.secret !== null,
		instances: rows.map(
			(row): PersonInstance => ({
				instance: row.instance,
				name: row.instance === own.id ? (own.name === null ? null : own.name) : row.peer_name,
				here: row.instance === own.id,
				linked: row.linked,
				principal: row.principal,
				issued: row.issued_at.toISOString(),
				expires: row.expires_at?.toISOString() ?? null,
				revoked: row.revoked_at?.toISOString() ?? null,
			}),
		),
	};
}

export async function listPeople(sql: SQL, req: Req<"person.list">): Promise<PersonInfo[]> {
	const text = req.text?.toLowerCase() ?? null;
	const rows: { id: string }[] = await sql`
		select s.id from persons s
		where ${text}::text is null or position(${text} in lower(s.name)) > 0
		order by s.name, s.id`;
	return Promise.all(rows.map(row => personInfo(sql, row.id)));
}

export async function personStatus(sql: SQL, caller: Caller): Promise<PersonStatus> {
	peers.requirePerson(caller, "see their own person key and instances");
	const person = await personOf(sql, caller.principal.id);
	const offers: { certificate: string; from_peer: string; peer_name: string; person_key: string; person_name: string; at: Date }[] = await sql`
		select o.certificate, o.from_peer, pe.name as peer_name, o.person_key, o.person_name, o.at
		from certificate_offers o join peers pe on pe.id = o.from_peer
		order by o.at desc`;
	return {
		person: person ? await personInfo(sql, person.id) : null,
		offers: offers.map(offer => ({
			certificate: offer.certificate,
			from: { id: offer.from_peer, name: offer.peer_name },
			person: { id: personId(offer.person_key), key: offer.person_key, name: offer.person_name },
			at: offer.at.toISOString(),
		})),
	};
}

/** What `address.resolve` answers: the principal a name stands for, and the person it is when it has a key. */
export async function resolveAddress(sql: SQL, req: Req<"address.resolve">): Promise<ResolvedAddress> {
	const principal = await resolvePrincipal(sql, req.address);
	const rows: { person: string | null; owner_name: string | null }[] = await sql`
		select p.person, o.name as owner_name from principals p left join principals o on o.id = p.owner
		where p.id = ${principal.id}::uuid`;
	const [row] = rows;
	return {
		address: addressOf(principal, row?.owner_name ?? null),
		principal,
		person: row?.person ? await personInfo(sql, row.person) : null,
	};
}

// ─── What a certificate changes ─────────────────────────────────────────────────────────────

/** Records a certificate that was checked; a newer one for the same instance replaces an older. */
async function keepCertificate(tx: SQL, said: Certified, certificate: string, where?: { hints: string[]; relays: string[] }): Promise<void> {
	const id = personId(said.person);
	await tx`insert into persons (id, key, name) values (${id}::uuid, ${said.person}, ${said.name}) on conflict (id) do nothing`;
	await tx`
		insert into person_instances (person, instance, certificate, issued_at, expires_at, hints, relays)
		values (${id}::uuid, ${said.instance}, ${certificate}, ${said.issued}::timestamptz, ${said.expires}::timestamptz,
			${tx.array(where?.hints ?? [], "TEXT")}, ${tx.array(where?.relays ?? [], "TEXT")})
		on conflict (person, instance) do update
			set certificate = excluded.certificate, issued_at = excluded.issued_at, expires_at = excluded.expires_at,
				hints = case when cardinality(excluded.hints) > 0 then excluded.hints else person_instances.hints end,
				relays = case when cardinality(excluded.relays) > 0 then excluded.relays else person_instances.relays end
			where excluded.issued_at >= person_instances.issued_at`;
}

/**
 * Brings what rests on certificates in line with those that hold at `at`: which principals are
 * which person, which peers are proven to be an instance of one of this instance's own people
 * (and are `mine` by that), and the names of the direct channels those principals take part in.
 * A peer that was `mine` by a certificate that no longer holds is a plain peer again, and what it
 * was granted as that person's instance ends.
 *
 * Answers the peers it lapsed: what they were trusted with here includes subscriptions that copy
 * everything the person may read there, and {@link lapse} stops those once this has committed.
 * Whoever settles hands {@link lapse} the same `at`, so that the time it looks again is reckoned
 * from the time this decided by.
 */
async function settle(tx: SQL, at: Date): Promise<string[]> {
	const own = await peers.getInstance(tx);
	// A principal is a person only while a certificate for its own instance holds.
	const dropped: { id: string }[] = await tx`
		update principals p set person = null
		where p.person is not null and not exists (
			select 1 from person_instances pi
			where pi.person = p.person and pi.instance = coalesce(p.home, ${own.id}) and ${holds(tx, at)})
		returning p.id`;
	const proven: { id: string }[] = await tx`
		select pe.id from peers pe
		where pe.status = 'accepted' and exists (
			select 1 from person_instances pi
				join person_instances mine on mine.person = pi.person and mine.instance = ${own.id}
				join principals lp on lp.person = pi.person and lp.home is null
			where pi.instance = pe.id and ${holds(tx, at)}
				and (mine.expires_at is null or mine.expires_at > ${at}::timestamptz))`;
	const ids = tx.array(proven.map(row => row.id), "TEXT");
	await tx`update peers set proven = true, tier = 'mine' where id = any(${ids}::text[]) and not proven`;
	const lapsed: { id: string }[] = await tx`
		update peers set proven = false, tier = 'peer' where proven and id <> all(${ids}::text[]) returning id`;
	for (const peer of lapsed) {
		await tx`update peer_grants set revoked_at = now() where peer = ${peer.id} and revoked_at is null`;
		await peers.logUse(tx, { peer: peer.id, principal: null, op: "peer.identity", detail: "no longer certified as an instance of a person here: tier and grants ended", allowed: true });
	}
	await rekeyDirect(tx, dropped.map(row => row.id));
	return lapsed.map(row => row.id);
}

/**
 * Stops the subscriptions that rested on certificates {@link settle} found lapsed at `at`, and
 * looks again when the next certificate that holds then runs out. A certificate running out
 * writes nothing by itself: without the second half a peer stayed `mine` until something else
 * happened to settle, and its subscriptions went on copying under the source's scopes.
 *
 * It looks again whether or not the stopping went through. A stop that fails must not take the
 * timer with it: a lapse the timer started has no other timer behind it, and every certificate
 * after it would run out unenforced until a restart or some unrelated settling. Nor is what the
 * failed stop left running lost: the peer's tier has committed, and each pass of the subscription
 * weighs the same rule before it asks for anything (replication's `pass`), so the first one stops
 * it. That pass is the one thing certain to come while the subscription runs, which none of the
 * others that stop by this rule are: the next expiry may not exist, and an attach or a person
 * setting the peer happen when they happen.
 *
 * Answers the milliseconds until it looks again, or null when no certificate is due to run out.
 */
async function lapse(ctx: Peering, lapsed: readonly string[], at: Date): Promise<number | null> {
	let delay: number | null = null;
	try {
		for (const peer of lapsed) await replication.stopLapsed(ctx, peer);
	} finally {
		delay = await lookAgain(ctx, at);
	}
	return delay;
}

/** Sets the timer for the next certificate that holds at `at` to run out; the delay, or null when none will. */
async function lookAgain(ctx: Peering, at: Date): Promise<number | null> {
	clearTimeout(expiry);
	const rows: { next: Date | null }[] = await ctx.sql`
		select min(expires_at) as next from person_instances where expires_at > ${at}::timestamptz`;
	const next = rows[0]?.next ?? null;
	if (next === null) return null;
	// Reckoned from `at`, which `settle` decided by, and not from the time now: so the next expiry
	// is always after it, and the timer cannot be set for no time and fire again at once. At least
	// a millisecond, since a Date holds whole ones and an expiry under one past `at` reads back as
	// `at` itself. A timer holds a signed 32-bit count of milliseconds at most; one further off than
	// that runs early, finds nothing lapsed, and looks again.
	const delay = Math.min(Math.max(next.getTime() - at.getTime(), 1), 2 ** 31 - 1);
	expiry = setTimeout(() => void settleCertificates(ctx).catch(err => console.error("settling a certificate that ran out failed:", err)), delay);
	return delay;
}

let expiry: Timer | undefined;

/**
 * Settles on its own, and stops what lapsed: at startup, and when a certificate runs out, both at
 * knowd's time unless `at` says otherwise. Answers what {@link lapse} does: when it looks again.
 */
export async function settleCertificates(ctx: Peering, at = new Date()): Promise<number | null> {
	const lapsed = await ctx.sql.begin(tx => settle(tx, at));
	return lapse(ctx, lapsed, at);
}

/** Makes a principal the person a held certificate names, and renames the conversations it is in. */
async function bind(tx: SQL, principal: string, key: string): Promise<void> {
	await tx`update principals set person = ${personId(key)}::uuid where id = ${principal}::uuid`;
	await rekeyDirect(tx, [principal]);
}

/** Records a revocation that was checked. False when it, or a later one, was known already. */
async function keepRevocation(tx: SQL, said: Revoked, statement: string): Promise<boolean> {
	const id = personId(said.person);
	const known: unknown[] = await tx`select 1 from persons where id = ${id}::uuid`;
	// A revocation of a person nobody here has heard of changes nothing here.
	if (known.length === 0) return false;
	const kept: unknown[] = await tx`
		insert into person_revocations (person, instance, statement, at)
		values (${id}::uuid, ${said.instance}, ${statement}, ${said.at}::timestamptz)
		on conflict (person, instance) do update set statement = excluded.statement, at = excluded.at
			where excluded.at > person_revocations.at
		returning 1`;
	return kept.length > 0;
}

// ─── Between instances ──────────────────────────────────────────────────────────────────────

/** Who the people of this instance are, with the proof: what `peer.identity` carries. */
async function ownIdentities(sql: SQL): Promise<PeerIdentity[]> {
	const own = await peers.requireInstance(sql);
	const at = new Date();
	const locals: { id: string; name: string; person: string; certificate: string }[] = await sql`
		select p.id, p.name, p.person, pi.certificate
		from principals p join person_instances pi on pi.person = p.person and pi.instance = ${own.id}
		where p.home is null and p.kind = 'user' and ${holds(sql, at)}
		order by p.name limit 20`;
	const identities: PeerIdentity[] = [];
	for (const local of locals) {
		const others: { instance: string; certificate: string; hints: string[]; relays: string[] }[] = await sql`
			select pi.instance, pi.certificate,
				case when pe.id is not null and cardinality(pe.hints) > 0 then pe.hints else pi.hints end as hints,
				case when pe.id is not null and cardinality(pe.relays) > 0 then pe.relays else pi.relays end as relays
			from person_instances pi left join peers pe on pe.id = pi.instance and pe.status = 'accepted'
			where pi.person = ${local.person}::uuid and pi.instance <> ${own.id} and ${holds(sql, at)}
			order by pi.instance limit 50`;
		const revoked: { statement: string }[] = await sql`
			select statement from person_revocations where person = ${local.person}::uuid order by at desc limit 100`;
		identities.push({
			principal: { id: local.id, home: own.id, kind: "user", project: null, name: local.name, owner: null },
			certificate: local.certificate,
			others: others.map(other => ({ ...other, hints: other.hints.slice(0, 16), relays: other.relays.slice(0, 16) })),
			revoked: revoked.map(row => row.statement),
		});
	}
	return identities;
}

/**
 * Takes in what a peer says about its people. Only what the signatures bear out is kept: a
 * certificate for the peer itself, signed by the key it names, makes the peer's person that
 * person; certificates for other instances make those known as theirs. True when a revocation
 * arrived that was not known, which the others this instance is linked with should hear of.
 */
async function takeIdentities(sql: SQL, peer: PeerRow, people: PeerIdentity[], at: Date): Promise<{ news: boolean; lapsed: string[] }> {
	return sql.begin(async tx => {
		let news = false;
		for (const identity of people) {
			const said = readCertificate(identity.certificate);
			if (said === null || said.instance !== peer.id) {
				throw new PeerError("bad_request", `the certificate for ${identity.principal.name} is not a valid one for your instance: it has to be signed by the person's key and name the instance that presents it`);
			}
			if (identity.principal.kind !== "user") throw new PeerError("bad_request", "a person key belongs to a person: `principal` has to be one");
			await peers.seePrincipals(tx, peer, [identity.principal]);
			for (const statement of identity.revoked) {
				const revoked = readRevocation(statement);
				// Only the person can revoke their instances: another key's revocations are not theirs to pass.
				if (revoked !== null && revoked.person === said.person && (await keepRevocation(tx, revoked, statement))) news = true;
			}
			await keepCertificate(tx, said, identity.certificate, peer);
			for (const other of identity.others) {
				const theirs = readCertificate(other.certificate);
				if (theirs !== null && theirs.person === said.person && theirs.instance === other.instance) {
					await keepCertificate(tx, theirs, other.certificate, other);
				}
			}
			await bind(tx, identity.principal.id, said.person);
		}
		// What the peer no longer claims stays known as it was: a certificate holds until it runs out or is revoked.
		const lapsed = await settle(tx, at);
		return { news, lapsed };
	});
}

/**
 * What this instance says about itself when it says who its people are: the name it calls itself
 * by now and what it speaks. The receiver keeps it as the peer's `given_name`; the name it has
 * for the peer is its own and is never touched by this.
 */
async function ownInstance(sql: SQL): Promise<{ name: string } & Speaks> {
	const own = await peers.requireInstance(sql);
	return { name: own.name, ...peers.ownSpeaks() };
}

/** What a peer said about itself, recorded: the name it calls itself now, and what it speaks. */
async function takeInstance(sql: SQL, peer: PeerRow, said: unknown): Promise<void> {
	if (typeof said !== "object" || said === null) return;
	const name = "name" in said && typeof said.name === "string" ? said.name : undefined;
	const speaks = speaksIn(said);
	if (name === undefined && speaks === undefined) return;
	if (peer.status === "removed") return;
	// Only what it says about itself: its standing here is decided elsewhere, and this runs after a
	// round trip, so the status read with `peer` may be older than an acceptance that arrived since.
	await sql.begin(tx => peers.recordPeer(tx, { id: peer.id, status: "pending", givenName: name, speaks, details: true }));
}

/** Tells one peer who this instance's people are and takes its answer; a peer that cannot be reached hears it when it connects. */
export async function exchangeIdentity(ctx: Peering, peer: PeerRow): Promise<void> {
	const { sql, link } = ctx;
	let answer: unknown;
	try {
		answer = await link.send(peer.id, "link", { op: "peer.identity", people: await ownIdentities(sql), instance: await ownInstance(sql) }, peer, 8000);
	} catch (err) {
		// An instance that does not answer this yet, or is away: nothing is lost, it is said again.
		console.warn(`could not exchange identities with ${peer.name}:`, err instanceof Error ? err.message : err);
		return;
	}
	const said = answer as Partial<PeerResults["peer.identity"]> | null;
	// What it calls itself travels with this, so a rename on either side is current after one exchange.
	await takeInstance(sql, peer, said?.instance);
	const theirs = said?.people;
	if (!Array.isArray(theirs)) return;
	let lapsed: string[] = [];
	const at = new Date();
	try {
		const taken = await takeIdentities(sql, peer, theirs, at);
		lapsed = taken.lapsed;
		if (taken.news) await announce(ctx, peer.id);
		ctx.link.peers(await peers.gateList(sql));
	} catch (err) {
		console.warn(`${peer.name} described its people in a way this instance cannot accept:`, err instanceof Error ? err.message : err);
	}
	await lapse(ctx, lapsed, at);
}

/**
 * Tells every linked instance who this instance is now: its people, the name it calls itself by
 * and what it speaks. Called when this instance is renamed, so that `given_name` on the other
 * side is current without waiting for a reconnect. A peer that does not do `instance.name` is
 * left out: it would record nothing and the request would be spent for nothing.
 */
export async function tellPeersOfUs(ctx: Peering): Promise<void> {
	const linked = await peers.linkedPeers(ctx.sql, null);
	await Promise.all(linked.filter(peer => peers.speaksOf(peer).capabilities.includes("instance.name")).map(peer => exchangeIdentity(ctx, peer)));
}

/** Tells every linked instance (but `except`) who this instance's people are now. */
async function announce(ctx: Peering, except?: string): Promise<void> {
	const linked = await peers.linkedPeers(ctx.sql, null);
	await Promise.all(linked.filter(peer => peer.id !== except).map(peer => exchangeIdentity(ctx, peer)));
}

export async function answerIdentity(ctx: Peering, peer: PeerRow, req: PeerReq<"peer.identity">): Promise<PeerResults["peer.identity"]> {
	const { sql } = ctx;
	await takeInstance(sql, peer, req.instance);
	const at = new Date();
	const { news, lapsed } = await takeIdentities(sql, peer, req.people, at);
	await peers.logUse(sql, { peer: peer.id, principal: null, op: req.op, detail: `${req.people.length} people`, allowed: true });
	// Not awaited: the peer waits for this answer, and the others can hear of a revocation a moment later.
	if (news) void announce(ctx, peer.id).catch(err => console.error("passing a revocation on failed:", err));
	// Nor this: stopping puts copies away, which is nothing the peer has to wait for.
	void lapse(ctx, lapsed, at).catch(err => console.error("stopping what a lapsed certificate allowed failed:", err));
	return { people: await ownIdentities(sql), instance: await ownInstance(sql) };
}

export async function answerCertificate(ctx: Peering, me: peers.Instance, peer: PeerRow, req: PeerReq<"peer.certificate">): Promise<PeerResults["peer.certificate"]> {
	const { sql } = ctx;
	const said = readCertificate(req.certificate);
	if (said === null || said.instance !== me.id) {
		await peers.logUse(sql, { peer: peer.id, principal: null, op: req.op, detail: null, allowed: false, reason: "not a valid certificate for this instance" });
		throw new PeerError("bad_request", `that is not a valid certificate for ${me.name}: it has to be signed by a person key and name this instance's id`);
	}
	await sql`
		insert into certificate_offers (certificate, from_peer, person_key, person_name)
		values (${req.certificate}, ${peer.id}, ${said.person}, ${said.name})
		on conflict (certificate) do nothing`;
	await peers.logUse(sql, { peer: peer.id, principal: null, op: req.op, detail: `for ${said.name}`, allowed: true });
	return {};
}

// ─── What a person does ─────────────────────────────────────────────────────────────────────

/** The caller's person with its secret key, or the refusal that says where to go for it. */
async function keyHolder(sql: SQL, caller: Caller, doing: string): Promise<PersonRow & { secret: string }> {
	const person = await personOf(sql, caller.principal.id);
	if (!person) {
		throw new KnowError(`you have no person key yet, so there is nothing to ${doing} with: make one here (person.create), or adopt a certificate from the instance that holds yours (person.adopt)`);
	}
	if (person.secret === null) {
		throw new KnowError(
			`this instance does not hold your secret key, and to ${doing} takes it: do it on the instance where you made the key, or bring the key here (person.export there, person.import here)`,
		);
	}
	return { ...person, secret: person.secret };
}

/** Makes the caller the person with this secret key on this instance, certifying the instance unless a certificate holds. */
async function hold(ctx: Peering, caller: Caller, seed: string): Promise<PersonInfo> {
	const { sql } = ctx;
	const own = await peers.requireInstance(sql);
	const key = publicOf(seed);
	const id = personId(key);
	const at = new Date();
	const lapsed = await sql.begin(async tx => {
		await tx`
			insert into persons (id, key, name, secret) values (${id}::uuid, ${key}, ${caller.principal.name}, ${seed})
			on conflict (id) do update set secret = excluded.secret`;
		const held: unknown[] = await tx`
			select 1 from person_instances pi where pi.person = ${id}::uuid and pi.instance = ${own.id} and ${holds(tx, at)}`;
		if (held.length === 0) {
			const said: Certified = { v: 1, t: "know-instance", person: key, name: caller.principal.name, instance: own.id, issued: new Date().toISOString(), expires: null };
			await keepCertificate(tx, said, signed(seed, said));
		}
		await bind(tx, caller.principal.id, key);
		return settle(tx, at);
	});
	await lapse(ctx, lapsed, at);
	await announce(ctx);
	return personInfo(sql, id);
}

export async function createPerson(ctx: Peering, caller: Caller): Promise<PersonInfo> {
	peers.requirePerson(caller, "make a person key");
	const existing = await personOf(ctx.sql, caller.principal.id);
	if (existing) {
		throw new KnowError(
			`you already have a person key (${existing.key.slice(0, 16)}…). A second key would make you a second person to everyone who knows you by the first; to use your key on another instance, certify that instance (person.certify) or carry the key there (person.export, person.import)`,
		);
	}
	const { privateKey } = generateKeyPairSync("ed25519");
	const seed = privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32).toString("hex");
	return hold(ctx, caller, seed);
}

export async function exportKey(sql: SQL, caller: Caller): Promise<Results["person.export"]> {
	peers.requirePerson(caller, "export a person key");
	const person = await keyHolder(sql, caller, "export it");
	return { secret: `${SECRET_PREFIX}${person.secret}` };
}

export async function importKey(ctx: Peering, caller: Caller, req: Req<"person.import">): Promise<PersonInfo> {
	peers.requirePerson(caller, "import a person key");
	const seed = req.secret.trim().startsWith(SECRET_PREFIX) ? req.secret.trim().slice(SECRET_PREFIX.length) : "";
	if (!/^[0-9a-f]{64}$/.test(seed)) {
		throw new KnowError("that is not a person key as person.export gives it (`know-person-1:` and 64 hex characters); copy it whole");
	}
	const existing = await personOf(ctx.sql, caller.principal.id);
	if (existing && existing.key !== publicOf(seed)) {
		throw new KnowError(`you are a person with another key here (${existing.key.slice(0, 16)}…), and one person has one key: this is the secret of a different one`);
	}
	return hold(ctx, caller, seed);
}

export async function certify(ctx: Peering, caller: Caller, req: Req<"person.certify">): Promise<Results["person.certify"]> {
	peers.requirePerson(caller, "certify an instance as their own");
	const { sql } = ctx;
	const person = await keyHolder(sql, caller, "certify an instance");
	const own = await peers.requireInstance(sql);
	const full = InstanceId.safeParse(req.instance.toLowerCase());
	const peer = full.success ? await peers.peerById(sql, full.data) : await peers.findPeer(sql, req.instance);
	const instance = peer?.id ?? (full.success ? full.data : "");
	if (instance === own.id) throw new KnowError("this instance is certified as yours already: it is where you hold your key");
	if (!peers.isPublicKey(instance)) throw new KnowError(`${req.instance} has the length of an instance id but is no public key: a character is probably wrong`);
	const issued = new Date();
	const said: Certified = {
		v: 1,
		t: "know-instance",
		person: person.key,
		name: person.name,
		instance,
		issued: issued.toISOString(),
		expires: req.expires_in === undefined ? null : new Date(issued.getTime() + req.expires_in * 1000).toISOString(),
	};
	const certificate = signed(person.secret, said);
	// Known here as theirs from now on; it counts on that instance once a person there adopts it.
	await sql.begin(tx => keepCertificate(tx, said, certificate));
	const sent = peer?.status === "accepted";
	if (peer && sent) await tell(ctx, peer, { op: "peer.certificate", certificate });
	return { certificate, sent };
}

export async function adopt(ctx: Peering, caller: Caller, req: Req<"person.adopt">): Promise<PersonInfo> {
	peers.requirePerson(caller, "adopt a certificate");
	const { sql } = ctx;
	const own = await peers.requireInstance(sql);
	let certificate = req.certificate;
	if (certificate === undefined) {
		const offers: { certificate: string }[] = await sql`select certificate from certificate_offers order by at desc limit 2`;
		if (offers.length !== 1) {
			throw new KnowError(
				offers.length === 0
					? "no instance has offered a certificate for this one: on the instance that holds your key, certify this instance (person.certify with this instance's id), then adopt here, or pass the certificate it returns as `certificate`"
					: "more than one certificate was offered for this instance: look at them (person.status) and pass the one you mean as `certificate`",
			);
		}
		certificate = offers[0]?.certificate;
	}
	const said = certificate === undefined ? null : readCertificate(certificate);
	if (said === null || certificate === undefined) throw new KnowError("that is not a certificate: it is not signed by the key it names. Copy it whole from where it was made (person.certify)");
	if (said.instance !== own.id) {
		throw new KnowError(`that certificate is for another instance (${said.instance.slice(0, 12)}…), not this one (${own.id.slice(0, 12)}…): certify this instance's id`);
	}
	const at = new Date();
	if (said.expires !== null && Date.parse(said.expires) <= at.getTime()) throw new KnowError(`that certificate ran out at ${said.expires}; have a new one made`);
	const existing = await personOf(sql, caller.principal.id);
	if (existing && existing.key !== said.person) {
		throw new KnowError(`you are a person with another key here (${existing.key.slice(0, 16)}…), and one person has one key: this certificate is of a different one`);
	}
	const kept = certificate;
	const lapsed = await sql.begin(async tx => {
		await keepCertificate(tx, said, kept);
		const held: unknown[] = await tx`
			select 1 from person_instances pi where pi.person = ${personId(said.person)}::uuid and pi.instance = ${own.id} and ${holds(tx, at)}`;
		if (held.length === 0) throw new KnowError("that certificate was revoked: its person said this instance is no longer theirs. Have a new one made");
		await bind(tx, caller.principal.id, said.person);
		await tx`delete from certificate_offers where person_key = ${said.person}`;
		return settle(tx, at);
	});
	await lapse(ctx, lapsed, at);
	await announce(ctx);
	return personInfo(sql, personId(said.person));
}

export async function revoke(ctx: Peering, caller: Caller, req: Req<"person.revoke">): Promise<PersonInfo> {
	peers.requirePerson(caller, "revoke an instance");
	const { sql } = ctx;
	const person = await keyHolder(sql, caller, "revoke an instance");
	const own = await peers.requireInstance(sql);
	const full = InstanceId.safeParse(req.instance.toLowerCase());
	const instance = full.success ? full.data : (await peers.findPeer(sql, req.instance)).id;
	if (instance === own.id) {
		throw new KnowError("this is the instance you are on, and it holds your key: revoking it here would say nothing an instance with the key could not unsay. Revoke it from another instance that holds your key");
	}
	const known: unknown[] = await sql`select 1 from person_instances where person = ${person.id}::uuid and instance = ${instance}`;
	if (known.length === 0) throw new KnowError(`${req.instance} is not known as an instance of yours; your instances are listed with their ids (person.status)`);
	const said: Revoked = { v: 1, t: "know-revoke", person: person.key, instance, at: new Date().toISOString() };
	const statement = signed(person.secret, said);
	const at = new Date();
	const lapsed = await sql.begin(async tx => {
		await keepRevocation(tx, said, statement);
		return settle(tx, at);
	});
	ctx.link.peers(await peers.gateList(sql));
	// What a revocation stops is what any lapse stops, by the one rule `lapse` applies: a
	// subscription that keeps the source's scopes or asks for everything the person may read is
	// only meaningful while the peer is certified as one of theirs. One with named scopes copied
	// under a scope of this instance is what any linked instance may be subscribed to, and the
	// revoked one is still linked; the same revocation heard by gossip leaves it running too.
	await lapse(ctx, lapsed, at);
	await announce(ctx);
	return personInfo(sql, person.id);
}

/**
 * The instances a person named in a conversation is to be reached on besides the principal
 * given: the principals this instance knows for the same person on linked instances, and on
 * this one. Empty for a principal that is no person with a key.
 */
export async function otherSelves(sql: SQL, principal: string): Promise<string[]> {
	const rows: { id: string }[] = await sql`
		select o.id from principals p
			join principals o on o.person = p.person and o.id <> p.id
			left join peers pe on pe.id = o.home
		where p.id = ${principal}::uuid and p.person is not null and (o.home is null or pe.status = 'accepted')`;
	return rows.map(row => row.id);
}

/** The party each principal is in a conversation: the person it is when it has a key, else itself. */
export async function partiesOf(sql: SQL, principals: string[]): Promise<Map<string, string>> {
	const rows: { id: string; party: string }[] = await sql`
		select p.id, coalesce(p.person, p.id) as party from principals p
		where p.id = any(${sql.array(principals, "TEXT")}::text[]::uuid[])`;
	return new Map(rows.map(row => [row.id, row.party]));
}

/**
 * Who holds a direct channel where: each participant with its instance (null: this one) and the
 * party it is, a person with a key being one party on all their instances.
 */
export async function holders(sql: SQL, channel: string): Promise<{ home: string | null; party: string }[]> {
	return sql`
		select p.home, coalesce(p.person, p.id) as party
		from channel_participants cp join principals p on p.id = cp.principal_id
		where cp.channel = ${channel}`;
}
