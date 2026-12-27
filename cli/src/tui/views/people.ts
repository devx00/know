/**
 * People: everyone and every instance this one knows, reachable or not, in one page. The same
 * rows two ways round — by person (person → their instances → their agents) and by instance
 * (this instance first → its people and agents) — with the requests that wait, the instances
 * found but not linked, and the blocks in force. Nothing here is a new op: it is `peer.list`,
 * `principal.list`, `person.list`, `contact.list`, `block.list`, `discovery.found` and
 * `instance.get` read together.
 */
import { type Node, ui } from "@stencil-hq/tern";
import { type Block, isKnowdAgent, type ContactRequest, type Found, type Grant, type Granted, type InstanceInfo, type PeerInfo, type PeerLogEntry, type PersonInfo, type PersonInstance, type PrincipalInfo, readsMessages, sessionRoleText } from "@know/protocol";
import { count, elapsed, stateText, when } from "../../format.ts";
import { chip, INDENT, Sheet } from "../../tern/people.ts";
import type { Native } from "../../tern/ui.ts";
import { type App, type Place, View, WAITING_POLL_MS } from "../app.ts";
import type { Pane } from "../ui.ts";
import { narrowed } from "../show.ts";
import type { Line } from "../term/text.ts";
import { oneLine } from "../term/text.ts";
import { type Action, type DocBuilder, seg, st } from "../ui.ts";
import { CAME_ABOUT, LASTS, policyFields, policyFrom, policyProblem, policyWords } from "./instances.ts";
import { type ItemsPane, listPanes } from "./section.ts";

const SLUG = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const INSTANCE_ID = /^[0-9a-f]{64}$/;
const LOG_PAGE = 50;
/** How long a block made from here lasts, as the form offers it. */
const FOR: readonly { value: string; label: string }[] = [
	{ value: "3600", label: "an hour" },
	{ value: "86400", label: "a day" },
	{ value: "604800", label: "a week" },
	{ value: "2592000", label: "30 days" },
	{ value: "", label: "until it is lifted" },
];

/** How the page is grouped: by the person, or by the instance they hold their key on. */
type Grouping = "person" | "instance";
/** What a tab of the native screen lists: the people and instances as grouped, what was found, or the blocks. */
type Section = "people" | "found" | "blocks";

/** A person as one row, whether they have a person key or are only a principal here. */
/**
 * The agents of one instance that work for `theirs`, the principal the person is there: a person
 * with a key is named by their certificate, one without is their own principal, and knowd's own
 * principal is the instance speaking rather than anyone's agent. Exported so that the check can
 * compare this grouping with the page's and the CLI's.
 */

/**
 * Every person this instance knows as one row each, those with a key first. Pure, and exported, so
 * that a check can compare this grouping with the page's and the CLI's: whom a row says its agents
 * work for is where the three can quietly disagree.
 */
export function personRows(persons: readonly PersonInfo[], principals: readonly PrincipalInfo[], peers: readonly PeerInfo[]): PersonRow[] {
	const rows: PersonRow[] = [];
	const claimed = new Set<string>();
	for (const person of persons) {
		const local = person.local === null ? null : (principals.find(one => one.id === person.local?.id) ?? null);
		if (local !== null) claimed.add(local.id);
		for (const instance of person.instances) {
			if (instance.principal !== null) claimed.add(instance.principal.id);
		}
		rows.push({
			id: person.id,
			name: person.name,
			key: person,
			local,
			instances: person.instances
				.filter(instance => instance.revoked === null)
				.map(instance => ({ id: instance.here ? null : instance.instance, peer: peers.find(peer => peer.id === instance.instance) ?? null, certificate: instance })),
		});
	}
	// A person without a key is still one person here: their principal stands for them.
	for (const principal of principals) {
		if (principal.kind !== "user" || claimed.has(principal.id)) continue;
		rows.push({
			id: principal.id,
			// Their own name, not their handle: `dana`, whichever instance she is a person of.
			name: principal.name,
			key: null,
			local: principal.home === null ? principal : null,
			// Whose agents are theirs on that instance: their own principal, which a keyless
			// person has instead of a certificate.
			theirs: principal.id,
			instances: [{ id: principal.home, peer: principal.home === null ? null : (peers.find(peer => peer.id === principal.home) ?? null), certificate: null }],
		});
	}
	return rows.sort((a, b) => Number(b.key !== null) - Number(a.key !== null) || a.name.localeCompare(b.name));
}

/** Whose agents on `instance` are this person's: their certificate's principal, or their own. */
export function theirPrincipalOn(person: PersonRow, instance: PersonRow["instances"][number]): string | undefined {
	return instance.certificate?.principal?.id ?? person.theirs ?? (instance.id === null ? person.local?.id : undefined);
}

export function agentsWorkingFor(principals: readonly PrincipalInfo[], theirs: string | undefined): PrincipalInfo[] {
	if (theirs === undefined) return [];
	return principals.filter(principal => principal.kind === "agent" && !isKnowdAgent(principal) && principal.owner === theirs);
}

interface PersonRow {
	id: string;
	name: string;
	/** Set when they have a person key: one identity on every instance that certifies it. */
	key: PersonInfo | null;
	/** Their principal on this instance, when they are a person of it. */
	local: PrincipalInfo | null;
	/** The principal that owns their agents when they have no key; null for a person with one. */
	theirs?: string;
	/** The instances they hold their key on, this one included; one entry for a person without a key. */
	instances: { id: string | null; peer: PeerInfo | null; certificate: PersonInstance | null }[];
}

type Row =
	| { kind: "heading"; text: string }
	| { kind: "request"; contact: ContactRequest }
	| { kind: "person"; person: PersonRow }
	| { kind: "instance"; peer: PeerInfo | null; depth: number; owner: PersonRow | null }
	| { kind: "agent"; principal: PrincipalInfo; depth: number }
	| { kind: "found"; found: Found }
	| { kind: "block"; block: Block };

/** The things on this page that wait for a person: the count on its tab. */
export function pendingPeople(app: App): number {
	const contacts = app.use("inst|contacts|pending", () => app.request({ op: "contact.list", status: "pending" }), WAITING_POLL_MS).data?.length ?? 0;
	return contacts + app.peers().filter(peer => peer.status === "pending").length;
}

function keyOf(row: Row): string {
	switch (row.kind) {
		case "heading":
			return `#${row.text}`;
		case "request":
			return `c:${row.contact.id}`;
		case "person":
			return `u:${row.person.id}`;
		case "instance":
			return `i:${row.peer?.id ?? "here"}:${row.owner?.id ?? ""}`;
		case "agent":
			return `a:${row.principal.id}`;
		case "found":
			return `f:${row.found.instance.id}`;
		case "block":
			return `b:${row.block.id}`;
	}
}

/** What an instance is doing right now, in a word, and whether that is good news. */
function linkWords(peer: PeerInfo): [string, number] {
	if (peer.status === "pending") return ["asked to be linked", st.warn];
	if (peer.status === "requested") return [peer.wants_code ? "asked; it wants your digits (K)" : peer.code_closed ? "asked; it closed that request" : "asked, awaiting its owner", st.warn];
	if (peer.outdated !== null) return ["out of date: nothing passes", st.bad];
	return peer.connected === true ? ["connected", st.good] : peer.connected === false ? ["not connected", st.dim] : ["linked", st.dim];
}

/** What a principal is doing, as one line of a row. */
function doingWords(principal: PrincipalInfo): string | null {
	const session = principal.sessions[0];
	if (session === undefined) return principal.last_title;
	return sessionRoleText(session) ?? session.state.detail ?? session.title ?? stateText(session.state, false);
}

export class PeopleView extends View {
	text = "";
	grouping: Grouping = "person";
	/** Only what is reachable now: a connected instance, an online agent. */
	reachable = false;
	/** `mine`: this person's own instances; `others`: everybody else's. */
	tier: "all" | "mine" | "others" = "all";
	blocked = false;
	waiting = false;
	outdated = false;
	/** The instances asked what this one may do there, and for their agents: both only when the person says so. */
	readonly #askedGranted = new Set<string>();
	readonly #askedAgents = new Set<string>();
	/** The tab the native screen is on; the TUI lists all three under headings. */
	#section: Section = "people";
	/** Whether the blocks that ended or were lifted are listed too. */
	#allBlocks = false;
	readonly #panes: Pane[];
	readonly #items: ItemsPane<Row>;

	constructor(app: App) {
		super(app);
		const { items, panes } = listPanes<Row>({
			title: () => (this.grouping === "person" ? "People" : "Instances"),
			heading: row => row.kind === "heading",
			load: () => this.#load(),
			key: keyOf,
			header: width => this.#header(width),
			row: row => this.#row(row),
			empty: "Nobody and nothing is known yet. c connects to an instance from a know:// address or invite link.",
			detailTitle: "Who and where",
			detail: (doc, row) => this.#detail(doc, row),
			actions: row => this.#actions(row),
		});
		this.#panes = panes;
		this.#items = items;
	}

	panes(): Pane[] {
		return this.#panes;
	}

	override go(place: Place): void {
		if (place.view !== "people") return;
		this.#section = "people";
		if (place.text !== undefined) this.text = place.text;
		if (place.instance !== undefined) {
			this.grouping = "instance";
			this.#items.want = `i:${place.instance}:`;
		}
		if (place.person !== undefined) {
			this.grouping = "person";
			this.#items.want = `u:${place.person}`;
		}
	}

	override status(): Line | null {
		const parts: string[] = [`by ${this.grouping} (s)`];
		if (this.text.trim() !== "") parts.push(`“${this.text.trim()}”`);
		if (this.reachable) parts.push("reachable now");
		if (this.tier !== "all") parts.push(this.tier === "mine" ? "mine" : "others'");
		if (this.blocked) parts.push("blocked");
		if (this.waiting) parts.push("waiting for me");
		if (this.outdated) parts.push("out of date");
		return narrowed(parts);
	}

	// ── What is loaded ─────────────────────────────────────────────────────────────────────────

	#instance(): InstanceInfo | undefined {
		return this.app.use("inst|instance", () => this.app.request({ op: "instance.get" }), WAITING_POLL_MS).data;
	}

	#contacts(): ContactRequest[] {
		return this.app.use("inst|contacts|pending", () => this.app.request({ op: "contact.list", status: "pending" }), WAITING_POLL_MS).data ?? [];
	}

	#persons(): PersonInfo[] {
		return this.app.use("people|persons", () => this.app.request({ op: "person.list" }), WAITING_POLL_MS).data ?? [];
	}

	#blocks(): Block[] {
		return this.app.use("blocks|live", () => this.app.request({ op: "block.list", all: false })).data ?? [];
	}

	#found(): Found[] {
		return this.app.use("inst|found", () => this.app.request({ op: "discovery.found" }), WAITING_POLL_MS).data ?? [];
	}

	/** The block in force against something, so that a row says it and the actions can lift it. */
	#blockOn(what: { principal?: string; person?: string; instance?: string }): Block | undefined {
		return this.#blocks().find(block => {
			if (what.instance !== undefined && block.instance?.id === what.instance) return true;
			if (what.person !== undefined && block.person?.id === what.person) return true;
			return what.principal !== undefined && block.principal?.id === what.principal;
		});
	}

	/** Every person this instance knows as one row each, those with a person key first. */
	#peopleRows(): PersonRow[] {
		return personRows(this.#persons(), this.app.people(), this.app.peers());
	}

	/** The principals of one instance; `null` is this instance. */
	#principalsOf(instance: string | null): PrincipalInfo[] {
		return this.app
			.people()
			.filter(principal => principal.home === instance)
			.sort((a, b) => Number(b.online) - Number(a.online) || a.handle.localeCompare(b.handle));
	}

	#matchesText(parts: readonly (string | null | undefined)[]): boolean {
		const text = this.text.trim().toLowerCase();
		if (text === "") return true;
		return parts.some(part => part?.toLowerCase().includes(text) === true);
	}

	/** Whether an instance passes the filters; `null` is this instance, which is always one's own. */
	#keepInstance(peer: PeerInfo | null): boolean {
		if (peer === null) return !this.outdated && !this.waiting && this.tier !== "others" && !this.blocked;
		if (this.reachable && peer.connected !== true) return false;
		if (this.tier === "mine" && peer.tier !== "mine") return false;
		if (this.tier === "others" && peer.tier === "mine") return false;
		if (this.outdated && peer.outdated === null && peer.missing.length === 0) return false;
		if (this.waiting && peer.status !== "pending") return false;
		if (this.blocked && this.#blockOn({ instance: peer.id }) === undefined) return false;
		return this.#matchesText([peer.name, peer.given_name, peer.id, peer.person?.name]);
	}

	#keepPrincipal(principal: PrincipalInfo): boolean {
		if (this.reachable && !principal.online) return false;
		if (this.waiting) return false;
		if (this.blocked && this.#blockOn({ principal: principal.id }) === undefined) return false;
		return this.#matchesText([principal.handle, principal.id, this.app.handleOf(principal.owner), doingWords(principal), principal.project]);
	}

	#keepPerson(person: PersonRow): boolean {
		if (this.waiting) return false;
		if (this.blocked && this.#blockOn({ person: person.key === null ? undefined : person.id, principal: person.local?.id }) === undefined) return false;
		if (this.tier === "mine" && !person.instances.some(one => one.id === null || one.peer?.tier === "mine")) return false;
		if (this.reachable && !person.instances.some(one => one.id === null || one.peer?.connected === true)) return false;
		return this.#matchesText([person.name, person.id, person.key?.key, person.local?.handle]);
	}

	/** `only`: what one tab of the native screen lists. Left out, all of it under headings, as the TUI lists it. */
	#load(only: Section | null = null): { data: readonly Row[] | undefined; error: string | null; loading: boolean } {
		const app = this.app;
		const peersRes = app.use("inst|peers", () => app.request({ op: "peer.list" }), WAITING_POLL_MS);
		const peers = peersRes.data ?? [];
		const rows: Row[] = [];
		if (only === null || only === "people") {
			const requests = this.#contacts();
			const pending = peers.filter(peer => peer.status === "pending");
			if (requests.length > 0 || pending.length > 0) {
				rows.push({ kind: "heading", text: "Waiting for your answer" });
				for (const contact of requests) rows.push({ kind: "request", contact });
				for (const peer of pending) rows.push({ kind: "instance", peer, depth: 0, owner: null });
			}
			if (this.grouping === "person") rows.push(...this.#byPerson());
			else rows.push(...this.#byInstance(peers));
		}
		// A tab of its own lists all there is of its kind: the filters are those of the people and the instances.
		if (only === null || only === "found") {
			const found = this.#found().filter(
				one => !one.linked && (only !== null || (!this.waiting && !this.blocked && !this.outdated && this.tier !== "mine" && this.#matchesText([one.instance.name, one.instance.id, one.instance.owner?.name]))),
			);
			if (found.length > 0 && only === null) rows.push({ kind: "heading", text: "Found, not linked" });
			for (const one of found) rows.push({ kind: "found", found: one });
		}
		if (only === null || only === "blocks") {
			const listed = this.#allBlocks ? (app.use("blocks|all", () => app.request({ op: "block.list", all: true })).data ?? []) : this.#blocks();
			const blocks = listed.filter(block => only !== null || this.#matchesText([block.principal?.handle, block.person?.name, block.instance?.name]));
			if (blocks.length > 0 && only === null) rows.push({ kind: "heading", text: "Blocked" });
			for (const block of blocks) rows.push({ kind: "block", block });
		}
		return { data: peersRes.data === undefined ? undefined : rows, error: peersRes.error, loading: peersRes.loading };
	}

	/** Person → the instances they hold their key on → the agents that work for them there. */
	#byPerson(): Row[] {
		const rows: Row[] = [];
		for (const person of this.#peopleRows()) {
			if (!this.#keepPerson(person)) continue;
			const under: Row[] = [];
			for (const instance of person.instances) {
				if (!this.#keepInstance(instance.peer === null && instance.id !== null ? null : instance.peer)) continue;
				if (instance.id !== null && instance.peer === null) continue;
				under.push({ kind: "instance", peer: instance.peer, depth: 1, owner: person });
				const theirs = theirPrincipalOn(person, instance);
				for (const principal of agentsWorkingFor(this.#principalsOf(instance.id), theirs)) {
					if (!this.#keepPrincipal(principal)) continue;
					under.push({ kind: "agent", principal, depth: 2 });
				}
			}
			if (under.length === 0 && (this.reachable || this.tier !== "all")) continue;
			rows.push({ kind: "person", person }, ...under);
		}
		if (rows.length > 0) rows.unshift({ kind: "heading", text: "By person" });
		return rows;
	}

	/** Instance → its people and agents, this instance first. */
	#byInstance(peers: readonly PeerInfo[]): Row[] {
		const rows: Row[] = [];
		const listed: (PeerInfo | null)[] = [null, ...peers.filter(peer => peer.status !== "pending")];
		for (const peer of listed) {
			if (!this.#keepInstance(peer)) continue;
			const under: Row[] = [];
			for (const principal of this.#principalsOf(peer?.id ?? null)) {
				if (!this.#keepPrincipal(principal)) continue;
				under.push({ kind: "agent", principal, depth: 1 });
			}
			rows.push({ kind: "instance", peer, depth: 0, owner: null }, ...under);
		}
		if (rows.length > 0) rows.unshift({ kind: "heading", text: "By instance" });
		return rows;
	}

	// ── What is drawn ──────────────────────────────────────────────────────────────────────────

	#header(width: number): readonly Line[] {
		const info = this.#instance();
		const peers = this.app.peers();
		if (info === undefined) return [[seg("Loading…", st.dim)]];
		if (info.id === null) {
			return [
				[seg(`${info.name ?? "This instance"}  no link endpoint: it cannot be linked with others`, st.warn)],
				[seg("`know-link run` on the host attaches one (docs/collaboration.md).", st.dim)],
			];
		}
		const connected = peers.filter(peer => peer.connected === true).length;
		const line = `${info.name ?? "This instance"} · ${info.linked ? "link endpoint attached" : "link endpoint detached"} · ${count(peers.length, "instance")} linked, ${connected} connected`;
		return [[seg(line.length > width ? `${line.slice(0, Math.max(0, width - 1))}…` : line, info.linked ? st.dim : st.warn)]];
	}

	/** `unit`: what a row is set in by for each level it is under. */
	#row(row: Row, unit = "  "): readonly Line[] {
		const app = this.app;
		switch (row.kind) {
			case "heading":
				return [[seg(row.text, st.accent | st.bold)], ""];
			case "request": {
				const { contact } = row;
				const waiting = contact.confirmation === null ? "" : contact.confirmed ? " · they entered your digits" : ` · give them ${contact.confirmation}`;
				return [
					[seg(contact.from?.handle ?? contact.peer.name, st.who | st.bold), seg(contact.to === null ? " asks to be linked" : ` asks to contact ${contact.to.handle}`)],
					[seg(`  ${elapsed(contact.created_at)} ago${contact.note === null ? "" : ` · ${oneLine(contact.note)}`}${waiting}`, st.warn)],
				];
			}
			case "person": {
				const { person } = row;
				const here = person.instances.some(one => one.id === null);
				const block = this.#blockOn({ person: person.key === null ? undefined : person.id, principal: person.local?.id });
				return [
					[
						seg(person.name, st.who | st.bold),
						seg(person.local !== null && person.local.id === app.me?.id ? " (you)" : "", st.accent),
						seg(person.key === null ? "  no person key" : `  key ${person.key.key.slice(0, 12)}…`, st.dim),
						seg(block === undefined ? "" : "  blocked", st.bad),
					],
					[seg(`  ${count(person.instances.length, "instance")}${here ? ", this one among them" : ""}${person.key?.holds_key === true ? " · this instance holds their secret key" : ""}`, st.dim)],
				];
			}
			case "instance": {
				const pad = unit.repeat(row.depth);
				const { peer } = row;
				if (peer === null) {
					const info = this.#instance();
					return [
						[seg(`${pad}${info?.name ?? "this instance"}`, st.bold), seg("  this instance", st.accent)],
						[seg(`${pad}  ${count(this.#principalsOf(null).length, "principal")} here${info?.linked === true ? "" : " · link endpoint detached"}`, st.dim)],
					];
				}
				const [word, style] = linkWords(peer);
				const block = this.#blockOn({ instance: peer.id });
				return [
					[seg(`${pad}${peer.name}`, st.bold), seg(`  ${peer.tier === "mine" ? "yours" : "a peer"}`, st.dim), seg(`  ${word}`, style), seg(block === undefined ? "" : "  blocked", st.bad)],
					[
						seg(
							`${pad}  ${peer.given_name === peer.name ? "" : `calls itself ${peer.given_name} · `}${peer.last_seen === null ? "never heard from" : `heard from ${elapsed(peer.last_seen)} ago`}${peer.undelivered > 0 ? ` · ${count(peer.undelivered, "message")} undelivered` : ""}${peer.person === null ? "" : ` · ${peer.person.name}`}`,
							st.dim,
						),
					],
				];
			}
			case "agent": {
				const { principal } = row;
				const pad = unit.repeat(row.depth);
				const owner = app.handleOf(principal.owner);
				const state = principal.presence === "unknown" ? "not known here" : principal.online ? "online" : "offline";
				const block = this.#blockOn({ principal: principal.id });
				return [
					[
						seg(`${pad}${principal.handle}`, st.who),
						seg(`  ${state}`, principal.online ? st.good : st.dim),
						seg(principal.online && !readsMessages(principal) ? "  a service" : "", st.warn),
						seg(block === undefined ? "" : "  blocked", st.bad),
					],
					[seg(`${pad}  ${[owner === null ? null : `works for ${owner}`, principal.curator ? "curator" : null, doingWords(principal)].filter(part => part !== null).join(" · ")}`, st.dim)],
				];
			}
			case "found": {
				const { found } = row;
				return [
					[seg(found.instance.name, st.bold), seg(`  found ${found.via === "mdns" ? "on the local network" : `through ${found.hub === null ? found.via : app.peerName(found.hub)}`}`, st.dim)],
					[seg(`  ${found.instance.owner === null ? "says nothing of an owner" : `says it is ${found.instance.owner.name}'s`} · seen ${elapsed(found.seen_at)} ago · takes requests: ${found.instance.pairing.requests}`, st.dim)],
				];
			}
			case "block": {
				const { block } = row;
				return [
					[seg(blockSubject(block), st.bold), seg(`  ${block.what === "instance" ? "the whole instance" : block.what === "person" ? "the person and their agents" : "that principal"}`, st.dim)],
					[seg(`  ${blockEnds(block)} · by ${block.created_by.handle}${block.reason === null ? "" : ` · ${block.reason}`}`, block.active ? st.warn : st.dim)],
				];
			}
		}
	}

	#detail(doc: DocBuilder, row: Row): void {
		switch (row.kind) {
			case "heading":
				return;
			case "request":
				this.#requestDetail(doc, row.contact);
				return;
			case "person":
				this.#personDetail(doc, row.person);
				return;
			case "instance":
				this.#instanceDetail(doc, row.peer);
				return;
			case "agent":
				this.#agentDetail(doc, row.principal);
				return;
			case "found":
				this.#foundDetail(doc, row.found);
				return;
			case "block":
				this.#blockDetail(doc, row.block);
				return;
		}
	}

	#requestDetail(doc: DocBuilder, contact: ContactRequest): void {
		doc.text(`${contact.from?.handle ?? contact.peer.name} ${contact.to === null ? "asks to be linked with this instance" : `asks to contact ${contact.to.handle}`}`, st.bold);
		doc.field("Instance", `${contact.peer.name} (${contact.peer.status === "accepted" ? "linked" : "not linked yet"})`);
		if (contact.note !== null) doc.field("Note", contact.note);
		doc.field("Asked", when(contact.created_at));
		if (contact.confirmation !== null) {
			doc.blank().field("Digits to give", contact.confirmation, st.warn);
			doc.text("Give these to the person asking by some other channel, only if you want them linked. They are never sent over the link.", st.dim, 2);
			doc.field("Entered", contact.confirmed ? "yes: the right digits arrived" : "not yet");
			if (contact.wrong_tries > 0) doc.field("Wrong tries", `${contact.wrong_tries} of 5; at five the request is declined`, st.bad);
		}
		doc.blank().note("a accepts, optionally for a limited time; d declines. Being discoverable granted them nothing: this is the decision.");
	}

	#personDetail(doc: DocBuilder, person: PersonRow): void {
		const app = this.app;
		doc.line([seg(person.name, st.who | st.bold), seg(person.key === null ? "  a person without a person key" : "  one person across their instances", st.dim)]);
		if (person.key !== null) {
			doc.field("Person key", person.key.key);
			doc.field("Id", person.id, st.dim);
			if (person.key.holds_key) doc.field("Secret key", "held here: this instance can certify and revoke their instances", st.good);
		} else {
			doc.note("Without a person key they are one principal on one instance; a message to them reaches no other.");
		}
		const block = this.#blockOn({ person: person.key === null ? undefined : person.id, principal: person.local?.id });
		if (block !== undefined) doc.field("Blocked", `${block.expires === null ? "until it is lifted" : `until ${when(block.expires)}`}${block.reason === null ? "" : ` · ${block.reason}`}`, st.bad);
		doc.heading(`Their instances (${person.instances.length})`);
		for (const instance of person.instances) {
			const peer = instance.peer;
			const name = instance.id === null ? (this.#instance()?.name ?? "this instance") : (peer?.name ?? `${instance.id.slice(0, 10)}…`);
			const words =
				instance.id === null
					? "this instance"
					: peer === null
						? "not linked with this one: nothing is delivered there from here"
						: `${peer.tier === "mine" ? "yours" : "a peer"} · ${linkWords(peer)[0]}`;
			doc.link([seg(name, st.link), seg(`  ${words}`, st.dim)], () => this.#goInstance(instance.id), `inst:${instance.id ?? "here"}`);
			const certificate = instance.certificate;
			if (certificate !== null) doc.text(`certified ${when(certificate.issued)}, ${certificate.expires === null ? "does not end" : `ends ${when(certificate.expires)}`}${certificate.principal === null ? "" : ` · ${certificate.principal.handle} there`}`, st.dim, 2);
		}
		const theirs = this.app.people().filter(principal => principal.kind === "agent" && principal.owner === person.local?.id);
		if (theirs.length > 0) {
			doc.heading(`Their agents here (${theirs.length})`);
			for (const agent of theirs) doc.link([seg(agent.handle, st.who | st.link), seg(`  ${agent.online ? "online" : "offline"}`, agent.online ? st.good : st.dim)], () => app.go({ view: "agents", text: agent.handle }), `agent:${agent.id}`);
		}
		if (person.local !== null) doc.blank().link("Message them (m)", () => this.#message(person.local?.id ?? ""), "message");
	}

	#instanceDetail(doc: DocBuilder, peer: PeerInfo | null): void {
		const app = this.app;
		if (peer === null) {
			const info = this.#instance();
			doc.line([seg(info?.name ?? "This instance", st.bold), seg("  this instance", st.accent)]);
			if (info === undefined) return;
			doc.field("Id", info.id ?? "none yet: no link endpoint has attached", info.id === null ? st.warn : st.dim);
			doc.field("Endpoint", info.linked ? "attached: it can be reached and can reach others" : "detached: nothing reaches or leaves this instance", info.linked ? st.good : st.warn);
			doc.field("Dialled at", info.hints.length > 0 ? info.hints.join(", ") : "no direct address");
			doc.field("Relays", info.relays.length > 0 ? info.relays.join(", ") : "none");
			const principals = this.#principalsOf(null);
			doc.heading(`Its people and agents (${principals.length})`);
			for (const principal of principals) {
				doc.link([seg(principal.handle, st.who | st.link), seg(`  ${principal.kind === "user" ? "a person" : "an agent"} · ${principal.online ? "online" : "offline"}`, principal.online ? st.good : st.dim)], () => app.go({ view: "agents", text: principal.handle }), `p:${principal.id}`);
			}
			return;
		}
		doc.line([seg(peer.name, st.bold), seg(`  ${peer.tier === "mine" ? "one of your own instances" : "a peer"}`, st.dim), seg(peer.proven ? "  proven by a certificate" : "", st.good)]);
		doc.field("Calls itself", `${peer.given_name}${peer.given_name === peer.name ? "" : " — the name here is this instance's own and does not change because it renamed itself"}`);
		doc.field("Id", peer.id, st.dim);
		doc.field("Person", peer.person === null ? "it showed no certificate of a person" : `${peer.person.name}, proved by a certificate of their key`);
		if (peer.outdated !== null) {
			doc.field(
				"Out of date",
				`it speaks version ${peer.outdated.their_protocol} of the instance protocol and answers ${peer.outdated.their_min} and up; this instance speaks ${peer.outdated.our_protocol} and answers ${peer.outdated.our_min} and up. Requests between the two are refused until Know on ${peer.outdated.side === "them" ? peer.name : "this instance"} is updated; the link and its grants stand.`,
				st.bad,
			);
		}
		doc.field("Speaks", peer.speaks === null ? "it has not said: it is taken to speak the oldest protocol" : `protocol ${peer.speaks.protocol}, answers ${peer.speaks.min} and up · ${peer.speaks.capabilities.length === 0 ? "no capabilities reported" : peer.speaks.capabilities.join(", ")}`);
		if (peer.missing.length > 0) doc.field("Does not do", peer.missing.join(", "), st.dim);
		if (peer.status === "accepted") doc.field("How it came about", CAME_ABOUT[peer.accepted_by ?? "unknown"], peer.accepted_by === "auto" || peer.accepted_by === "auto_accept" ? st.warn : st.plain);
		doc.field("Link", `${peer.status}${peer.accepted_at === null ? "" : ` since ${when(peer.accepted_at)}`} · ${peer.connected === true ? "connected now" : peer.connected === false ? "not connected now" : "connection not known"}`);
		if (peer.wants_code) doc.field("Digits", "it waits for the digits its owner gave you: K enters them. Nothing is granted there until they arrive.", st.warn);
		if (peer.code_closed) doc.field("Digits", `${peer.name} asked for digits and closed the request. Connect to it again (c) for a new one.`, st.bad);
		doc.field("Heard from", peer.last_seen === null ? "never" : `${when(peer.last_seen)} (${elapsed(peer.last_seen)} ago)`);
		if (peer.undelivered > 0) doc.field("Waiting", `${count(peer.undelivered, "message")} of this instance still to be delivered to it`, st.warn);
		const block = this.#blockOn({ instance: peer.id });
		if (block !== undefined) doc.field("Blocked", `everything it asks is refused at the door, ${block.expires === null ? "until the block is lifted" : `until ${when(block.expires)}`}`, st.bad);
		doc.heading("What it may do here");
		const live = peer.grants.filter(grant => grant.live);
		if (peer.tier === "mine") doc.note("One of your own instances needs no grant: it may do everything, for good.");
		else if (live.length === 0) doc.note("Nothing: it has no live grant. N adds one.");
		for (const grant of live) {
			doc.line([seg(grant.principal === null ? "For the whole instance" : `For ${grant.principal.handle} only`, st.bold), seg(`  set by ${grant.created_by.handle}${grant.invite === null ? "" : ", from an invite"}`, st.dim)]);
			for (const line of policyWords(grant)) doc.text(line, st.plain, 2);
		}
		const ended = peer.grants.length - live.length;
		if (ended > 0) doc.note(`${count(ended, "ended grant")} not shown.`);
		doc.heading("What this instance may do there");
		if (!this.#askedGranted.has(peer.id)) doc.link("Ask it now (w)", () => this.#askedGranted.add(peer.id), "granted");
		else {
			const granted = app.use(`inst|granted|${peer.id}`, () => app.request({ op: "peer.granted", peer: peer.id }));
			if (granted.data === undefined) doc.note(granted.error ?? "Asking…");
			else grantedWords(doc, granted.data);
		}
		const principals = this.#principalsOf(peer.id);
		if (principals.length > 0) {
			doc.heading(`Its people and agents known here (${principals.length})`);
			for (const principal of principals) {
				doc.link([seg(principal.handle, st.who | st.link), seg(`  ${principal.kind === "user" ? "a person" : "an agent"} · last heard of ${elapsed(principal.last_seen)} ago`, st.dim)], () => this.#message(principal.id), `p:${principal.id}`);
			}
		}
		doc.heading("Its agents, as it lists them now");
		if (!this.#askedAgents.has(peer.id)) doc.link("Ask it now (A)", () => this.#askedAgents.add(peer.id), "agents");
		else {
			const cards = app.use(`inst|dir|${peer.id}`, () => app.request({ op: "peer.directory", peer: peer.id }));
			if (cards.data === undefined) doc.note(cards.error ?? "Asking…");
			else if (cards.data.length === 0) doc.note("It lists none, and its grants let you reach none.");
			for (const card of cards.data ?? []) {
				doc.link(
					[seg(card.handle, st.who | st.link), seg(`  ${card.reachable ? "reachable" : "listed only: messaging it becomes a contact request"}${card.online ? ` · ${card.status ?? "online"}` : ""}`, st.dim), seg(card.description === null ? "" : `  ${oneLine(card.description)}`)],
					() => this.#message(card.id),
					`card:${card.id}`,
				);
			}
		}
	}

	#agentDetail(doc: DocBuilder, principal: PrincipalInfo): void {
		const app = this.app;
		const owner = app.handleOf(principal.owner);
		doc.line([seg(principal.handle, st.who | st.bold), seg(`  ${principal.presence === "unknown" ? "presence not known here" : principal.online ? "online" : "offline"}`, principal.online ? st.good : st.dim)]);
		if (principal.online && !readsMessages(principal)) doc.text("a service; nothing here reads messages", st.warn);
		doc.field("Is", `${principal.kind === "user" ? "a person" : "an agent"}${owner === null ? "" : `, works for ${owner}`}${principal.curator ? " · curator" : ""}`);
		doc.field("Instance", principal.home === null ? "this instance" : `${app.peerName(principal.home)} — only its own instance renames it`);
		if (principal.project !== null) doc.field("Project", principal.project);
		doc.field("Last seen", `${when(principal.last_seen)} (${elapsed(principal.last_seen)} ago)`);
		doc.line([seg(`id ${principal.id}`, st.dim)]);
		const block = this.#blockOn({ principal: principal.id });
		if (block !== undefined) doc.field("Blocked", `${block.expires === null ? "until it is lifted" : `until ${when(block.expires)}`}${block.reason === null ? "" : ` · ${block.reason}`}`, st.bad);
		if (principal.sessions.length > 0) doc.heading(`Connected sessions (${principal.sessions.length})`);
		for (const session of principal.sessions) {
			doc.line([seg(session.title ?? "(untitled session)", st.bold)]);
			const role = sessionRoleText(session);
			if (role === null) doc.text(stateText(session.state, true), session.state.status === "working" ? st.good : session.state.status === "waiting" ? st.warn : st.plain, 2);
			else doc.text(role, st.accent, 2);
			doc.text(`${session.cwd === null ? "" : `${session.cwd} · `}connected for ${elapsed(session.connected_at)}`, st.dim, 2);
			if (session.workqueue !== null) doc.text(`runs a work queue: ${session.workqueue}`, st.accent, 2);
		}
		if (!principal.online && principal.last_title !== null) doc.blank().field("Last worked on", principal.last_title);
		doc.blank();
		doc.link("Message (m)", () => this.#message(principal.id), "message");
		doc.link("Its activity", () => app.go({ view: "activity", agent: principal.id }), "activity");
		if (principal.kind === "agent") doc.link("Its tasks", () => app.go({ view: "tasks", agent: principal.id }), "tasks");
	}

	#foundDetail(doc: DocBuilder, found: Found): void {
		doc.line([seg(found.instance.name, st.bold), seg("  found, not linked", st.dim)]);
		doc.field("Id", found.instance.id, st.dim);
		doc.field("Found", `${found.via === "mdns" ? "on the local network" : `through the hub ${found.hub === null ? "" : this.app.peerName(found.hub)}`}, ${elapsed(found.seen_at)} ago`);
		if (found.instance.description !== null) doc.field("Says", found.instance.description);
		doc.field("Owner", found.instance.owner === null ? "it names none" : `it says it is ${found.instance.owner.name}'s — nothing is proven until it is dialled`);
		doc.field("Takes requests", `${found.instance.pairing.requests}${found.instance.pairing.confirm ? ", with a confirmation code" : ""}`);
		doc.field("Dialled at", found.instance.hints.length > 0 ? found.instance.hints.join(", ") : "no direct address");
		if (found.people.length > 0) doc.heading("The people it shows");
		for (const person of found.people) doc.text(`${person.name}${person.key === null ? "" : ` · key ${person.key.slice(0, 12)}…`}${person.description === null ? "" : ` · ${oneLine(person.description)}`}`, st.plain, 2);
		if (found.agents.length > 0) doc.heading("The agents it shows");
		for (const agent of found.agents) doc.text(`${agent.project}/${agent.name}${agent.description === null ? "" : ` · ${oneLine(agent.description)}`}`, st.plain, 2);
		doc.blank().note("a asks to be linked with it, c pairs with a code its owner gave you; L asks it again what it shows. Nothing here is proven until it is dialled.");
	}

	#blockDetail(doc: DocBuilder, block: Block): void {
		doc.text(blockSubject(block), st.bold);
		doc.field("Covers", block.what === "instance" ? "everything that instance asks of this one" : block.what === "person" ? "that person, the agents that work for them, and all their instances" : "that principal alone");
		if (block.person !== null) doc.field("Person", `${block.person.name} (${block.person.id.slice(0, 16)}…)${block.person.seen === false ? " — nothing of that key has arrived yet: the block waits for them" : ""}`);
		if (block.instance !== null) doc.field("Instance", `${block.instance.name} (${block.instance.id.slice(0, 16)}…)`);
		doc.field("In force", block.active ? `yes, ${blockEnds(block)}` : `no: ${blockEnds(block)}`);
		doc.field("Made", `by ${block.created_by.handle}, ${when(block.created_at)}`);
		if (block.reason !== null) doc.field("Reason", block.reason);
		doc.blank().note("u lifts it. A refused sender is told nothing beyond a refusal; every attempt is in the request log (o).");
	}

	// ── What the keys do ───────────────────────────────────────────────────────────────────────

	/** Everything that changes who is known has to be read anew: handles carry the instance's name. */
	#changed(said: string, handles = false): string {
		this.app.store.invalidate(handles ? "" : "inst|");
		if (!handles) this.app.store.invalidate("people|persons");
		return said;
	}

	#goInstance(instance: string | null): void {
		this.grouping = "instance";
		this.#items.want = `i:${instance ?? "here"}:`;
	}

	#message(id: string): void {
		const app = this.app;
		app.act(
			app.request({ op: "channel.direct", with: [id] }).then(channel => {
				app.store.invalidate("ch|");
				app.go({ view: "channels", channel: channel.name });
				return undefined;
			}),
		);
	}

	/** `found`: an instance that was found, whose id and addresses a pairing code is then for. */
	#connect(found: Found | null = null): void {
		const app = this.app;
		app.form({
			title: found === null ? "Connect to an instance" : `Pair with ${found.instance.name}`,
			intro: "A know:// address or invite link you were given, or a pairing code read out to you with the instance it is for. An invite or a code links the instances at once; an address asks, and that instance's owner decides. A link that carries a code (`?code=ABCD-EFGH`) goes in the address field: it names its instance itself, so there is nothing to type beside it.",
			fields: [
				{ kind: "choice", id: "by", label: "By", value: found === null ? "url" : "code", options: [{ value: "url", label: "an address or invite link" }, { value: "code", label: "a pairing code (ABCD-EFGH)" }] },
				{ kind: "text", secret: true, id: "url", label: "Address", placeholder: "know://…", when: values => values.text("by") === "url" },
				{ kind: "text", secret: true, id: "code", label: "Code", placeholder: "ABCD-EFGH", when: values => values.text("by") === "code" },
				{ kind: "text", id: "instance", label: "Instance id", value: found?.instance.id, when: values => values.text("by") === "code", hint: "The id of the instance the code is for; a found instance's card has it." },
				{ kind: "text", id: "hints", label: "Where to dial it", value: found?.instance.hints.join(" "), when: values => values.text("by") === "code", hint: "Optional, separated by spaces: host:port, as the other side reports it." },
				{ kind: "choice", id: "tier", label: "It is", options: [{ value: "peer", label: "someone else's instance: it gets only what it is granted" }, { value: "mine", label: "one of my own: trusted with everything, for good" }] },
				{ kind: "text", id: "note", label: "Note", hint: "Shown to the other instance's owner with the request, when there is no invite or code." },
			],
			submit: "Connect",
			check: values =>
				values.text("by") === "code"
					? values.text("code").length < 8
						? "Write the pairing code, as ABCD-EFGH."
						: values.text("instance").length !== 64
							? "The instance id is 64 hex characters; a code names no instance by itself."
							: null
					: values.text("url").length < 8
						? "Paste the know:// address or invite link."
						: null,
			run: async values => {
				const note = values.text("note");
				const byCode = values.text("by") === "code";
				const hints = values.text("hints").split(/[\s,]+/).filter(part => part !== "");
				const linked = await app.request({
					op: "peer.connect",
					...(byCode ? { code: values.text("code"), instance: values.text("instance"), ...(hints.length > 0 ? { hints } : {}) } : { url: values.text("url") }),
					tier: values.text("tier") === "mine" ? "mine" : "peer",
					...(note === "" ? {} : { note }),
				});
				const wants = linked.confirm ? " It wants a confirmation code: ask its owner for the digits, then enter them here with K on its row." : "";
				return this.#changed(linked.accepted ? `Linked with ${linked.peer.name}.${wants}` : `${linked.peer.name} recorded the request; its owner has yet to accept it.${wants}`, true);
			},
		});
	}

	/** `ask`: declining is asked about first, where it is a click and not a key that declines. */
	#answer(contact: ContactRequest, accept: boolean, ask = false): void {
		const app = this.app;
		const who = contact.from?.handle ?? contact.peer.name;
		if (!accept) {
			const decline = (): Promise<string> => app.request({ op: "contact.resolve", id: contact.id, accept: false }).then(() => this.#changed(`${who} was declined.`));
			if (ask) app.confirm(`Decline ${who}`, "The request is dropped. They may ask again; block the instance to stop that.", "Decline", decline);
			else app.act(decline());
			return;
		}
		const digits = contact.confirmation;
		app.form({
			title: `Accept ${who}`,
			intro: `Accepting accepts ${contact.peer.name} as a linked instance if it was not one${contact.from === null || contact.to === null ? "" : `, and grants ${contact.from.handle} contact with ${contact.to.handle}`}.${digits === null ? "" : contact.confirmed ? " The digits you gave them have arrived, so the link takes effect at once." : ` It takes effect once they have entered the digits you give them: ${digits}.`}`,
			fields: [{ kind: "choice", id: "lasts", label: "For", options: LASTS, hint: "How long the contact is granted." }],
			submit: "Accept",
			run: async values => {
				const lasts = Number(values.text("lasts"));
				await app.request({ op: "contact.resolve", id: contact.id, accept: true, ...(lasts > 0 ? { expires_in: lasts } : {}) });
				return this.#changed(digits === null || contact.confirmed ? `${who} was accepted.` : `${who} was accepted, and waits for the digits you give them: ${digits}.`, true);
			},
		});
	}

	#grantForm(peer: PeerInfo, old: Grant | null): void {
		const app = this.app;
		// Not linked yet: the grant is recorded now and is in force the moment the instance is accepted.
		const ahead = peer.status !== "accepted";
		app.form({
			title: old === null ? `Add a grant for ${peer.name}` : `Change a grant of ${peer.name}`,
			intro: `What ${peer.name} may do here. One grant has to cover all of a request: grants do not add up within one.${ahead ? ` ${peer.name} is not linked yet, so this allows nothing until it is accepted, and all of it the moment it is.` : ""}`,
			fields: [
				{
					kind: "pick",
					id: "principal",
					label: "For",
					value: old?.principal?.id ?? "",
					options: [{ value: "", label: `the whole instance ${peer.name}` }, ...app.people().filter(principal => principal.home === peer.id).map(principal => ({ value: principal.id, label: principal.handle, hint: "only this principal of it" }))],
				},
				...policyFields(app, old),
				{ kind: "choice", id: "lasts", label: "Lasts", options: LASTS, hint: "From now. It can be revoked at any time." },
			],
			submit: ahead ? "Grant on those terms" : old === null ? "Grant" : "Replace the grant",
			check: policyProblem,
			run: async values => {
				const principal = values.text("principal");
				await app.request({ op: "peer.grant", peer: peer.id, when_accepted: ahead, ...(principal === "" ? {} : { principal }), ...policyFrom(values) });
				if (old !== null) await app.request({ op: "peer.revoke", grant: old.id });
				const said = old === null ? `${peer.name} has a new grant.` : `The grant of ${peer.name} is replaced.`;
				return this.#changed(ahead ? `${said} It is in force the moment ${peer.name} is accepted.` : said);
			},
		});
	}

	/** A grant for an instance that is not linked yet is asked about first: nothing else says what it means. */
	#grantAsked(peer: PeerInfo, old: Grant | null): void {
		if (peer.status === "accepted") {
			this.#grantForm(peer, old);
			return;
		}
		const why = peer.status === "pending" ? "it asked to be linked and nobody here has answered yet" : "its owner has not answered this instance's request to be linked yet";
		this.app.confirm(`${peer.name} is not linked yet`, `${peer.name}: ${why}. A grant recorded now is in force the moment that instance is accepted, with nobody asked again.`, "Set up the grant", async () => {
			this.#grantForm(peer, old);
			return undefined;
		});
	}

	/** Lets the person say which of an instance's live grants is meant, when there are several. */
	#chooseGrant(peer: PeerInfo, title: string, then: (grant: Grant) => void): void {
		const app = this.app;
		const live = peer.grants.filter(grant => grant.live);
		const only = live[0];
		if (only === undefined) app.say(`${peer.name} has no live grant. N adds one.`);
		else if (live.length === 1) then(only);
		else {
			app.pick({
				title,
				multi: false,
				chosen: [],
				source: { options: live.map(grant => ({ value: grant.id, label: `${grant.principal === null ? "whole instance" : grant.principal.handle}: ${policyWords(grant).slice(1, 4).join(" ")}` })) },
				done: ([id]) => {
					const grant = live.find(candidate => candidate.id === id);
					if (grant !== undefined) then(grant);
				},
			});
		}
	}

	#block(what: "principal" | "person" | "instance", who: string, name: string): void {
		const app = this.app;
		app.form({
			title: `Block ${name}`,
			intro:
				what === "instance"
					? "Everything that instance asks of this one is refused at the door and logged; nothing reaches anyone here."
					: what === "person"
						? "The person, the agents that work for them, and all their instances are refused at the door and logged."
						: "What that principal asks of this instance is refused at the door and logged.",
			fields: [
				{ kind: "choice", id: "for", label: "For", options: FOR },
				{ kind: "text", id: "reason", label: "Reason", hint: "Kept with the block; not told to the sender." },
			],
			submit: "Block",
			run: async values => {
				const seconds = Number(values.text("for"));
				const reason = values.text("reason");
				const block = await app.request({
					op: "block.create",
					...(what === "instance" ? { instance: who } : what === "person" ? { person: who } : { principal: who }),
					...(seconds > 0 ? { for_seconds: seconds } : {}),
					...(reason === "" ? {} : { reason }),
				});
				app.store.invalidate("blocks|");
				return `Blocked ${name}${block.expires === null ? "" : ` until ${when(block.expires)}`}.`;
			},
		});
	}

	#unblock(block: Block): void {
		const app = this.app;
		const name = blockSubject(block);
		app.confirm(`Lift the block on ${name}`, "What they ask of this instance is taken again from now on.", "Lift it", async () => {
			await app.request({ op: "block.lift", id: block.id });
			app.store.invalidate("blocks|");
			return `${name} is no longer blocked.`;
		});
	}

	/** What linked instances asked of this one, for one instance: the request log, read here. `shown`: the newer entries an older page is read after. */
	#log(peer: string | null, name: string, shown: readonly PeerLogEntry[] = []): void {
		const app = this.app;
		const last = shown.at(-1);
		app.act(
			app.request({ op: "peer.log", limit: LOG_PAGE, ...(peer === null ? {} : { peer }), ...(last === undefined ? {} : { before: last.seq }) }).then(page => {
				const entries = [...shown, ...page];
				app.read(`Request log: ${name}`, doc => {
					if (entries.length === 0) {
						doc.note("Nothing has been asked yet.");
						return;
					}
					for (const entry of entries) {
						doc.line([seg(`${when(entry.at)}  `, st.dim), seg(entry.principal?.handle ?? entry.peer_name ?? entry.peer.slice(0, 10), st.who), seg(`  ${entry.op}`, st.bold), seg(entry.allowed ? "  allowed" : "  refused", entry.allowed ? st.good : st.bad)]);
						const why = [entry.detail, entry.allowed ? (entry.grant === null ? "as one of your own instances, or without needing a grant" : "under a grant") : entry.reason].filter(part => part !== null).join(" · ");
						if (why !== "") doc.text(why, st.dim, 2);
					}
					doc.blank().note(`The ${count(entries.length, "newest request")}; Config › Request log has all of them.`);
					// A full page: there may be older ones behind it.
					if (page.length === LOG_PAGE) doc.link("Load older", () => this.#log(peer, name, entries), "older");
				});
				return undefined;
			}),
		);
	}

	/** Asks a found or linked instance again what it shows: the only way to reach one that is not connected. */
	#look(instance: string, hints: readonly string[], name: string): void {
		const app = this.app;
		app.act(
			app.request({ op: "discovery.look", instance, hints: [...hints] }).then(found => {
				app.store.invalidate("inst|found");
				app.read(`${name} answered`, doc => {
					doc.field("Calls itself", found.instance.name);
					doc.field("Owner", found.instance.owner === null ? "it names none" : found.instance.owner.name);
					doc.field("Takes requests", `${found.instance.pairing.requests}${found.instance.pairing.confirm ? ", with a confirmation code" : ""}`);
					doc.field("Dialled at", found.instance.hints.length > 0 ? found.instance.hints.join(", ") : "no direct address");
					doc.field("Speaks", found.instance.speaks == null ? "it did not say" : `protocol ${found.instance.speaks.protocol}, answers ${found.instance.speaks.min} and up`);
					if (found.people.length > 0) doc.heading("The people it shows");
					for (const person of found.people) doc.text(person.name, st.plain, 2);
					if (found.agents.length > 0) doc.heading("The agents it shows");
					for (const agent of found.agents) doc.text(`${agent.project}/${agent.name}`, st.plain, 2);
				});
				return undefined;
			}),
		);
	}

	#certify(peer: PeerInfo): void {
		const app = this.app;
		app.form({
			title: `Certify ${peer.name} as yours`,
			intro: `Signs a certificate for ${peer.name}'s id with your person key and sends it over the link; it takes effect when you adopt it there (Config › You). Only certify an instance you control: it will be treated as you.`,
			fields: [{ kind: "choice", id: "for", label: "Holds", options: FOR.map(one => (one.value === "" ? { value: "", label: "until revoked" } : one)), hint: "How long the certificate holds." }],
			submit: "Certify",
			run: async values => {
				const seconds = Number(values.text("for"));
				const made = await app.request({ op: "person.certify", instance: peer.id, ...(seconds > 0 ? { expires_in: seconds } : {}) });
				this.#changed("");
				app.store.invalidate("person|");
				app.read("The certificate", doc => {
					doc.text(`For ${peer.name}${made.sent ? ", and sent to it over the link" : ""}.`);
					doc.blank().text(made.certificate, st.bold);
					doc.blank().link("Copy it to the clipboard", () => app.copy(made.certificate, "the certificate"), "copy");
					doc.blank().note(`Adopt it there, under Config › Identity${made.sent ? " — it is offered there already" : " with this text"}.`);
				});
				return undefined;
			},
		});
	}

	#revokeCertificate(peer: PeerInfo): void {
		const app = this.app;
		app.confirm(
			`Revoke ${peer.name} as yours`,
			"For an instance that was lost or given away. From where this arrives on, it is no longer yours: not trusted, not sent your messages, not believed when it speaks as you. It cannot be undone; certify it anew to bring it back.",
			"Revoke it",
			async () => {
				await app.request({ op: "person.revoke", instance: peer.id });
				app.store.invalidate("person|");
				return this.#changed(`${peer.name} is no longer yours.`, true);
			},
		);
	}

	#instanceActions(peer: PeerInfo): Action[] {
		const app = this.app;
		const actions: Action[] = [];
		if (peer.status === "pending") {
			actions.push(
				{
					key: "a",
					label: "accept",
					help: "Accept the instance as a peer, granted nothing yet.",
					run: () => app.confirm(`Accept ${peer.name}`, `${peer.name} becomes a peer, granted nothing until you grant it something.`, "Accept", async () => this.#changed(`${(await app.request({ op: "peer.accept", peer: peer.id })).name} is linked.`, true)),
				},
				{
					key: "M",
					label: "accept as my own",
					help: "Accept the instance as one of your own: trusted with everything, for good, without grants.",
					run: () =>
						app.confirm(`Accept ${peer.name} as one of your own`, `As one of your own instances ${peer.name} may do everything here, for good, without grants. Only for an instance you control.`, "Accept and trust it with everything", async () =>
							this.#changed(`${(await app.request({ op: "peer.accept", peer: peer.id, tier: "mine" })).name} is linked, as one of your own.`, true),
						),
				},
				{
					key: "d",
					label: "decline",
					help: "Refuse the request to be linked.",
					run: () =>
						app.confirm(`Decline ${peer.name}`, "The request is dropped. It may ask again; block it (b) to stop that.", "Decline", async () => {
							await app.request({ op: "peer.remove", peer: peer.id });
							return this.#changed(`${peer.name} was declined.`, true);
						}),
				},
			);
		}
		if (peer.status === "requested" && peer.wants_code) {
			actions.push({
				key: "K",
				label: "enter their digits",
				help: "That instance wants a confirmation code: its owner gives the digits to you, and you enter them here. Nothing is granted there until they arrive.",
				run: () =>
					app.form({
						title: `Enter the digits ${peer.name} asks for`,
						intro: `Whoever owns ${peer.name} gives you the digits by some other channel — never through an agent, and never over this link. Five wrong tries close the request and it has to be made again.`,
						fields: [{ kind: "text", secret: true, id: "code", label: "Their digits" }],
						submit: "Send them",
						check: values => (values.text("code").trim().length < 4 ? "Enter the digits you were given." : null),
						run: async values => {
							// A refused try may have been the last one, after which it waits for no code: the row is read anew.
							const now = await app.request({ op: "peer.confirm", peer: peer.id, code: values.text("code").trim() }).catch((err: unknown) => {
								this.#changed("", true);
								throw err;
							});
							this.#changed("", true);
							return now.linked ? `${now.peer.name} is linked.` : `The digits were right; ${now.peer.name} is linked once its owner accepts the request.`;
						},
					}),
			});
		}
		const block = this.#blockOn({ instance: peer.id });
		actions.push(
			{ key: "N", label: "add grant", help: "Grant the instance, or one of its principals, something it may do here.", run: () => this.#grantAsked(peer, null) },
			{ key: "e", label: "change grant", help: "Replace one of its grants: the new one is set before the old one is revoked.", run: () => this.#chooseGrant(peer, "Which grant to change", grant => this.#grantAsked(peer, grant)) },
			{
				key: "v",
				label: "revoke grant",
				help: "End one of its grants now.",
				run: () =>
					this.#chooseGrant(peer, "Which grant to revoke", grant =>
						app.confirm(`Revoke a grant of ${peer.name}`, `It ends now: ${policyWords(grant).slice(1, 5).join(" ")}`, "Revoke", async () => this.#changed(`The grant ended ${when((await app.request({ op: "peer.revoke", grant: grant.id })).revoked_at ?? new Date().toISOString())}.`)),
					),
			},
			{
				key: "r",
				label: "rename",
				help: "Change the name this instance calls it by: the @name in its principals' handles.",
				run: () =>
					app.form({
						title: `Rename ${peer.name}`,
						intro: "The name this instance calls it by, and the @name of its principals' handles here. What it calls itself does not change.",
						fields: [{ kind: "text", id: "name", label: "Name", value: peer.name }],
						submit: "Rename",
						check: values => (SLUG.test(values.text("name")) ? null : "Lowercase letters, digits, `.`, `_` and `-`, starting with a letter or digit."),
						run: async values => this.#changed(`It is now called ${(await app.request({ op: "peer.set", peer: peer.id, name: values.text("name") })).name}.`, true),
					}),
			},
			{
				key: "T",
				label: peer.tier === "mine" ? "make it a peer" : "make it mine",
				help: "Change its tier: one of your own instances is trusted with everything; a peer gets only what it is granted.",
				run: () => {
					const to = peer.tier === "mine" ? "peer" : "mine";
					app.confirm(
						to === "mine" ? `Hold ${peer.name} as one of your own` : `Hold ${peer.name} as a peer`,
						to === "mine"
							? `${peer.name} may then do everything here, for good, whatever its grants say. Certifying it (C) is the proven way: a tier set by hand rests on your word alone.`
							: `${peer.name} then gets only what its grants say: ${count(peer.grants.filter(grant => grant.live).length, "live grant")} now.`,
						"Change the tier",
						async () => this.#changed(`${(await app.request({ op: "peer.set", peer: peer.id, tier: to })).name} is now ${to === "mine" ? "one of your own" : "a peer"}.`),
					);
				},
			},
			{
				key: "x",
				label: "unlink",
				help: "End the link with the instance.",
				run: () =>
					app.confirm(`Unlink ${peer.name}`, "Its grants are revoked, nothing it sends is acted on, and nothing is sent to it. Its principals and what they wrote here stay.", "Unlink", async () => {
						await app.request({ op: "peer.remove", peer: peer.id });
						return this.#changed(`${peer.name} is no longer linked.`, true);
					}),
			},
			block === undefined
				? { key: "b", label: "block", help: "Refuse everything that instance asks of this one, at the door.", run: () => this.#block("instance", peer.id, peer.name) }
				: { key: "u", label: "unblock", help: "Lift the block on the instance.", run: () => this.#unblock(block) },
			{ key: "C", label: "certify as mine", help: "Sign a certificate of your person key for it, so that it is proven one of your own.", run: () => this.#certify(peer) },
			{ key: "R", label: "revoke as mine", help: "Revoke the certificate that makes it yours: for one that was lost or given away.", run: () => this.#revokeCertificate(peer) },
			{ key: "L", label: "look it up", help: "Dial it and ask again what it shows: its name, owner, people and agents.", run: () => this.#look(peer.id, [], peer.name) },
			{ key: "o", label: "request log", help: "What that instance has asked of this one, newest first.", run: () => this.#log(peer.id, peer.name) },
			{
				key: "w",
				label: "may do there",
				quiet: true,
				help: "Ask the instance what it lets this one do there right now.",
				run: () => {
					this.#askedGranted.add(peer.id);
					app.store.invalidate(`inst|granted|${peer.id}`);
				},
			},
			{
				key: "A",
				label: "its agents",
				quiet: true,
				help: "Ask the instance for the agents it lists and those its grants let you reach.",
				run: () => {
					this.#askedAgents.add(peer.id);
					app.store.invalidate(`inst|dir|${peer.id}`);
				},
			},
			{ key: "y", label: "copy id", quiet: true, run: () => app.copy(peer.id, "the instance's id") },
		);
		return actions;
	}

	#actions(row: Row | undefined): Action[] {
		const app = this.app;
		const always: Action[] = [{ key: "c", label: "connect", help: "Connect to an instance from a know:// address or invite link, or a pairing code.", run: () => this.#connect() }];
		if (row === undefined || row.kind === "heading") return always;
		switch (row.kind) {
			case "request":
				return [
					{ key: "a", label: "accept", help: "Accept the request, optionally for a limited time.", run: () => this.#answer(row.contact, true) },
					{ key: "d", label: "decline", help: "Decline the request.", run: () => this.#answer(row.contact, false) },
					{ key: "b", label: "block", help: "Refuse everything that instance asks of this one, at the door.", run: () => this.#block("instance", row.contact.peer.id, row.contact.peer.name) },
					...always,
				];
			case "person": {
				const { person } = row;
				const block = this.#blockOn({ person: person.key === null ? undefined : person.id, principal: person.local?.id });
				const local = person.local;
				return [
					...(local === null ? [] : [{ key: "m", label: "message", help: "Start, or open, the direct conversation with them.", run: () => this.#message(local.id) }]),
					block === undefined
						? {
							key: "b",
							label: "block",
							help: "Refuse the person, the agents that work for them, and all their instances.",
							run: () => this.#block("person", person.key?.key ?? local?.id ?? person.id, person.name),
						}
						: { key: "u", label: "unblock", help: "Lift the block on them.", run: () => this.#unblock(block) },
					{ key: "y", label: "copy key", quiet: true, help: "Copy their person key, or their principal's id when they have none.", run: () => app.copy(person.key?.key ?? person.id, person.key === null ? "the principal's id" : "the person key") },
					...always,
				];
			}
			case "instance": {
				if (row.peer === null) {
					return [
						{ key: "o", label: "request log", help: "What linked instances have asked of this one, newest first.", run: () => this.#log(null, this.#instance()?.name ?? "this instance") },
						{ key: "y", label: "copy id", quiet: true, run: () => app.copy(this.#instance()?.id ?? "", "this instance's id") },
						{ key: "Y", label: "copy address", quiet: true, help: "Copy this instance's know:// address, for whoever is to link with it. An address grants nothing: whoever uses it asks.", run: () => this.#address() },
						...always,
					];
				}
				return [...this.#instanceActions(row.peer), ...always];
			}
			case "agent": {
				const { principal } = row;
				const block = this.#blockOn({ principal: principal.id });
				return [
					{ key: "m", label: "message", help: "Start, or open, the direct conversation with this agent.", run: () => this.#message(principal.id) },
					block === undefined
						? { key: "b", label: "block", help: "Refuse what that principal asks of this instance.", run: () => this.#block("principal", principal.id, principal.handle) }
						: { key: "u", label: "unblock", help: "Lift the block on it.", run: () => this.#unblock(block) },
					{ key: "v", label: "its activity", quiet: true, help: "Show what it recorded, posted and changed.", run: () => app.go({ view: "activity", agent: principal.id }) },
					{ key: "t", label: "its tasks", quiet: true, help: "Show the tasks it created or is assigned.", run: () => app.go({ view: "tasks", agent: principal.id }) },
					{ key: "y", label: "copy id", quiet: true, run: () => app.copy(principal.id, "the principal's id") },
					...always,
				];
			}
			case "found":
				return this.#foundActions(row.found);
			case "block":
				return row.block.active ? [{ key: "u", label: "unblock", help: "Lift the block: what they ask is taken again.", run: () => this.#unblock(row.block) }, ...always] : always;
		}
	}

	override actions(): Action[] {
		const app = this.app;
		return [
			{
				key: "s",
				label: this.grouping === "person" ? "by instance" : "by person",
				help: "Switch between the two ways round: person → their instances → their agents, or instance → its people and agents.",
				run: () => {
					this.grouping = this.grouping === "person" ? "instance" : "person";
				},
			},
			{
				key: "/",
				label: "search",
				help: "Narrow by text: names, handles, ids and what sessions are doing.",
				run: () =>
					app.form({
						title: "Search people and instances",
						fields: [{ kind: "text", id: "text", label: "Text", value: this.text, hint: "Names, handles, person keys, instance ids and what sessions are doing. Empty: everyone." }],
						submit: "Search",
						run: async values => {
							this.text = values.text("text");
							return undefined;
						},
					}),
			},
			{
				key: "f",
				label: "filters",
				help: "Show only what is reachable now, your own or others' instances, what is blocked, what waits for you, or what is out of date.",
				run: () =>
					app.form({
						title: "Filters: People",
						fields: [
							{ kind: "toggle", id: "reachable", label: "Reachable now", value: this.reachable, hint: "Instances connected right now, and agents that are online." },
							{ kind: "choice", id: "tier", label: "Whose", value: this.tier, options: [{ value: "all", label: "everyone's" }, { value: "mine", label: "mine: my own instances" }, { value: "others", label: "others': peers" }] },
							{ kind: "toggle", id: "blocked", label: "Blocked", value: this.blocked, hint: "Only those a block is in force against." },
							{ kind: "toggle", id: "waiting", label: "Waiting for me", value: this.waiting, hint: "Only what waits for your answer: requests to be linked or to be contacted." },
							{ kind: "toggle", id: "outdated", label: "Out of date", value: this.outdated, hint: "Instances outside this one's protocol range, and those missing what this build does." },
						],
						submit: "Apply",
						run: async values => {
							this.reachable = values.on("reachable");
							const tier = values.text("tier");
							this.tier = tier === "mine" ? "mine" : tier === "others" ? "others" : "all";
							this.blocked = values.on("blocked");
							this.waiting = values.on("waiting");
							this.outdated = values.on("outdated");
							return undefined;
						},
					}),
			},
			{ key: "X", label: "clear filters", quiet: true, run: () => this.#clear() },
			{ key: "I", label: "look up by id", quiet: true, help: "Ask an instance, by its id, what it shows to someone who has its address.", run: () => this.#lookUp() },
			{ key: "B", label: "block someone", quiet: true, help: "Block a sender no row here shows: a principal or a person by address, or a linked instance.", run: () => this.#blockSomeone() },
			{
				key: "E",
				label: this.#allBlocks ? "only blocks in force" : "ended blocks too",
				quiet: true,
				help: "List the blocks that ended or were lifted too, or only those in force.",
				run: () => {
					this.#allBlocks = !this.#allBlocks;
				},
			},
		];
	}

	#clear(): void {
		this.text = "";
		this.reachable = false;
		this.tier = "all";
		this.blocked = false;
		this.waiting = false;
		this.outdated = false;
	}

	#address(): void {
		const app = this.app;
		app.act(
			app.request({ op: "peer.url" }).then(({ url }) => {
				app.copy(url, "this instance's address");
				return undefined;
			}),
		);
	}

	/** What is done with an instance that was found and is not linked: asking it, directly or through a hub, pairing with a code, and refusing it. */
	#foundActions(found: Found): Action[] {
		const app = this.app;
		const { instance } = found;
		// The hub that listed it, else any hub this instance asks: a request can go through one of them.
		const through = found.hub ?? app.use("settings|discovery", () => app.request({ op: "discovery.settings" }), WAITING_POLL_MS).data?.hubs.find(hub => hub.query)?.peer.id;
		const takes = instance.pairing.requests === "invite" ? "It links only with an invite or a pairing code, so without one this is turned away." : instance.pairing.requests === "auto" ? "It accepts whoever asks, at once." : "It records the request for a person there.";
		const introduce: Action[] =
			through === undefined
				? []
				: [
					{
						key: "i",
						label: "ask a hub to introduce",
						help: "A hub carries a request to it, so that its owner can accept without either side knowing where the other is.",
						run: () =>
							app.form({
								title: `Ask ${app.peerName(through)} to introduce you`,
								intro: `The hub hands this instance's card to ${instance.name}, whose owner then decides. Nothing is granted by it.`,
								fields: [{ kind: "text", id: "note", label: "Note", hint: "Shown to its owner with the introduction." }],
								submit: "Ask",
								run: async values => {
									const note = values.text("note");
									const said = await app.request({ op: "hub.introduce", hub: through, instance: instance.id, ...(note === "" ? {} : { note }) });
									return said.asked ? `Asked ${app.peerName(through)} to introduce you to ${instance.name}; its owner decides.` : `${app.peerName(through)} could not pass the request on.`;
								},
							}),
					},
				];
		return [
			{
				key: "a",
				label: "ask to be linked",
				help: "Dial the instance and ask it to link with this one; its owner decides.",
				run: () =>
					app.confirm(
						`Ask ${instance.name} to be linked`,
						`${instance.name} is dialled now and asked to link with this instance. ${takes}${instance.pairing.confirm ? " It asks for digits its owner would give you by another way." : ""} Nothing of yours is granted either way until you grant it.`,
						"Send the request",
						async () => {
							const linked = await app.request({ op: "peer.connect", instance: instance.id, hints: instance.hints });
							return this.#changed(
								linked.accepted ? `${linked.peer.name} accepted at once.` : linked.confirm ? `${linked.peer.name} asks for the digits its owner gives you by another way: enter them with K on its row.` : `Asked ${linked.peer.name}. Its owner has to accept.`,
								true,
							);
						},
					),
			},
			...introduce,
			{ key: "c", label: "pair with a code", help: "Link with it at once by a pairing code its owner read out to you, or by its address.", run: () => this.#connect(found) },
			{ key: "L", label: "look it up", help: "Dial it and ask again what it shows.", run: () => this.#look(instance.id, instance.hints, instance.name) },
			{ key: "b", label: "block", help: "Refuse everything that instance asks of this one, at the door.", run: () => this.#block("instance", instance.id, instance.name) },
			{ key: "y", label: "copy id", quiet: true, run: () => app.copy(instance.id, "the instance's id") },
		];
	}

	/** Asks an instance nothing here lists, by its id, what it shows to someone who has its address. */
	#lookUp(): void {
		this.app.form({
			title: "Look up an instance by its id",
			intro: "Asks it what it shows to someone who has its address. It answers with its card, or refuses.",
			fields: [
				{ kind: "text", id: "instance", label: "Instance id", hint: "64 hexadecimal characters." },
				{ kind: "text", id: "hints", label: "Where to dial it", hint: "Optional, separated by spaces: host:port, as the other side reports it." },
			],
			submit: "Look it up",
			check: values => (INSTANCE_ID.test(values.text("instance")) ? null : "An instance id is 64 hexadecimal characters."),
			run: async values => {
				const id = values.text("instance");
				this.#look(id, values.text("hints").split(/[\s,]+/).filter(part => part !== ""), `${id.slice(0, 10)}…`);
				return undefined;
			},
		});
	}

	/** Blocks a sender no row of the page shows: a principal or a person, chosen or by address, or a linked instance. */
	#blockSomeone(): void {
		const app = this.app;
		app.form({
			title: "Block a sender",
			intro: "What a blocked sender asks of this instance is refused at the door and logged; nothing reaches anyone here. Blocking a person covers the agents that work for them, and all their instances when they have a person key.",
			fields: [
				{ kind: "choice", id: "what", label: "Block", options: [{ value: "principal", label: "one principal" }, { value: "person", label: "a person and their agents" }, { value: "instance", label: "a whole instance" }] },
				{ kind: "pick", id: "who", label: "Who", ...app.recipients(), when: values => values.text("what") !== "instance" && values.text("address") === "", hint: "A principal here or of a linked instance." },
				{ kind: "text", id: "address", label: "Or address", when: values => values.text("what") !== "instance", hint: "A name knowd resolves: @pat, @pat:laptop, @pat:laptop/api, api/review." },
				{ kind: "pick", id: "instance", label: "Instance", options: app.peers().map(peer => ({ value: peer.id, label: peer.name })), when: values => values.text("what") === "instance" },
				{ kind: "choice", id: "for", label: "For", options: FOR },
				{ kind: "text", id: "reason", label: "Reason", hint: "Kept with the block; not told to the sender." },
			],
			submit: "Block",
			check: values =>
				values.text("what") === "instance"
					? values.text("instance") === ""
						? "Choose the instance."
						: null
					: values.text("who") === "" && values.text("address") === ""
						? "Choose who to block, or write an address."
						: null,
			run: async values => {
				const seconds = Number(values.text("for"));
				const reason = values.text("reason");
				const what = values.text("what");
				const who = values.text("address") === "" ? values.text("who") : values.text("address");
				const block = await app.request({
					op: "block.create",
					...(what === "instance" ? { instance: values.text("instance") } : what === "person" ? { person: who } : { principal: who }),
					...(seconds > 0 ? { for_seconds: seconds } : {}),
					...(reason === "" ? {} : { reason }),
				});
				app.store.invalidate("blocks|");
				return `Blocked ${blockSubject(block)}${block.expires === null ? "" : ` until ${when(block.expires)}`}.`;
			},
		});
	}

	// ── The native screen ──────────────────────────────────────────────────────────────────────

	native(ctx: Native): Node {
		const app = this.app;
		const section = this.#section;
		const loaded = this.#load(section);
		const list = this.#items.list;
		list.set(loaded.data ?? []);
		if (this.#items.want !== null && list.select(this.#items.want)) this.#items.want = null;
		const selected = list.selected;
		const row = selected === undefined || selected.kind === "heading" ? undefined : selected;
		const peers = app.peers();
		const connected = peers.filter(peer => peer.connected === true).length;
		const waiting = this.#contacts().length + peers.filter(peer => peer.status === "pending").length;
		const found = this.#found().filter(one => !one.linked).length;
		const blocks = this.#blocks().length;
		const filtering = this.text.trim() !== "" || this.reachable || this.tier !== "all" || this.blocked || this.waiting || this.outdated;
		const summary = `${count(this.#peopleRows().length, "person", "people")} on ${count(peers.length + 1, "instance")}${peers.length === 0 ? "" : connected === 0 ? ", none of the others connected now" : `, ${count(connected, "other instance")} connected now`}${waiting === 0 ? "" : `, ${count(waiting, "request")} waiting for you`}.`;

		// What is done to the selected row. Connecting needs no row and is above the tabs; what an
		// instance is asked is a line of what is read about it until it was asked once.
		const omit: string[] = row?.kind === "found" ? [] : ["c"];
		if (row?.kind === "instance" && row.peer !== null) {
			if (!this.#askedGranted.has(row.peer.id)) omit.push("w");
			if (!this.#askedAgents.has(row.peer.id)) omit.push("A");
		}
		const primary = row === undefined || row.kind === "block" ? undefined : row.kind === "person" || row.kind === "agent" ? "m" : row.kind === "instance" && row.peer?.status !== "pending" ? undefined : "a";
		const actions = row?.kind !== "request" ? this.#actions(row) : this.#actions(row).map(action => (action.key === "d" ? { ...action, run: () => this.#answer(row.contact, false, true) } : action));
		// The buttons above are what these lines of it do.
		const sheet = new Sheet(ctx, ["message", "activity", "tasks"]);
		if (row === undefined) sheet.note(loaded.data === undefined ? "Loading…" : "Nothing is selected.");
		else this.#detail(sheet, row);

		const empty =
			loaded.error ??
			(loaded.data === undefined
				? "Loading…"
				: section === "found"
					? "Nothing was found that is not already linked. Looking on the local network and asking a hub are both off unless turned on under Config › Discovery."
					: section === "blocks"
						? this.#allBlocks
							? "Nobody was ever blocked here."
							: "Nobody is blocked."
						: filtering
							? "Nobody and no instance matches these filters."
							: "Nobody and nothing is known yet. Link with an instance from a know:// address or an invite link.");
		return ui.col(
			{ gap: "sm" },
			ui.row(
				{ key: "head", gap: "sm", align: "center", wrap: true },
				ui.col(
					{ key: "about", grow: 1, gap: "none" },
					ui.text({ spans: [{ t: summary, s: "muted" }] }),
					this.#header(10_000).map(line => ctx.line(line)),
				),
				ctx.button("Link with an address…", () => this.#connect(), "default", "Connect to an instance from a know:// address or invite link, or a pairing code."),
				ctx.button("Copy my address", () => this.#address(), "quiet", "Copy this instance's know:// address. An address grants nothing: whoever uses it asks."),
			),
			ui.row(
				{ key: "tabs", gap: "sm", align: "center", wrap: true },
				ui.tabs({
					key: "which",
					variant: "segmented",
					active: section === "people" ? this.grouping : section,
					items: [
						{ id: "person", label: "By person" },
						{ id: "instance", label: "By instance" },
						{ id: "found", label: found === 0 ? "Found, not linked" : `Found, not linked (${found})` },
						{ id: "blocks", label: blocks === 0 ? "Blocked" : `Blocked (${blocks})` },
					],
					onSelect: ({ item }) => {
						if (item === "found" || item === "blocks") this.#section = item;
						else if (item === "person" || item === "instance") {
							this.#section = "people";
							this.grouping = item;
						}
						ctx.blur();
					},
				}),
				section === "found" ? ctx.button("Look up by id…", () => this.#lookUp(), "default", "Ask an instance, by its id, what it shows to someone who has its address.") : null,
				section === "blocks" ? ctx.button("Block someone not listed…", () => this.#blockSomeone(), "default", "Block a principal or a person by address, or a linked instance.") : null,
				section === "blocks"
					? chip(
						ctx,
						"ended",
						"Also those that ended or were lifted",
						this.#allBlocks,
						() => {
							this.#allBlocks = !this.#allBlocks;
						},
						"List the blocks no longer in force too",
					)
					: null,
			),
			section === "people"
				? ui.row(
					{ key: "filters", gap: "xs", align: "center", wrap: true },
					ui.col(
						{ key: "search", grow: 1, min: { w: "28ch" } },
						ctx.input(
							"people-search",
							this.text,
							next => {
								this.text = next;
							},
							{ placeholder: "A name, a handle or an instance" },
						),
					),
					chip(ctx, "reachable", "Reachable now", this.reachable, () => (this.reachable = !this.reachable), "Connected instances, and agents that are online"),
					chip(ctx, "mine", "Mine", this.tier === "mine", () => (this.tier = this.tier === "mine" ? "all" : "mine"), "This instance and the ones trusted as your own"),
					chip(ctx, "others", "Others", this.tier === "others", () => (this.tier = this.tier === "others" ? "all" : "others"), "Instances of someone else"),
					chip(ctx, "blocked", "Blocked", this.blocked, () => (this.blocked = !this.blocked), "Instances, people and agents this instance refuses"),
					chip(ctx, "waiting", "Waiting for me", this.waiting, () => (this.waiting = !this.waiting), "Requests to be linked or to be contacted that wait for your answer"),
					chip(ctx, "outdated", "Out of date", this.outdated, () => (this.outdated = !this.outdated), "Instances outside this one's protocol range, or lacking what it can do"),
					filtering ? ctx.button("Clear", () => this.#clear(), "quiet", "Show everyone and every instance again.") : null,
				)
				: ui.text({
					key: "what",
					spans: [
						{
							t:
								section === "found"
									? "What this instance found on the local network and through its hubs. Nothing here is proven: a name is what the instance says of itself until the two are linked, and finding one grants nothing."
									: "What a blocked sender sends to this instance is refused before it reaches anyone, and logged. A block is the instance's, whoever made it: it holds for everyone here, until its time is up or someone lifts it.",
							s: "muted",
						},
					],
				}),
			ctx.panes(
				[
					{
						title: section === "found" ? "Found, not linked" : section === "blocks" ? "Blocked" : this.grouping === "person" ? "People" : "Instances",
						grow: 2,
						body: ui.col(
							{ gap: "sm" },
							ctx.list(
								list,
								item => this.#row(item, INDENT.repeat(2)),
								empty,
								() => {
									// Narrow, what is read about the row takes the list's place.
									this.focus = ctx.compact ? 1 : 0;
								},
							),
							loaded.error !== null && list.items.length > 0 ? ctx.line([seg(loaded.error, st.bad)]) : null,
						),
					},
					{ title: "Who and where", grow: 3, body: ui.col({ gap: "sm" },
						ctx.actions(actions, { omit, primary, target: row && list.keyOf(row) }), sheet.node()) },
				],
				this,
			),
		);
	}
}

/** The person's name may be a stranger's own wording: quoted when nobody of that key is known here. */
function blockSubject(block: Block): string {
	return block.principal?.handle ?? (block.person === null ? (block.instance?.name ?? "someone") : block.person.known === true ? block.person.name : JSON.stringify(block.person.name));
}

/** Until when a block holds, or how it stopped holding. */
function blockEnds(block: Block): string {
	if (block.active) return block.expires === null ? "until it is lifted" : `until ${when(block.expires)}`;
	return block.lifted_at !== null ? `lifted ${when(block.lifted_at)}` : block.expires === null ? "ended" : `ended ${when(block.expires)}`;
}

function grantedWords(doc: DocBuilder, granted: Granted | null): void {
	if (granted === null) {
		doc.note("It grants this instance nothing.");
		return;
	}
	if (granted.tier === "mine") doc.text("It holds this instance as one of its owner's own: everything, for good.", st.good);
	else for (const line of policyWords(granted, "You")) doc.text(line, st.plain, 2);
}
