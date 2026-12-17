/**
 * Being found, and what happens when a stranger asks to be linked.
 *
 * Discovery is not access. A method (`url`, `linked`, `mdns`, `hub`) decides only what can be
 * FOUND; whoever finds an instance, a person or an agent still has to be accepted as a peer and
 * granted something. Nothing an instance says of itself is proof: a card is a claim until the
 * instance is dialled, and only the owner's certificate stands by itself.
 *
 * What is on by default: `url` and `linked`, which say no more than an address handed over or a
 * link already made. The local network and hubs are off until a person turns them on, as is
 * accepting a request to be linked without anyone being asked.
 */

import { randomBytes } from "node:crypto";
import {
	type AgentCard,
	type DiscoveryMethod,
	type DiscoveryMethodSettings,
	type DiscoverySettings,
	type Found,
	type HubInfo,
	type InstanceCard,
	type LanCard,
	type PairingSettings,
	type PeerRequest,
	type PeerResults,
	type PersonCard,
	type Policy,
	type Principal,
	type Request,
	type Results,
	type SessionStatus,
} from "@know/protocol";
import type { SQL } from "bun";
import type { Caller } from "./caller.ts";
import { explain, type Peering } from "./crossing.ts";
import * as desk from "./desk.ts";
import type { Session } from "./hub.ts";
import { LinkFailure, PeerRefusal } from "./link.ts";
import * as peers from "./peers.ts";
import { PeerError, type PeerRow } from "./peers.ts";
import { KnowError } from "./store.ts";

type Req<K extends Request["op"]> = Extract<Request, { op: K }>;
type PeerReq<K extends PeerRequest["op"]> = Extract<PeerRequest, { op: K }>;

const METHODS: readonly DiscoveryMethod[] = ["url", "linked", "mdns", "hub"];

/** How long a hub keeps what this instance publishes, and how often it is published again. */
const LISTING_S = 3600;

/** A found instance is asked for its cards again at most this often. */
const ASK_AGAIN_MS = 5 * 60_000;

// ─── What this instance is found by ─────────────────────────────────────────────────────────

interface MethodRow {
	method: DiscoveryMethod;
	enabled: boolean;
	shows_instance: boolean;
	shows_people: boolean;
	agents: DiscoveryMethodSettings["agents"];
}

interface InstanceSettingsRow {
	description: string | null;
	browse_mdns: boolean;
	serves_hub: boolean;
	pairing_requests: PairingSettings["requests"];
	pairing_confirm: boolean;
	pairing_auto_grant: (peers.PolicyColumns & { expires_in: number | null }) | null;
}

async function instanceSettings(sql: SQL): Promise<InstanceSettingsRow> {
	const rows: InstanceSettingsRow[] = await sql`
		select description, browse_mdns, serves_hub, pairing_requests, pairing_confirm, pairing_auto_grant from instance`;
	const [row] = rows;
	if (!row) throw new Error("the instance row is missing");
	const stored = readJson<InstanceSettingsRow["pairing_auto_grant"]>(row.pairing_auto_grant, null);
	// A rule stored by a build from before `claim` has neither of its columns: it lets nobody take tasks.
	const grant = stored === null ? null : { ...stored, claim_all: stored.claim_all ?? false, claim_scopes: stored.claim_scopes ?? [] };
	return { ...row, pairing_auto_grant: grant };
}

export async function settings(sql: SQL): Promise<DiscoverySettings> {
	const rows: MethodRow[] = await sql`select method, enabled, shows_instance, shows_people, agents from discovery_methods`;
	const own = await instanceSettings(sql);
	const methods = {} as Record<DiscoveryMethod, DiscoveryMethodSettings>;
	for (const method of METHODS) {
		const row = rows.find(candidate => candidate.method === method);
		methods[method] = {
			on: row?.enabled ?? false,
			instance: row?.shows_instance ?? false,
			people: row?.shows_people ?? false,
			agents: row?.agents ?? "none",
		};
	}
	return { methods, browse_mdns: own.browse_mdns, serves_hub: own.serves_hub, hubs: await listHubs(sql) };
}

export async function configure(ctx: Peering, caller: Caller, req: Req<"discovery.configure">): Promise<DiscoverySettings> {
	const { sql } = ctx;
	peers.requirePerson(caller, "change how this instance can be found");
	const perMethod = req.on !== undefined || req.instance !== undefined || req.people !== undefined || req.agents !== undefined;
	if (perMethod && req.method === undefined) {
		throw new KnowError(
			"`on`, `instance`, `people` and `agents` belong to one way of being found: name it with `method` (url, linked, mdns or hub). `browse_mdns` and `serves_hub` stand on their own",
		);
	}
	if (!perMethod && req.browse_mdns === undefined && req.serves_hub === undefined) {
		throw new KnowError("nothing to change: give `method` with what it is to show, or `browse_mdns` or `serves_hub` (discovery.settings shows how it stands)");
	}
	if (req.method !== undefined && perMethod) {
		await sql`
			update discovery_methods
			set enabled = coalesce(${req.on ?? null}::boolean, enabled),
				shows_instance = coalesce(${req.instance ?? null}::boolean, shows_instance),
				shows_people = coalesce(${req.people ?? null}::boolean, shows_people),
				agents = coalesce(${req.agents ?? null}::text, agents),
				updated_by = ${caller.principal.id}::uuid, updated_at = now()
			where method = ${req.method}`;
	}
	if (req.browse_mdns !== undefined || req.serves_hub !== undefined) {
		await sql`
			update instance
			set browse_mdns = coalesce(${req.browse_mdns ?? null}::boolean, browse_mdns),
				serves_hub = coalesce(${req.serves_hub ?? null}::boolean, serves_hub),
				updated_at = now()`;
	}
	const now = await settings(sql);
	await applyLocal(ctx, now);
	// What the hubs list is this instance's card: a change to what it shows goes out at once.
	if (now.hubs.some(hub => hub.publish)) void publishToHubs(ctx);
	return now;
}

// ─── Cards ──────────────────────────────────────────────────────────────────────────────────

const BUSIEST: readonly SessionStatus[] = ["working", "waiting", "idle"];

function presence(sessions: Session[]): Pick<AgentCard, "online" | "status" | "detail"> {
	for (const status of BUSIEST) {
		const session = sessions.find(candidate => candidate.state.status === status);
		if (session) return { online: true, status, detail: session.state.detail };
	}
	return { online: false, status: null, detail: null };
}

interface OwnerRow {
	name: string;
	key: string;
	certificate: string;
}

interface PersonRow {
	id: string;
	name: string;
	key: string | null;
	description: string | null;
}

interface AgentRow {
	id: string;
	project: string;
	name: string;
	owner: string | null;
	description: string | null;
	auto_accept: boolean;
}

/** What this instance shows to whoever came by `method`; the method's settings decide how much. */
export async function ownCards(ctx: Peering, method: DiscoveryMethod): Promise<PeerResults["peer.cards"]> {
	const { sql } = ctx;
	const shown = (await settings(sql)).methods[method];
	const own = await peers.requireInstance(sql);
	const here = await instanceSettings(sql);
	// The person whose instance this is: the one that certified it as theirs.
	const owners: OwnerRow[] = await sql`
		select p.name, s.key, pi.certificate
		from person_instances pi join persons s on s.id = pi.person
			join principals p on p.person = s.id and p.home is null and p.kind = 'user'
		where pi.instance = ${own.id}
			and not exists (select 1 from person_revocations r where r.person = pi.person and r.instance = pi.instance and r.at > pi.issued_at)
		order by p.name limit 1`;
	const instance: InstanceCard = {
		kind: "instance",
		id: own.id,
		name: own.name,
		description: shown.instance ? here.description : null,
		owner: owners[0] ?? null,
		pairing: { requests: here.pairing_requests, confirm: here.pairing_confirm },
		hints: own.hints,
		relays: own.relays,
		desk: shown.instance ? await desk.card(sql) : null,
	};
	const people: PersonRow[] = shown.people
		? await sql`
			select p.id, p.name, s.key, c.description
			from principals p left join persons s on s.id = p.person left join principal_cards c on c.principal_id = p.id
			where p.home is null and p.kind = 'user'
			order by p.name limit 50`
		: [];
	const agents: AgentRow[] =
		shown.agents === "none"
			? []
			: await sql`
				select p.id, p.project, p.name, o.name as owner, c.description, coalesce(c.auto_accept, false) as auto_accept
				from principals p
					left join principal_cards c on c.principal_id = p.id
					left join principals o on o.id = p.owner
					cross join instance i
				where p.home is null and p.kind = 'agent'
					and (${shown.agents === "all"}::boolean or coalesce(c.listed, i.listed_default))
				order by p.project, p.name limit 200`;
	const online = ctx.hub.online();
	return {
		instance,
		people: people.map((row): PersonCard => ({ kind: "person", id: row.id, name: row.name, key: row.key, description: row.description })),
		agents: agents.map(
			(row): AgentCard => ({
				kind: "agent",
				id: row.id,
				project: row.project,
				name: row.name,
				owner: row.owner,
				description: row.description,
				...presence(online.get(row.id) ?? []),
				auto_accept: row.auto_accept,
			}),
		),
	};
}

/** Answers `peer.cards`, asked on `know/pair/1` by anyone. */
export async function answerCards(ctx: Peering, me: peers.Instance, from: string, req: PeerReq<"peer.cards">): Promise<PeerResults["peer.cards"]> {
	const { sql } = ctx;
	const now = await settings(sql);
	if (!now.methods[req.via].on) {
		throw new PeerError(
			"refused",
			`${me.name} is not found by ${req.via}: its owner has not turned that on, so it says nothing about itself that way. A know:// address of it, handed over by a person, still works`,
		);
	}
	if (req.via === "linked") {
		const peer = await peers.peerById(sql, from);
		if (peer?.status !== "accepted") {
			throw new PeerError("not_accepted", `${me.name} is not linked with your instance, so there is nothing it shows you as a linked instance; ask by the way you came instead`);
		}
	}
	const cards = await ownCards(ctx, req.via);
	const known = await peers.peerById(sql, from);
	if (known) await peers.logUse(sql, { peer: from, principal: null, op: req.op, detail: `by ${req.via}`, allowed: true });
	return cards;
}

/** Whether the local agents named take contact without a person being asked. */
export async function autoAccepts(sql: SQL, ids: string[]): Promise<Set<string>> {
	if (ids.length === 0) return new Set();
	const rows: { principal_id: string }[] = await sql`
		select principal_id from principal_cards
		where auto_accept and principal_id = any(${sql.array(ids, "TEXT")}::text[]::uuid[])`;
	return new Set(rows.map(row => row.principal_id));
}

// ─── The local network ──────────────────────────────────────────────────────────────────────

/** `know1;n=…;u=…;k=…;q=…`: what the endpoint announces, at most 245 bytes, readable by anyone there. */
export function lanString(card: LanCard): string {
	const part = (key: string, value: string | null | undefined): string => (value === null || value === undefined || value === "" ? "" : `;${key}=${encodeURIComponent(value)}`);
	let text = `know1${part("n", card.name)}${part("u", card.owner)}${part("k", card.key)};q=${card.pairing}${part("d", card.desk)}`;
	// The name is the only part worth shortening: the rest is short or says what the instance is.
	while (Buffer.byteLength(text) > 245 && card.name.length > 1) {
		card = { ...card, name: card.name.slice(0, -1) };
		text = `know1${part("n", card.name)}${part("u", card.owner)}${part("k", card.key)};q=${card.pairing}${part("d", card.desk)}`;
	}
	return text;
}

/** What one announced string says; null when it is not one of ours. */
export function readLan(data: string | null): LanCard | null {
	if (data === null) return null;
	const [head, ...rest] = data.split(";");
	if (head !== "know1") return null;
	const fields = new Map<string, string>();
	for (const pair of rest) {
		const at = pair.indexOf("=");
		if (at > 0) fields.set(pair.slice(0, at), decodeURIComponent(pair.slice(at + 1)));
	}
	const pairing = fields.get("q");
	return {
		name: fields.get("n") ?? "",
		owner: fields.get("u") ?? null,
		key: fields.get("k") ?? null,
		pairing: pairing === "i" || pairing === "a" || pairing === "c" || pairing === "o" ? pairing : "a",
		desk: fields.get("d") ?? null,
	};
}

async function lanCard(sql: SQL): Promise<string | null> {
	const own = await peers.getInstance(sql);
	if (own.id === null || own.name === null) return null;
	const here = await instanceSettings(sql);
	const owners: { name: string; key: string }[] = await sql`
		select p.name, s.key
		from person_instances pi join persons s on s.id = pi.person
			join principals p on p.person = s.id and p.home is null and p.kind = 'user'
		where pi.instance = ${own.id} order by p.name limit 1`;
	const owner = owners[0] ?? null;
	const pairing: LanCard["pairing"] =
		here.pairing_requests === "invite" ? "i" : here.pairing_requests === "auto" ? "o" : here.pairing_confirm ? "c" : "a";
	return lanString({ name: own.name, owner: owner?.name ?? null, key: owner?.key.slice(0, 16) ?? null, pairing, desk: await desk.lanLetters(sql) });
}

/** What the endpoint is to do on the local network now; also the answer to `link.hello`. */
export async function linkDiscovery(sql: SQL): Promise<{ mdns: "off" | "listen" | "announce"; data: string | null }> {
	const now = await settings(sql);
	const mdns = now.methods.mdns.on ? "announce" : now.browse_mdns ? "listen" : "off";
	return { mdns, data: mdns === "announce" ? await lanCard(sql) : null };
}

/** Tells the endpoint what to do on the local network. A no-op while none is attached: `link.hello` carries it then. */
export async function applyLocal(ctx: Peering, known?: DiscoverySettings): Promise<void> {
	if (!ctx.link.attached) return;
	const what = known === undefined ? await linkDiscovery(ctx.sql) : known.methods.mdns.on ? { mdns: "announce" as const, data: await lanCard(ctx.sql) } : { mdns: known.browse_mdns ? ("listen" as const) : ("off" as const), data: null };
	try {
		await ctx.link.discovery(what);
	} catch (err) {
		console.warn("the link endpoint did not take the discovery setting:", err instanceof Error ? err.message : err);
	}
}

/** An endpoint was heard on the local network, or what it announces changed. */
export async function seen(ctx: Peering, push: { id: string; addrs: string[]; data: string | null }): Promise<void> {
	const { sql } = ctx;
	const own = await peers.getInstance(sql);
	if (push.id === own.id) return;
	await sql`
		insert into found_instances (id, via, addrs, data, seen_at)
		values (${push.id}, 'mdns', ${sql.array(push.addrs.slice(0, 16), "TEXT")}::text[], ${push.data}, now())
		on conflict (id, via) do update set addrs = excluded.addrs, data = excluded.data, seen_at = now()`;
	// It is here and announcing: what it shows is worth having, so that a person can see whom they found.
	const rows: { asked_at: Date | null }[] = await sql`select asked_at from found_instances where id = ${push.id} and via = 'mdns'`;
	const asked = rows[0]?.asked_at ?? null;
	if (asked !== null && Date.now() - asked.getTime() < ASK_AGAIN_MS) return;
	void askCards(ctx, push.id, push.addrs, "mdns", null).catch(() => {
		// An instance that will not say what it shows is still listed as heard; nothing else follows.
	});
}

export async function gone(ctx: Peering, id: string): Promise<void> {
	await ctx.sql`delete from found_instances where id = ${id} and via = 'mdns'`;
}

// ─── What was found ─────────────────────────────────────────────────────────────────────────

interface FoundRow {
	id: string;
	via: DiscoveryMethod;
	hub: string | null;
	addrs: string[];
	data: string | null;
	instance_card: InstanceCard | null;
	people: PersonCard[];
	agents: AgentCard[];
	seen_at: Date;
	linked: boolean;
}

const FOUND = `
	select f.id, f.via, f.hub, f.addrs, f.data, f.instance_card, f.people, f.agents, f.seen_at,
		coalesce((select p.status = 'accepted' from peers p where p.id = f.id), false) as linked
	from found_instances f`;

/** A jsonb column as the driver hands it over: an object, or the text of one. */
function readJson<T>(value: unknown, fallback: T): T {
	if (typeof value === "string") {
		try {
			return JSON.parse(value) as T;
		} catch {
			return fallback;
		}
	}
	return value === null || value === undefined ? fallback : (value as T);
}

function toFound(row: FoundRow): Found {
	const heard = readLan(row.data);
	const stored = readJson<InstanceCard | null>(row.instance_card, null);
	const card: InstanceCard = stored ?? {
		kind: "instance",
		id: row.id,
		name: heard?.name || row.id.slice(0, 12),
		description: null,
		owner: null,
		pairing: { requests: heard?.pairing === "i" ? "invite" : heard?.pairing === "o" ? "auto" : "ask", confirm: heard?.pairing === "c" },
		hints: row.addrs,
		relays: [],
	};
	// A card comes from another instance: what it leaves out is left out here too, not trusted to be there.
	const addrs = row.addrs ?? [];
	return {
		via: row.via,
		hub: row.hub,
		instance: { ...card, hints: [...new Set([...addrs, ...(card.hints ?? [])])], relays: card.relays ?? [] },
		people: readJson<PersonCard[]>(row.people, []),
		agents: readJson<AgentCard[]>(row.agents, []),
		linked: row.linked,
		seen_at: row.seen_at.toISOString(),
	};
}

function matches(found: Found, text: string): boolean {
	const haystack = [
		found.instance.name,
		found.instance.description ?? "",
		found.instance.owner?.name ?? "",
		...found.people.map(person => `${person.name} ${person.description ?? ""}`),
		...found.agents.map(agent => `${agent.project}/${agent.name} ${agent.description ?? ""}`),
	]
		.join(" ")
		.toLowerCase();
	return haystack.includes(text.toLowerCase());
}

export async function found(ctx: Peering, req: Req<"discovery.found">): Promise<Found[]> {
	const { sql } = ctx;
	// A hub's listing is only as fresh as the last time it was asked; asking is the point of looking.
	if (req.via === undefined || req.via === "hub") await askHubs(ctx);
	const via = req.via ?? null;
	const rows: FoundRow[] = await sql`${sql.unsafe(FOUND)} where ${via}::text is null or f.via = ${via}::text order by f.seen_at desc limit 500`;
	const all = rows.map(toFound);
	return req.text === undefined ? all : all.filter(one => matches(one, req.text ?? ""));
}

/** Asks one instance what it shows and keeps the answer; `hub` says which hub named it, if any. */
async function askCards(ctx: Peering, instance: string, hints: string[], via: DiscoveryMethod, hub: string | null): Promise<Found> {
	const { sql, link } = ctx;
	const known = await peers.peerById(sql, instance);
	const where = { hints: [...new Set([...hints, ...(known?.hints ?? [])])], relays: known?.relays ?? [] };
	const answer = (await link.send(instance, "pair", { op: "peer.cards", via }, where, 10_000)) as Partial<PeerResults["peer.cards"]> | null;
	const card = answer?.instance;
	if (!card || card.id !== instance) {
		throw new KnowError(`the instance at ${hints.join(", ") || instance.slice(0, 12)} answered as another instance than the one asked for; nothing was recorded`);
	}
	const rows: FoundRow[] = await sql`
		insert into found_instances (id, via, hub, addrs, instance_card, people, agents, asked_at, seen_at)
		values (${instance}, ${via}, ${hub}, ${sql.array(hints.slice(0, 16), "TEXT")}::text[], ${JSON.stringify(card)}::jsonb,
			${JSON.stringify(answer?.people ?? [])}::jsonb, ${JSON.stringify(answer?.agents ?? [])}::jsonb, now(), now())
		on conflict (id, via) do update
			set hub = excluded.hub,
				addrs = case when cardinality(excluded.addrs) > 0 then excluded.addrs else found_instances.addrs end,
				instance_card = excluded.instance_card, people = excluded.people, agents = excluded.agents,
				asked_at = now(), seen_at = now()
		returning id, via, hub, addrs, data, instance_card, people, agents, seen_at, false as linked`;
	const [stored] = rows;
	if (!stored) throw new Error(`the cards of ${instance} were not stored`);
	const [read]: FoundRow[] = await sql`${sql.unsafe(FOUND)} where f.id = ${instance} and f.via = ${via}`;
	return toFound(read ?? stored);
}

export async function look(ctx: Peering, req: Req<"discovery.look">): Promise<Found> {
	const { sql } = ctx;
	const own = await peers.getInstance(sql);
	if (req.instance === own.id) throw new KnowError("that is this very instance; discovery.settings says what it shows others");
	const heard: { via: DiscoveryMethod; addrs: string[]; hub: string | null }[] = await sql`
		select via, addrs, hub from found_instances where id = ${req.instance} order by seen_at desc limit 1`;
	const from = heard[0];
	const known = await peers.peerById(sql, req.instance);
	const via: DiscoveryMethod = from?.via ?? (known?.status === "accepted" ? "linked" : "url");
	const hints = [...new Set([...req.hints, ...(from?.addrs ?? [])])];
	try {
		return await askCards(ctx, req.instance, hints, via, from?.hub ?? null);
	} catch (err) {
		if (err instanceof PeerRefusal || err instanceof LinkFailure) {
			throw explain(err, req.instance.slice(0, 12), "the question what it shows");
		}
		throw err;
	}
}

// ─── Hubs ───────────────────────────────────────────────────────────────────────────────────

interface HubRow {
	peer_id: string;
	peer_name: string;
	publish: boolean;
	query: boolean;
	published_at: Date | null;
}

export async function listHubs(sql: SQL): Promise<HubInfo[]> {
	const rows: HubRow[] = await sql`
		select h.peer as peer_id, p.name as peer_name, h.publish, h.query, h.published_at
		from hubs h join peers p on p.id = h.peer
		order by p.name`;
	return rows.map(row => ({
		peer: { id: row.peer_id, name: row.peer_name },
		publish: row.publish,
		query: row.query,
		published_at: row.published_at?.toISOString() ?? null,
	}));
}

export async function setHub(ctx: Peering, caller: Caller, req: Req<"hub.set">): Promise<HubInfo[]> {
	const { sql } = ctx;
	peers.requirePerson(caller, "make another instance a hub of this one");
	const peer = await peers.findPeer(sql, req.peer);
	if (peer.status !== "accepted") {
		throw new KnowError(`${peer.name} is not a linked instance of this one; a hub is one of its peers, so link with it first (peer.connect, or accept its request)`);
	}
	if (!req.publish && !req.query) {
		await sql`delete from hubs where peer = ${peer.id}`;
		return listHubs(sql);
	}
	await sql`
		insert into hubs (peer, publish, query, created_by) values (${peer.id}, ${req.publish}, ${req.query}, ${caller.principal.id}::uuid)
		on conflict (peer) do update set publish = excluded.publish, query = excluded.query`;
	if (req.publish) await publishTo(ctx, peer);
	return listHubs(sql);
}

/** Sends this instance's cards to one hub. */
async function publishTo(ctx: Peering, peer: PeerRow): Promise<void> {
	const { sql, link } = ctx;
	const cards = await ownCards(ctx, "hub");
	try {
		await link.send(
			peer.id,
			"link",
			{
				op: "hub.publish",
				instance: { ...cards.instance },
				people: cards.people.map((card: PersonCard) => ({ ...card })),
				agents: cards.agents.map((card: AgentCard) => ({ ...card })),
				ttl_s: LISTING_S,
			},
			peer,
			10_000,
		);
	} catch (err) {
		console.warn(`could not publish to the hub ${peer.name}:`, err instanceof Error ? err.message : err);
		return;
	}
	await sql`update hubs set published_at = now() where peer = ${peer.id}`;
}

/** Publishes to every hub that takes this instance's cards. */
export async function publishToHubs(ctx: Peering): Promise<void> {
	const rows: { peer: string }[] = await ctx.sql`select peer from hubs where publish`;
	for (const row of rows) {
		const peer = await peers.peerById(ctx.sql, row.peer);
		if (peer?.status === "accepted") await publishTo(ctx, peer);
	}
}

/** Asks every hub what it lists and keeps the answers. */
async function askHubs(ctx: Peering): Promise<void> {
	const { sql, link } = ctx;
	const rows: { peer: string }[] = await sql`select peer from hubs where query`;
	for (const row of rows) {
		const peer = await peers.peerById(sql, row.peer);
		if (peer?.status !== "accepted") continue;
		let answer: Partial<PeerResults["hub.query"]> | null;
		try {
			answer = (await link.send(peer.id, "link", { op: "hub.query", limit: 200 }, peer, 10_000)) as Partial<PeerResults["hub.query"]> | null;
		} catch (err) {
			console.warn(`could not ask the hub ${peer.name} what it lists:`, err instanceof Error ? err.message : err);
			continue;
		}
		const listed = Array.isArray(answer?.found) ? answer.found : [];
		await sql`delete from found_instances where via = 'hub' and hub = ${peer.id}`;
		for (const one of listed) {
			const card = one?.instance;
			if (!card || typeof card.id !== "string" || card.id.length !== 64) continue;
			const own = await peers.getInstance(sql);
			if (card.id === own.id) continue;
			await sql`
				insert into found_instances (id, via, hub, addrs, instance_card, people, agents, seen_at)
				values (${card.id}, 'hub', ${peer.id}, ${sql.array((card.hints ?? []).slice(0, 16), "TEXT")}::text[],
					${JSON.stringify(card)}::jsonb, ${JSON.stringify(one.people ?? [])}::jsonb, ${JSON.stringify(one.agents ?? [])}::jsonb, now())
				on conflict (id, via) do update
					set hub = excluded.hub, addrs = excluded.addrs, instance_card = excluded.instance_card,
						people = excluded.people, agents = excluded.agents, seen_at = now()`;
		}
	}
}

/** Asks a hub to introduce this instance to one it lists. */
export async function introduce(ctx: Peering, caller: Caller, req: Req<"hub.introduce">): Promise<Results["hub.introduce"]> {
	const { sql, link } = ctx;
	const hub = await peers.findPeer(sql, req.hub);
	const rows: { query: boolean }[] = await sql`select query from hubs where peer = ${hub.id}`;
	if (rows.length === 0) throw new KnowError(`${hub.name} is not a hub of this instance; make it one first (hub.set) or ask an instance that is`);
	const own = await peers.requireInstance(sql);
	if (req.instance === own.id) throw new KnowError("that is this very instance");
	const listed: FoundRow[] = await sql`${sql.unsafe(FOUND)} where f.id = ${req.instance} and f.via = 'hub' and f.hub = ${hub.id}`;
	const [one] = listed;
	if (!one) throw new KnowError(`${hub.name} does not list ${req.instance.slice(0, 12)}…; discovery.found shows what it lists`);
	const held = await peers.peerById(sql, req.instance);
	// An introduction opens a fresh request, with digits of its own where the card asks for them.
	// Against an instance this side holds as linked and owes nothing to, that request would put the
	// link back to a request as soon as the other side answers it, so it is refused rather than
	// sent. Digits still owed mean the pairing is unfinished, and an introduction may carry it on.
	// The other side may have removed this instance since; that is told apart by reaching it
	// (`peer.connect`), not by an introduction, and what is held here goes with `peer.remove`.
	if (held?.status === "accepted" && !held.wants_code) {
		throw new KnowError(
			`${held.name} is already linked with this instance; an introduction would put that link back to a request. Reach it with peer.connect, or, if the link is gone on its side, remove the peer here first (peer.remove) and then ask for an introduction`,
		);
	}
	try {
		await link.send(
			hub.id,
			"link",
			{
				op: "hub.introduce",
				to: req.instance,
				note: req.note,
				as: caller.principal.id,
				principals: await peers.describePrincipals(sql, own.id, [caller.principal.id], true),
			},
			hub,
			10_000,
		);
	} catch (err) {
		throw explain(err, hub.name, "the request for an introduction");
	}
	// It may now answer: recorded as asked, so that its acceptance is let in when it comes. An
	// acceptance that landed while the introduction travelled is newer and stands (`acceptedSince`).
	const where = { hints: one.addrs, relays: [] };
	// The hub's card says whether that instance asks for digits. An introduction gets no refusal to
	// read it off, as `peer.connect` does, so it is taken from the card: without it this side would
	// hold the instance as merely requested, nobody here would be told to ask for the digits, and
	// the pairing could not be completed at all.
	// Read through the same reading as `discovery.found`: the column holds the card as the hub
	// listed it, or the text of one, and a card that says nothing of pairing says nothing here.
	const wantsCode = toFound(one).instance.pairing?.confirm === true;
	await sql.begin(tx =>
		// `wantsCode` is only ever set: an answer of `code_pending` that landed first has already
		// recorded digits as owed, and a card that says nothing of pairing must not take that back.
		// `codeClosed` is cleared either way: the request this opens is a fresh one, and a card
		// saying nothing of digits is no word that a request closed before is still closed.
		peers.recordPeer(tx, { id: req.instance, status: "requested", where, unlinked: true, acceptedSince: held?.accepted_at ?? null, wantsCode: wantsCode || undefined, codeClosed: false }),
	);
	await peers.recordAsk(sql, { peer: req.instance, principal: caller.principal.id, target: null });

	// The endpoint has to let that instance in before it answers: it dials this one to say yes.
	ctx.link.peers(await peers.gateList(sql));
	return { asked: true, confirm: wantsCode };
}

/** Answers `hub.publish`: this instance serves as a hub for the sender. */
export async function answerPublish(ctx: Peering, me: peers.Instance, peer: PeerRow, req: PeerReq<"hub.publish">): Promise<PeerResults["hub.publish"]> {
	const { sql } = ctx;
	const here = await instanceSettings(sql);
	if (!here.serves_hub) {
		throw new PeerError("refused", `${me.name} is not a hub: it lists no instances for others to find. Its owner can make it one (discovery.configure \`serves_hub\`)`);
	}
	const card = req.instance as Partial<InstanceCard>;
	if (card.id !== peer.id) throw new PeerError("bad_request", "the card published has to be your own instance's: its `id` is the instance that publishes it");
	const until = new Date(Date.now() + req.ttl_s * 1000);
	await sql`
		insert into hub_listings (instance, instance_card, people, agents, expires_at)
		values (${peer.id}, ${JSON.stringify(req.instance)}::jsonb, ${JSON.stringify(req.people)}::jsonb, ${JSON.stringify(req.agents)}::jsonb, ${until})
		on conflict (instance) do update
			set instance_card = excluded.instance_card, people = excluded.people, agents = excluded.agents,
				published_at = now(), expires_at = excluded.expires_at`;
	await peers.logUse(sql, { peer: peer.id, principal: null, op: req.op, detail: `${req.people.length} people, ${req.agents.length} agents`, allowed: true });
	return { listed_until: until.toISOString() };
}

interface ListingRow {
	instance: string;
	instance_card: InstanceCard;
	people: PersonCard[];
	agents: AgentCard[];
	published_at: Date;
}

/** Answers `hub.query`: what this hub lists, except what the asker published itself. */
export async function answerQuery(ctx: Peering, me: peers.Instance, peer: PeerRow, req: PeerReq<"hub.query">): Promise<PeerResults["hub.query"]> {
	const { sql } = ctx;
	const here = await instanceSettings(sql);
	if (!here.serves_hub) throw new PeerError("refused", `${me.name} is not a hub: it lists no instances`);
	const rows: ListingRow[] = await sql`
		select instance, instance_card, people, agents, published_at from hub_listings
		where expires_at > now() and instance <> ${peer.id}
		order by published_at desc limit ${req.limit}`;
	const text = req.text?.toLowerCase() ?? null;
	const listed = rows
		.map(row => ({
			instance: readJson<InstanceCard>(row.instance_card, { kind: "instance", id: row.instance, name: row.instance.slice(0, 12), description: null, owner: null, pairing: { requests: "ask", confirm: false }, hints: [], relays: [] }),
			people: readJson<PersonCard[]>(row.people, []),
			agents: readJson<AgentCard[]>(row.agents, []),
			seen_at: row.published_at.toISOString(),
		}))
		.filter(one => text === null || matches({ ...one, via: "hub", hub: null, linked: false }, text));
	await peers.logUse(sql, { peer: peer.id, principal: null, op: req.op, detail: `${listed.length} listed`, allowed: true });
	return { found: listed };
}

/** Answers `hub.introduce`: carries an introduction from one instance this hub lists to another. */
export async function answerIntroduce(ctx: Peering, me: peers.Instance, peer: PeerRow, req: PeerReq<"hub.introduce">): Promise<PeerResults["hub.introduce"]> {
	const { sql, link } = ctx;
	const here = await instanceSettings(sql);
	if (!here.serves_hub) throw new PeerError("refused", `${me.name} is not a hub: it introduces no instances to each other`);
	const theirs: ListingRow[] = await sql`select instance, instance_card, people, agents, published_at from hub_listings where instance = ${peer.id}`;
	const mine = theirs[0];
	if (!mine) throw new PeerError("refused", `${me.name} lists nothing for your instance: publish your cards to it (hub.publish) before asking it to introduce you`);
	const target = await peers.peerById(sql, req.to);
	const listed: unknown[] = await sql`select 1 from hub_listings where instance = ${req.to} and expires_at > now()`;
	if (target?.status !== "accepted" || listed.length === 0) {
		throw new PeerError("unknown_principal", `${me.name} does not list ${req.to.slice(0, 12)}…, so it cannot introduce you to it; ask it what it lists (hub.query)`);
	}
	let delivered = true;
	try {
		await link.send(target.id, "link", { op: "hub.introduction", from: { ...readJson<InstanceCard>(mine.instance_card, { kind: "instance", id: peer.id, name: peer.name, description: null, owner: null, pairing: { requests: "ask", confirm: false }, hints: peer.hints, relays: peer.relays }) }, note: req.note }, target, 10_000);
	} catch {
		// The hub carries the introduction; it does not hold it. Whoever asked can ask again.
		delivered = false;
	}
	await peers.logUse(sql, { peer: peer.id, principal: req.as, op: req.op, detail: `to ${target.name}${delivered ? "" : " (not delivered)"}`, allowed: true });
	return { delivered };
}

/** Answers `hub.introduction`: a hub says an instance it lists wants to be linked with this one. */
export async function answerIntroduction(
	ctx: Peering,
	me: peers.Instance,
	peer: PeerRow,
	req: PeerReq<"hub.introduction">,
): Promise<{ result: PeerResults["hub.introduction"]; request: string | null }> {
	const { sql } = ctx;
	const ours: { publish: boolean }[] = await sql`select publish from hubs where peer = ${peer.id}`;
	if (!ours[0]?.publish) {
		throw new PeerError(
			"refused",
			`${me.name} does not use your instance as a hub, so it takes no introductions from it; its owner can make it one (hub.set) if that is wanted`,
		);
	}
	const card = req.from as Partial<InstanceCard>;
	if (typeof card.id !== "string" || !peers.isPublicKey(card.id) || card.id === me.id) {
		throw new PeerError("bad_request", "`from` has to be the card of the instance being introduced, with its instance id");
	}
	const where = { hints: Array.isArray(card.hints) ? card.hints.slice(0, 16) : [], relays: Array.isArray(card.relays) ? card.relays.slice(0, 16) : [] };
	const note = `introduced by ${peer.name}${req.note === undefined ? "" : `: ${req.note}`}`;
	// One transaction, and `recordPeer` takes the row lock first: what is decided here depends on
	// the row as it stands, and a link made or a code entered meanwhile must not be worked over.
	const { introduced, request } = await sql.begin(async tx => {
		const known = await peers.lockPeer(tx, card.id as string);
		const linked = known?.status === "accepted";
		const rule = await pairing(tx);
		// A hub's introduction is its word that someone wants to be linked, nothing more. An
		// instance already linked is left as it is: minting digits for it would leave an open
		// request that a later `peer.connect` turns back into one that is not linked.
		// Otherwise the introduction is a request like any other and waits for the same digits,
		// and `unlinked` keeps a standing request of this instance's own from being read as an
		// acceptance while they are owed.
		const owed = !linked && (rule.confirm || (await peers.codeOwed(tx, card.id as string)));
		const row = await peers.recordPeer(tx, {
			id: card.id as string,
			givenName: typeof card.name === "string" ? card.name : undefined,
			status: linked ? "accepted" : "pending",
			unlinked: owed || undefined,
			where,
		});
		if (linked) return { introduced: row, request: null };
		const asked = await peers.recordContactRequest(tx, { peer: row.id, from: null, to: null, note, confirmation: rule.confirm ? peers.newDigits() : null });
		return { introduced: row, request: asked };
	});
	await peers.logUse(sql, { peer: peer.id, principal: null, op: req.op, detail: `${introduced.name} asks to be linked`, allowed: true });
	return { result: {}, request };
}

// ─── Pairing ────────────────────────────────────────────────────────────────────────────────

export async function pairing(sql: SQL): Promise<PairingSettings> {
	const here = await instanceSettings(sql);
	const stored = here.pairing_auto_grant;
	let auto: Policy | null = null;
	if (stored !== null) {
		const agents = stored.reach_all ? [] : await peers.principalsById(sql, stored.reach ?? []);
		const ends = stored.expires_in == null ? null : new Date(Date.now() + stored.expires_in * 1000);
		auto = peers.toPolicy({ ...stored, agents }, ends);
	}
	return { requests: here.pairing_requests, confirm: here.pairing_confirm, auto_grant: auto };
}

export async function configurePairing(ctx: Peering, caller: Caller, req: Req<"pairing.configure">): Promise<PairingSettings> {
	const { sql } = ctx;
	peers.requirePerson(caller, "change how this instance takes requests to be linked");
	if (req.requests === undefined && req.confirm === undefined && req.auto_grant === undefined) {
		throw new KnowError("nothing to change: give `requests` (invite, ask or auto), `confirm`, or `auto_grant` (pairing.settings shows how it stands)");
	}
	let grant: string | null | undefined;
	if (req.auto_grant !== undefined) {
		if (req.auto_grant === null) grant = null;
		else {
			const input = req.auto_grant;
			const columns = await peers.policyColumns(sql, {
				contact: input.contact ?? false,
				agents: input.agents ?? [],
				read: input.read ?? [],
				write: input.write ?? [],
				write_mode: input.write_mode ?? "proposed",
				tasks: input.tasks ?? false,
				claim: input.claim ?? [],
			});
			grant = JSON.stringify({ ...columns, expires_in: input.expires_in ?? null });
		}
	}
	// `auto` with no grant is a peer that is recorded and granted nothing: the most sensible form
	// of it, and the one a person should be able to choose, so nothing is required here.
	await sql`
		update instance
		set pairing_requests = coalesce(${req.requests ?? null}::text, pairing_requests),
			pairing_confirm = coalesce(${req.confirm ?? null}::boolean, pairing_confirm),
			pairing_auto_grant = case when ${grant === undefined}::boolean then pairing_auto_grant else ${grant ?? null}::jsonb end,
			updated_at = now()`;
	// What an instance shows of how it takes requests is part of its card and of what it announces.
	await applyLocal(ctx);
	// And part of what the hubs list: an instance that starts asking for digits has to say so
	// there, since an introduction is made from the hub's card and would otherwise promise none.
	const where = await settings(sql);
	if (where.hubs.some(hub => hub.publish)) void publishToHubs(ctx);
	return pairing(sql);
}

/** How a request to be linked without an invite is taken, and what it is granted when it is taken at once. */
export async function pairingRule(sql: SQL): Promise<{ requests: PairingSettings["requests"]; confirm: boolean; grant: (peers.PolicyColumns & { expires_in: number | null }) | null }> {
	const here = await instanceSettings(sql);
	return { requests: here.pairing_requests, confirm: here.pairing_confirm, grant: here.pairing_auto_grant };
}
