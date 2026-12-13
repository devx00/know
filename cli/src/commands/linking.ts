/**
 * Linked instances: this instance's address, the instances it is linked with (peers), the invites
 * and `know://` URLs that link them, what each peer may do here (grants), requests that wait for
 * a person, and which principals other instances may discover.
 *
 * Two kinds of peer. `mine`: another instance of the same person, which may do everything here.
 * `peer`: someone else's, which may do what it is granted and nothing more.
 */
import { durationMs } from "@know/config";
import { type ContactRequest, type DiscoveryCard, type Grant, type Granted, type InstanceInfo, type InviteInfo, isUuid, type PeerInfo, type PeerLogEntry, type Policy, type RemoteCard, type Results } from "@know/protocol";
import { type Command, type FlagDef, type Input, UsageError } from "../args.ts";
import type { Client } from "../client.ts";
import type { Context } from "../context.ts";
import { bold, count, dim, indent, listing, when } from "../format.ts";
import { choice, given, idByPrefix, instanceOf, limitFlag, PRINCIPAL_FORMS, type RequestOf, SELECTORS } from "./shared.ts";

const TIERS = ["mine", "peer"] as const;
const WRITE_MODES = ["proposed", "direct"] as const;
const LISTINGS = ["listed", "hidden"] as const;

const PEER = { name: "peer", description: "A linked instance: the name it has here, its id, or the start of its id (`know peers` lists them)." } as const;

/** What every grant is made of, in the words the help of each command that grants uses. */
const GRANT_NOTE = [
	"What can be granted, each only if said:",
	"  --agent        which agents here it may reach: start conversations with them without asking first, and see them although they are not published (`know discovery`). `all` for every agent. Without it, it reaches nobody: it sees only published agents, and writing to one becomes a contact request you answer (`know contacts`).",
	"  --read         which scopes' entries it may search and read: those whose scope names one of these, and nothing else, not even what everyone here may read unless `*` is among them. `all` for every scope.",
	"  --write        which scopes it may record entries in, which includes reading them; held as proposals for someone here to accept unless --write-mode direct.",
	"  --tasks        it may assign tasks to the agents the same grant reaches, and talk to them about those tasks.",
	"  --expires      when all of it ends. Without it, it lasts until you revoke it (`know grants revoke`).",
	"Each grant stands on its own: a request is allowed when one grant in force covers all of it. Every use of one is logged (`know peers log`). An instance of tier `mine` needs none: it may do all of this, for good.",
].join("\n");

/** The policy fields of a request, as `--agent`, `--read`, `--write`, `--tasks` and `--expires` give them. */
type PolicyInput = Pick<RequestOf<"peer.grant">, "contact" | "agents" | "read" | "write" | "write_mode" | "tasks" | "expires" | "expires_in">;

export function policyFlags(expiry: string): FlagDef[] {
	return [
		{ name: "agent", kind: "string", value: "principal|all", many: true, description: "An agent here it may reach, by address, handle or id; `all` for every one." },
		{
			name: "no-contact",
			kind: "boolean",
			description: "With --agent: it sees those agents, but a conversation it starts with one still waits for you to accept it (`know contacts`).",
		},
		{
			name: "read",
			kind: "string",
			value: "selector|all",
			many: true,
			description: `A scope whose entries it may search and read: ${SELECTORS}; \`all\` for every scope. What everyone here may read is included only with \`*\`.`,
		},
		{ name: "write", kind: "string", value: "selector|all", many: true, description: "A scope it may record entries in, and so also read; `all` for every scope." },
		{
			name: "write-mode",
			kind: "string",
			choices: WRITE_MODES,
			description: "With --write. `proposed` (when not given): what it records is held until someone here accepts it. `direct`: it is applied at once.",
		},
		{ name: "tasks", kind: "boolean", description: "With --agent: it may assign tasks to those agents." },
		{ name: "expires", kind: "string", value: "time", description: expiry },
	];
}

/** `--expires`: how long from the start of the grant (`8h`, `7d`), or the date or time it ends. */
function lifetime(value: string | undefined): { expires?: string; expires_in?: number } {
	if (value === undefined) return {};
	const span = durationMs(value);
	if (span !== null) return { expires_in: span / 1000 };
	// A bare date is midnight UTC to `Date`; here it is the start of the local day, as a time without a zone is local.
	const at = new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00` : value);
	if (Number.isNaN(at.getTime())) {
		throw new UsageError(`--expires takes how long the access lasts, e.g. 30m, 8h, 7d or 2w, or the date or time it ends, e.g. 2026-12-24 or 2026-12-24T18:00 (local unless it names a zone); got \`${value}\`.`);
	}
	if (at.getTime() <= Date.now()) throw new UsageError(`--expires ${value} is in the past: access that has ended already would grant nothing.`);
	return { expires: at.toISOString() };
}

/** The values of a repeatable flag that also takes `all`. */
function allOr(input: Input, flag: string): "all" | string[] | undefined {
	const values = input.texts(flag);
	if (values.length === 0) return undefined;
	if (!values.includes("all")) return values;
	if (values.length > 1) throw new UsageError(`--${flag} all means every one already: give it alone, or name them one by one.`);
	return "all";
}

export function policyOf(input: Input): PolicyInput {
	const agents = allOr(input, "agent");
	const write = allOr(input, "write");
	const mode = choice(WRITE_MODES, input.text("write-mode"));
	if (agents === undefined && input.on("no-contact")) throw new UsageError("--no-contact says how --agent is meant: name the agents with --agent.");
	if (agents === undefined && input.on("tasks")) throw new UsageError("--tasks lets it assign tasks to the agents it reaches: name those with --agent.");
	if (write === undefined && mode !== undefined) throw new UsageError("--write-mode says how --write is applied: name the scopes with --write.");
	return {
		agents,
		contact: agents !== undefined && !input.on("no-contact"),
		read: allOr(input, "read"),
		write,
		write_mode: mode,
		tasks: input.on("tasks"),
		...lifetime(input.text("expires")),
	};
}

/** `90s`, `45m`, `8h`, `1d 12h`: seconds in the two largest units that say something. */
function span(seconds: number): string {
	const units: [number, string][] = [
		[86400, "d"],
		[3600, "h"],
		[60, "m"],
		[1, "s"],
	];
	const parts: string[] = [];
	let rest = seconds;
	for (const [size, unit] of units) {
		const whole = Math.floor(rest / size);
		if (whole > 0 && parts.length < 2) parts.push(`${whole}${unit}`);
		rest -= whole * size;
	}
	return parts.length === 0 ? "0s" : parts.join(" ");
}

/** What one policy allows a peer here, one line per thing, each completing "it may ...". Empty when it allows nothing. */
export function allowances(policy: Policy): string[] {
	const lines: string[] = [];
	const agents = policy.agents === "all" ? "every agent here" : policy.agents.map(agent => agent.handle).join(", ");
	if (agents !== "") {
		lines.push(policy.contact ? `start conversations with ${agents}` : `see ${agents} in the directory; a conversation it starts still waits for you to accept it (\`know contacts\`)`);
	}
	if (policy.read === "all") lines.push("search and read every entry here");
	else if (policy.read.length > 0) lines.push(`search and read the entries in ${policy.read.join(", ")}`);
	if (policy.write === "all" || policy.write.length > 0) {
		const how = policy.write_mode === "direct" ? "applied at once" : "each held as a proposal until someone here accepts it";
		lines.push(`record entries in ${policy.write === "all" ? "every scope" : policy.write.join(", ")}, ${how}`);
	}
	if (policy.tasks && agents !== "") lines.push(`assign tasks to ${agents}`);
	return lines;
}

/** `whole` without what is in `part`, by `key`; `"all"` stands for everything of the kind. */
function without<T>(whole: "all" | readonly T[], part: "all" | readonly T[], key: (item: T) => string): "all" | "others" | T[] {
	if (part === "all") return [];
	if (whole === "all") return part.length === 0 ? "all" : "others";
	const taken = new Set(part.map(key));
	return whole.filter(item => !taken.has(key(item)));
}

/**
 * What a peer lets the caller do on it, one line per thing, each completing "you may ...". The
 * peer adds its grants up per capability, so whom the caller may contact or assign to, and where a
 * write is direct, are read from the fields that say exactly that.
 */
function grantedLines(granted: Granted): string[] {
	const lines: string[] = [];
	const named = (agents: "all" | "others" | readonly { handle: string }[]): string =>
		agents === "all" ? "every agent there" : agents === "others" ? "its other agents" : agents.map(agent => agent.handle).join(", ");
	const contactable = named(granted.contactable);
	if (contactable !== "") lines.push(`start conversations with ${contactable}`);
	const seen = named(without(granted.agents, granted.contactable, agent => agent.id));
	if (seen !== "") lines.push(`see ${seen} in its directory; a conversation you start with one still waits for its owner to accept it`);
	const assignable = named(granted.assignable);
	if (assignable !== "") lines.push(`assign tasks to ${assignable}`);
	if (granted.read === "all") lines.push("search and read every entry there");
	else if (granted.read.length > 0) lines.push(`search and read the entries in ${granted.read.join(", ")} there`);
	const scopes = (set: "all" | "others" | readonly string[]): string => (set === "all" ? "every scope there" : set === "others" ? "its other scopes" : set.length === 0 ? "" : `${set.join(", ")} there`);
	const direct = scopes(granted.write_direct);
	if (direct !== "") lines.push(`record entries in ${direct}, applied at once`);
	const proposed = scopes(without(granted.write, granted.write_direct, scope => scope));
	if (proposed !== "") lines.push(`record entries in ${proposed}, each held as a proposal until someone there accepts it`);
	return lines;
}

/** What a peer lets the caller do on it, as that peer said when asked. */
function grantedText(granted: Granted | null, peer: string): string {
	if (granted === null) {
		return `On ${peer} you may do nothing yet: you see the agents it published (\`know peers agents ${peer}\`), and writing to one asks its owner first.`;
	}
	if (granted.tier === "mine") return `On ${peer} you may do everything, for good: it counts this instance as its owner's.`;
	const may = grantedLines(granted);
	if (may.length === 0) return `On ${peer} you may do nothing yet.`;
	const until = granted.expires === null ? "until its owner revokes it" : `until ${when(granted.expires)}, when the first of it ends`;
	return [`On ${peer} you may (${until}):`, ...may.map(line => `  - ${line}`)].join("\n");
}

const EVERYTHING = "everything, for good (reach every agent, read and record in every scope, assign tasks)";

function shortId(id: string): string {
	return `${id.slice(0, 10)}…`;
}

/** The peer a reference names among `peers`: by the name it has here, its id, or the start of its id. */
function findPeer(peers: readonly PeerInfo[], ref: string): PeerInfo {
	const named = peers.find(peer => peer.name === ref || peer.id === ref);
	if (named !== undefined) return named;
	const started = peers.filter(peer => peer.id.startsWith(ref.toLowerCase()));
	const [only] = started;
	if (only !== undefined && started.length === 1) return only;
	const known = peers.length === 0 ? "There are none yet: `know invite` or `know connect` links one." : `The linked instances are: ${peers.map(peer => peer.name).join(", ")}.`;
	throw new UsageError(started.length > 1 ? `\`${ref}\` is the start of several instance ids: give more of it, or the name. ${known}` : `No linked instance is called \`${ref}\` or has an id that starts with it. ${known}`);
}

/** The whole id of a request `know contacts` lists, from a whole one or the start of one. */
function requestId(knowd: Client, ref: string): Promise<string> {
	return idByPrefix(
		ref,
		{ kind: "request", lists: "`know contacts --all`", label: request => `${request.from?.handle ?? request.peer.name} · ${request.status}` },
		() => knowd.request({ op: "contact.list", status: "all" }),
	);
}

/** The whole id of a grant `know grants` lists, from a whole one or the start of one. */
function grantId(knowd: Client, ref: string): Promise<string> {
	return idByPrefix(
		ref,
		{ kind: "grant", lists: "`know grants --all`", label: grant => `${grant.live ? "in force" : "ended"}, given by ${grant.created_by.handle}` },
		async () => (await knowd.request({ op: "peer.list" })).flatMap(peer => peer.grants),
	);
}

/** The whole id of an invite `know invites` lists, from a whole one or the start of one. */
function inviteId(knowd: Client, ref: string): Promise<string> {
	return idByPrefix(
		ref,
		{ kind: "invite", lists: "`know invites --all`", label: invite => `${invite.usable ? redeemable(invite) : "no longer redeemable"}${invite.note === null ? "" : ` · ${invite.note}`}` },
		() => knowd.request({ op: "invite.list" }),
	);
}

function grantBlock(grant: Grant, peerName: string): string {
	const whom = grant.principal === null ? `every principal of ${peerName}` : `${grant.principal.handle} alone`;
	const state = grant.live
		? grant.expires === null
			? "until revoked"
			: `until ${when(grant.expires)}`
		: grant.revoked_at !== null
			? `ENDED: revoked ${when(grant.revoked_at)}`
			: `ENDED: expired ${grant.expires === null ? "" : when(grant.expires)}`.trimEnd();
	const may = allowances(grant);
	const lines = [`${bold("grant")} ${grant.id}  for ${whom} · ${state}`];
	if (may.length === 0) lines.push("  allows nothing");
	else lines.push(...may.map(line => `  may ${line}`));
	lines.push(`  ${dim(`given by ${grant.created_by.handle}, ${when(grant.created_at)}${grant.invite === null ? "" : `, through invite ${grant.invite}`}`)}`);
	return lines.join("\n");
}

function linkState(peer: PeerInfo): string {
	if (peer.status === "pending") return `${bold("asked to be linked")}: \`know peers accept ${peer.name}\` links it, \`know peers remove ${peer.name}\` turns it away`;
	if (peer.status === "requested") return peer.code_closed ? `you asked it; ${bold("it closed that request")}` : "you asked it; its owner has not accepted yet";
	// Null until the endpoints have talked since knowd started: nothing to say then.
	const now = peer.connected === true ? " · connected now" : peer.connected === false ? " · not connected right now" : "";
	return `linked since ${peer.accepted_at === null ? "?" : when(peer.accepted_at)}${now}`;
}

/** How the link came about, as a phrase for the first line of a peer's block. */
function cameAbout(peer: PeerInfo): string {
	switch (peer.accepted_by) {
		case "person":
			return "a person accepted it";
		case "invite":
			return "it redeemed an invite";
		case "code":
			return "it redeemed a pairing code";
		case "auto":
			return `${bold("accepted automatically")}: this instance takes requests without asking (\`know pairing\`)`;
		case "auto_accept":
			return `${bold("accepted automatically")} for an agent that takes contact unasked (\`know discovery\`)`;
		default:
			return "not recorded (linked before this was kept)";
	}
}

function peerBlock(peer: PeerInfo): string {
	const lines = [`${bold(peer.name)}  ${peer.tier === "mine" ? "mine" : "someone else's"} · ${linkState(peer)}`];
	lines.push(`  ${dim(`${peer.id}${peer.given_name === peer.name ? "" : ` · calls itself ${peer.given_name}`}${peer.last_seen === null ? "" : ` · last heard from ${when(peer.last_seen)}`}`)}`);
	// The first thing to know about a peer that no longer fits: nothing of it works until one side is updated.
	if (peer.outdated !== null) {
		const old = peer.outdated.side === "them" ? peer.name : "this instance";
		lines.push(
			`  ${bold("OUT OF DATE")}: it speaks version ${peer.outdated.their_protocol} of the instance protocol and answers ${peer.outdated.their_min} and up, this instance speaks ${peer.outdated.our_protocol} and answers ${peer.outdated.our_min} and up. Requests between the two are refused until Know on ${old} is updated; the link and its grants stand (docs/backups.md)`,
		);
	}
	if (peer.status === "accepted") lines.push(`  ${dim(`how it came about: ${cameAbout(peer)}`)}`);
	if (peer.given_name !== peer.name && peer.name !== undefined && !peer.id.startsWith(peer.name)) {
		lines.push(`  ${dim(`\`know peers rename ${peer.name}\` would call it ${peer.given_name} here, the name it calls itself`)}`);
	}
	if (peer.outdated === null && peer.missing.length > 0) {
		lines.push(`  ${dim(`it does not do ${peer.missing.map(what => `\`${what}\``).join(", ")}: an older build of Know than this one${peer.speaks === null ? ", which reports nothing of what it can do" : ""}`)}`);
	}
	if (peer.person !== null) lines.push(`  an instance of @${peer.person.name}, shown by a certificate of their person key${peer.proven ? ": yours by that, not by your word alone" : ""}`);
	else if (peer.tier === "mine") lines.push(`  ${dim("yours by your word alone: it showed no certificate of your person key (`know person certify` makes one)")}`);
	if (peer.wants_code) {
		lines.push(
			`  ${bold("it is waiting for the digits its owner gave you")}: nothing is granted to you there until you enter them — \`know peers confirm ${peer.name} <digits>\``,
		);
	} else if (peer.code_closed) {
		lines.push(
			`  ${bold("it asked for digits and closed the request")}: too many wrong ones were entered, or it holds it no longer. Nothing there waits for a code now — ask to be linked again (\`know connect <its address>\`), and its owner gives the person here new digits`,
		);
	}
	if (peer.status === "accepted" || peer.tier === "mine") {
		const live = peer.grants.filter(grant => grant.live);
		if (peer.tier === "mine") lines.push(`  may do ${EVERYTHING}`);
		else if (live.length === 0) lines.push(`  may do nothing here yet: \`know grants add ${peer.name} ...\` grants it something`);
		else lines.push(`  ${count(live.length, "grant")} in force (\`know peers show ${peer.name}\`)`);
	}
	// An instance first met through a bare address is called by the start of its id until someone names it.
	if (peer.id.startsWith(peer.name)) {
		lines.push(`  it has no name here yet${peer.given_name === peer.name ? "" : ` (it calls itself ${peer.given_name})`}: \`know peers rename ${peer.name} <name>\` gives it one, and its people and agents are then named with it (\`@<user>:<name>\`, \`<project>@<name>\`)`);
	}
	if (peer.undelivered > 0) lines.push(`  ${count(peer.undelivered, "message")} of yours ${peer.undelivered === 1 ? "waits" : "wait"} to be delivered to it`);
	return lines.join("\n");
}

function logLine(entry: PeerLogEntry): string {
	const who = entry.principal === null ? (entry.peer_name ?? shortId(entry.peer)) : entry.principal.handle;
	const outcome = entry.allowed ? (entry.grant === null ? "allowed" : `allowed by grant ${entry.grant.slice(0, 8)}`) : `${bold("refused")}${entry.reason === null ? "" : `: ${entry.reason}`}`;
	return `${dim(`${when(entry.at)} #${entry.seq}`)} ${who}  ${entry.op}${entry.detail === null ? "" : ` (${entry.detail})`}  ${outcome}`;
}

function redeemable(invite: InviteInfo): string {
	const left = invite.uses - invite.used;
	const times = invite.uses === 1 ? "once" : `${invite.uses} times${invite.used === 0 ? "" : ` (${left} left)`}`;
	return `redeemable ${times}, ${invite.valid_until === null ? "until you revoke it" : `until ${when(invite.valid_until)}`}`;
}

/** How long what an invite grants lasts, completing "The access lasts ...". */
function lasting(invite: InviteInfo): string {
	if (invite.expires_in !== null) return `${span(invite.expires_in)} from the moment it is redeemed`;
	return invite.expires === null ? "until you revoke it" : `until ${when(invite.expires)}`;
}

function inviteBlock(invite: InviteInfo): string {
	const state = invite.usable ? redeemable(invite) : invite.revoked_at !== null ? `REVOKED ${when(invite.revoked_at)}` : invite.used >= invite.uses ? "USED UP" : "NO LONGER REDEEMABLE";
	const what = invite.tier === "mine" ? "for an instance of your own" : invite.principal === null ? "for someone else's instance" : `to ${invite.principal.handle}, for someone else's instance`;
	const lines = [`${bold("invite")} ${invite.id}  ${what} · ${state}${invite.used === 0 ? "" : ` · redeemed ${count(invite.used, "time")}`}`];
	if (invite.note !== null) lines.push(`  ${invite.note}`);
	if (invite.tier === "mine") lines.push(`  grants ${EVERYTHING}`);
	else {
		const may = allowances(invite);
		if (may.length === 0) lines.push("  grants nothing: it only links the instances");
		else lines.push(...may.map(line => `  may ${line}`), `  ${invite.per_principal ? "for the one principal that redeems it" : "for every principal of the instance that redeems it"}, ${lasting(invite)}`);
	}
	lines.push(`  ${dim(`made by ${invite.created_by.handle}, ${when(invite.created_at)}`)}`);
	return lines.join("\n");
}

function contactBlock(request: ContactRequest): string {
	const who = request.from === null ? `the instance ${request.peer.name}` : request.from.handle;
	const wants = request.to === null ? "asks to be linked with this instance" : `asks to reach ${request.to.handle}`;
	const answered = request.resolved_by === null || request.resolved_at === null ? "" : ` by ${request.resolved_by.handle}, ${when(request.resolved_at)}`;
	const waiting = request.status === "accepted" && request.confirmation !== null && !request.confirmed ? ", waiting for the digits" : "";
	const lines = [
		`${bold(who)} ${wants}`,
		`  ${request.id}  ${request.status}${answered}${waiting} · asked ${when(request.created_at)} · instance ${request.peer.name} (${shortId(request.peer.id)})`,
	];
	if (request.note !== null) lines.push(indent(request.note, "  "));
	const { confirmation } = request;
	if (confirmation !== null) {
		lines.push(
			`  digits to give: ${bold(confirmation)}`,
			`  ${dim("Give them to the person who asked, over a call or in person, only if you want them linked. They enter them on their instance; nothing here sends them. Until they arrive, and until you accept, that instance gets nothing.")}`,
		);
	}
	if (request.confirmed) lines.push(`  ${request.status === "accepted" ? "the digits arrived: the link is in effect" : "the digits arrived: accepting links the two at once"}`);
	if (request.wrong_tries > 0) {
		lines.push(`  ${bold(count(request.wrong_tries, "wrong try", "wrong tries"))} so far; at five the request is declined and they have to ask again`);
	}
	return lines.join("\n");
}

async function instance(ctx: Context): Promise<void> {
	const knowd = await ctx.knowd();
	const info = await knowd.request({ op: "instance.get" });
	const url = info.id === null ? null : (await knowd.request({ op: "peer.url" })).url;
	ctx.show({ ...info, url }, () => instanceText(info, url));
}

function instanceText(info: InstanceInfo, url: string | null): string {
	if (info.id === null) {
		return [
			`This instance ${bold("cannot be linked")}: it has no id, because no link endpoint has ever attached to knowd.`,
			"Start one on this machine (`know-link run`) and give knowd its secret; docs/collaboration.md, \"Running a linked instance\", has the steps.",
		].join("\n");
	}
	const lines = [
		`${bold(info.name ?? "(unnamed)")}  ${info.linked ? "link endpoint attached" : `${bold("link endpoint NOT attached")}: nothing reaches or leaves this instance until \`know-link run\` is up`}`,
		`  id        ${info.id}`,
		`  directly  ${info.hints.length === 0 ? "no address known" : info.hints.join(", ")}`,
		`  relays    ${info.relays.length === 0 ? "none: reachable only where the addresses above are" : info.relays.join(", ")}`,
	];
	if (url !== null) {
		lines.push(
			`  address   ${url}`,
			"",
			dim("The address grants nothing: whoever opens it (`know connect`) asks, and you decide (`know contacts`). `know invite` makes a URL that carries access."),
			dim("`know-link name <name>` changes what this instance calls itself."),
		);
	}
	return lines.join("\n");
}

async function instanceUrl(ctx: Context, input: Input): Promise<void> {
	const principal = input.optionalArg("principal");
	const knowd = await ctx.knowd();
	const result = await knowd.request({ op: "peer.url", principal });
	ctx.show(result, () =>
		[
			result.url,
			"",
			`The address of ${principal === undefined ? "this instance" : principal}. It grants nothing: whoever opens it with \`know connect\` asks${principal === undefined ? " to be linked" : " to reach it"}, and you accept or decline with \`know contacts\`. It can be handed out freely and does not run out.`,
		].join("\n"),
	);
}

async function peersList(ctx: Context): Promise<void> {
	const knowd = await ctx.knowd();
	const peers = await knowd.request({ op: "peer.list" });
	ctx.show(peers, () =>
		listing(
			peers.map(peerBlock),
			"This instance is linked with no other. `know invite --mine` makes a URL for another instance of your own, `know invite --agent <agent>` one for somebody else; `know connect <url>` opens one you were given.",
			"\n",
		),
	);
}

/** How many log lines `know peers show` ends with. */
const SHOWN_LOG = 10;

async function peersShow(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const peer = findPeer(await knowd.request({ op: "peer.list" }), input.arg("peer"));
	const log = await knowd.request({ op: "peer.log", peer: peer.id, limit: SHOWN_LOG });
	const known = (await knowd.request({ op: "principal.list" })).filter(principal => principal.home === peer.id);
	// Asked of the peer itself, which may be away; the rest is still worth showing.
	const theirs: { granted: Granted | null } | { unknown: string } =
		peer.status !== "accepted"
			? { unknown: "it is not linked yet" }
			: await knowd.request({ op: "peer.granted", peer: peer.id }).then(
					granted => ({ granted }),
					(err: unknown) => ({ unknown: (err instanceof Error ? err.message : String(err)).split("\n")[0] ?? "" }),
				);
	ctx.show({ ...peer, known, log, granted: "granted" in theirs ? theirs.granted : undefined }, () => {
		const grants = input.on("all") ? peer.grants : peer.grants.filter(grant => grant.live);
		const ended = peer.grants.length - grants.length;
		const parts = [peerBlock(peer), "granted" in theirs ? grantedText(theirs.granted, peer.name) : `What you may do on ${peer.name} could not be asked: ${theirs.unknown}`];
		if (peer.tier !== "mine" || peer.grants.length > 0) {
			parts.push(
				[
					listing(grants.map(grant => grantBlock(grant, peer.name)), peer.tier === "mine" ? "No grants in force; it needs none." : "No grants in force.", "\n"),
					...(ended > 0 ? [dim(`${count(ended, "grant")} that ended not shown; --all shows them.`)] : []),
				].join("\n"),
			);
		}
		parts.push(
			known.length === 0
				? `None of its principals are known here yet: \`know peers agents ${peer.name}\` asks it which it lets you see.`
				: `Its principals known here: ${known.map(principal => principal.handle).join(", ")}\n${dim(`\`know peers agents ${peer.name}\` asks it for all it lets you see; \`know message <one of them> <text>\` writes to one.`)}`,
		);
		parts.push(
			log.length === 0
				? "It has asked nothing of this instance yet."
				: `What it asked of this instance, newest first:\n${log.map(entry => `  ${logLine(entry)}`).join("\n")}${log.length >= SHOWN_LOG ? `\n${dim(`  \`know peers log ${peer.name}\` shows more.`)}` : ""}`,
		);
		return parts.join("\n\n");
	});
}

async function peersAccept(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const peer = await knowd.request({
		op: "peer.accept",
		peer: input.arg("peer"),
		tier: input.on("mine") ? "mine" : undefined,
		name: input.text("name"),
	});
	ctx.show(peer, () => `Accepted.\n${peerBlock(peer)}`);
}

/** The requesting side enters the digits the other instance's owner gave the person here. */
async function peersConfirm(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const result = await knowd.request({ op: "peer.confirm", peer: input.arg("peer"), code: input.arg("digits").replace(/\s+/g, "") });
	ctx.show(result, () => {
		const { peer } = result;
		if (!result.linked) {
			return `The digits were right. ${peer.name} has not accepted the request yet; the link takes effect when its owner does (\`know peers\` shows it).\n${peerBlock(peer)}`;
		}
		return [`The digits were right and ${bold(peer.name)} had accepted: the two are linked.`, grantedText(result.granted, peer.name), peerBlock(peer)].join("\n");
	});
}

async function peersRename(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const ref = input.arg("peer");
	let name = input.optionalArg("name");
	if (name === undefined) {
		// No name given: take over what the instance calls itself now.
		const [before] = (await knowd.request({ op: "peer.list" })).filter(candidate => candidate.id === ref || candidate.name === ref || candidate.id.startsWith(ref));
		if (before === undefined) throw new UsageError(`No linked instance is ${ref}; \`know peers\` lists them with the names to use.`);
		if (before.missing.includes("instance.name")) {
			throw new UsageError(
				`${before.name} does not do \`instance.name\`: it runs an older build of Know, which never says what it calls itself, so there is nothing to take over. Give the name to use, or update that instance.`,
			);
		}
		if (before.given_name === before.name) throw new UsageError(`${before.name} already has the name it calls itself by. Give a name to change it to something else.`);
		name = before.given_name;
	}
	const peer = await knowd.request({ op: "peer.set", peer: ref, name });
	ctx.show(peer, () => `It is called ${peer.name} here now, and its people and agents are named with it (\`@<user>:${peer.name}\`, \`<project>@${peer.name}\`).\n${peerBlock(peer)}`);
}

async function peersTier(ctx: Context, input: Input): Promise<void> {
	const tier = choice(TIERS, input.arg("tier"));
	if (tier === undefined) throw new UsageError("<tier> is `mine` (your own instance: it may do everything here) or `peer` (someone else's: it may do what it is granted).");
	const knowd = await ctx.knowd();
	const peer = await knowd.request({ op: "peer.set", peer: input.arg("peer"), tier });
	ctx.show(peer, () => peerBlock(peer));
}

async function peersRemove(ctx: Context, input: Input): Promise<void> {
	const ref = input.arg("peer");
	await ctx.confirm(`Unlink ${ref}? Its grants end, nothing it sends is acted on, and nothing is sent to it. Its principals and what they wrote here stay.`);
	const knowd = await ctx.knowd();
	const result = await knowd.request({ op: "peer.remove", peer: ref });
	ctx.show(result, () => (result.removed ? `Unlinked ${ref}. It learns of it when it next asks something of this instance.` : `${ref} was not linked; nothing was changed.`));
}

function cardBlock(card: RemoteCard, ids: boolean): string {
	const state = card.online ? `online${card.status === null ? "" : `, ${card.status}${card.detail === null ? "" : `: ${card.detail}`}`}` : `offline${card.last_seen === null ? "" : `, last seen ${when(card.last_seen)}`}`;
	const reach = card.reachable ? "you may reach it" : "listed only: writing to it asks its owner first";
	const lines = [`${bold(card.handle)}  ${state} · ${reach}`];
	if (card.description !== null) lines.push(`  ${card.description}`);
	if (ids) lines.push(`  ${dim(`id ${card.id}`)}`);
	return lines.join("\n");
}

async function peersAgents(ctx: Context, input: Input): Promise<void> {
	const ref = input.arg("peer");
	const knowd = await ctx.knowd();
	const cards = await knowd.request({ op: "peer.directory", peer: ref, text: input.optionalArg("filter") });
	ctx.show(cards, () =>
		[
			listing(cards.map(card => cardBlock(card, input.on("ids"))), `${ref} lets this instance see none of its principals${input.optionalArg("filter") === undefined ? "" : " that match"}.`, "\n"),
			...(cards.length > 0 ? [dim("They are known here now: `know message <handle> <text>` writes to one. Whether it goes through is for that instance to say.")] : []),
		].join("\n\n"),
	);
}

async function peersLog(ctx: Context, input: Input): Promise<void> {
	const limit = input.number("limit") ?? 100;
	const knowd = await ctx.knowd();
	const log = await knowd.request({ op: "peer.log", peer: input.optionalArg("peer"), before: input.number("before"), limit });
	ctx.show(log, () => {
		const oldest = log.at(-1);
		const older = oldest !== undefined && log.length >= limit ? ` Older: --before ${oldest.seq}` : "";
		return [listing(log.map(logLine), "No linked instance has asked anything of this one.", "\n"), dim(`${count(log.length, "request")}, newest first.${older}`)].join("\n\n");
	});
}

/** `--valid-for`: how long an invite can be redeemed, in seconds; null for until revoked; undefined when not given. */
function redeemableFor(value: string | undefined): number | null | undefined {
	if (value === undefined) return undefined;
	if (value === "forever") return null;
	const ms = durationMs(value);
	if (ms === null) throw new UsageError(`--valid-for takes how long the URL can be redeemed, e.g. 30m, 12h or 7d, or \`forever\` for until you revoke it; got \`${value}\`.`);
	return ms / 1000;
}

async function invite(ctx: Context, input: Input): Promise<void> {
	const mine = input.on("mine");
	const policy = policyOf(input);
	const granting = ["agent", "no-contact", "read", "write", "write-mode", "tasks", "expires", "per-principal"].filter(flag => input.on(flag) || input.texts(flag).length > 0);
	if (mine && granting.length > 0) {
		throw new UsageError(`--mine is for another instance of your own, which may do everything here for good: it does not go with --${granting[0]}. Leave --mine out to invite someone else's instance to just that.`);
	}
	// A URL that names one agent takes whoever opens it straight to that agent.
	const one = policy.contact && Array.isArray(policy.agents) && policy.agents.length === 1 ? policy.agents[0] : undefined;
	const knowd = await ctx.knowd();
	const short = input.on("short");
	const made = await knowd.request({
		op: "invite.create",
		tier: mine ? "mine" : "peer",
		principal: one,
		...(mine ? {} : policy),
		per_principal: input.on("per-principal"),
		uses: input.number("uses"),
		valid_for: redeemableFor(input.text("valid-for")),
		note: input.text("note"),
		short,
	});
	ctx.show(made, () => {
		const issued = made.invite;
		const tail = `It is ${redeemable(issued)}. This is the only copy of the URL: it cannot be shown again. \`know invites revoke ${issued.id}\` takes it back.`;
		const { code } = issued;
		const head = [
			made.url,
			...(code === null
				? short
					? ["", "This knowd made no pairing code for it: only the URL links."]
					: []
				: [
						"",
						`Pairing code: ${bold(code)}`,
						"It stands for the URL, short enough to read out or type. On the other instance: know connect --code <code> --instance <this instance's id> (`know instance` here shows the id; `know discovery found` there lists the instances it can see).",
						...(made.code_url === undefined
							? []
							: [
									`As one link instead of digits: ${made.code_url}`,
									"That URL carries the code rather than the token, so it runs out with the code. An instance older than this one reads it as a plain address and asks to be linked without an invite, which its owner then has to accept by hand.",
								]),
						`The code works ${issued.code_until === null ? "for ten minutes at most" : `until ${when(issued.code_until)}`}, whatever the URL allows, and a few wrong tries end the invite. Whoever has the code and can find this instance is in: say it only to whom it is for.`,
					]),
		];
		if (issued.tier === "mine") {
			return [
				...head,
				"",
				"For another instance of your own. On that instance, run:",
				"  know connect '<the URL above>' --mine",
				`That instance may then do ${EVERYTHING}; and with --mine there, this one may do the same on it.`,
				tail,
			].join("\n");
		}
		const may = allowances(issued);
		return [
			...head,
			"",
			`For someone else's instance${issued.principal === null ? "" : `, to reach ${issued.principal.handle}`}. They, or an agent of theirs they hand it to, open it with:`,
			"  know connect '<the URL above>'",
			...(may.length === 0
				? ["It links their instance with this one and grants nothing: it may do nothing here until you say (`know grants add`)."]
				: [
						`${issued.per_principal ? "The one agent or person that redeems it" : "Every agent and person of the instance that redeems it"} may then:`,
						...may.map(line => `  - ${line}`),
						`The access lasts ${lasting(issued)}.`,
					]),
			tail,
		].join("\n");
	});
}

async function invitesList(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const all = await knowd.request({ op: "invite.list" });
	const invites = input.on("all") ? all : all.filter(candidate => candidate.usable);
	ctx.show(invites, () => {
		const hidden = all.length - invites.length;
		return [
			listing(invites.map(inviteBlock), "No invite can be redeemed right now. `know invite` makes one.", "\n"),
			...(hidden > 0 ? [dim(`${count(hidden, "invite")} used up, expired or revoked not shown; --all shows them.`)] : []),
		].join("\n\n");
	});
}

async function invitesRevoke(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const revoked = await knowd.request({ op: "invite.revoke", id: await inviteId(knowd, input.arg("id")) });
	ctx.show(
		revoked,
		() =>
			`Revoked: the URL links nobody any more.${revoked.used > 0 ? ` It was redeemed ${count(revoked.used, "time")}, and what that granted stays: \`know grants\` lists it, \`know grants revoke\` ends it.` : ""}\n${inviteBlock(revoked)}`,
	);
}

async function connect(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const url = input.optionalArg("url");
	const code = input.text("code");
	const at = input.text("instance");
	const rest = { tier: input.on("mine") ? ("mine" as const) : undefined, note: input.text("note") };
	let result: Results["peer.connect"];
	if (code === undefined) {
		if (url === undefined) throw new UsageError("Give the URL you were handed, or a pairing code with the instance it is for: know connect --code ABCD-EFGH --instance <instance id>.");
		if (at !== undefined) throw new UsageError("--instance says which instance a pairing code is for: give it with --code. A URL names its instance itself.");
		result = await knowd.request({ op: "peer.connect", url, ...rest });
	} else {
		if (url !== undefined) throw new UsageError("Give the URL or --code, not both: each is an invite of its own.");
		if (at === undefined) {
			throw new UsageError("A pairing code names no instance: say which one it is for with --instance <instance id>. `know discovery found` lists the instances this one can see; the code's owner reads the id from `know instance`.");
		}
		const typed = code.replace(/[^0-9a-z]/gi, "").toUpperCase();
		if (typed.length !== 8) throw new UsageError(`A pairing code has eight characters, shown as ABCD-EFGH; got \`${code}\`.`);
		result = await knowd.request({ op: "peer.connect", code: `${typed.slice(0, 4)}-${typed.slice(4)}`, instance: at, hints: given(input.texts("hint")), ...rest });
	}
	const name = input.text("name");
	if (name !== undefined && name !== result.peer.name) {
		const peer = await knowd.request({ op: "peer.set", peer: result.peer.id, name });
		// Handles carry the instance's name: what was answered before the name changed is read again.
		const named = result.principal;
		const principal = named === null ? null : ((await knowd.request({ op: "principal.list" })).find(candidate => candidate.id === named.id) ?? named);
		const granted = result.accepted ? await knowd.request({ op: "peer.granted", peer: peer.id }).catch(() => result.granted) : null;
		result = { ...result, peer, principal, granted };
	}
	ctx.show(result, () => {
		const { peer, principal } = result;
		const lines: string[] = [];
		if (!result.accepted) {
			lines.push(
				`Asked ${bold(peer.name)}${principal === null ? " to be linked" : ` to reach ${principal.handle}`}. The request carries no invite, so its owner has to accept first; nothing can be sent until then.`,
				`\`know peers\` shows when it is linked.${principal === null ? "" : ` Then: know message ${principal.handle} <text>`}`,
			);
			if (result.confirm) {
				lines.push(
					`${bold(`${peer.name} also wants a confirmation code`)}: its owner has six digits for you and gives them to you over a call or in person. When you have them: know peers confirm ${peer.name} <digits>`,
					"The digits come from them, never from here, and the link takes effect only once they are entered and the request is accepted. Five wrong tries close the request, and you have to ask again.",
				);
			}
		} else {
			lines.push(`Linked with ${bold(peer.name)}.`);
			if (principal !== null) lines.push(`${principal.handle} is known here now: know message ${principal.handle} <text>`);
			else lines.push(`\`know peers agents ${peer.name}\` shows which of its agents it lets you see.`);
			lines.push(grantedText(result.granted, peer.name));
		}
		lines.push(
			peer.tier === "mine"
				? `Here, ${peer.name} is yours: it may do ${EVERYTHING}.`
				: `Here, ${peer.name} is someone else's: it may do nothing on this instance until you grant it something (\`know grants add ${peer.name} ...\`). If it is an instance of your own: know peers tier ${peer.name} mine`,
			dim(
				peer.id.startsWith(peer.name)
					? `It has no name here yet, since an address does not carry one: \`know peers rename ${peer.name} <name>\` gives it one (or --name with this command), and its people and agents are then named with it (\`@<user>:<name>\`, \`<project>@<name>\`).`
					: `It is called ${peer.name} here; \`know peers rename ${peer.name} <name>\` changes that.`,
			),
		);
		return lines.join("\n");
	});
}

/** Who `know grants add` is for: a peer, or one remote principal with the peer it belongs to. */
async function grantee(knowd: Client, whom: string): Promise<{ peer: string; principal: string | undefined }> {
	const isId = isUuid(whom);
	if (!isId && !/[/@]/.test(whom)) return { peer: whom, principal: undefined };
	// A principal of a linked instance names that instance: `api@acme`, `@dana:acme/api`.
	const instance = isId ? null : instanceOf(whom);
	if (instance !== null) return { peer: instance, principal: whom };
	const found = (await knowd.request({ op: "address.resolve", address: whom })).principal;
	if (found.home === null) {
		throw new UsageError(`${found.handle} is a principal of this instance. A grant is for a linked instance or one of its principals (\`api@acme\`, \`@dana:acme/api\`); what a local agent may read is a matter of scopes (\`know scopes grant\`).`);
	}
	return { peer: found.home, principal: found.id };
}

async function grantsList(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const peers = await knowd.request({ op: "peer.list" });
	const only = input.text("peer");
	const chosen = only === undefined ? peers : [findPeer(peers, only)];
	const grants = chosen.flatMap(peer => peer.grants.filter(grant => input.on("all") || grant.live).map(grant => ({ grant, peer })));
	ctx.show(
		grants.map(({ grant }) => grant),
		() => {
			const mine = chosen.filter(peer => peer.tier === "mine").map(peer => peer.name);
			const ended = chosen.reduce((sum, peer) => sum + peer.grants.length, 0) - grants.length;
			return [
				listing(grants.map(({ grant, peer }) => grantBlock(grant, peer.name)), "No grants are in force.", "\n"),
				...(mine.length > 0 ? [dim(`Yours, and so in need of no grant: ${mine.join(", ")}. They may do everything here.`)] : []),
				...(ended > 0 ? [dim(`${count(ended, "grant")} that ended not shown; --all shows them.`)] : []),
			].join("\n\n");
		},
	);
}

async function grantsAdd(ctx: Context, input: Input): Promise<void> {
	const policy = policyOf(input);
	if (policy.agents === undefined && policy.read === undefined && policy.write === undefined) {
		throw new UsageError("Say what to grant: --agent, --read or --write (`know grants add --help` says what each means).");
	}
	const knowd = await ctx.knowd();
	const { peer, principal } = await grantee(knowd, input.arg("whom"));
	const peers = await knowd.request({ op: "peer.list" });
	// A grant to an instance that is not linked yet is in force the moment it is accepted, with nobody asked again.
	const ref = peer.toLowerCase();
	const waiting = peers.find(candidate => candidate.status !== "accepted" && (candidate.id === ref || candidate.name === ref || candidate.id.startsWith(ref)));
	if (waiting !== undefined) {
		const why =
			waiting.status === "pending"
				? `it asked to be linked and nobody here has answered yet (\`know contacts\` shows the request; \`know contacts accept <id>\` answers it)`
				: "its owner has not answered this instance's request to be linked yet";
		await ctx.confirm(
			`${waiting.name} is not linked yet: ${why}. This grant is recorded now and is in force the moment that instance is accepted, without anyone being asked again. Grant it on those terms?`,
		);
	}
	const grant = await knowd.request({ op: "peer.grant", peer, principal, when_accepted: waiting !== undefined, ...policy });
	const name = peers.find(candidate => candidate.id === grant.peer)?.name ?? waiting?.name ?? peer;
	ctx.show(grant, () =>
		[
			waiting === undefined
				? `Granted. \`know grants revoke ${grant.id}\` ends it.`
				: `Granted, and in force the moment ${name} is accepted; until then it allows nothing. \`know grants revoke ${grant.id}\` ends it.`,
			grantBlock(grant, name),
		].join("\n"),
	);
}

async function grantsRevoke(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const grant = await knowd.request({ op: "peer.revoke", grant: await grantId(knowd, input.arg("id")) });
	const name = (await knowd.request({ op: "peer.list" })).find(candidate => candidate.id === grant.peer)?.name ?? shortId(grant.peer);
	ctx.show(grant, () => `Revoked: what only this grant allowed is refused from now on.\n${grantBlock(grant, name)}`);
}

async function contactsList(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const requests = await knowd.request({ op: "contact.list", status: input.on("all") ? "all" : "pending" });
	ctx.show(requests, () => listing(requests.map(contactBlock), input.on("all") ? "No instance has asked for anything yet." : "No requests are waiting for an answer.", "\n"));
}

async function contactsAccept(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const request = await knowd.request({ op: "contact.resolve", id: await requestId(knowd, input.arg("id")), accept: true, ...lifetime(input.text("expires")) });
	ctx.show(request, () => {
		const held =
			request.confirmation !== null && !request.confirmed
				? ` It is not linked yet: it is waiting for the digits ${bold(request.confirmation)}, which you give to the person who asked. Until they enter them, that instance gets nothing.`
				: "";
		const what =
			request.from === null || request.to === null
				? `${request.peer.name} is linked with this instance. It may do nothing here until you grant it something (\`know grants add ${request.peer.name} ...\`).`
				: `${request.from.handle} may start conversations with ${request.to.handle} from now on (\`know grants\` shows the grant, \`know grants revoke\` ends it).`;
		return `Accepted: ${what}${held} Its instance was told.\n${contactBlock(request)}`;
	});
}

async function contactsDecline(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const request = await knowd.request({ op: "contact.resolve", id: await requestId(knowd, input.arg("id")), accept: false });
	ctx.show(request, () => `Declined: nothing was granted.\n${contactBlock(request)}`);
}

function discoveryText(result: { listed_default: boolean; cards: readonly DiscoveryCard[] }): string {
	const fallback = result.listed_default ? "listed" : "hidden";
	const blocks = result.cards.map(card => {
		const listed = card.listed ?? result.listed_default;
		const head = `${bold(card.principal.handle)}  ${listed ? "listed" : "hidden"}${card.listed === null ? dim(" (by the default)") : ""}`;
		return card.description === null ? head : `${head}\n  ${card.description}`;
	});
	return [
		`By default the principals of this instance are ${bold(fallback)}${result.listed_default ? ": every linked instance sees them." : ": a linked instance sees only those you publish, and those a grant lets it reach."}`,
		listing(blocks, "This instance has no principals yet.", "\n"),
		dim("Being listed grants nothing: a linked instance sees the agent with its description and what it is doing, and may ask to contact it (`know contacts`)."),
	].join("\n\n");
}

async function discoveryList(ctx: Context): Promise<void> {
	const knowd = await ctx.knowd();
	const result = await knowd.request({ op: "discovery.list" });
	ctx.show(result, () => discoveryText(result));
}

function discoverySet(listed: boolean | null): (ctx: Context, input: Input) => Promise<void> {
	return async (ctx, input) => {
		const knowd = await ctx.knowd();
		const result = await knowd.request({ op: "discovery.set", principal: input.arg("principal"), listed, description: input.text("description") });
		ctx.show(result, () => discoveryText(result));
	};
}

async function discoveryDefault(ctx: Context, input: Input): Promise<void> {
	const setting = choice(LISTINGS, input.arg("setting"));
	if (setting === undefined) throw new UsageError("<setting> is `listed` or `hidden`: what applies to every principal that was neither published nor hidden itself.");
	const knowd = await ctx.knowd();
	const result = await knowd.request({ op: "discovery.set", listed: setting === "listed" });
	ctx.show(result, () => discoveryText(result));
}

const ID_FLAG = { name: "ids", kind: "boolean", description: "Show each principal's id (a UUID) under its handle." } as const;
const ALL_GRANTS = { name: "all", kind: "boolean", description: "Grants that were revoked or have expired too." } as const;
export const LINKING: readonly Command[] = [
	{
		path: ["instance"],
		summary: "Show this instance: its name and id, whether its link endpoint is up, how it is reached, and its address.",
		details:
			"An instance is one knowd with its knowledge base. It can be linked with others through `know-link`, a process that runs beside knowd and holds the instance's key; the id is the public half of that key, so an address cannot lead to an impostor.\n\nLinked instances are `know peers`. `know invite` and `know connect` link them.",
		run: instance,
	},
	{
		path: ["instance", "url"],
		summary: "Print the `know://` address of this instance, or of one agent or person here. It grants nothing and can be handed out freely.",
		details:
			"Whoever opens the address with `know connect` asks: to be linked, or with a principal named to reach that principal. The request waits for you (`know contacts`). To hand out a URL that carries access instead, so that nobody has to wait, use `know invite`.",
		args: [{ name: "principal", description: `Whose address instead of the instance's: ${PRINCIPAL_FORMS}.`, optional: true }],
		run: instanceUrl,
	},
	{
		path: ["peers"],
		summary: "List the instances this one is linked with: whose each is, whether it is connected, and what it may do here.",
		details:
			"A peer is `mine` (another instance of yours: it may do everything here, for good) or someone else's (it may do what you granted it and nothing more: `know grants`). One that asked to be linked and waits for your answer is shown as such; so is one you asked.",
		run: peersList,
	},
	{
		path: ["peers", "show"],
		summary: "Show one linked instance: what it may do here (its grants), what it lets you do there, which of its principals are known here, and what it last asked of this instance.",
		details: "What it lets you do there is asked of the instance itself, so it follows what its owner granted, revoked or let expire since you linked; when it cannot be reached that part says so and the rest is shown.",
		args: [PEER],
		flags: [ALL_GRANTS],
		run: peersShow,
	},
	{
		path: ["peers", "accept"],
		summary: "Accept an instance that asked to be linked, or authorise one ahead of its first contact by its full id.",
		details: "Accepted without --mine it is someone else's and may do nothing here until granted (`know grants add`). `know contacts accept` does the same for a request and also grants what was asked for.",
		args: [PEER],
		flags: [
			{ name: "mine", kind: "boolean", description: `It is another instance of your own: it may do ${EVERYTHING}.` },
			{ name: "name", kind: "string", value: "name", description: "What to call it here, instead of a name made from what it calls itself." },
		],
		run: peersAccept,
	},
	{
		path: ["peers", "confirm"],
		summary: "Enter the digits the other instance's owner gave you, for a request of yours that waits for them.",
		details:
			"When you ask an instance to be linked without an invite and it asks for a confirmation code, its owner has six digits for you. They give them to you themselves, over a call or in person; nothing carries them between the instances. Enter them here and your instance sends them to theirs.\n\nThe link takes effect once the digits are right and their owner has accepted the request, in either order. Wrong digits are refused without saying what is right, and at five wrong tries the request is closed: ask again with `know connect`, which makes a new request with new digits.\n\nOnly you can do this, not an agent: the digits are yours and are never shown to one.",
		args: [PEER, { name: "digits", description: "The digits they gave you; spaces are ignored." }],
		run: peersConfirm,
	},
	{
		path: ["peers", "rename"],
		summary: "Change what a linked instance is called here, and with it the `@<name>` of its principals' handles.",
		details:
			"The name is yours, not the other instance's: it never changes because that instance renamed itself, so an address that resolves here goes on resolving to the same instance. Left out, the name becomes what the instance calls itself now (`know peers` shows both when they differ), which is also how you take over a name after it renamed itself. A name another linked instance already has is refused: rename that one first.",
		args: [PEER, { name: "name", description: "The new name: lowercase letters, digits, `.`, `_` or `-`. Left out: what the instance calls itself now.", optional: true }],
		run: peersRename,
	},
	{
		path: ["peers", "tier"],
		summary: "Say whose a linked instance is: `mine` (it may do everything here) or `peer` (it may do what it is granted).",
		details:
			"`mine` is your word, given on each side: nothing proves to an instance that the other belongs to the same person. Say it only of instances you run. Back to `peer`, the instance keeps the grants it has and loses everything else.",
		args: [PEER, { name: "tier", description: "`mine` or `peer`." }],
		run: peersTier,
	},
	{
		path: ["peers", "remove"],
		summary: "Unlink an instance: its grants end, nothing it sends is acted on, nothing is sent to it. Also turns away one that asked.",
		args: [PEER],
		run: peersRemove,
	},
	{
		path: ["peers", "agents"],
		summary: "Ask a linked instance which of its agents and people it lets you see, with what each is for and is doing.",
		details:
			"Those it has published, and those a grant of its lets this instance reach. Each one shown becomes known here and can be named wherever a principal is, by address or by the handle shown: `know message @dana:laptop/api <text>`, `know message api@laptop <text>`.",
		args: [PEER, { name: "filter", description: "Only those whose handle or description contains this.", optional: true }],
		flags: [ID_FLAG],
		run: peersAgents,
	},
	{
		path: ["peers", "log"],
		summary: "Show what linked instances asked of this one, newest first: every use of a grant and every refusal, with the reason.",
		args: [{ ...PEER, description: `Only what this instance asked. ${PEER.description}`, optional: true }],
		flags: [{ name: "before", kind: "integer", value: "seq", description: "Only what came before this entry (its `#` number)." }, limitFlag(500, 100)],
		run: peersLog,
	},

	{
		path: ["invite"],
		summary: "Make a `know://` URL that links another instance with this one and carries what it may do here. Hand the URL over; whoever opens it is in.",
		details: [
			"Two cases.",
			"Another instance of your own: `know invite --mine`, and on that instance `know connect '<url>' --mine`. The two then trust each other with everything, and the agents on each reach those on the other.",
			"Someone else's instance: say what it may do, and for how long. `know invite --agent api --expires 8h` lets whoever opens the URL talk to that one agent (the main agent of the project api) for eight hours and nothing else. They can hand the URL to an agent of theirs, which opens it the same way. With no grant flags the URL links the instances and grants nothing.",
			GRANT_NOTE,
			"The URL is printed once, alone on the first line, and is the only copy: knowd keeps a hash of its token. Anyone who has it can redeem it while it is redeemable (--uses, --valid-for), so send it the way you would send a password. `know invites` lists the invites; `know invites revoke` stops one being redeemed.",
			"To give out an address that grants nothing, so that whoever uses it has to ask: `know instance url`.",
		].join("\n\n"),
		flags: [
			{ name: "mine", kind: "boolean", description: `For another instance of your own: it may do ${EVERYTHING}. Not with the grant flags.` },
			...policyFlags(
				"How long the access lasts: counted from when the invite is redeemed (30m, 8h, 7d, 2w), or the date or time it ends (2026-12-24, 2026-12-24T18:00). Until revoked when not given.",
			),
			{
				name: "per-principal",
				kind: "boolean",
				description: "The access is for the one agent or person that redeems the invite, not for everyone on their instance.",
			},
			{ name: "uses", kind: "integer", value: "n", description: "How many times it can be redeemed, 1 to 1000; once when not given." },
			{ name: "valid-for", kind: "string", value: "duration|forever", description: "How long the URL can be redeemed: 30m, 12h, 7d, or `forever` for until revoked. A day when not given." },
			{ name: "note", kind: "text", value: "text", description: "What it is for or whom it went to; shown in `know invites`." },
			{
				name: "short",
				kind: "boolean",
				description: "Also make a pairing code (ABCD-EFGH) that stands for the URL, to read out or type: `know connect --code`. It works for ten minutes at most.",
			},
		],
		run: invite,
	},
	{
		path: ["invites"],
		summary: "List the invites that can still be redeemed: what each grants, how often, and until when.",
		details: "The URLs themselves are not kept and cannot be shown again; an invite that went missing is revoked and made anew.",
		flags: [{ name: "all", kind: "boolean", description: "Invites that are used up, expired or revoked too." }],
		run: invitesList,
	},
	{
		path: ["invites", "revoke"],
		summary: "Stop an invite being redeemed. What it already granted stays until that grant is revoked (`know grants revoke`).",
		args: [{ name: "id", description: "The invite's id, or the start of it (`know invites`)." }],
		run: invitesRevoke,
	},
	{
		path: ["connect"],
		summary: "Open a `know://` URL someone handed you: link this instance with the one it names, and get to the agent it names.",
		details:
			"With an invite in the URL the instances are linked at once. Without one, the other instance records the request and its owner decides; `know peers` shows when it is linked. When the URL names an agent or person, that principal is known here afterwards (`api@laptop`, `@dana:laptop`): `know message` writes to it.\n\nA pairing code (`know invite --short` on the other instance) is an invite short enough to read out or type: `know connect --code ABCD-EFGH --instance <id>`. It names no instance, so you say which: its id, as `know discovery found` here or `know instance` there shows it.\n\nWithout an invite or a code, a six-digit confirmation code is printed. It depends on the two instances and nothing else, and the other side sees the same digits beside your request. When its owner asks, read yours to them over a call or in person: that is how they know the request came from you and not from someone else who has the address.\n\nLinking says nothing about what the other instance may do here: that is nothing, until you grant it something (`know grants add`) or say it is your own (--mine).",
		args: [{ name: "url", description: "The URL, quoted: it contains `?` and `&`. Left out with --code.", optional: true }],
		flags: [
			{ name: "mine", kind: "boolean", description: `The other instance is your own: it may do ${EVERYTHING}.` },
			{ name: "name", kind: "string", value: "name", description: "What to call the instance here, and so the `@<name>` of its agents' handles. Otherwise a name made from what it calls itself, or the start of its id when the URL is a bare address." },
			{ name: "note", kind: "text", value: "text", description: "For a URL without an invite: what the other instance's owner is shown with your request." },
			{ name: "code", kind: "string", value: "code", description: "A pairing code in place of the URL, as `know invite --short` printed it there: ABCD-EFGH. With --instance." },
			{ name: "instance", kind: "string", value: "id", description: "With --code: the id of the instance the code is for (64 hex characters)." },
			{
				name: "hint",
				kind: "string",
				value: "address",
				many: true,
				description: "With --code: where to dial that instance, when this one has not found it on the network (`know instance` there shows its addresses under `directly`).",
			},
		],
		run: connect,
	},

	{
		path: ["grants"],
		summary: "List what linked instances may do here: every grant in force, for whom, and until when.",
		details: GRANT_NOTE,
		flags: [{ name: "peer", kind: "string", value: "peer", description: `Only the grants of this instance. ${PEER.description}` }, ALL_GRANTS],
		run: grantsList,
	},
	{
		path: ["grants", "add"],
		summary: "Grant a linked instance, or one agent or person of it, something here.",
		details: `E.g. \`know grants add acme --agent api --expires 8h\`: everyone on acme may talk to api for eight hours. \`know grants add webapp@acme --read 'api/*'\`: that one agent may read the api entries until revoked.\n\nAn instance that is not linked yet (it asked, or it has not answered this instance's request) is granted only after you say so: such a grant is in force the moment it is accepted, with nobody asked again. Accepting it first (\`know contacts accept <id>\`) is the plain way round.\n\n${GRANT_NOTE}`,
		args: [
			{
				name: "whom",
				description: "A linked instance (its name here, its id or the start of it), for all of its principals; or one of its principals, by address (`@dana:acme/api`), handle (`api@acme`) or id, for that one alone.",
			},
		],
		flags: policyFlags("How long it lasts from now (30m, 8h, 7d, 2w), or the date or time it ends (2026-12-24, 2026-12-24T18:00). Until revoked when not given."),
		run: grantsAdd,
	},
	{
		path: ["grants", "revoke"],
		summary: "End a grant now. Conversations it opened stop accepting the other instance's messages.",
		args: [{ name: "id", description: "The grant's id, or the start of it (`know grants`)." }],
		run: grantsRevoke,
	},

	{
		path: ["contacts"],
		summary: "List the requests from other instances that wait for your answer: to be linked, or to reach an agent here.",
		details:
			"A request arrives when someone opens an address of yours that carries no invite (`know instance url`), or when a principal of a linked instance writes to an agent here that no grant lets it reach.\n\nWhen this instance asks for a confirmation code (`know pairing set --confirm on`), a request to be linked carries six digits for you to give to the person who asked, over a call or in person, if you want them linked. They enter them on their instance; nothing here sends them. The link takes effect once you have accepted and their digits have arrived, in either order, and each request shows which of the two is still missing.",
		flags: [{ name: "all", kind: "boolean", description: "Answered requests too." }],
		run: contactsList,
	},
	{
		path: ["contacts", "accept"],
		summary: "Accept a request: the instance is linked if it was not, and whoever asked may start conversations with the agent asked for.",
		details:
			"That is all it grants: contact with that one principal, for the one that asked. `know grants add` grants more.\n\nA request that asks for a confirmation code is accepted and then waits: nothing reaches that instance until the person who asked enters the digits shown with the request.",
		args: [{ name: "id", description: "The request's id, or the start of it (`know contacts`)." }],
		flags: [{ name: "expires", kind: "string", value: "time", description: "How long the contact lasts from now (30m, 8h, 7d), or the date or time it ends. Until revoked when not given." }],
		run: contactsAccept,
	},
	{
		path: ["contacts", "decline"],
		summary: "Decline a request: nothing is granted.",
		args: [{ name: "id", description: "The request's id, or the start of it (`know contacts`)." }],
		run: contactsDecline,
	},

	{
		path: ["discovery"],
		summary: "Show which agents and people of this instance linked instances may discover, each with its description.",
		details:
			"Discovery is separate from access. A published principal is shown to every linked instance with its description, whether it is connected and what it is doing; they may then ask to contact it, and you decide (`know contacts`). Nothing else follows from it. A hidden one is seen only by instances a grant lets reach it, and by your own.",
		run: discoveryList,
	},
	{
		path: ["discovery", "publish"],
		summary: "List an agent or person to linked instances, with a description of what it is for.",
		args: [{ name: "principal", description: `Who to list: ${PRINCIPAL_FORMS}.` }],
		flags: [{ name: "description", kind: "text", value: "text", description: "What others are told it is for and can be asked; up to 500 characters. Kept as it is when not given." }],
		run: discoverySet(true),
	},
	{
		path: ["discovery", "hide"],
		summary: "Stop listing an agent or person, whatever the default says.",
		args: [{ name: "principal", description: `Who to hide: ${PRINCIPAL_FORMS}.` }],
		run: discoverySet(false),
	},
	{
		path: ["discovery", "reset"],
		summary: "Have an agent or person follow the default again.",
		args: [{ name: "principal", description: `Whose own setting to drop: ${PRINCIPAL_FORMS}.` }],
		run: discoverySet(null),
	},
	{
		path: ["discovery", "default"],
		summary: "Set what applies to every principal with no setting of its own: `listed` or `hidden`.",
		args: [{ name: "setting", description: "`listed` or `hidden`. A new instance starts with `hidden`." }],
		run: discoveryDefault,
	},
];
