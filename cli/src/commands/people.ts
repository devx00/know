/**
 * People across instances: what an address names, person keys and the instances certified with
 * them, the inbox of what arrived for you, and the senders this instance refuses.
 */
import { chmod } from "node:fs/promises";
import { resolve as resolvePath } from "node:path";
import { type Block, type InboxItem, isKnowdPrincipal, isUuid, noticeTitle, type PersonInfo, type PersonInstance, type PersonStatus, type ResolvedAddress } from "@know/protocol";
import { type Command, type Input, UsageError } from "../args.ts";
import type { Client } from "../client.ts";
import type { Context } from "../context.ts";
import { bold, count, dim, indent, listing, oneLine, removedLine, when } from "../format.ts";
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
	const state =
		item.state === "new"
			? bold("new")
			: item.state === "handed"
				? `handed to ${item.handed_to === null ? (item.handoff === null ? "an agent" : "a new session that has not started yet (`know handoff`)") : item.handed_to.handle}`
				: item.state;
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

const ITEM = { name: "id", description: "The item's id, or the start of it (`know inbox`)." } as const;
const FOR = { name: "for", kind: "string", value: "duration", description: "How long the block lasts: 30m, 8h, 7d, 2w; at least a minute. Until you lift it when not given." } as const;
const REASON = { name: "reason", kind: "text", value: "text", description: "Why; shown in `know blocks`." } as const;

export const PEOPLE: readonly Command[] = [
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
