/**
 * People across instances: what an address names, person keys and the instances certified with
 * them, the inbox of what arrived for you, and the senders this instance refuses.
 */
import { chmod } from "node:fs/promises";
import { resolve as resolvePath } from "node:path";
import { setValue } from "@know/config";
import {
	asksPerson,
	type Block,
	type ContactRequest,
	type Found,
	type InboxItem,
	type InstanceId,
	type InstanceInfo,
	isKnowdAgent,
	isKnowdPrincipal,
	isUuid,
	noticeTitle,
	type PeerInfo,
	type PersonInfo,
	type PersonInstance,
	type PersonStatus,
	type Principal,
	type PrincipalInfo,
	type ResolvedAddress,
} from "@know/protocol";
import { type Command, type Input, UsageError } from "../args.ts";
import type { Client } from "../client.ts";
import type { Context } from "../context.ts";
import { bold, count, dim, indent, instanceDetail, listing, oneLine, PEOPLE_ACTIONS, peopleText, personDetail, removedLine, shortInstance, when } from "../format.ts";
import { choice, INSTANCE_FORMS, limitFlag, PRINCIPAL_FORMS, seconds, seeing } from "./shared.ts";

const BLOCK_KINDS = ["principal", "person", "instance"] as const;

const SECRET_WARNING = [
	"This is your person key's SECRET. Whoever has it IS you, on every instance: they can certify instances of their own as yours, read what is sent to you and answer as you.",
	"It cannot be changed or taken back once someone else has it. Keep it where you keep passwords, never in a repository, a chat or a message, and remove it from your shell history and clipboard.",
].join("\n");

function shortKey(key: string): string {
	return `${key.slice(0, 16)}…`;
}

function instanceLine(instance: PersonInstance): string {
	const name = instance.name ?? `${instance.instance.slice(0, 10)}…`;
	const state =
		instance.revoked !== null
			? `REVOKED ${when(instance.revoked)}: it counts for nothing`
			: instance.here
				? "this instance"
				: instance.linked
					? "linked: what is sent to them is delivered there"
					: "not linked with this instance: nothing is delivered there from here";
	const until = instance.revoked !== null || instance.expires === null ? "" : ` · certified until ${when(instance.expires)}`;
	return `  ${bold(name)}  ${state}${until}${instance.principal === null ? "" : dim(` · ${instance.principal.handle}`)}`;
}

function personBlock(person: PersonInfo): string {
	const lines = [
		`${bold(`@${person.name}`)}  one person on ${count(person.instances.filter(instance => instance.revoked === null).length, "instance")}${person.local === null ? "" : ` · here ${person.local.handle}`}`,
		`  ${dim(`person key ${shortKey(person.key)} · id ${person.id}${person.holds_key ? " · this instance holds the secret key" : ""}`)}`,
		...person.instances.map(instanceLine),
	];
	return lines.join("\n");
}

function resolvedText(named: string, resolved: ResolvedAddress): string {
	const { principal, person } = resolved;
	const what =
		principal.kind === "user"
			? "a person"
			: `an agent${principal.project === null ? "" : ` of the project ${principal.project}`}`;
	const where = principal.home === null ? "of this instance" : `of the linked instance ${principal.handle.slice(principal.handle.lastIndexOf("@") + 1)}`;
	const lines = [`${bold(resolved.address)}  ${what} ${where}`, `  handle  ${principal.handle}`, `  id      ${principal.id}`];
	if (named !== resolved.address && named !== principal.handle && named !== principal.id) lines.push(`  ${dim(`\`${named}\` is read as ${resolved.address}`)}`);
	if (person !== null) {
		lines.push("", "What is sent to them goes to every linked instance known for them, as one conversation:", personBlock(person));
	} else if (principal.kind === "user") {
		lines.push("", dim("They have no person key known here: what is sent to them goes to this one instance of theirs."));
	}
	return lines.join("\n");
}

async function resolve(ctx: Context, input: Input): Promise<void> {
	const named = input.arg("address");
	const knowd = await ctx.knowd();
	const resolved = await seeing(knowd, [named], () => knowd.request({ op: "address.resolve", address: named }));
	ctx.show(resolved, () => resolvedText(named, resolved));
}

function statusText(status: PersonStatus): string {
	const parts: string[] = [];
	if (status.person === null) {
		parts.push(
			"You have no person key on this instance: here you are a person of this instance only, and other instances take your word for which ones are yours.",
			"`know person create` makes a key here (on the first of your instances). On every other one: `know person certify <instance>` there where the key is, then `know person adopt` on it.",
		);
	} else {
		parts.push(personBlock(status.person));
		parts.push(
			status.person.holds_key
				? dim("This instance holds your secret key: it can certify (`know person certify`) and revoke (`know person revoke`) your instances.")
				: dim("This instance does not hold your secret key: certifying and revoking is done on one that does, or after `know person import`."),
		);
	}
	if (status.offers.length > 0) {
		parts.push(
			[
				`${bold(count(status.offers.length, "certificate"))} offered to this instance:`,
				...status.offers.map(offer => `  from ${offer.from.name}, ${when(offer.at)}: it says this instance is @${offer.person.name}'s (person key ${shortKey(offer.person.key)})`),
				"`know person adopt` makes you that person here. Adopt only what you sent yourself: check the key against `know person` on the instance that made it.",
			].join("\n"),
		);
	}
	return parts.join("\n\n");
}

async function personStatus(ctx: Context): Promise<void> {
	const knowd = await ctx.knowd();
	const status = await knowd.request({ op: "person.status" });
	ctx.show(status, () => statusText(status));
}

async function personCreate(ctx: Context): Promise<void> {
	const knowd = await ctx.knowd();
	const person = await knowd.request({ op: "person.create" });
	ctx.show(
		person,
		() =>
			`Made your person key and certified this instance with it.\n${personBlock(person)}\n\nThe secret key is kept by this instance and nowhere else. \`know person export\` shows it, to keep a copy somewhere safe: without one, losing this instance loses the key, and with it the way to certify or revoke your instances.\nFor another instance of yours: \`know person certify <instance>\` here, then \`know person adopt\` there.`,
	);
}

async function personCertify(ctx: Context, input: Input): Promise<void> {
	const instance = input.arg("instance");
	await ctx.confirm(`Certify ${instance} as YOUR OWN instance? It will be treated as you: it gets what is sent to you and what it says as you is believed. Only certify an instance you control.`);
	const knowd = await ctx.knowd();
	const result = await knowd.request({ op: "person.certify", instance, expires_in: seconds(input.text("expires"), "expires") });
	ctx.show(result, () =>
		[
			result.certificate,
			"",
			result.sent
				? `The certificate was offered to ${instance} over the link. It takes effect when you run \`know person adopt\` there.`
				: `${instance} could not be offered the certificate over a link. Carry it over yourself and run there: know person adopt '<the certificate above>'`,
			"A certificate holds no secret: it only says, signed by your key, that the instance is yours. `know person revoke` takes it back.",
		].join("\n"),
	);
}

async function personAdopt(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const person = await knowd.request({ op: "person.adopt", certificate: input.optionalArg("certificate") });
	ctx.show(person, () => `On this instance you are now @${person.name}, the same person as on the other instances certified with that key.\n${personBlock(person)}`);
}

async function personRevoke(ctx: Context, input: Input): Promise<void> {
	const instance = input.arg("instance");
	await ctx.confirm(
		`Revoke ${instance} as an instance of yours? From then on it is not yours to any instance that hears of it: it gets nothing sent to you and is not believed when it speaks as you. This cannot be undone; to have it back you certify it anew.`,
	);
	const knowd = await ctx.knowd();
	const person = await knowd.request({ op: "person.revoke", instance });
	ctx.show(person, () => `Revoked. Every linked instance is told, and passes it on.\n${personBlock(person)}`);
}

async function personExport(ctx: Context, input: Input): Promise<void> {
	const out = input.text("out");
	ctx.note(SECRET_WARNING);
	await ctx.confirm(out === undefined ? "Print the secret key to this terminal?" : `Write the secret key to ${out}?`);
	const knowd = await ctx.knowd();
	const { secret } = await knowd.request({ op: "person.export" });
	if (out === undefined) {
		ctx.show({ secret }, () => secret);
		ctx.note("That line is the secret. On another instance of yours: `know person import -` reads it from standard input, which keeps it out of the shell history.");
		return;
	}
	const path = resolvePath(ctx.cwd, out);
	await Bun.write(path, `${secret}\n`, { mode: 0o600 });
	// A file that was there already keeps its mode when it is overwritten.
	await chmod(path, 0o600);
	ctx.show({ path }, () => `Wrote the secret key to ${path}, readable by you alone. Move it somewhere safe and delete it from here; \`know person import @${path}\` reads it on another instance.`);
}

async function personImport(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const person = await knowd.request({ op: "person.import", secret: input.arg("secret").trim() });
	ctx.show(
		person,
		() =>
			`This instance now holds your secret key and is certified with it.\n${personBlock(person)}\n\n${dim("If the secret was typed on the command line it is in your shell history: remove it there. `-` or `@file` in its place keeps it out.")}`,
	);
}

async function personList(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const people = await knowd.request({ op: "person.list", text: input.optionalArg("filter") });
	ctx.show(people, () =>
		listing(people.map(personBlock), "No person with a person key is known here. `know person create` gives you one; those of linked instances appear once they have shown a certificate.", "\n"),
	);
}

function itemBlock(item: InboxItem): string {
	// What knowd only shows the person is open, but nothing waits for it, and the counts the web UI
	// and the TUI show leave it out: the word here says the same.
	const open = item.state === "new" ? (asksPerson(item) ? bold("new") : "shown") : null;
	const state =
		open ??
		(item.state === "handed"
			? `handed to ${item.handed_to === null ? (item.handoff === null ? "an agent" : "a new session that has not started yet (`know handoff`)") : item.handed_to.handle}`
			: item.state);
	const last = item.last;
	const body = last.removed != null ? removedLine(last) : last.body === "" && last.entry !== null ? `(shared entry ${last.entry})` : oneLine(last.body, 200);
	const lines = [
		// A notice is named by what it says happened: every notice to a person gathers in one item,
		// so knowd's handle at the head would read the same for all of them.
		`${bold(isKnowdPrincipal(item.from) ? noticeTitle(last.body) : item.from.handle)}  ${state} · ${count(item.messages, "message")} · ${when(item.updated_at)}`,
		`  ${dim(`${item.id} · ${item.channel}`)}`,
		`  ${item.messages > 1 && last.created_by.id !== item.from.id ? `${last.created_by.handle}: ` : ""}${body}`,
	];
	if (item.prompt !== null) lines.push(`  ${dim(`your instruction: ${oneLine(item.prompt, 160)}`)}`);
	return lines.join("\n");
}

/** The id of the inbox item `ref` names: a whole id, or the start of the id of one item. */
async function itemId(knowd: Client, ref: string): Promise<string> {
	if (isUuid(ref)) return ref;
	const items = (await knowd.request({ op: "inbox.list", state: "all", limit: 200 })).filter(item => item.id.startsWith(ref.toLowerCase()));
	const [only] = items;
	if (only !== undefined && items.length === 1) return only.id;
	throw new UsageError(items.length === 0 ? `No item in your inbox has an id that starts with \`${ref}\`. \`know inbox --all\` lists them.` : `\`${ref}\` is the start of several items' ids: give more of it.`);
}

async function inboxList(ctx: Context, input: Input): Promise<void> {
	const all = input.on("all");
	const knowd = await ctx.knowd();
	const items = await knowd.request({ op: "inbox.list", state: all ? "all" : "open", limit: input.number("limit") });
	ctx.show(items, () =>
		[
			listing(items.map(itemBlock), all ? "Nothing has arrived for you yet." : "Nothing waits for you. `know inbox --all` shows what you answered, dismissed or handed on.", "\n"),
			...(items.some(item => item.state === "new" && !isKnowdPrincipal(item.from))
				? [dim("`know inbox respond <id> <text>` answers; `dismiss <id>` sets one aside (--block refuses the sender from then on); `hand <id>` gives it to an agent. The start of an id is enough. `know channels show <channel>` reads the whole conversation.")]
				: []),
			...(items.some(item => item.state === "new" && isKnowdPrincipal(item.from))
				? [dim("A notice is this instance telling you something: nothing reads an answer to one and there is no sender to block or hand it to, so `know inbox dismiss <id>` sets it aside once you have acted on what it names.")]
				: []),
		].join("\n\n"),
	);
}

async function inboxRespond(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const item = await knowd.request({ op: "inbox.respond", id: await itemId(knowd, input.arg("id")), body: input.arg("text") });
	ctx.show(item, () => {
		// knowd reads nothing of an answer to a notice; the daemon says so, and it is said here too.
		const warned = item.warning === undefined ? "" : `\n${item.warning}`;
		return `Answered ${item.from.handle} as ${item.for.handle}, in ${item.channel}. The item is answered on every instance of yours.${warned}\n${itemBlock(item)}`;
	});
}

async function inboxDismiss(ctx: Context, input: Input): Promise<void> {
	const what = choice(BLOCK_KINDS, input.text("block"));
	const forSeconds = seconds(input.text("for"), "for");
	const reason = input.text("reason");
	if (what === undefined && (forSeconds !== undefined || reason !== undefined)) {
		throw new UsageError("--for and --reason belong to a block: add --block principal, --block person or --block instance. Without --block the item is only set aside.");
	}
	const knowd = await ctx.knowd();
	const item = await knowd.request({
		op: "inbox.dismiss",
		id: await itemId(knowd, input.arg("id")),
		block: what === undefined ? undefined : { what, for_seconds: forSeconds, reason },
	});
	ctx.show(item, () => {
		const blocked =
			what === undefined
				? "The sender was not blocked: a new message from them opens a new item."
				: `Also blocked ${what === "principal" ? item.from.handle : what === "person" ? `the person ${item.from.handle} is or works for, with all their instances and agents` : `the whole instance ${item.from.handle} is on`}, ${input.text("for") === undefined ? "until you lift it" : `for ${input.text("for")}`}: what they send is refused and logged. \`know blocks\` lists it, \`know unblock\` lifts it.`;
		return `Dismissed without an answer. ${blocked}\n${itemBlock(item)}`;
	});
}

async function inboxHand(ctx: Context, input: Input): Promise<void> {
	const to = input.text("to");
	const project = input.text("project");
	const cwd = input.text("cwd");
	if (to !== undefined && (project !== undefined || cwd !== undefined)) {
		throw new UsageError("--project and --cwd say where a NEW session starts; with --to the item goes to an agent that exists. Give --to, or those.");
	}
	const knowd = await ctx.knowd();
	const id = await itemId(knowd, input.arg("id"));
	const session = project === undefined && cwd === undefined ? undefined : { project, cwd: cwd === undefined ? undefined : resolvePath(ctx.cwd, cwd) };
	const prompt = input.text("prompt");
	const item = await (to === undefined ? knowd.request({ op: "inbox.hand", id, session, prompt }) : seeing(knowd, [to], () => knowd.request({ op: "inbox.hand", id, to, prompt })));
	ctx.show(item, () => {
		const how =
			to !== undefined
				? `Handed to ${item.handed_to?.handle ?? to}: it was sent the conversation${prompt === undefined ? "" : " and your instruction"} by direct message.`
				: `Handed to a new session${session?.cwd === undefined ? "" : ` in ${session.cwd}`}. It starts once a machine of yours that runs \`know handoff --watch\` picks it up; \`know handoff\` shows whether one did. Nothing starts where none runs.`;
		return `${how}\n${itemBlock(item)}`;
	});
}

export function blockBlock(block: Block): string {
	// A person without a person key is named by their principal here: there is no key to tie their instances together.
	// A person known here is named as a person is; a stranger's name is theirs to choose, so it is
	// quoted rather than printed as one.
	const named =
		block.person === null
			? (block.principal?.handle ?? "whoever it was")
			: block.person.known === true
				? `@${block.person.name}`
				: JSON.stringify(block.person.name);
	const whom =
		block.what === "principal"
			? (block.principal?.handle ?? "a principal")
			: block.what === "person"
				? `the person ${named}, with all their instances and the agents that work for them`
				: `the instance ${block.instance?.name ?? block.instance?.id.slice(0, 10) ?? "it came from"}, with everyone on it`;
	const state = block.active
		? block.expires === null
			? "until lifted"
			: `until ${when(block.expires)}`
		: block.lifted_at !== null
			? `ENDED: lifted ${when(block.lifted_at)}`
			: `ENDED: ran out ${block.expires === null ? "" : when(block.expires)}`.trimEnd();
	const lines = [`${bold(whom)}  ${state}`, `  ${dim(`${block.id} · blocked by ${block.created_by.handle}, ${when(block.created_at)}`)}`];
	if (block.reason !== null) lines.push(indent(block.reason, "  "));
	return lines.join("\n");
}

async function blockCreate(ctx: Context, input: Input): Promise<void> {
	const whom = input.arg("whom");
	if (input.on("person") && input.on("instance")) throw new UsageError("--person and --instance each say what <whom> stands for: give one, or neither to block that one principal.");
	const rest = { for_seconds: seconds(input.text("for"), "for"), reason: input.text("reason") };
	const knowd = await ctx.knowd();
	const block = await (input.on("instance")
		? knowd.request({ op: "block.create", instance: whom, ...rest })
		: seeing(knowd, [whom], () => knowd.request(input.on("person") ? { op: "block.create", person: whom, ...rest } : { op: "block.create", principal: whom, ...rest })));
	const waiting =
		block.person !== null && block.person.seen === false
			? "\nNobody of that key has been seen here yet, so it refuses nothing until one reports: check the key if you expected otherwise."
			: "";
	ctx.show(block, () => `Blocked: what they ask of this instance is refused at the door and logged (\`know peers log\`); nothing reaches anyone here. \`know unblock ${block.id.slice(0, 8)}\` lifts it.${waiting}\n${blockBlock(block)}`);
}

async function blockList(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const blocks = await knowd.request({ op: "block.list", all: input.on("all") });
	ctx.show(blocks, () => listing(blocks.map(blockBlock), input.on("all") ? "Nobody was ever blocked here." : "Nobody is blocked. `know block <whom>` refuses a sender.", "\n"));
}

async function blockLift(ctx: Context, input: Input): Promise<void> {
	const ref = input.arg("id");
	const knowd = await ctx.knowd();
	let id = ref;
	if (!isUuid(ref)) {
		const matching = (await knowd.request({ op: "block.list", all: false })).filter(block => block.id.startsWith(ref.toLowerCase()));
		const [only] = matching;
		if (only === undefined || matching.length > 1) {
			throw new UsageError(matching.length === 0 ? `No block in force has an id that starts with \`${ref}\`. \`know blocks\` lists them.` : `\`${ref}\` is the start of several blocks' ids: give more of it.`);
		}
		id = only.id;
	}
	const block = await knowd.request({ op: "block.lift", id });
	ctx.show(block, () => `Lifted: they can write to this instance again, as far as grants let them.\n${blockBlock(block)}`);
}

/* `know people`: everyone and every instance this instance knows, from the ops that already exist. */

/** One instance under a person: what it is to this one, and what of theirs runs on it. */
export interface PeoplePersonInstance {
	id: InstanceId;
	/** What this instance calls it; the start of its id when it has no name here. */
	name: string;
	/** It is this very instance. */
	here: boolean;
	/** The link, for one this instance is linked with; null for one it only heard of. */
	peer: PeerInfo | null;
	/** The certificate of their person key that names it; null for a person who has none. */
	certificate: { issued: string; expires: string | null; revoked: string | null } | null;
	/** Their own principal there, once this instance has seen it. */
	principal: Principal | null;
	/** The agents that work for them there, as this instance knows them. */
	agents: PrincipalInfo[];
}

/** One person, however many instances hold their key: see `person.list`. */
export interface PeoplePerson {
	/** Their person id, or the id of their principal when they have no person key. */
	id: string;
	name: string;
	/** Null for someone known only as a principal of one instance. */
	key: string | null;
	/** The caller. */
	you: boolean;
	/** This instance holds their secret key, so it can certify and revoke instances of theirs. */
	holds_key: boolean;
	/** Their principal here; null for a person of other instances only. */
	local: Principal | null;
	instances: PeoplePersonInstance[];
	/** Blocks in force that name them or one of their principals. */
	blocks: Block[];
	/** Requests of theirs that wait for an answer. */
	requests: ContactRequest[];
}

/** One instance with its person and its agents; this instance is the first. */
export interface PeopleInstanceRow {
	/** Null for this instance before a link endpoint has ever attached: it has no id yet. */
	id: InstanceId | null;
	name: string;
	here: boolean;
	peer: PeerInfo | null;
	/**
	 * The person this instance belongs to; null for a linked instance, whose people are `people`,
	 * and for a database of this one from before an instance had one person. Absent when this
	 * instance's daemon is older and does not report an owner at all.
	 */
	owner?: Principal | null;
	people: PrincipalInfo[];
	agents: PrincipalInfo[];
	/** Blocks in force on the whole instance. */
	blocks: Block[];
	requests: ContactRequest[];
}

/** What `know people` shows: the same people and instances, by person and by instance. */
export interface PeopleOverview {
	instance: InstanceInfo;
	people: PeoplePerson[];
	instances: PeopleInstanceRow[];
	/** Found on the network or through a hub, and not linked: nothing is known of them but their card. */
	found: Found[];
}

function instanceName(info: InstanceInfo): string {
	return info.name ?? "this instance";
}

/** The agents of `home` (null: this instance) that work for the principal `owner`. */
function agentsFor(principals: readonly PrincipalInfo[], home: InstanceId | null, owner: Principal | null): PrincipalInfo[] {
	if (owner === null) return [];
	// knowd's own principal is the instance speaking, not an agent of anyone.
	return principals.filter(principal => principal.kind === "agent" && !isKnowdAgent(principal) && principal.home === home && principal.owner === owner.id);
}

/** A person first, by how much is to be decided about them: yourself, then those waiting, then by name. */
function personOrder(a: PeoplePerson, b: PeoplePerson): number {
	if (a.you !== b.you) return a.you ? -1 : 1;
	const waiting = (person: PeoplePerson): number => (person.requests.length > 0 ? 0 : 1);
	if (waiting(a) !== waiting(b)) return waiting(a) - waiting(b);
	return a.name.localeCompare(b.name);
}

/** This instance is already first; of the rest, those that wait for an answer, then yours, then by name. */
function instanceOrder(a: PeopleInstanceRow, b: PeopleInstanceRow): number {
	const waiting = (row: PeopleInstanceRow): number => (row.requests.length > 0 || (row.peer !== null && row.peer.status !== "accepted") ? 0 : 1);
	if (waiting(a) !== waiting(b)) return waiting(a) - waiting(b);
	const mine = (row: PeopleInstanceRow): number => (row.peer?.tier === "mine" ? 0 : 1);
	if (mine(a) !== mine(b)) return mine(a) - mine(b);
	return a.name.localeCompare(b.name);
}

/**
 * The overview out of what the ops returned. Exported because the terminal UI shows the same
 * thing: the grouping is the contract, not the text that `format.ts` makes of it.
 */
export function peopleOverview(parts: {
	instance: InstanceInfo;
	peers: readonly PeerInfo[];
	principals: readonly PrincipalInfo[];
	persons: readonly PersonInfo[];
	requests: readonly ContactRequest[];
	blocks: readonly Block[];
	found: readonly Found[];
	/** The caller's principal, so that one person is marked as yourself. */
	me: string;
}): PeopleOverview {
	const { instance, peers, principals, persons, requests, blocks, found, me } = parts;
	const peerById = new Map(peers.map(peer => [peer.id, peer]));
	// Every principal a keyed person accounts for; what is left over is a person without a key.
	const claimed = new Set<string>();

	const people: PeoplePerson[] = persons.map(person => {
		// Their principals and the agents that work for them: a request or a block on any of these is theirs.
		const theirs = new Set<string>();
		const own = new Set<string>();
		const instances = person.instances.map((at): PeoplePersonInstance => {
			const principal = at.here ? person.local : at.principal;
			if (principal !== null) {
				theirs.add(principal.id);
				own.add(principal.id);
			}
			const peer = peerById.get(at.instance) ?? null;
			const agents = agentsFor(principals, at.here ? null : at.instance, principal);
			for (const agent of agents) theirs.add(agent.id);
			return {
				id: at.instance,
				name: at.here ? instanceName(instance) : (at.name ?? peer?.name ?? shortInstance(at.instance)),
				here: at.here,
				peer,
				certificate: { issued: at.issued, expires: at.expires, revoked: at.revoked },
				principal,
				agents,
			};
		});
		if (person.local !== null) {
			theirs.add(person.local.id);
			own.add(person.local.id);
		}
		for (const id of own) claimed.add(id);
		return {
			id: person.id,
			name: person.name,
			key: person.key,
			you: person.local?.id === me,
			holds_key: person.holds_key,
			local: person.local,
			instances,
			blocks: blocks.filter(
				block =>
					(block.person !== null && (block.person.id === person.id || block.person.id === person.key)) ||
					(block.principal !== null && theirs.has(block.principal.id)),
			),
			requests: requests.filter(request => request.from !== null && theirs.has(request.from.id)),
		};
	});

	for (const principal of principals) {
		if (principal.kind !== "user" || claimed.has(principal.id)) continue;
		const peer = principal.home === null ? null : (peerById.get(principal.home) ?? null);
		people.push({
			id: principal.id,
			name: principal.name,
			key: null,
			you: principal.id === me,
			holds_key: false,
			local: principal.home === null ? principal : null,
			instances: [
				{
					id: principal.home ?? instance.id ?? principal.id,
					name: principal.home === null ? instanceName(instance) : (peer?.name ?? shortInstance(principal.home)),
					here: principal.home === null,
					peer,
					certificate: null,
					principal,
					agents: agentsFor(principals, principal.home, principal),
				},
			],
			blocks: blocks.filter(block => block.principal?.id === principal.id),
			requests: requests.filter(request => request.from?.id === principal.id),
		});
	}
	people.sort(personOrder);

	const here: PeopleInstanceRow = {
		id: instance.id,
		name: instanceName(instance),
		here: true,
		peer: null,
		owner: instance.owner,
		people: principals.filter(principal => principal.home === null && principal.kind === "user"),
		agents: principals.filter(principal => principal.home === null && principal.kind === "agent" && !isKnowdAgent(principal)),
		blocks: [],
		requests: [],
	};
	const others = peers
		.map((peer): PeopleInstanceRow => {
			const theirs = principals.filter(principal => principal.home === peer.id);
			return {
				id: peer.id,
				name: peer.name,
				here: false,
				peer,
				owner: null,
				people: theirs.filter(principal => principal.kind === "user"),
				agents: theirs.filter(principal => principal.kind === "agent" && !isKnowdAgent(principal)),
				blocks: blocks.filter(block => block.instance?.id === peer.id),
				requests: requests.filter(request => request.peer.id === peer.id),
			};
		})
		.sort(instanceOrder);
	return { instance, people, instances: [here, ...others], found: found.filter(card => !card.linked) };
}

interface Narrowing {
	reachable: boolean;
	mine: boolean;
	others: boolean;
	blocked: boolean;
	waiting: boolean;
	outdated: boolean;
	text: string | null;
}

function narrowingOf(input: Input): Narrowing {
	const text = input.optionalArg("whom");
	return {
		reachable: input.on("reachable"),
		mine: input.on("mine"),
		others: input.on("others"),
		blocked: input.on("blocked"),
		waiting: input.on("waiting"),
		outdated: input.on("outdated"),
		text: text === undefined ? null : text.toLowerCase(),
	};
}

/** An instance is out of date when the two no longer fit, or when it is an older build than this one. */
function linkOutdated(peer: PeerInfo | null): boolean {
	return peer !== null && (peer.outdated !== null || peer.missing.length > 0);
}

function linkWaiting(peer: PeerInfo | null): boolean {
	return peer !== null && (peer.status !== "accepted" || peer.wants_code);
}

/** Every name and handle a search word may match on a row of the by-instance view. */
function instanceWords(row: PeopleInstanceRow): string[] {
	const words = [row.name, row.id ?? "", row.peer?.given_name ?? "", row.peer?.person?.name ?? ""];
	for (const principal of [...row.people, ...row.agents]) words.push(principal.handle, principal.name);
	return words;
}

function personWords(person: PeoplePerson): string[] {
	const words = [person.name, person.id, person.key ?? "", person.local?.handle ?? ""];
	for (const at of person.instances) {
		words.push(at.name, at.id, at.principal?.handle ?? "");
		for (const agent of at.agents) words.push(agent.handle, agent.name);
	}
	return words;
}

function matches(words: readonly string[], text: string): boolean {
	return words.some(word => word.toLowerCase().includes(text));
}

function keepInstance(row: PeopleInstanceRow, narrowing: Narrowing): boolean {
	if (narrowing.reachable && !(row.here || row.peer?.connected === true)) return false;
	if (narrowing.mine && !(row.here || row.peer?.tier === "mine")) return false;
	if (narrowing.others && (row.here || row.peer?.tier !== "peer")) return false;
	if (narrowing.blocked && row.blocks.length === 0) return false;
	if (narrowing.waiting && row.requests.length === 0 && !linkWaiting(row.peer)) return false;
	if (narrowing.outdated && !linkOutdated(row.peer)) return false;
	return narrowing.text === null || matches(instanceWords(row), narrowing.text);
}

function keepPerson(person: PeoplePerson, narrowing: Narrowing): boolean {
	const at = person.instances;
	if (narrowing.reachable && !at.some(one => one.here || one.peer?.connected === true)) return false;
	if (narrowing.mine && !(person.you || at.some(one => one.here || one.peer?.tier === "mine"))) return false;
	if (narrowing.others && (person.you || !at.some(one => !one.here && one.peer?.tier !== "mine"))) return false;
	if (narrowing.blocked && person.blocks.length === 0) return false;
	if (narrowing.waiting && person.requests.length === 0 && !at.some(one => linkWaiting(one.peer))) return false;
	if (narrowing.outdated && !at.some(one => linkOutdated(one.peer))) return false;
	return narrowing.text === null || matches(personWords(person), narrowing.text);
}

/** What an argument names exactly: one person, or one instance. Nothing: it is a word to search for. */
function named(overview: PeopleOverview, ref: string): PeoplePerson | PeopleInstanceRow | null {
	const wanted = ref.startsWith("@") ? ref.slice(1) : ref;
	const person = overview.people.find(
		one => one.name === wanted || one.id === wanted || one.key === wanted || one.local?.handle === ref || one.local?.handle === `user/${wanted}`,
	);
	if (person !== undefined) return person;
	const row = overview.instances.find(one => one.name === ref || one.id === ref);
	if (row !== undefined) return row;
	const started = overview.instances.filter(one => one.id !== null && one.id.startsWith(ref.toLowerCase()));
	const [only] = started;
	return only !== undefined && started.length === 1 ? only : null;
}

async function gather(ctx: Context): Promise<PeopleOverview> {
	const knowd = await ctx.knowd();
	const [instance, peers, principals, persons, requests, blocks] = await Promise.all([
		knowd.request({ op: "instance.get" }),
		knowd.request({ op: "peer.list" }),
		knowd.request({ op: "principal.list" }),
		knowd.request({ op: "person.list" }),
		knowd.request({ op: "contact.list", status: "pending" }),
		knowd.request({ op: "block.list", all: false }),
	]);
	// Discovery is the one part that needs the link endpoint; without it the rest is still the overview.
	const found = await knowd.request({ op: "discovery.found" }).catch(() => []);
	return peopleOverview({ instance, peers, principals, persons, requests, blocks, found, me: knowd.hello.principal.id });
}

async function people(ctx: Context, input: Input): Promise<void> {
	const overview = await gather(ctx);
	const ref = input.optionalArg("whom");
	if (ref !== undefined) {
		const one = named(overview, ref);
		if (one !== null) {
			ctx.show(one, () => ("instances" in one ? personDetail(one) : instanceDetail(one)));
			return;
		}
	}
	const narrowing = narrowingOf(input);
	const only = narrowing.reachable || narrowing.mine || narrowing.blocked || narrowing.waiting || narrowing.outdated;
	const shown: PeopleOverview = {
		instance: overview.instance,
		people: overview.people.filter(person => keepPerson(person, narrowing)),
		instances: overview.instances.filter(row => keepInstance(row, narrowing)),
		// Nothing is linked, reachable, blocked or out of date about what was merely found.
		found: only ? [] : overview.found.filter(card => narrowing.text === null || matches([card.instance.name, card.instance.owner?.name ?? ""], narrowing.text)),
	};
	ctx.show(shown, () => peopleText(shown, only || narrowing.others || narrowing.text !== null));
}

/**
 * `know owner <name>`: renames the person this instance belongs to, or chooses them on a database
 * from before an instance had one. The global `user.name` follows a rename, because every client
 * of this machine says that name at `hello` and would be refused with the old one.
 */
async function ownerSet(ctx: Context, input: Input): Promise<void> {
	const name = input.arg("name");
	const knowd = await ctx.knowd();
	const set = await knowd.request({ op: "owner.set", name });
	const was = ctx.config.user.name;
	const written = set.renamed && was !== null && was !== name ? setValue(ctx.loaded.paths, "global", "user.name", [name]) : null;
	ctx.show({ ...set, user_name: written === null ? null : written.path }, () => {
		const lines = [set.renamed ? `This instance's person is now ${bold(set.owner.handle)}.` : `This instance belongs to ${bold(set.owner.handle)}.`];
		if (written !== null) lines.push(`\`user.name\` in ${written.path} now says ${name} too, so this machine's clients connect as them.`);
		if (set.others.length > 0) {
			lines.push(
				"",
				`This database also holds ${set.others.length === 1 ? "one other person" : `${set.others.length} other people`}, from before an instance had one person. Nothing of theirs was deleted:`,
				...set.others.flatMap(other => [
					`  ${bold(other.person.handle)}`,
					...(other.agents.length === 0 ? [`    ${dim("no agent works for them")}`] : other.agents.map(agent => `    ${agent.handle}`)),
				]),
				"",
				`An agent listed here works for you as soon as it connects saying so: set \`user.name\` to ${set.owner.name} where it runs (\`know config set --global user.name ${set.owner.name}\`). Until then its \`hello\` is refused, and everything it recorded and wrote stays as it is.`,
			);
		}
		return lines.join("\n");
	});
}

const ITEM = { name: "id", description: "The item's id, or the start of it (`know inbox`)." } as const;
const FOR = { name: "for", kind: "string", value: "duration", description: "How long the block lasts: 30m, 8h, 7d, 2w; at least a minute. Until you lift it when not given." } as const;
const REASON = { name: "reason", kind: "text", value: "text", description: "Why; shown in `know blocks`." } as const;

export const PEOPLE: readonly Command[] = [
	{
		path: ["owner"],
		summary: "Rename the person this instance belongs to; on an older database, choose which of its people that is.",
		details: [
			"An instance has one person, settled at `know setup`: a session that says it is anybody else, or that it works for anybody else, is refused. Renaming them is this command, and `user.name` on this machine follows the rename.",
			"",
			"It renames; it does not hand the instance over. A name that is another person this database holds is refused, because renaming the owner onto their principal would make everything the owner recorded and wrote read as theirs. For somebody else to have an instance, set one up for them against a database of their own and link the two (`know peers`).",
			"",
			"A database from before that rule can hold several people. Nothing of theirs was deleted and nothing is guessed: `know status` says the owner has to be chosen, this command chooses one of them, and the others' agents are then listed. Such an agent works for you once it connects saying so (`know config set --global user.name <name>` where it runs); until then it is refused. Until one is chosen only those people connect: a `hello` under any other name is refused, so that trying a name adds nobody to choose between.",
		].join("\n"),
		args: [{ name: "name", description: "The person's name: lowercase letters, digits, `.`, `_` or `-`." }],
		run: ownerSet,
	},
	{
		path: ["people"],
		summary: "Everyone and every instance this instance knows, reachable or not: people with their instances and agents, and instances with their people.",
		details: [
			"One person is one row however many instances hold their person key; someone without a key is listed as the principal of the one instance they are known on. The same people and instances are shown twice, by person and by instance, with this instance first, and what was found on the network or through a hub but is not linked comes last.",
			"",
			"`know people <person>` or `know people <instance>` shows one of them in full: every instance of a person with the agents that work for them there, or an instance with its people, its agents, what it may do here and what waits. A word that names neither narrows the listing instead, matching names and handles.",
			"",
			"It only shows. What acts:",
			...PEOPLE_ACTIONS.map(([command, does]) => `  ${command.padEnd(36)} ${does}`),
		].join("\n"),
		args: [
			{
				name: "whom",
				description: "A person (`@sam`, their name, their person key or id), a linked instance (the name it has here, its id or the start of it), or a word to narrow the listing by.",
				optional: true,
			},
		],
		flags: [
			{ name: "reachable", kind: "boolean", description: "Only this instance and linked ones that are connected right now, and the people on them." },
			{ name: "mine", kind: "boolean", description: "Only you and your own instances (tier `mine`)." },
			{ name: "others", kind: "boolean", description: "Only other people and their instances (tier `peer`)." },
			{ name: "blocked", kind: "boolean", description: "Only those a block in force refuses." },
			{ name: "waiting", kind: "boolean", description: "Only what waits for an answer: requests to be linked or to reach someone, and links that want pairing digits." },
			{ name: "outdated", kind: "boolean", description: "Only instances that no longer fit this one, or that run an older build and cannot do all of what it can." },
		],
		run: people,
	},
	{
		path: ["resolve"],
		summary: "Show whom an address, a handle or an id names here, and for a person the instances what you send them goes to.",
		details: [
			"One form names whom something is for, wherever a principal is taken:",
			"  @<name>                               a person of this instance, or the main agent of the project of that name (the two cannot both exist); else the one person of that name on linked instances",
			"  @<project>/<name>                     another agent of a project here",
			"  @<user>:<instance>                    that person at a linked instance",
			"  @<user>:<instance>/<project>[/<name>] an agent of theirs there",
			"  @<uuid>                               any principal, by id",
			"`<instance>` is the name the instance has here (`know peers`). Handles still work: `api` (a project's main agent), `api/review`, `user/sam`, `api@laptop`; `api/main` is read as `api`. Without the `@`, a bare name is tried as a handle first and then as `@<name>`.",
			"Nothing is guessed: a name that fits several people is refused, with each of them listed as `@<name>:<instance>`.",
		].join("\n"),
		args: [{ name: "address", description: `Whom: ${PRINCIPAL_FORMS}.` }],
		run: resolve,
	},
	{
		path: ["person"],
		summary: "Show your person key: whether you have one, the instances certified as yours, and certificates offered to this one.",
		details:
			"A person key makes you one person on all your instances, as a checked fact rather than each instance's word: every instance of yours holds a certificate signed by the key. What is sent to you (`@<you>`) then reaches all of them as one conversation, and instances of yours recognise each other.\n\nThe first instance makes the key (`know person create`). For each further one: `know person certify <instance>` where the key is, `know person adopt` there. `know person revoke` takes an instance out again.",
		run: personStatus,
	},
	{
		path: ["person", "create"],
		summary: "Make your person key on this instance and certify this instance with it.",
		details: "The secret half stays on this instance. Refused when you have a key already: a second key would be a second person.",
		run: personCreate,
	},
	{
		path: ["person", "certify"],
		summary: "Certify another instance as your own, on an instance that holds your secret key.",
		details:
			"Signs a certificate for that instance. It is printed, alone on the first line, and when the instance is linked it is also offered to it over the link. It takes effect once `know person adopt` is run there.\n\nOnly certify an instance you control: it is treated as you from then on. It gets what is sent to you, and what it says as you is believed.",
		args: [{ name: "instance", description: `The instance: ${INSTANCE_FORMS}; or the full id of one that is not linked (\`know instance\` there shows it).` }],
		flags: [{ name: "expires", kind: "string", value: "duration", description: "How long the certificate holds: 8h, 30d, 52w. Until you revoke it when not given." }],
		run: personCertify,
	},
	{
		path: ["person", "adopt"],
		summary: "Become, on this instance, the person a certificate names.",
		details: "The certificate has to be for this instance and signed by the key it names. When you have a key here already, only a certificate of that same key is taken.",
		args: [{ name: "certificate", description: "The certificate, as `know person certify` printed it. Left out: the one offered over the link, when there is exactly one (`know person` shows it).", optional: true }],
		run: personAdopt,
	},
	{
		path: ["person", "revoke"],
		summary: "Revoke an instance of yours that was lost or given away: it is no longer you to anyone who hears of it.",
		details: "Done on an instance that holds your secret key. Every linked instance is told and passes it on. It cannot be undone; to have the instance back, certify it anew.",
		args: [{ name: "instance", description: `The instance: ${INSTANCE_FORMS}, or its full id.` }],
		run: personRevoke,
	},
	{
		path: ["person", "export"],
		summary: "Show your person key's secret, to keep a copy somewhere safe. Whoever has it is you.",
		details: `${SECRET_WARNING}\n\nThe warning goes to standard error and the secret alone to standard output, after you agreed (--yes when not at a terminal). --out writes it to a file only you can read instead.`,
		flags: [{ name: "out", kind: "string", value: "file", description: "Write the secret to this file (mode 0600) instead of printing it." }],
		run: personExport,
	},
	{
		path: ["person", "import"],
		summary: "Make this instance hold your person key's secret, and certify this instance with it.",
		details: "For an instance that should be able to certify and revoke, like the one the key was made on. An instance that only has to be yours needs no secret: `know person certify` and `know person adopt` do that.",
		args: [{ name: "secret", description: "The secret, as `know person export` gave it. Give `-` (standard input) or `@file` rather than the secret itself, which would stay in the shell history.", text: true }],
		run: personImport,
	},
	{
		path: ["person", "list"],
		summary: "List the people with a person key known here, yours and those of linked instances, each with the instances known for them.",
		args: [{ name: "filter", description: "Only those whose name contains this.", optional: true }],
		run: personList,
	},

	{
		path: ["inbox"],
		summary: "List what arrived for you and waits: one item per conversation in which someone wrote to you and you have not answered.",
		details:
			"An item is opened by the first message you have not answered and gathers what follows. It is `answered` once you write in the conversation, from any of your instances; `dismissed` or `handed` to an agent by your choice. A message after that opens a new item.\n\n`know notify` tells you when one arrives, by the means you configured (`notify.backend`).",
		flags: [{ name: "all", kind: "boolean", description: "Answered, dismissed and handed items too." }, limitFlag(200, 50)],
		run: inboxList,
	},
	{
		path: ["inbox", "respond"],
		summary: "Answer an item: post in its conversation, as yourself.",
		args: [ITEM, { name: "text", description: "The answer.", text: true }],
		run: inboxRespond,
	},
	{
		path: ["inbox", "dismiss"],
		summary: "Set an item aside without answering; with --block also refuse the sender from now on.",
		details:
			"Without --block nothing else changes: the sender is not told, and a later message from them opens a new item.\n\n--block says how much of the sender is refused: `principal` (that one agent or person), `person` (the person it is or works for, with all their instances and agents) or `instance` (everyone on the instance it wrote from). For --for, or until you lift it (`know unblock`).",
		args: [ITEM],
		flags: [{ name: "block", kind: "string", choices: BLOCK_KINDS, description: "Also block the sender: that principal, the person behind it, or its whole instance." }, FOR, REASON],
		run: inboxDismiss,
	},
	{
		path: ["inbox", "hand"],
		summary: "Give an item to an agent to deal with: one that exists (--to), or a new session started for it.",
		details:
			"With --to the agent is sent the conversation and your instruction by direct message, and answers in the conversation.\n\nWithout --to a new agent session is started on a machine of yours: knowd records a hand-off, and the machine that runs `know handoff --watch` starts the session (`handoff.command`, by default omp) with who wrote, what they wrote, your instruction and how to answer. --cwd and --project say where; without them the host chooses. Nothing starts when no machine runs the watcher: `know handoff` shows what waits.",
		args: [ITEM],
		flags: [
			{ name: "to", kind: "string", value: "principal", description: `An existing agent: ${PRINCIPAL_FORMS}.` },
			{ name: "prompt", kind: "text", value: "text", description: "What you want done with it, in your words; up to 4000 characters." },
			{ name: "cwd", kind: "string", value: "dir", description: "New session: the directory to start it in, on the machine that starts it. A relative one is taken from here." },
			{ name: "project", kind: "string", value: "name", description: "New session: the project it works in." },
		],
		run: inboxHand,
	},

	{
		path: ["block"],
		summary: "Refuse a sender: one agent or person, a person with everything of theirs, or a whole instance.",
		details:
			"What a blocked sender asks of this instance is refused at the door and logged; nothing reaches anyone here, and they are told only that it was refused. A block is the instance's, whoever made it. `know blocks` lists them; `know unblock` lifts one.",
		args: [
			{
				name: "whom",
				description: `A principal: ${PRINCIPAL_FORMS}. With --person, also a person key, or the start of one (at least 16 characters), for a person this instance knows only by a certificate they showed at the desk (\`know desk reports\` prints the key). With --instance: a linked instance, by ${INSTANCE_FORMS}.`,
			},
		],
		flags: [
			{
				name: "person",
				kind: "boolean",
				description:
					"Block the person <whom> is or works for, with all their instances and the agents that work for them; <whom> may instead be their person key, or the start of one, which is how a person who is nobody's principal here is named.",
			},
			{ name: "instance", kind: "boolean", description: "<whom> is a linked instance: block everyone on it." },
			FOR,
			REASON,
		],
		run: blockCreate,
	},
	{
		path: ["blocks"],
		summary: "List the senders this instance refuses, and until when.",
		flags: [{ name: "all", kind: "boolean", description: "Blocks that ran out or were lifted too." }],
		run: blockList,
	},
	{
		path: ["unblock"],
		summary: "Lift a block: the sender can write again, as far as grants let them.",
		args: [{ name: "id", description: "The block's id, or the start of it (`know blocks`)." }],
		run: blockLift,
	},
];
