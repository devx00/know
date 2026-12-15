/**
 * The overview the People page shows, built from what knowd already answers: `instance.get`,
 * `peer.list`, `principal.list`, `person.list`, `contact.list`, `block.list` and
 * `discovery.found`. No op of its own: the page puts the answers together.
 *
 * One person is one row even when they hold their key on several instances; a person without a
 * key stands as the principal they are here, and an instance nobody here is known to own stands
 * for itself. Both ways in — by person and by instance — read the same rows.
 */
import { isKnowdAgent } from "@know/protocol";
import type { Block, ContactRequest, DiscoveryCard, InstanceInfo, PeerInfo, PersonInfo, PersonInstance, Principal, PrincipalInfo } from "@know/protocol";

/** One principal of an instance: a person of it, or an agent that works for one. */
export interface AgentRow {
	principal: PrincipalInfo;
	/** A session of it says it runs as a service, so a person does not read what is sent to it. */
	service: boolean;
	/** What it is doing now, or what its last titled session was working on. */
	doing: string | null;
	online: boolean;
	/** False for a principal of another instance: its sessions are that instance's and are not reported here. */
	presenceKnown: boolean;
	/** Whether instances that find this one may see it; null for a principal of another instance, whose home decides. */
	listed: boolean | null;
	block: Block | null;
}

/** This instance, or one it is linked with or has been asked by. */
export interface InstanceRow {
	id: string;
	/** What this instance calls it. */
	name: string;
	/** What it calls itself: the same as `name` unless the two were set apart. */
	given: string;
	here: boolean;
	/** The peer record; null for this instance, which is nobody's peer. */
	peer: PeerInfo | null;
	/** This instance's own record; null for a peer. */
	info: InstanceInfo | null;
	/** The person it proved to belong to by a certificate; null when it showed none. */
	person: { id: string; name: string } | null;
	agents: AgentRow[];
	/** The people of this instance: their own principals, which are no agents of theirs. */
	people: PrincipalInfo[];
	block: Block | null;
	/** Requests of this instance that wait for an answer here, newest first. */
	requests: ContactRequest[];
	/** What waits for a person here, in words. */
	waiting: string[];
	/** Null when the link endpoint does not know. */
	connected: boolean | null;
	lastSeen: string | null;
	/** It and this instance are outside each other's range, or it lacks capabilities this one has. */
	outdated: boolean;
	/** One of the owner's own instances: this one, or a peer of tier `mine`. */
	mine: boolean;
}

/** Everyone this instance knows: a person with a key, a person without one, or an instance whose owner is not known. */
export interface PersonRow {
	id: string;
	kind: "key" | "principal" | "unknown";
	name: string;
	/** The person using the page. */
	you: boolean;
	/** This instance holds their secret key, so it can certify and revoke their instances. */
	holdsKey: boolean;
	/** Their principal on this instance, when they have one. */
	local: Principal | null;
	/** The person record, for a person with a key. */
	person: PersonInfo | null;
	instances: InstanceRow[];
	/** Instances of theirs this one is not linked with, so nothing of them is shown but the certificate. */
	elsewhere: PersonInstance[];
	block: Block | null;
	/** The ids of their own principals, which is what makes an agent theirs. */
	principals: ReadonlySet<string>;
}

export interface Overview {
	people: PersonRow[];
	/** This instance first, then the peers. */
	instances: InstanceRow[];
	/** Requests that wait for an answer, newest first. */
	waiting: ContactRequest[];
	/** Blocks in force. */
	blocks: Block[];
}

/** What the page was given to build the overview from. */
export interface Sources {
	instance: InstanceInfo | undefined;
	peers: readonly PeerInfo[];
	principals: readonly PrincipalInfo[];
	people: readonly PersonInfo[];
	contacts: readonly ContactRequest[];
	blocks: readonly Block[];
	/** What this instance shows of its own principals, by principal id. */
	discovery: readonly DiscoveryCard[];
	/** The person using the page, to mark their own row. */
	me: PersonInfo | null;
	/** Certificates linked instances offered this one, by instance id: each waits for a person. */
	offers: ReadonlySet<string>;
}

/** The id this instance is listed under while its link endpoint has not given it one. */
export const HERE = "here";

function doingOf(principal: PrincipalInfo): string | null {
	const working = principal.sessions.find(session => session.state.status === "working") ?? principal.sessions[0];
	if (working) return working.state.detail ?? working.title ?? working.state.status;
	return principal.last_title;
}

function agentRow(principal: PrincipalInfo, blocks: readonly Block[], listed: boolean | null): AgentRow {
	return {
		principal,
		service: principal.sessions.some(session => session.client?.role === "service"),
		doing: doingOf(principal),
		online: principal.online,
		presenceKnown: principal.presence !== "unknown",
		listed,
		block: blocks.find(block => block.principal?.id === principal.id) ?? null,
	};
}

/** Agents before people would hide an owner behind their own agents: people first, then by handle. */
function byHandle(a: AgentRow, b: AgentRow): number {
	if (a.principal.kind !== b.principal.kind) return a.principal.kind === "user" ? -1 : 1;
	return a.principal.handle.localeCompare(b.principal.handle);
}

/**
 * What a peer that is not linked yet waits on. The row shows this as its status and counts it
 * among what waits for a person, so both are drawn from here and the row can leave one out.
 */
export const ASKS_TO_LINK = "asks to be linked";
export const WANTS_DIGITS = "wants the digits its owner gave you";

/**
 * How a link came about, in the words the page shows. `know peers` and the TUI word the same
 * values apart from their own emphasis, which is what the overview checks hold them to.
 */
export const CAME_ABOUT: Record<NonNullable<PeerInfo["accepted_by"]>, string> = {
	person: "a person accepted it",
	person_digits: "a person accepted it, confirmed with digits",
	invite: "it redeemed an invite",
	code: "it redeemed a pairing code",
	auto: "this instance accepts requests automatically",
	auto_accept: "accepted automatically for an agent that takes contact unasked",
};

/** What waits for a person on a peer, in the words the page shows. */
function waitingOf(peer: PeerInfo, requests: readonly ContactRequest[], offered: boolean): string[] {
	const waiting: string[] = [];
	if (peer.status === "pending") waiting.push(ASKS_TO_LINK);
	if (peer.wants_code) waiting.push(WANTS_DIGITS);
	// A request that names no principal here IS the instance asking to be linked, which the status
	// above already says: counting it again made one request read as two things waiting.
	const pending = requests.filter(request => request.status === "pending" && request.to !== null).length;
	if (pending > 0) waiting.push(pending === 1 ? "one request to contact an agent here" : `${pending} requests to contact an agent here`);
	const digits = requests.filter(request => request.status === "accepted" && request.confirmation !== null && !request.confirmed).length;
	if (digits > 0) waiting.push(digits === 1 ? "digits to give the asker" : `${digits} sets of digits to give the askers`);
	if (offered) waiting.push("offered a certificate to adopt");
	if (peer.undelivered > 0) waiting.push(peer.undelivered === 1 ? "a message waits to be delivered" : `${peer.undelivered} messages wait to be delivered`);
	const stuck = (peer.undeliverable ?? []).filter(item => !item.refused).length;
	if (stuck > 0) waiting.push(stuck === 1 ? "a message keeps failing to get through" : `${stuck} messages keep failing to get through`);
	return waiting;
}

export function buildOverview(sources: Sources): Overview {
	const { instance, peers, principals, people, contacts, blocks, discovery, me, offers } = sources;
	const live = blocks.filter(block => block.active);
	const listedBy = new Map(discovery.map(card => [card.principal.id, card.listed]));
	const here = instance?.id ?? HERE;
	// Agents only: a person's own principal lives on an instance too, and counting it here would
	// show every person as having one agent more than they have. knowd's own principal is the
	// instance's voice rather than anyone's agent, so it is left out as well.
	const agentsOfInstance = (home: string | null): AgentRow[] =>
		principals
			.filter(principal => principal.home === home && principal.kind === "agent" && !isKnowdAgent(principal))
			.map(principal => agentRow(principal, live, home === null ? (listedBy.get(principal.id) ?? null) : null))
			.sort(byHandle);

	const peopleOfInstance = (home: string | null): PrincipalInfo[] => principals.filter(principal => principal.home === home && principal.kind === "user");

	const hereRow: InstanceRow = {
		id: here,
		name: instance?.name ?? "This instance",
		given: instance?.name ?? "This instance",
		here: true,
		peer: null,
		info: instance ?? null,
		person: me === null ? null : { id: me.id, name: me.name },
		agents: agentsOfInstance(null),
		people: peopleOfInstance(null),
		block: null,
		requests: [],
		waiting: [],
		connected: instance?.linked ?? null,
		lastSeen: null,
		outdated: false,
		mine: true,
	};

	const peerRows = peers.map(peer => {
		const requests = contacts.filter(request => request.peer.id === peer.id);
		return {
			id: peer.id,
			name: peer.name,
			given: peer.given_name,
			here: false,
			peer,
			info: null,
			person: peer.person,
			agents: agentsOfInstance(peer.id),
			people: peopleOfInstance(peer.id),
			block: live.find(block => block.instance?.id === peer.id) ?? null,
			requests,
			waiting: waitingOf(peer, requests, offers.has(peer.id)),
			connected: peer.connected,
			lastSeen: peer.last_seen,
			// An instance that has not said what it speaks is not out of date: nothing is known of it
			// either way, and until it is linked it says nothing.
			outdated: peer.outdated !== null || (peer.speaks !== null && peer.missing.length > 0),
			mine: peer.tier === "mine",
		} satisfies InstanceRow;
	});
	// This instance is the one everything else is seen from, so it is listed first; the rest go by
	// the name they are called here.
	const instances = [hereRow, ...peerRows.sort((a, b) => a.name.localeCompare(b.name))];
	const byId = new Map(instances.map(row => [row.id, row]));

	const rows: PersonRow[] = [];
	const claimed = new Set<string>();
	/** The person row a user principal belongs to, by principal id: what makes an agent theirs. */
	const rowOfPrincipal = new Map<string, PersonRow>();

	for (const person of people) {
		const principalIds = new Set<string>();
		if (person.local !== null) principalIds.add(person.local.id);
		const mine: InstanceRow[] = [];
		const elsewhere: PersonInstance[] = [];
		for (const own of person.instances) {
			if (own.revoked !== null) continue;
			if (own.principal !== null) principalIds.add(own.principal.id);
			const row = byId.get(own.here ? here : own.instance);
			if (row === undefined) elsewhere.push(own);
			else if (!mine.includes(row)) mine.push(row);
		}
		// A peer that proved to be theirs but whose certificate this instance does not hold itself.
		for (const row of instances) if (row.person?.id === person.id && !mine.includes(row)) mine.push(row);
		const row: PersonRow = {
			id: `key:${person.id}`,
			kind: "key",
			name: person.name,
			you: me !== null && me.id === person.id,
			holdsKey: person.holds_key,
			local: person.local,
			person,
			instances: mine.sort(order),
			elsewhere,
			block: live.find(block => block.person?.id === person.id || (person.local !== null && block.principal?.id === person.local.id)) ?? null,
			principals: principalIds,
		};
		rows.push(row);
		for (const id of principalIds) rowOfPrincipal.set(id, row);
		for (const one of mine) claimed.add(one.id);
	}

	// A person without a key is the principal they are: one row per instance they are a person of,
	// which is what they are — nothing ties two keyless principals on two instances together.
	for (const row of instances) {
		// Their own principals, not the instance's agents: a person is no agent of anyone, and
		// looking for them among the agents is what hid every keyless person from the page.
		for (const principal of row.people) {
			if (rowOfPrincipal.has(principal.id)) continue;
			// Its instance says which person with a key it is, when it knows.
			const keyed = principal.person == null ? undefined : rows.find(other => other.person?.id === principal.person);
			if (keyed) {
				rowOfPrincipal.set(principal.id, keyed);
				if (!keyed.instances.includes(row)) keyed.instances.push(row);
				claimed.add(row.id);
				continue;
			}
			const made: PersonRow = {
				id: `principal:${principal.id}`,
				kind: "principal",
				name: principal.name,
				you: false,
				holdsKey: false,
				local: principal,
				person: null,
				instances: [row],
				elsewhere: [],
				block: live.find(block => block.principal?.id === principal.id) ?? null,
				principals: new Set([principal.id]),
			};
			rows.push(made);
			rowOfPrincipal.set(principal.id, made);
			claimed.add(row.id);
		}
	}

	// An instance no person here is known for: it stands for itself until it proves whose it is or
	// one of its people is seen.
	for (const row of instances) {
		if (claimed.has(row.id)) continue;
		rows.push({
			id: `instance:${row.id}`,
			kind: "unknown",
			name: row.name,
			you: false,
			holdsKey: false,
			local: null,
			person: null,
			instances: [row],
			elsewhere: [],
			block: row.block,
			principals: new Set(),
		});
	}

	return {
		people: rows.sort(byPerson),
		instances,
		waiting: contacts.filter(request => request.status === "pending" || (request.confirmation !== null && !request.confirmed && request.status === "accepted")),
		blocks: live,
	};
}

/** This instance first, then one's own, then by the name they are called here. */
function order(a: InstanceRow, b: InstanceRow): number {
	if (a.here !== b.here) return a.here ? -1 : 1;
	if (a.mine !== b.mine) return a.mine ? -1 : 1;
	return a.name.localeCompare(b.name);
}

function byPerson(a: PersonRow, b: PersonRow): number {
	if (a.you !== b.you) return a.you ? -1 : 1;
	if (a.kind !== b.kind) return a.kind === "unknown" ? 1 : b.kind === "unknown" ? -1 : a.kind === "key" ? -1 : 1;
	return a.name.localeCompare(b.name);
}

/** The principals of `person` on `instance`: themselves, and the agents that work for them. */
export function agentsOf(instance: InstanceRow, person: PersonRow): AgentRow[] {
	if (person.kind === "unknown") return instance.agents;
	return instance.agents.filter(agent => person.principals.has(agent.principal.id) || (agent.principal.owner !== null && person.principals.has(agent.principal.owner)));
}

/** The agents of `instance` that no person row claims: shown by instance, where they are not lost. */
export function unclaimed(instance: InstanceRow, people: readonly PersonRow[]): number {
	const claimed = new Set<string>();
	for (const person of people) for (const agent of agentsOf(instance, person)) claimed.add(agent.principal.id);
	return instance.agents.filter(agent => !claimed.has(agent.principal.id)).length;
}

/** The checkboxes and the search field, as the page holds them. An unticked box narrows nothing. */
export interface Filters {
	text: string;
	reachable: boolean;
	mine: boolean;
	others: boolean;
	blocked: boolean;
	waiting: boolean;
	outdated: boolean;
}

export const NO_FILTERS: Filters = { text: "", reachable: false, mine: false, others: false, blocked: false, waiting: false, outdated: false };

function hit(text: string, ...fields: (string | null | undefined)[]): boolean {
	return fields.some(field => field != null && field.toLowerCase().includes(text));
}

/** Whether an instance passes everything but the search field. */
function passes(instance: InstanceRow, filters: Filters): boolean {
	if (filters.reachable && instance.connected !== true && !instance.agents.some(agent => agent.online)) return false;
	if (filters.mine && !filters.others && !instance.mine) return false;
	if (filters.others && !filters.mine && instance.mine) return false;
	if (filters.blocked && instance.block === null && !instance.agents.some(agent => agent.block !== null)) return false;
	if (filters.waiting && instance.waiting.length === 0) return false;
	if (filters.outdated && !instance.outdated) return false;
	return true;
}

function instanceHit(instance: InstanceRow, text: string): boolean {
	return (
		hit(text, instance.name, instance.given, instance.id, instance.person?.name) ||
		instance.agents.some(agent => hit(text, agent.principal.handle, agent.principal.name, agent.doing))
	);
}

/** The instances of the overview the filters leave, this instance first. */
export function filterInstances(instances: readonly InstanceRow[], filters: Filters): InstanceRow[] {
	const text = filters.text.trim().toLowerCase();
	return instances.filter(instance => passes(instance, filters) && (text === "" || instanceHit(instance, text)));
}

/** The people the filters leave, each with the instances of theirs that the filters leave. */
export function filterPeople(people: readonly PersonRow[], filters: Filters): PersonRow[] {
	const text = filters.text.trim().toLowerCase();
	const kept: PersonRow[] = [];
	for (const person of people) {
		const named = text === "" || hit(text, person.name, person.local?.handle, person.person?.key);
		const instances = person.instances.filter(instance => passes(instance, filters) && (named || instanceHit(instance, text)));
		if (instances.length === 0) continue;
		kept.push({ ...person, instances });
	}
	return kept;
}
