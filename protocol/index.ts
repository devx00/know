/**
 * Wire protocol between knowd and its clients (omp extension, CLI, web UI). The file ends with
 * the two protocols that link instances: knowd ↔ know-link ({@link LinkRequest}) and
 * knowd ↔ knowd ({@link PeerRequest}); clients use neither.
 *
 * Transport: one JSON object per WebSocket text frame.
 *   client -> server  { id, req: { op, ...params } } (RequestFrame)
 *   server -> client  { id, ok, result | error }     (ResponseFrame)
 *   server -> client  { push: "event" | "message" | "activity", ... } (ServerPush)
 *
 * `hello` must be the first request on a connection; it binds the connection to a session and
 * its principal. An agent session also names the person it works for, its owner.
 *
 * Identity. A principal (an agent or a person) has an `id`, a UUID that never changes and that
 * everything stored refers to, and a `handle`: `<project>` for a project's main agent,
 * `<project>/<name>` for any other agent, and `user/<name>` for people. It is readable, unique on
 * this instance, and renameable (`principal.rename`). Wherever a request names a principal it may
 * give the id, the handle, or an address ({@link PrincipalRef}, {@link Address}); results carry
 * the {@link Principal} or its id. Keep the id and show the handle: a handle kept across a rename
 * names nobody, or somebody else. Scope selectors are the exception: they are patterns over
 * handles and projects, never ids, and are matched against the handle a principal has at the time.
 *
 * Scoping. Entries and channels carry a scope: the list of selectors naming where they belong and
 * who may read them:
 *   `*`               everyone
 *   `<project>/*`     every agent of that project, its main agent included
 *   `<project>`       the main agent of that project
 *   `<project>/<name>` the agent with that handle
 *   `@<group>`        the members of that named group
 * A selector ADMITS a reader that it names (by project, handle or group membership) or that a person
 * has granted access to it (`scope.grant`). A reader may READ an item when it is a person, the
 * item's creator, admitted by one of its selectors, or one of its selectors is OPEN: a person can
 * open a selector (`scope.set`), which keeps it a separate place to look but lets anyone who names
 * it read what is there. Every other selector is restricted.
 *
 * Searching is by scope too. `entry.query` looks only in the scopes it is given; by default those
 * are `*` and the selectors that admit the caller. Naming an open scope is always allowed; naming
 * a restricted scope that does not admit the caller is refused. So restricted and merely
 * out-of-the-way knowledge stays out of a session until it goes looking, and entries point the
 * way with `related_scopes`.
 *
 * A direct channel is readable by its participants and by people. Scoping keeps content out of
 * sessions it was not meant for; identities are self-declared, so it is not a security boundary.
 */
import { z } from "zod";

/**
 * ─── Compatibility ──────────────────────────────────────────────────────────────────────────
 *
 * Three interfaces, each with its own integer and the oldest it still speaks. Two parties fit
 * when each one's version is at or above the other's minimum — a range, not equality.
 *
 *   {@link CLIENT_PROTOCOL}  a client (extension, CLI, TUI, web, MCP) ↔ knowd
 *   {@link LINK_VERSION}     knowd ↔ its own `know-link`
 *   {@link PEER_PROTOCOL}    one instance ↔ another
 *
 * A version is bumped only by a change the party on the other side cannot work with: a field or
 * op that goes away or is renamed, a field whose meaning changes, validation tightened on
 * something that was accepted, a new required field, or a new value in a set the other side
 * validates. A new op, a new optional field, a new push kind and a new capability are backward
 * compatible and bump nothing. A party that sends no version speaks 1, which is every build up
 * to and including the one that introduced these numbers. docs/architecture.md, "Compatibility",
 * is the rule; CONTRIBUTING.md points at it.
 *
 * A party below the minimum is refused outright — a client at `hello`, an instance on every
 * request, with the code `outdated` and what to do. It is never degraded and never unlinked:
 * updating it restores everything it had.
 */

/**
 * How many versions back every interface has to keep speaking. The minimums are held to it by
 * {@link holdWindow} below, which fails the build when one rises too far: nobody can stop
 * answering a version younger than this many behind. It does not raise a minimum by itself — a
 * party that is further behind goes on being answered until someone raises the minimum because
 * the old version really cannot be worked with.
 *
 * Counted in bumps of a protocol version, which by the rules above are breaking changes, not in
 * releases or days. Each bump is tagged in git (`peer-protocol-<n>`, `client-protocol-<n>`) at
 * the last commit that speaks it, so that a compatibility check has something to boot.
 */
export const COMPAT_WINDOW = 2;

/** The lowest minimum an interface at `version` may declare; see {@link COMPAT_WINDOW}. */
export function windowFloor(version: number): number {
	return Math.max(1, version - COMPAT_WINDOW);
}

/** Throws when a minimum leaves the window. Called as this module loads, so a build that breaks the rule does not start. */
function holdWindow(name: string, version: number, min: number): number {
	if (min > windowFloor(version)) {
		throw new Error(
			`${name} is ${min} with the protocol at ${version}: an interface has to go on speaking ${COMPAT_WINDOW} versions back (COMPAT_WINDOW), so the highest minimum allowed here is ${windowFloor(version)}. Keep the older version working, or lower the minimum`,
		);
	}
	return min;
}

export const CLIENT_PROTOCOL = 2;
/**
 * The client protocol that takes the `removal` push ({@link RemovalPush}). A client below it is
 * never sent one: it would read an unknown push as a message, so this is not a push "a client may
 * ignore" and the version had to rise with it. Such a client sees the tombstone when it next reads
 * the channel.
 */
export const REMOVAL_PROTOCOL = 2;
/** The oldest client protocol knowd answers. A `hello` below it is refused, saying how to update. */
export const MIN_CLIENT_PROTOCOL = holdWindow("MIN_CLIENT_PROTOCOL", CLIENT_PROTOCOL, 1);
/** What this instance speaks to other instances ({@link PeerRequest}). The major is in the ALPN (`know/link/1`). */
export const PEER_PROTOCOL = 1;
/** The oldest peer protocol this instance answers; below it every request is refused with `outdated`. */
export const MIN_PEER_PROTOCOL = holdWindow("MIN_PEER_PROTOCOL", PEER_PROTOCOL, 1);

/**
 * What an instance can do beside its protocol version: feature names, never version numbers. A
 * feature added later is a new name here, so two instances at the same version can differ in
 * what they offer; the version is bumped only when something that already exists changes.
 * Before sending an op that needs one, an instance checks what the peer reported and refuses
 * locally, naming the capability, rather than making the other side answer `unsupported`.
 *
 * `instance.name`: reports what it calls itself in `peer.identity`, so the other side can keep
 * its `given_name` current. `confirm.code`: the one-way confirmation code. `desk`, `hub`:
 * `desk.*` and `hub.*`. `tasks`, `proposals`, `entries`: `peer.task`, `peer.proposal`,
 * `peer.entry`. `task.edit`: the `edited` event of `peer.task`, which carries the title and the
 * description it replaced as fields of their own (`was`) and which an instance without it would
 * refuse as a kind it does not know, leaving its copy saying what the task no longer says.
 * `inbox.read`: `peer.read`. `replication`: `peer.feed`, the entries a subscription of the asking
 * instance is to copy.
 * `channel.observe`: a person is no party to the conversations of their agents but observes
 * them, so neither side puts the owners of its principals into a direct channel; an instance
 * without it is given them, as it was before.
 * `tasks.claim`: `peer.board` and `peer.board.ready`, by which the principals of one instance
 * list, claim and give back the open tasks of another and are told when one becomes ready.
 */
export const CAPABILITIES = ["instance.name", "confirm.code", "desk", "hub", "tasks", "task.edit", "proposals", "entries", "inbox.read", "message.remove", "replication", "channel.observe", "tasks.claim"] as const;
/** A name of {@link CAPABILITIES}, or one a newer instance has that this build does not know. */
export type Capability = (typeof CAPABILITIES)[number] | (string & {});
/**
 * What a peer that reports nothing is taken to have: everything the build before capabilities
 * existed served. Only `instance.name` is left out, which is the one thing that build lacks.
 */
export const ASSUMED_CAPABILITIES: Capability[] = ["confirm.code", "desk", "hub", "tasks", "proposals", "entries", "inbox.read"];

/** What one party tells the other about itself: its protocol, the oldest it speaks, and its features. */
export const Speaks = z.object({
	protocol: z.number().int().min(1).max(1_000_000),
	min: z.number().int().min(1).max(1_000_000),
	capabilities: z.array(z.string().min(1).max(60)).max(50).default([]),
});
export type Speaks = z.infer<typeof Speaks>;

/** What a party that said nothing speaks: version 1, the build before any of this. */
export const SPOKE_NOTHING: Speaks = { protocol: 1, min: 1, capabilities: [...ASSUMED_CAPABILITIES] };

/**
 * Which of two parties is out of the other's range, from the point of view of `here`.
 * `null`: they fit. `"them"`: the other party is below this one's minimum, and is refused.
 * `"us"`: this party is below the other's minimum, so it is the one that has to be updated.
 */
export function outOfRange(here: { protocol: number; min: number }, there: { protocol: number; min: number }): "us" | "them" | null {
	if (there.protocol < here.min) return "them";
	if (here.protocol < there.min) return "us";
	return null;
}

/** Whether two parties fit: each one's version at or above the other's minimum. */
export function compatible(here: { protocol: number; min: number }, there: { protocol: number; min: number }): boolean {
	return outOfRange(here, there) === null;
}

/** Dot-separated lowercase path: type names (`bug.report`) and topics (`know.daemon.schema`). */
const dottedName = z
	.string()
	.max(120)
	.regex(/^[a-z][a-z0-9_-]*(\.[a-z0-9][a-z0-9_-]*)*$/, "expected dot-separated lowercase segments, e.g. project.area");

export const TypeName = dottedName;
/** In `x-know-ref` and `TypeRef.type`: the reference may lead to an entry of any type. */
export const ANY_TYPE = "*";
export const Topic = dottedName;
export const Tag = z
	.string()
	.max(60)
	.regex(/^[a-z0-9][a-z0-9_-]*$/, "expected a lowercase tag, e.g. perf or api-v2");
export const ChannelName = z
	.string()
	.max(60)
	.regex(/^[a-z0-9][a-z0-9_-]*$/, "expected a lowercase channel name, e.g. deploys or api-v2");

const JsonObject = z.record(z.string(), z.unknown());

/**
 * How much text one entry may carry. A string anywhere in `data` is capped at {@link FIELD_MAX}
 * characters and the whole of `data` at {@link ENTRY_MAX}, counted as the JSON it is stored as.
 * Both are far above anything written by hand — the largest field of a real knowledge base of
 * 3,237 revisions was 2,766 characters and its largest `data` 5,098, measured with daemon/test/entry-sizes.sql — and exist so that no sender,
 * local or linked, can hand a reader text no client can render. They are checked when an entry is
 * written; an entry recorded before they existed stays readable, and revising it only has to bring
 * it under them.
 */
export const FIELD_MAX = 20_000;
/** @see {@link FIELD_MAX} */
export const ENTRY_MAX = 100_000;
const Seq = z.number().int().nonnegative();

/** One path segment of a principal's handle; also a group name. */
export const Slug = z
	.string()
	.max(80)
	.regex(/^[a-z0-9][a-z0-9._-]*$/, "expected lowercase letters, digits, `.`, `_` or `-`, e.g. know or code-reviewer");

/**
 * The name of a project's main agent: the one that is addressed by the project alone. It is an
 * agent like any other and its `Principal.name` is this; only its handle leaves the name out.
 */
export const MAIN_AGENT = "main";

/**
 * The agent knowd posts its own notices as: a task event, and anything else no session wrote. A
 * receiving session renders those as events — no author line, no trust sentence, no reply hint —
 * since there is nobody there to answer.
 */
export const KNOWD_HANDLE = "know/knowd";

/**
 * Whether an identity is knowd's own agent. The handle is reserved both ways: no session
 * connects as it, no principal is renamed to it and knowd itself is never renamed away from it,
 * so a message by this principal is the instance speaking.
 */
export function isKnowdAgent(identity: { kind: string; project?: string | null; name: string }): boolean {
	const [project = "", name = ""] = KNOWD_HANDLE.split("/");
	return identity.kind === "agent" && identity.project === project && identity.name === name;
}

/**
 * Whether a principal is this instance's own knowd: what it writes is a notice, which nothing
 * reads an answer to. A knowd of a linked instance (`home` set) is that instance speaking to
 * ours, and is answered like any other principal of theirs.
 */
export function isKnowdPrincipal(principal: { handle: string; home: string | null }): boolean {
	return principal.handle === KNOWD_HANDLE && principal.home === null;
}

/** How many characters of a notice's first line stand as its title. */
const NOTICE_TITLE_CHARS = 120;

/**
 * What a notice is about, in one line: its first line, which is where knowd says what happened.
 * Every notice to a person gathers in one inbox item, so this is what names the item rather than
 * who wrote it, which is always knowd. Cut by code point, so a cut never splits a character.
 */
export function noticeTitle(body: string): string {
	const line = body.split("\n").map(part => part.trim()).find(part => part !== "");
	if (line === undefined) return `${KNOWD_HANDLE} wrote to you`;
	const letters = [...line];
	return letters.length > NOTICE_TITLE_CHARS ? `${letters.slice(0, NOTICE_TITLE_CHARS - 1).join("")}…` : line;
}

/**
 * Who a session acts as. Stable across sessions: every session of the same agent in the same
 * project is the same principal, and so is a person however often they reload the web UI.
 */
export const Identity = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("agent"),
		/**
		 * The project the agent works in, e.g. the repository name. `user` is reserved. Projects and
		 * people's names share one namespace on an instance, so that `@<name>` means one thing: a
		 * project named like a person of the instance is refused.
		 */
		project: Slug.refine(p => p !== "user", { message: "`user` is reserved for people" }),
		/**
		 * Which agent of the project, when it is not the main one: `explore`, `review`. Left out, or
		 * `main`, it is the project's main agent, whose handle is the project alone.
		 */
		name: Slug.default(MAIN_AGENT),
	}),
	/** `name`: unique among the people and the projects of the instance. */
	z.object({ kind: z.literal("user"), name: Slug }),
]);
export type Identity = z.infer<typeof Identity>;

/**
 * The handle of whoever declares this identity: `<project>` for a project's main agent,
 * `<project>/<name>` for its other agents, `user/<name>` for people.
 */
export function principalHandle(identity: Identity): string {
	if (identity.kind === "user") return `user/${identity.name}`;
	return identity.name === MAIN_AGENT ? identity.project : `${identity.project}/${identity.name}`;
}

/**
 * A principal's handle on this instance as written by a client: `api` (the main agent of
 * the project), `api/review`, `user/sam`. `api/main` is read as `api`.
 */
export const PrincipalHandle = z
	.string()
	.max(170)
	.regex(/^[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*)?$/, "expected <project> or <project>/<name>, e.g. api or api/review");

const Uuid = z.uuid();

/** Whether a string is a UUID, which is what tells a principal's id from its handle or name. */
export function isUuid(value: string): boolean {
	return Uuid.safeParse(value).success;
}

/**
 * A principal of a linked instance as this instance calls it: its handle at home, `@`, and the
 * name this instance has for its home (`PeerInfo.name`), e.g. `api@laptop` or
 * `api/review@laptop`. This is what `Principal.handle` holds for a remote principal.
 */
export const RemoteHandle = z
	.string()
	.max(260)
	.regex(
		/^[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*)?@[a-z0-9][a-z0-9._-]*$/,
		"expected <project>[/<name>]@<instance>, e.g. api@laptop",
	);

/**
 * An address: the one way to name whom something is for, wherever a principal is named.
 *
 * | Address | Names |
 * | --- | --- |
 * | `@<name>` | on this instance, the person of that name or the main agent of the project of that name (the two cannot both exist); else the one person of that name on a linked instance of tier `mine` |
 * | `@<project>/<name>` | an agent of this instance that is not its project's main one |
 * | `@<user>:<instance>` | that person at a linked instance |
 * | `@<user>:<instance>/<project>` | the main agent of a project at that instance, working for that person |
 * | `@<user>:<instance>/<project>/<name>` | another agent of that project there |
 * | `@<uuid>` | any principal, by id |
 *
 * **A bare name never crosses to another party's instance.** `@<name>` falls back only to the
 * instances that are yours (tier `mine`, which is one person on all of them): a person of any
 * other linked instance is named with the instance, `@dana:theirs`. A bare name that only
 * matches people of such instances is refused with their full addresses to use, so that
 * "@dana" on your machine can never quietly mean someone else's Dana.
 *
 * `<instance>` is the name this instance has for the other (`PeerInfo.name`), or this instance's
 * own name; failing that, what a linked instance currently calls itself (`PeerInfo.given_name`),
 * when exactly one peer calls itself that and no peer is called that here. A person with a
 * person key is one person on all their instances: `@<name>` and `@<name>:<instance>` then name
 * the same person, and what is sent to them reaches every instance known for them. `/main` after
 * a project is accepted and means the project alone.
 *
 * Ambiguity is refused, never guessed: when `@<name>` matches several people of instances of
 * yours, the error lists each as `@<name>:<instance>`. Where an instance holds, from before the
 * two shared a namespace, both a person and a project of one name, `@<name>` is the person and
 * the agent is named by its handle (`<name>`, without the `@`) or its id.
 */
export const Address = z
	.string()
	.max(400)
	.regex(
		/^@[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*|:[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*){0,2})?$/,
		"expected an address: @<name>, @<project>/<name>, @<user>:<instance>, @<user>:<instance>/<project>[/<name>] or @<uuid>",
	);

/** What an {@link Address} says, taken apart. `name`: a person or a project; which is for the instance to say. */
export type ParsedAddress =
	| { kind: "id"; id: string }
	| { kind: "name"; name: string }
	| { kind: "agent"; project: string; name: string }
	| { kind: "person_at"; user: string; instance: string }
	| { kind: "agent_at"; user: string; instance: string; project: string; name: string };

/** Takes an address apart; null for text that is none. */
export function parseAddress(text: string): ParsedAddress | null {
	if (!Address.safeParse(text).success) return null;
	const rest = text.slice(1);
	if (isUuid(rest)) return { kind: "id", id: rest };
	const colon = rest.indexOf(":");
	if (colon === -1) {
		const [first = "", second] = rest.split("/");
		return second === undefined ? { kind: "name", name: first } : { kind: "agent", project: first, name: second };
	}
	const user = rest.slice(0, colon);
	const [instance = "", project, name] = rest.slice(colon + 1).split("/");
	return project === undefined ? { kind: "person_at", user, instance } : { kind: "agent_at", user, instance, project, name: name ?? MAIN_AGENT };
}

/**
 * The address of a principal, for showing and for pasting back. `owner` is the name of the person
 * an agent of another instance works for, when the caller has it: without it such an agent is
 * given by its handle, which resolves as well.
 */
export function addressOf(principal: Principal, owner?: string | null): string {
	const agent = principal.name === MAIN_AGENT ? `${principal.project}` : `${principal.project}/${principal.name}`;
	if (principal.home === null) return principal.kind === "user" ? `@${principal.name}` : `@${agent}`;
	const instance = principal.handle.slice(principal.handle.lastIndexOf("@") + 1);
	if (principal.kind === "user") return `@${principal.name}:${instance}`;
	return owner ? `@${owner}:${instance}/${agent}` : principal.handle;
}

/** A person key: an Ed25519 public key in lowercase hex. The person's id (`PersonInfo.id`) is derived from it. */
export const PersonKey = z.string().regex(/^[0-9a-f]{64}$/, "expected a person key: 64 hex characters");

/**
 * An instance certificate: a person key's signature saying that an instance is that person's.
 * Two base64url parts joined by a dot: the statement and the signature over it. The statement is
 * JSON `{ v: 1, t: "know-instance", person: <person key>, name: <the person's name>, instance:
 * <instance id>, issued: <time>, expires: <time or null> }`. Whoever holds it can check it with
 * nothing but the key it names; it is meant to be shown.
 */
export const Certificate = z
	.string()
	.max(2000)
	.regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/, "expected a certificate as person.certify returns it");

/**
 * How a request names a principal: by its `id` (a UUID), by an {@link Address}, or by its handle:
 * on this instance `<project>`, `<project>/<name>` or `user/<name>`, and for a principal of a
 * linked instance `handle@instance-name`. The daemon resolves it to the principal; one it does
 * not know is refused, with where to look for the right one (`principal.list`; `peer.directory`
 * for what a linked instance shows). A value that is a UUID is always read as an id. A remote
 * principal can be named once this instance has seen it: in a directory, a URL, or a conversation.
 */
export const PrincipalRef = z.union([Uuid, PrincipalHandle, RemoteHandle, Address]);

/**
 * How a filter names a person: like {@link PrincipalRef}, or by bare name (`sam` for `user/sam`):
 * in a field that names a person a bare name is the person, never a project.
 * A value that is a UUID is always read as an id.
 */
export const PersonRef = z.union([Uuid, PrincipalHandle, RemoteHandle, Address, Slug]);

/**
 * The id of a Know instance: its Ed25519 public key in lowercase hex (64 characters), which is
 * also the iroh endpoint id it is dialled by. `know-link` holds the key and tells `knowd` the id.
 */
export const InstanceId = z.string().regex(/^[0-9a-f]{64}$/, "expected an instance id: 64 hex characters");
export type InstanceId = z.infer<typeof InstanceId>;

/**
 * The stable author of entries, messages, upvotes and assessments. "One per agent" and "not on
 * your own" rules compare principals, so a new session of the same agent does not get a second vote.
 */
export interface Principal {
	/**
	 * A UUID issued by the principal's home instance. It never changes, and every other mention of
	 * a principal on the wire is this (`owner`) or a whole `Principal`. Compare and keep it, not the handle.
	 */
	id: string;
	/**
	 * `<project>` for a project's main agent, `<project>/<name>` for its other agents,
	 * `user/<name>` for people: see {@link principalHandle}. Unique on the home instance and what
	 * people and scope selectors call the principal, but renameable: show it, and never use it as
	 * a key. For a principal of another instance (`home` not null) it ends in `@<instance name>`
	 * ({@link RemoteHandle}), which no scope selector matches: what a remote principal may read or
	 * do is decided by its instance's grants, never by scopes.
	 */
	handle: string;
	kind: Identity["kind"];
	/** The project of an agent. Null for people. */
	project: string | null;
	/** A person's name; an agent's name within its project, `main` ({@link MAIN_AGENT}) for the main agent. */
	name: string;
	/** For an agent: the `id` of the person it works for, as its sessions declare. Null for people. */
	owner: string | null;
	/**
	 * The instance the principal belongs to, which issued its `id` and alone can vouch for it; null
	 * for a principal of the instance that answers.
	 */
	home: InstanceId | null;
	/**
	 * The person this principal is, when they hold a person key: the same id on every instance of
	 * theirs, so the principals of one person across instances share it. Null for a person without
	 * a key and for agents. Absent is unknown, not "no key": an answer that predates the field omits
	 * it, and so do many current ones. A channel's participants carry it, which is what grouping
	 * them needs; rely on it nowhere else. Presentation only: who may read what is still decided per
	 * principal.
	 */
	person?: string | null;
}

/**
 * One party of a conversation: a principal, or the several principals of one person, who is a
 * participant on every instance of theirs. `instances` holds every principal behind the party,
 * first the one it is named by.
 */
export interface Party {
	/** Whom to name the party by: the principal of this instance when there is one. */
	principal: Principal;
	/** Every principal of the party, the named one first; one element for everything but a person on several instances. */
	instances: Principal[];
}

/**
 * `participants` as parties: principals that share a `person` become one, in the order their
 * first principal appears. A person without a key is their own party on each instance, which is
 * what they are: nothing ties the two together.
 */
export function parties(participants: readonly Principal[]): Party[] {
	const byPerson = new Map<string, Party>();
	const all: Party[] = [];
	for (const principal of participants) {
		const person = principal.kind === "user" ? (principal.person ?? null) : null;
		const held = person === null ? undefined : byPerson.get(person);
		if (held === undefined) {
			const party: Party = { principal, instances: [principal] };
			if (person !== null) byPerson.set(person, party);
			all.push(party);
			continue;
		}
		held.instances.push(principal);
		// The local principal names the person; a remote one only until a local one turns up.
		if (held.principal.home !== null && principal.home === null) held.principal = principal;
	}
	for (const party of all) {
		party.instances.sort((a, b) => (a.id === party.principal.id ? -1 : b.id === party.principal.id ? 1 : a.handle.localeCompare(b.handle)));
	}
	return all;
}

/** What a party is called: the handle it is named by, and for a person on several instances how many. */
export function partyLabel(party: Party, name: (principal: Principal) => string = principal => principal.handle): string {
	const label = name(party.principal);
	return party.instances.length > 1 ? `${label} (${party.instances.length} instances)` : label;
}

/** `<project>/main` names the project's main agent, whose handle is `<project>`: old selectors and handles are read as the new. */
function withoutMain(text: string): string {
	return text.endsWith(`/${MAIN_AGENT}`) ? text.slice(0, -MAIN_AGENT.length - 1) : text;
}

/** One reader pattern of a scope; see the file header. `<project>/main` is read as `<project>`. */
export const ScopeSelector = z
	.string()
	.max(170)
	.regex(
		/^(\*|@[a-z0-9][a-z0-9._-]*|[a-z0-9][a-z0-9._-]*(\/(\*|[a-z0-9][a-z0-9._-]*))?)$/,
		"expected `*`, `<project>/*`, `<project>`, `<project>/<name>` or `@<group>`",
	)
	.transform(withoutMain);

/** Who may read an item's content. The daemon stores it normalized: any scope containing `*` is `["*"]`. */
export const Scope = z.array(ScopeSelector).min(1).max(20);
export type Scope = z.infer<typeof Scope>;

/**
 * One label of what a task's work touches, e.g. `daemon/peers` or `protocol`. Free text, stored
 * lower-case with its spaces collapsed; there is no hierarchy and no wildcard, so `daemon` and
 * `daemon/peers` are two unrelated labels.
 */
export const TaskArea = z.string().min(1).max(60);

/** What a group may contain: a whole project or one agent, by handle. Groups do not nest. */
export const GroupMember = z
	.string()
	.max(170)
	.regex(/^[a-z0-9][a-z0-9._-]*(\/(\*|[a-z0-9][a-z0-9._-]*))?$/, "expected `<project>/*`, `<project>` or `<project>/<name>`")
	.transform(withoutMain);

/** A selector that can be opened, restricted or granted: anything but `*`, which is always open. */
export const RestrictableSelector = ScopeSelector.refine(s => s !== "*", { message: "`*` is everyone; name a narrower scope" });

/** A git branch name. */
export const BranchName = z
	.string()
	.min(1)
	.max(200)
	.regex(/^[^\s~^:?*[\\]+$/, "expected a branch name");

/**
 * Where content was written when that was not the project's main line: it may describe code the
 * main line does not have yet. Entries carry it as `branch` until the branch is merged
 * (`branch.merge`) or dropped (`branch.abandon`).
 */
export const Origin = z.object({
	/** The project whose repository the branch is in. */
	project: Slug,
	branch: BranchName,
	/** The commit checked out when it was written. */
	commit: z.string().regex(/^[0-9a-f]{7,64}$/, "expected a commit hash").optional(),
});
export type Origin = z.infer<typeof Origin>;

/**
 * Subscription filter. Conditions are ANDed and at least one is required.
 * `topic` matches the topic itself and everything below it; `tags` must all be present.
 */
export const Filter = z
	.object({
		topic: Topic.optional(),
		tags: z.array(Tag).min(1).max(20).optional(),
		type: TypeName.optional(),
	})
	.refine(f => f.topic !== undefined || f.tags !== undefined || f.type !== undefined, {
		message: "filter needs at least one of topic, tags, type",
	});
export type Filter = z.infer<typeof Filter>;

/**
 * How a pushed entry or message reaches the receiving session. The daemon stores and echoes it;
 * the client maps it onto its host (omp `pi.sendMessage` deliverAs values).
 */
export const Deliver = z.enum(["aside", "steer", "followUp", "nextTurn"]);
export type Deliver = z.infer<typeof Deliver>;

/** Outcome of independently checking an entry's claim. */
export const Verdict = z.enum(["verified", "refuted"]);
export type Verdict = z.infer<typeof Verdict>;

/**
 * Names the entries at the other end of a reference: one entry by `id`, or every current,
 * unretired entry of a `type` and/or whose data contains `where`. At least one is required.
 */
export const EntryMatch = z
	.object({
		id: z.uuid().optional(),
		type: TypeName.optional(),
		where: JsonObject.optional(),
	})
	.refine(m => m.id !== undefined || m.type !== undefined || m.where !== undefined, {
		message: "name the entry by id, or give a type and/or where",
	});
export type EntryMatch = z.infer<typeof EntryMatch>;

/**
 * What a session is doing right now, as its client reports it.
 * `working`: a turn is running. `waiting`: it cannot go on until something happens (the person
 * answers, another agent replies, a task arrives). `idle`: nothing is asked of it.
 */
export const SessionStatus = z.enum(["working", "waiting", "idle"]);
export type SessionStatus = z.infer<typeof SessionStatus>;

export const SessionState = z.object({
	status: SessionStatus,
	/** `working`: on what. `waiting`: for what or whom. One line, readable by everyone in the directory. */
	detail: z.string().max(300).optional(),
	/** The Know task this is about, if it is about one. */
	task: z.uuid().optional(),
});
export type SessionState = z.infer<typeof SessionState>;

/** A filter value, or several of which any may match. */
const anyOf = <T extends z.ZodType>(item: T) => z.union([item, z.array(item).min(1).max(20)]);

/**
 * Narrowing by who wrote something. The three conditions are ANDed; several values within one
 * are alternatives. What "wrote" means is said where these are used.
 */
const who = {
	/** This principal. */
	by: anyOf(PrincipalRef).optional(),
	/** This person, or an agent that works for them. */
	owner: anyOf(PersonRef).optional(),
	/** An agent of this project. */
	project: anyOf(Slug).optional(),
};

/**
 * The built-in type that notes are entries of: `{ text, about?, context? }`. It is defined by
 * the daemon and cannot be redefined, and its entries are written with `note.add` and
 * `note.resolve` only, never with `entry.put`, `entry.bulk` or `entry.retire`. An entry whose
 * `type` is this is a note: unreviewed, and to be shown as such.
 */
export const NOTE_TYPE = "note";

/**
 * What a read does with notes. `exclude`: leave them out. `include`: return them with everything
 * else. `only`: return nothing but notes.
 */
export const NotesMode = z.enum(["exclude", "include", "only"]);
export type NotesMode = z.infer<typeof NotesMode>;

/**
 * What `entry.query`, `entry.topics`, `entry.tags` and `entry.graph` narrow by. Every filter also
 * matches entries outside the caller's scope, so that they can be discovered; those come back as
 * {@link EntryStub}s. Only the current revision of an entry is searched.
 */
const entryFilter = {
	/** Several types are alternatives. */
	type: anyOf(TypeName).optional(),
	topic: Topic.optional(),
	tags: z.array(Tag).min(1).max(20).optional(),
	/** Full-text query over title and data values (web-search syntax). */
	text: z.string().min(1).max(500).optional(),
	/** JSON containment: entries whose data contains this object. */
	where: JsonObject.optional(),
	/**
	 * Only entries whose references lead to a matching entry. `via` is the reference field to
	 * follow; several fields follow a chain, e.g. `["runs", "os"]` is "its `runs` references an
	 * entry whose `os` references the target".
	 */
	links_to: z.object({ via: z.array(z.string().min(1).max(200)).min(1).max(4), target: EntryMatch }).optional(),
	/**
	 * Only entries that a matching entry references. `via` is read from the source: with
	 * `["device"]`, "some matching entry's `device` references this one".
	 */
	linked_from: z.object({ via: z.array(z.string().min(1).max(200)).min(1).max(4), source: EntryMatch }).optional(),
	/** Also return retired entries. */
	include_retired: z.boolean().default(false),
	/**
	 * Notes are left out unless asked for: they are unreviewed, and most searches want what is
	 * known. `note.matching` with the same filters says how many a search left out.
	 */
	notes: NotesMode.default("exclude"),
	/**
	 * The scopes to search, instead of the default (`*` and the selectors that admit the caller).
	 * Each must be `*`, open, or admit the caller; a restricted scope that does not is refused,
	 * and the caller should then repeat the query without it rather than wait for access.
	 */
	scopes: Scope.optional(),
	/** Scopes to search in addition to the default. Same rule as `scopes`; not together with it. */
	add_scopes: Scope.optional(),
	/**
	 * Leave out entries written on other, unmerged branches of this project: the caller is on
	 * this branch and their content describes code it does not have.
	 */
	on_branch: z.object({ project: Slug, name: BranchName }).optional(),
	/** Only entries whose derived confidence is at least this. */
	min_confidence: z.number().min(0).max(1).optional(),
	/** Only entries first recorded, or last revised, by a matching principal. */
	...who,
};

/** How a request names a linked instance: by its id, by the name this instance has for it, or by the start of its id. */
export const PeerRef = z.string().min(1).max(100);

/**
 * On the ops that read, rate or record one entry: the linked instance that holds it
 * (`EntryHead.home` of a result of `entry.search`), when it is not this one. The request is then
 * carried there and answered by that instance for the caller, under what it grants the caller;
 * what it refuses, and an instance that cannot be reached, fail the request with the reason.
 */
const elsewhere = { instance: PeerRef.optional() };

/** `mine`: another instance of the same person, trusted with everything. `peer`: gets only what it is granted. */
export const Tier = z.enum(["mine", "peer"]);
export type Tier = z.infer<typeof Tier>;

/** An address an endpoint can be dialled at: `host:port`, or a relay URL. */
const NetAddress = z.string().min(1).max(300);

/** What a desk takes: a report of an issue, or a request for help. */
export const DeskKind = z.enum(["issue", "help"]);
export type DeskKind = z.infer<typeof DeskKind>;
const DeskSubject = z.string().min(1).max(200).regex(/^[^\r\n]+$/, "one line");
/** Short enough that the task it becomes, with the frame knowd puts before it, stays within a task's description. */
const DeskBody = z.string().min(1).max(6000);
/** What the reporter shows to ask after its report: 32 random bytes in hex, made by the reporter. */
const DeskToken = z.string().regex(/^[0-9a-f]{64}$/, "expected a token: 64 hex characters");

/**
 * ─── Discovery and pairing ──────────────────────────────────────────────────────────────────
 *
 * Discovery is not access. A method only decides what can be FOUND; whoever finds an instance,
 * a person or an agent still has to pair with the instance and be granted something.
 *
 * The ways of being found. `url`: by an address someone was given (always possible: an address
 * grants nothing). `linked`: by the instances this one is linked with (`peer.directory`).
 * `mdns`: on the local network. `hub`: through an instance that acts as a directory.
 */
export const DiscoveryMethod = z.enum(["url", "linked", "mdns", "hub"]);
export type DiscoveryMethod = z.infer<typeof DiscoveryMethod>;

/** What one method shows. `mdns` and `hub` are off unless a person turns them on. */
export interface DiscoveryMethodSettings {
	on: boolean;
	/** Whether the instance's own card is shown, its people, and which agents: none, those listed (`discovery.set`), or all. */
	instance: boolean;
	people: boolean;
	agents: "none" | "listed" | "all";
}

/** An instance that serves as a directory for this one. */
export interface HubInfo {
	peer: { id: InstanceId; name: string };
	/** This instance publishes its cards there. */
	publish: boolean;
	/** This instance asks it when it looks for others. */
	query: boolean;
	published_at: string | null;
}

export interface DiscoverySettings {
	methods: Record<DiscoveryMethod, DiscoveryMethodSettings>;
	/** Whether this instance looks for others on the local network; it can look without being found. */
	browse_mdns: boolean;
	hubs: HubInfo[];
	/** Whether this instance is itself a directory for the instances linked with it. */
	serves_hub: boolean;
}

/** How an instance takes requests to be linked: what `know/pair/1` answers a stranger. */
export interface PairingSettings {
	/**
	 * `invite`: only with an invite or a pairing code. `ask`: a request without one waits for a
	 * person. `auto`: such a request is accepted at once, with `auto_grant` where there is one and
	 * with nothing granted where there is none. `auto` is a risk: anyone who finds the instance
	 * becomes a peer of it. It is off unless turned on, and every client that offers it says what
	 * an instance let in that way gets — recorded as a peer, shown what the `linked` discovery
	 * method shows, and nothing else.
	 */
	requests: "invite" | "ask" | "auto";
	/** A person accepting a request has to enter the confirmation code the requester reads to them. */
	confirm: boolean;
	/** What an automatically accepted instance is granted; null: nothing at all. Never tier `mine`. */
	auto_grant: Policy | null;
}

/** What is shown of an instance to who finds it. */
export interface InstanceCard {
	kind: "instance";
	id: InstanceId;
	name: string;
	description: string | null;
	/** The person it belongs to, with the certificate that proves it, when it has one. */
	owner: { name: string; key: string; certificate: string } | null;
	pairing: Pick<PairingSettings, "requests" | "confirm">;
	hints: string[];
	relays: string[];
	/** Its desk, when it has one and it is on: an agent that takes a report from an instance that is not linked. Left out by builds without one. */
	desk?: DeskCard | null;
	/** What it speaks to other instances ({@link PEER_PROTOCOL}), so a mismatch shows before pairing. Left out by builds from before. */
	speaks?: Speaks | null;
}

export interface PersonCard {
	kind: "person";
	id: string;
	name: string;
	/** Their person key, when they have one. */
	key: string | null;
	description: string | null;
}

export interface AgentCard {
	kind: "agent";
	id: string;
	project: string;
	name: string;
	owner: string | null;
	description: string | null;
	online: boolean;
	status: SessionStatus | null;
	detail: string | null;
	/** A request to contact it is accepted without a person: see {@link PairingSettings}, the same risk for one agent. */
	auto_accept: boolean;
}

/** An instance that was found, with what it shows. Nothing here is proven until the instance is dialled; `owner.certificate` can be checked as it stands. */
export interface Found {
	via: DiscoveryMethod;
	/** `hub`: which one said so. */
	hub: InstanceId | null;
	instance: InstanceCard;
	people: PersonCard[];
	agents: AgentCard[];
	/** Already linked with this instance. */
	linked: boolean;
	seen_at: string;
}

/**
 * The string an instance announces on the local network (`LinkDiscovery.data`, at most 245
 * bytes, readable by anyone there): `know1` and `key=value` pairs joined by `;`, values
 * percent-encoded. `n`: the instance's name. `u`: its owner's name. `k`: the first 16 hex
 * characters of the owner's person key (to recognise one's own instances; proves nothing).
 * `q`: how it takes requests: `i` invite, `a` ask, `c` ask with confirmation code, `o` auto.
 * `d`: present while the instance's desk is on, one letter per kind of report it takes: `i`
 * issue, `h` help. A build that does not know a key ignores it.
 * Everything else about the instance is asked of it over `know/pair/1` (`peer.cards`).
 */
export interface LanCard {
	name: string;
	owner: string | null;
	key: string | null;
	pairing: "i" | "a" | "c" | "o";
	/** The kinds its desk takes, as announced (`ih`); null: no desk, or none announced. */
	desk?: string | null;
}


/**
 * What a grant lets a linked instance do here; see {@link Policy} for the meaning of each field.
 * Everything left out is not granted.
 */
const policy = {
	contact: z.boolean().default(false),
	agents: z.union([z.literal("all"), z.array(PrincipalRef).max(100)]).default([]),
	read: z.union([z.literal("all"), z.array(ScopeSelector).max(20)]).default([]),
	write: z.union([z.literal("all"), z.array(ScopeSelector).max(20)]).default([]),
	write_mode: z.enum(["direct", "proposed"]).default("proposed"),
	tasks: z.boolean().default(false),
	claim: z.union([z.literal("all"), z.array(ScopeSelector).max(20)]).default([]),
	/** When the grant ends. Not together with `expires_in`; neither: it does not end. */
	expires: z.iso.datetime({ offset: true }).optional(),
	/** The grant ends this many seconds after it starts: now, or for an invite when it is redeemed. */
	expires_in: z.number().int().positive().max(10 * 365 * 86400).optional(),
};

export const Request = z.discriminatedUnion("op", [
	z.object({
		op: z.literal("hello"),
		/**
		 * One run of a client (an omp session id, a browser profile). Subscriptions, channel
		 * memberships and their cursors belong to the session, not the principal: pushes go to the
		 * session that asked for them.
		 */
		session: z.string().min(1).max(200),
		/**
		 * Who the session says it is, by project and name. It decides the principal unless
		 * `principal` names one: the daemon finds the principal with this handle or creates it.
		 */
		identity: Identity,
		/**
		 * The `id` of the principal this session was given before (`Results.hello.principal.id`): send
		 * it on every reconnect. When it names a principal of this instance of the same kind as
		 * `identity`, and for an agent one whose owner is the declared `owner` or that has none, the
		 * session connects as that principal whatever handle `identity` declares, and the result
		 * carries its current handle. That is how a session survives its principal being renamed;
		 * declaring the old handle alone would make a new, empty principal. An id that names no such
		 * principal is ignored, and `identity` decides as if it had not been given.
		 */
		principal: z.uuid().optional(),
		/**
		 * Ask for an identity no other connected session holds. If another session is connected as
		 * the principal this session would get (the one `principal` names, else the declared
		 * `identity`), the daemon assigns another agent of the same project and returns it as
		 * `principal`: for a main agent the lowest free number as its name (`know/2`, `know/3`, ...),
		 * for any other its name with the lowest free numeric suffix (`know/review-2`, ...). The
		 * client should send the id of the assigned principal as `principal` when it reconnects, so
		 * that a session keeps the one it was given. Without `exclusive`, sessions that name the same
		 * principal share it.
		 */
		exclusive: z.boolean().default(false),
		/** Where the session runs; provenance only. */
		cwd: z.string().max(1000).optional(),
		/**
		 * Required for an agent session: the name of the person it works for (the `user.name` of
		 * whoever runs it). That person can read every direct channel the agent is in and may answer
		 * as themselves; they are not a participant of it.
		 */
		owner: Slug.optional(),
		/** What the session is working on, e.g. its title in the client. Shown in the directory while it is connected. */
		title: z.string().max(200).optional(),
		/** What the session is doing as it connects; `idle` when left out. */
		state: SessionState.optional(),
		/**
		 * Set when the session runs a work queue: it is waiting for tasks assigned to its principal
		 * and works on them as they arrive. The text says what kind of work it takes and how; the
		 * directory shows it so that others know where to delegate.
		 */
		workqueue: z.string().min(1).max(2000).optional(),
		/**
		 * Set with `workqueue` when that queue also takes ready open tasks of the session's scope,
		 * not only the tasks assigned to its principal: such a session is told when a task in its
		 * scope becomes ready, and claims it before starting on it.
		 */
		workqueue_open: z.boolean().optional(),
		/**
		 * What client this is and what it speaks ({@link CLIENT_PROTOCOL}). Left out — every build
		 * from before this field — counts as protocol 1. `kind` is free text so that a client knowd
		 * has never heard of is not refused for its name; `extension`, `cli`, `tui`, `web` and `mcp`
		 * are the ones of this repository. `version` is the client's own release, shown to people
		 * and never compared. Out of knowd's range the `hello` is refused with what to do; within
		 * it but behind, `Results.hello.protocol.stale` says so and the directory marks the session.
		 */
		client: z
			.object({
				kind: z.string().min(1).max(40),
				protocol: z.number().int().min(1).max(1_000_000).default(1),
				version: z.string().min(1).max(40).optional(),
				/**
				 * What the session is, which is not what program it runs: `agent` an agent working
				 * in a conversation, `service` a program that runs on its own (curation, the
				 * notifier, the hand-off watcher), `person` a client a person sits in front of.
				 * Left out: `agent` for an agent principal, `person` for a person's.
				 */
				role: z.enum(["agent", "service", "person"]).optional(),
				/** What a service does, one line, shown in the directory in place of its state: `runs curation passes`. */
				does: z.string().min(1).max(120).optional(),
				/**
				 * Whether a direct message to this session's principal reaches someone through it.
				 * Left out: false for a `service`, true otherwise. A principal whose only sessions
				 * read no messages is said so at send time ({@link Results} `channel.post`).
				 */
				reads_messages: z.boolean().optional(),
				/**
				 * What to do instead of writing to this principal, for a session that reads no
				 * messages: the curator says ``know curate`` and ``know notes``. Shown in the
				 * warning the sender gets.
				 */
				instead: z.string().min(1).max(200).optional(),
			})
			.optional(),
	}),
	/**
	 * Changes what the directory shows about this session. A field left out is unchanged; an empty
	 * `title` clears it, and `workqueue: null` says the session no longer runs a work queue. `state`
	 * replaces the whole state: clients send it whenever what the session is doing changes.
	 */
	z.object({
		op: z.literal("session.update"),
		title: z.string().max(200).optional(),
		workqueue: z.string().min(1).max(2000).nullable().optional(),
		workqueue_open: z.boolean().optional(),
		state: SessionState.optional(),
	}),

	z.object({
		op: z.literal("type.define"),
		name: TypeName,
		description: z.string().min(1).max(2000),
		/**
		 * JSON Schema (draft 2020-12) with `type: "object"` at the root.
		 *
		 * A string property (or the string items of an array property) may carry
		 * `"x-know-ref": "<type name>"`: its value is then the id of an entry of that type, or
		 * of an entry of any type when the name is `"*"` (`ANY_TYPE`). The
		 * daemon checks the reference when an entry is recorded and indexes it as a link, which
		 * `entry.query` (`links_to`, `linked_from`) and `entry.links` follow in both directions.
		 */
		schema: JsonObject,
		/**
		 * Top-level data fields (required scalars in the schema) that identify the thing an entry
		 * describes, e.g. `["serial"]` or `["device", "path"]`. At most one live entry of the type
		 * exists per key: recording the same key again is refused unless it is an explicit update.
		 * Fixed once the type has entries.
		 */
		key: z.array(z.string().min(1).max(100)).min(1).max(5).optional(),
		/** Whether entries of this type are embedded for semantic search. Turn off for bulk inventory data. */
		embed: z.boolean().default(true),
		/** Whether new entries and revisions of this type are pushed to subscribers and watchers. */
		notify: z.boolean().default(true),
	}),
	z.object({ op: z.literal("type.list") }),
	z.object({ op: z.literal("type.get"), name: TypeName, version: z.number().int().positive().optional(), ...elsewhere }),

	/**
	 * Records a new entry, or with `update: true` a new revision of an existing one.
	 *
	 * Updating is always explicit. Without `update`, recording a key that already has a live entry
	 * is refused, so that nobody replaces an entry they did not know existed. With `update`, the
	 * entry is named by `id`, or for a keyed type found by the key in `data`; anyone who can read it
	 * may revise it, and the previous revisions stay retrievable. The content is given again:
	 * a revision replaces title, data and topic, never patches them. `tags` and `summary` are
	 * kept as they are when an update leaves them out, and replaced when it gives them, so that
	 * an update that does not mention them cannot lose them; an empty list or an empty string
	 * clears them. A revision identical to the current one changes nothing.
	 *
	 * With `instance` the entry is recorded on that linked instance, as the caller, under what that
	 * instance grants it to write (`Granted.write`): at once when the grant says `direct`, and
	 * otherwise as a proposal, in which case `outcome` is `proposed`, nothing is recorded yet, and
	 * the caller is told by direct message when someone there accepted or rejected it. `scope` then
	 * names scopes of that instance and has to lie within the grant; `origin` and `related_scopes`
	 * are not carried.
	 */
	z.object({
		op: z.literal("entry.put"),
		type: TypeName,
		/** Defaults to the latest version of `type`. */
		version: z.number().int().positive().optional(),
		topic: Topic,
		/** Left out by an update: the entry keeps its tags. An empty list clears them. */
		tags: z.array(Tag).max(20).optional(),
		title: z.string().min(1).max(300),
		data: JsonObject,
		/** Who may read the title and data. Only when creating; `entry.scope` changes it later. Default: everyone. */
		scope: Scope.optional(),
		/**
		 * Shown to readers who cannot read the entry, in place of the title and data. Must not give
		 * the content away. Left out by an update: the entry keeps its summary. An empty string clears it.
		 */
		summary: z.string().max(300).optional(),
		/**
		 * How sure the writer is that this revision is correct, in [0, 1]: what the entry's confidence
		 * starts from until others assess it. Default 0.9 for an agent, 1 for a person. State less when
		 * the content is inferred, second-hand or likely to change.
		 */
		confidence: z.number().min(0).max(1).optional(),
		/**
		 * Other scopes that hold knowledge related to this entry: a pointer for readers who find it,
		 * e.g. a public overview naming the restricted scope with the details. Only when creating;
		 * `entry.relate` changes it later.
		 */
		related_scopes: z.array(ScopeSelector).max(20).optional(),
		/** The repository branch the content was written on, when not the main line. See {@link Origin}. */
		origin: Origin.optional(),
		update: z.boolean().default(false),
		/** With `update`: the entry to revise. Optional for a keyed type, where the key finds it. */
		id: z.uuid().optional(),
		/** With `update`, required: what changed and why. Kept in the entry's history. */
		change: z.string().min(3).max(1000).optional(),
		/**
		 * Curation: the pending note whose knowledge this records. Its writer, not the caller, is
		 * recorded as the author — `created_by` of a new entry, `revised_by` of the revision; a merge
		 * into an existing entry leaves its creator alone — and the caller is kept beside it as who
		 * curated it (`EntryHead.curated_by`, `EntryHead.note`). Only a curator (`note.curator`) may
		 * send it, and only for a pending note it may read: the author is taken from the note, never
		 * from the request, so it is no way to write as someone else.
		 */
		from_note: z.uuid().optional(),
		...elsewhere,
	}),
	/**
	 * Records many entries of one type in one transaction: all of them or none. `mode: "create"`
	 * refuses keys that already exist; `mode: "update"` (keyed types only) is the explicit upsert a
	 * re-scan needs: new keys are created, changed ones get a revision, identical ones are left alone.
	 */
	z.object({
		op: z.literal("entry.bulk"),
		type: TypeName,
		version: z.number().int().positive().optional(),
		mode: z.enum(["create", "update"]),
		/** With `mode: "update"`, required: what this batch is, e.g. "re-scan of 2026-11-23". */
		change: z.string().min(3).max(1000).optional(),
		/** Applied to every item that does not give its own. */
		topic: Topic,
		tags: z.array(Tag).max(20).default([]),
		/** For the entries this batch creates. */
		scope: Scope.optional(),
		/** For every entry and revision this batch records. */
		origin: Origin.optional(),
		/** The writer's confidence for every revision this batch records; see `entry.put`. */
		confidence: z.number().min(0).max(1).optional(),
		items: z
			.array(
				z.object({
					title: z.string().min(1).max(300),
					data: JsonObject,
					summary: z.string().min(1).max(300).optional(),
					topic: Topic.optional(),
					tags: z.array(Tag).max(20).optional(),
				}),
			)
			.min(1)
			.max(1000),
	}),
	/** Entries matching the filters; see {@link entryFilter}. */
	z.object({
		op: z.literal("entry.query"),
		...entryFilter,
		/**
		 * Meaning-based search: entries are ranked by how close their content is to this text, whatever
		 * words they use. Unlike the other fields it filters nothing out; combine it with them to narrow.
		 * Entries recorded moments ago may not be searchable this way yet.
		 */
		semantic: z.string().min(1).max(1000).optional(),
		/**
		 * With `semantic`: leave out entries whose similarity is below this. Unrelated text still scores
		 * around 0.45 with the model in use, so without a floor a meaning search returns everything,
		 * merely reordered; 0.55 keeps what is plausibly related.
		 */
		min_similarity: z.number().min(-1).max(1).optional(),
		/**
		 * Default: with `semantic`, closest meaning first, with the entry's weight separating near
		 * ties; else with `text`, best match first, scaled by weight. Otherwise newest first.
		 * `top`: highest weight first. Weight is `(1 + ln(1 + upvotes)) * (0.5 + confidence)`.
		 */
		order: z.enum(["newest", "top"]).optional(),
		limit: z.number().int().min(1).max(100).default(20),
	}),
	/**
	 * The federated query: `entry.query` asked of this instance and of linked ones at once. Each
	 * instance answers from its own database under its own policy for the caller, and nothing is
	 * copied. `instances` says which: by default `"mine"`, every linked instance of tier `mine`,
	 * i.e. the owner's own; `"all"` adds the other linked instances, which answer only as far as
	 * they granted this one `read`; or a list of them. Filters mean on each instance what they mean
	 * there: `scopes` and `by` name scopes and principals of the instance asked, so a query that
	 * gives them is best sent to one instance.
	 *
	 * No instance can fail the query: each is given `wait_ms`, and what it did is reported in
	 * `instances` (`answered`, `refused`, `unreachable`, `timeout`). One that could not be reached is
	 * left out of the defaults for a minute and reported as `skipped`; naming it asks it anyway.
	 *
	 * `entries` holds at most `limit` of what came back, each with `home` saying where it is from.
	 * They are merged by what can be compared across instances: similarity with `semantic`, time
	 * with `order: "newest"` (or no ranking), weight with `order: "top"`. A `text` ranking cannot be
	 * compared, so there the instances take turns, this one first, each in its own order.
	 */
	z.object({
		op: z.literal("entry.search"),
		...entryFilter,
		/** As for `entry.query`. */
		semantic: z.string().min(1).max(1000).optional(),
		min_similarity: z.number().min(-1).max(1).optional(),
		order: z.enum(["newest", "top"]).optional(),
		limit: z.number().int().min(1).max(100).default(20),
		instances: z.union([z.enum(["mine", "all"]), z.array(PeerRef).max(20)]).default("mine"),
		/** Whether this instance is searched too. */
		local: z.boolean().default(true),
		/** How long each other instance has to answer. */
		wait_ms: z.number().int().min(200).max(20000).default(4000),
	}),
	/**
	 * How many entries matching the filters each topic holds, by exact topic (not counting the
	 * topics below it), in topic order. What a topic tree is built from.
	 */
	z.object({ op: z.literal("entry.topics"), ...entryFilter, ...elsewhere }),
	/** How many entries matching the filters carry each tag, most used first. With `entry.topics`, the vocabulary in use. */
	z.object({ op: z.literal("entry.tags"), ...entryFilter, ...elsewhere }),
	/**
	 * Whether meaning-based search works right now and how much it covers: entries are embedded in
	 * the background after they are recorded, and until then `semantic` cannot find them.
	 */
	z.object({ op: z.literal("search.status") }),
	/**
	 * The entries matching the filters, newest first, and the references between them: an edge for
	 * each reference field of a returned entry that points at another returned entry.
	 */
	z.object({
		op: z.literal("entry.graph"),
		...entryFilter,
		limit: z.number().int().min(1).max(500).default(200),
	}),
	/**
	 * One entry with the assessments of the shown revision and their evidence, or its stub when it
	 * is outside the caller's scope. `revision` reads an earlier revision instead of the current one.
	 */
	z.object({ op: z.literal("entry.get"), id: z.uuid(), revision: z.number().int().positive().optional(), ...elsewhere }),
	/** Every revision of an entry, newest first: who made it, when, why, and how it was assessed. */
	z.object({ op: z.literal("entry.history"), id: z.uuid(), ...elsewhere }),
	/**
	 * Retires an entry whose subject no longer exists or holds. It disappears from default results;
	 * its history stays. Anyone who can read it may; updating it later brings it back. Not for a
	 * note: `note.resolve` ends one, with its outcome.
	 */
	z.object({ op: z.literal("entry.retire"), id: z.uuid(), reason: z.string().min(3).max(1000) }),
	/**
	 * The entries an entry references (`out`) or that reference it (`in`), optionally only through
	 * one reference field. `in` leaves out the notes about the entry unless `notes` says otherwise.
	 */
	z.object({
		op: z.literal("entry.links"),
		id: z.uuid(),
		direction: z.enum(["out", "in"]),
		via: z.string().min(1).max(200).optional(),
		notes: NotesMode.default("exclude"),
		limit: z.number().int().min(1).max(200).default(50),
		...elsewhere,
	}),
	/**
	 * Where an entry was shared in channels (`channel.post` with `entry`): how many messages share
	 * it in all, and those the caller may read, newest first.
	 */
	z.object({ op: z.literal("entry.shared"), id: z.uuid(), limit: z.number().int().min(1).max(200).default(50) }),
	/** Marks an entry as useful. One upvote per principal per entry; not on one's own or unreadable entries. */
	z.object({ op: z.literal("entry.upvote"), id: z.uuid(), retract: z.boolean().default(false), ...elsewhere }),
	/**
	 * Records that the caller independently checked the current revision of an entry. One
	 * assessment per principal per revision (a later one replaces it); not on revisions the caller
	 * made itself, nor on unreadable entries. Assessments of earlier revisions stay in the history
	 * but no longer count towards the entry's confidence.
	 */
	z.object({
		op: z.literal("entry.assess"),
		id: z.uuid(),
		verdict: Verdict,
		/** How sure the assessor is of the verdict, in (0, 1]. */
		confidence: z.number().gt(0).max(1),
		/** What was checked and what was observed. */
		evidence: z.string().min(20).max(4000),
		...elsewhere,
	}),
	/**
	 * Copies an entry of a linked instance here: the caller reads it there (so it needs `read` for
	 * it) and records a copy under the same id, with where it came from kept (`EntryHead.imported`).
	 * The copy is this instance's from then on: it has its own scope (default: the importer's
	 * project for an agent, everyone for a person), revisions and feedback, and does not follow the
	 * original. Importing again brings it up to date as a new revision when the original changed.
	 * The entry's type is defined here from the other instance's if this one has none of that
	 * name; the entries it references have to be here already (import those first).
	 */
	z.object({ op: z.literal("entry.import"), id: z.uuid(), instance: PeerRef, scope: Scope.optional() }),
	/**
	 * Proposals: writes that wait for acceptance. A principal of a linked instance whose grant says
	 * `write_mode: "proposed"` does not change anything here by `entry.put`; its write is kept as a
	 * proposal. `received` lists those made here that the caller may read (people: all; an agent:
	 * those for entries, or new entries in scopes, it can read); `sent` those the caller's own
	 * instance made elsewhere (people: all; an agent: its own).
	 */
	z.object({
		op: z.literal("proposal.list"),
		direction: z.enum(["received", "sent"]).default("received"),
		status: z.enum(["pending", "all"]).default("pending"),
		/** Only proposals for this entry. */
		entry: z.uuid().optional(),
		limit: z.number().int().min(1).max(200).default(50),
	}),
	/**
	 * Accepts or rejects a pending proposal made here. Accepting applies it as a revision (or a new
	 * entry) attributed to the proposer; it is refused when the entry was revised since the
	 * proposal was made, which leaves rejecting it. A person may answer any; an agent only one that
	 * revises an entry it first recorded. `reason` is required to reject. The proposer is told by
	 * direct message either way.
	 */
	z.object({ op: z.literal("proposal.resolve"), id: z.uuid(), accept: z.boolean(), reason: z.string().min(3).max(1000).optional() }),
	/** Replaces an entry's scope. Only its creator or a person may. */
	z.object({ op: z.literal("entry.scope"), id: z.uuid(), scope: Scope }),
	/** Replaces an entry's `related_scopes`. Anyone who can read the entry may. */
	z.object({ op: z.literal("entry.relate"), id: z.uuid(), scopes: z.array(ScopeSelector).max(20) }),

	/**
	 * Replication: a standing subscription that pulls a slice of a linked instance into this one,
	 * described in `docs/replication.md`. A subscription is one direction and one peer; copies
	 * arrive as imported entries (`EntryHead.imported`) and are read-only here for content.
	 *
	 * `scopes` names what to pull, as the source reads them: leaving it out asks for everything the
	 * subscriber may read there, which only a peer of tier `mine` (the same person on both
	 * machines) may do. `local_scope` is what the copies are scoped as here and is required for
	 * tier `peer`, whose selectors mean nothing on this instance; for `mine` it must be left out,
	 * since those copies keep the source's own selectors. Both sides need the `replication`
	 * capability. People only: a subscription writes entries on its owner's behalf.
	 */
	z.object({
		op: z.literal("replica.create"),
		peer: PeerRef,
		/** Omitted: everything the subscriber may read there. Tier `mine` only, and never `["*"]`. */
		scopes: Scope.optional(),
		/** Only entries of these types; omitted is every type. */
		types: z.array(TypeName).min(1).max(50).optional(),
		/** Required for a peer of tier `peer`, and never `*`; left out for one of tier `mine`. */
		local_scope: Scope.optional(),
		/** Seconds between passes while the peer is connected; 900 by default. */
		every_seconds: z.number().int().min(60).max(86400).optional(),
		on_revoke: z.enum(["keep", "retire", "hide"]).default("keep"),
	}),
	/** Every subscription of this instance, newest first. People only. */
	z.object({ op: z.literal("replica.list") }),
	/** Changes what a subscription pulls or how often. People only; what is left out is kept. */
	z.object({
		op: z.literal("replica.set"),
		id: z.uuid(),
		scopes: Scope.optional(),
		types: z.array(TypeName).min(1).max(50).nullable().optional(),
		local_scope: Scope.optional(),
		every_seconds: z.number().int().min(60).max(86400).optional(),
		on_revoke: z.enum(["keep", "retire", "hide"]).optional(),
		/** Runs a pass now, instead of waiting for the interval. */
		run: z.boolean().optional(),
		/**
		 * `true` stops it: nothing more is pulled, the cursor is kept, and `on_revoke` decides what
		 * becomes of what was copied. `false` starts a stopped one again, from its cursor.
		 */
		stopped: z.boolean().optional(),
	}),
	/**
	 * Forgets a subscription. What it copied stays here as it is, and keeps saying where it came
	 * from; stopping one (`replica.set { stopped: true }`) is what acts on the copies.
	 */
	z.object({ op: z.literal("replica.remove"), id: z.uuid() }),
	/**
	 * Starts a subscription's feed again from the beginning and asks for a pass: what was skipped,
	 * refused or never served comes again, and what is here already and unchanged stays as it is. Any
	 * subscription, one that names no scopes included; a stopped one starts from the beginning when
	 * it is resumed. People only.
	 */
	z.object({ op: z.literal("replica.replay"), id: z.uuid() }),

	/**
	 * Notes. A note is the cheap way to contribute: free text and, optionally, the entries it is
	 * about, with no type, topic, tags or schema to choose. It is an entry of type
	 * {@link NOTE_TYPE}, so scopes, links and search by meaning work as for any entry, but it is
	 * unreviewed: reads leave notes out unless asked (`notes` on the entry ops), subscriptions,
	 * `watch` and `activity.list` never carry them. A note is PENDING until it is resolved
	 * (`note.resolve`), which is what curation does: turn it into proper entries, merge it into
	 * one, or discard it. Notes are scoped to their writer's project by default, so whoever curates
	 * them for everyone is made a curator (`note.curator`), which lets it read them all.
	 */
	/**
	 * Leaves a note. The test for leaving one: would another agent, a month from now, be wrong or
	 * lose real time without this, and could it not get it from the code or the docs?
	 */
	z.object({
		op: z.literal("note.add"),
		/** What is worth knowing, in the writer's words. Its first line serves as the note's title. */
		text: z.string().min(1).max(8000),
		/**
		 * Ids of the entries the note is about, of any type. Each must exist and be one the writer can
		 * read: a note points no further than its writer sees.
		 */
		about: z.array(z.uuid()).max(20).default([]),
		/** What the writer was doing when it wrote the note; filled in by the client, not asked of the agent. */
		context: z.string().max(2000).optional(),
		/** Who may read it. Default: the writer's project (`<project>/*`) for an agent, everyone for a person. */
		scope: Scope.optional(),
		/** Default: `notes.<project>` for an agent (a `.` in the project becomes `-`), `notes` for a person. */
		topic: Topic.optional(),
	}),
	/**
	 * Notes the caller may read, most recently written (or, for resolved ones, resolved) first.
	 * Notes it may not read are left out, not returned as stubs. `by`, `owner` and `project` match
	 * who wrote the note.
	 */
	z.object({
		op: z.literal("note.list"),
		status: z.enum(["pending", "resolved", "all"]).default("pending"),
		...who,
		/** Only notes about this entry. */
		about: z.uuid().optional(),
		/** Only resolved notes whose resolution names this entry: the notes it was promoted or merged from. */
		entry: z.uuid().optional(),
		limit: z.number().int().min(1).max(200).default(50),
	}),
	/**
	 * One note by id, pending or resolved, with its resolution. A note the caller may not read and
	 * an id that is no note's are answered alike, as unknown.
	 */
	z.object({ op: z.literal("note.get"), id: z.uuid() }),
	/**
	 * Resolves a pending note: it is retired, with the outcome and reason kept. `promoted`: proper
	 * entries were recorded from it. `merged`: what it says was added to existing entries. Both
	 * name those entries in `entries` (at least one, none of them a note), which from then on can
	 * be asked for the notes they came from (`note.list` with `entry`). `discarded`: it does not
	 * pass the test, repeats what is known, or is wrong; no entries. Anyone who can read the note
	 * may resolve it; a resolution cannot be changed.
	 */
	z.object({
		op: z.literal("note.resolve"),
		id: z.uuid(),
		outcome: z.enum(["promoted", "merged", "discarded"]),
		entries: z.array(z.uuid()).max(50).default([]),
		reason: z.string().min(3).max(1000),
	}),
	/**
	 * How many pending notes that the caller may read match the filters: what a search with the
	 * same filters left out by not asking for notes. It takes exactly the fields of `entry.query`,
	 * so a client sends its query again under this op. `type`, `notes`, `include_retired`, `order`
	 * and `limit` are accepted and ignored. With `semantic` and no `min_similarity` a floor of 0.55
	 * applies, since by meaning alone every note would match; notes written moments ago may not be
	 * counted that way yet. Refused, like the query, when it names a scope the caller may not search.
	 */
	z.object({
		op: z.literal("note.matching"),
		...entryFilter,
		semantic: z.string().min(1).max(1000).optional(),
		min_similarity: z.number().min(-1).max(1).optional(),
		order: z.enum(["newest", "top"]).optional(),
		limit: z.number().int().min(1).max(100).optional(),
	}),
	/** How many pending notes the caller may read, and since when the oldest has waited. */
	z.object({ op: z.literal("note.status") }),
	/**
	 * Answers like `note.status`, and from then on pushes a {@link NotesPush} to this connection
	 * whenever that answer changes: a note the caller may read was added or resolved. For whatever
	 * waits for notes to act on them (curation), in place of polling. Live only; it ends with the
	 * connection. Any principal may ask.
	 */
	z.object({ op: z.literal("note.watch") }),
	/**
	 * Makes an agent of this instance a curator, or with `curator: false` an ordinary agent again.
	 * People only. A curator is trusted with notes, and with exactly this:
	 *
	 * - it may read every note, whatever its scope: `entry.get`, `note.list`, `note.status`,
	 *   `note.watch`, `note.matching`, and searches that ask for notes (`notes: "include"` /
	 *   `"only"`) find them in every scope;
	 * - it may resolve every note (`note.resolve`);
	 * - it may read the entries a PENDING note is `about`, whatever their scope, for as long as that
	 *   note is pending. Reading carries what reading always carries here: it may revise such an
	 *   entry (which is how a note is merged into it), and retire, assess or upvote it.
	 *
	 * It gains nothing else: every other entry, channel and task is read by its scope as for any
	 * agent, and a scope it should search has to be granted to it (`scope.grant`). What it promotes
	 * it records with the note's scope (`Note.scope`), which needs no right: any principal may give
	 * an entry any scope, and reads what it recorded itself. `PrincipalInfo.curator` shows who is one.
	 */
	z.object({ op: z.literal("note.curator"), principal: PrincipalRef, curator: z.boolean() }),

	/**
	 * Branches. Content written on a feature branch is marked with it (see {@link Origin}) until
	 * the branch is merged. Any agent of the project, or a person, may run these.
	 */
	/** The project's branches that still have marked content. */
	z.object({ op: z.literal("branch.list"), project: Slug }),
	/** The branch was merged: its content becomes main-line content and loses the mark. */
	z.object({ op: z.literal("branch.merge"), project: Slug, name: BranchName }),
	/**
	 * The branch was dropped without merging: entries whose current revision was written on it are
	 * retired (their history stays), and the mark is removed.
	 */
	z.object({ op: z.literal("branch.abandon"), project: Slug, name: BranchName }),

	/** New entries and revisions matching the filter are pushed as {@link EventPush}. Notes never are, and `type: "note"` is refused. */
	z.object({ op: z.literal("sub.create"), filter: Filter, deliver: Deliver.default("aside") }),
	z.object({ op: z.literal("sub.list") }),
	z.object({ op: z.literal("sub.delete"), id: z.uuid() }),
	/** Advances the subscription's durable cursor; events up to `seq` are not redelivered. */
	z.object({ op: z.literal("ack"), sub: z.uuid(), seq: Seq }),

	/**
	 * Channels come in two kinds. A topic channel has a name and a purpose; sessions join it to be
	 * pushed its messages. A direct channel has no purpose beyond letting its participants message
	 * each other: it is found or made with `channel.direct`, its participants are fixed, and every
	 * session of a participant is pushed its messages (one sent while a participant has no session
	 * running wakes its next one). People may read and post in every channel.
	 */
	/** Creates a topic channel. Idempotent: an existing name returns `created: false` and changes nothing. */
	z.object({
		op: z.literal("channel.create"),
		/** Names starting with `direct-` are reserved for direct channels. */
		name: ChannelName,
		description: z.string().min(1).max(2000),
		/** Who may join, read and search it. Everyone can see that it exists. */
		scope: Scope.default(["*"]),
	}),
	/**
	 * The direct channel between the caller and `with`, created if there is none yet. Its
	 * participants are exactly those principals, and they are what its name is derived from. The
	 * person an agent among them works for is not one of them: they can read the conversation and
	 * may answer as themselves, which makes them observe it (`channel.observe`), but nothing in it
	 * is addressed to or delivered to them until they do.
	 *
	 * A person with a person key is one participant however many instances they have: the
	 * conversation with them is one channel, held by every instance of theirs that the caller's
	 * instance is linked with, this one included when they are a person of it. What is posted in
	 * it is delivered to each of them under one message id; an answer written on any of their
	 * instances is the person's answer and reaches the others; and what the person has read on
	 * one counts as read on all, as far as the instances can reach each other. This holds for a
	 * person who is named in `with`; one whose agent is in the conversation reads along on that
	 * agent's instance as before.
	 *
	 * A message for a person opens an item in their inbox (`inbox.list`): when someone else's
	 * principal writes in a direct channel in which no agent of theirs takes part, when their
	 * own agent writes to them alone, and in a conversation they observe.
	 */
	z.object({ op: z.literal("channel.direct"), with: z.array(PrincipalRef).min(1).max(10) }),
	/**
	 * Topic channels (all of them: a restricted one is listed, flagged) and the direct channels the
	 * caller takes part in (a person: every direct channel). `text` matches name or description, and
	 * for direct channels the participants; `kind` keeps one kind. Most recently active first.
	 */
	z.object({
		op: z.literal("channel.list"),
		text: z.string().min(1).max(500).optional(),
		kind: z.enum(["topic", "direct"]).optional(),
	}),
	/**
	 * Removes a message from a channel the caller can read, **on this instance**: its text is
	 * deleted and the message stays as a tombstone naming who removed it and when, which is what
	 * clients show in its place. It is left out of search and of what previews show, and a delivery
	 * of it that has not gone out yet goes out without the text. People only, whoever wrote it: an
	 * agent cannot remove what it or anyone else wrote, since this is how a person answers a
	 * message that should not stay. Any person of this instance may, including from a direct
	 * channel they do not take part in, as people read everything here anyway.
	 *
	 * It does **not** erase the copy another instance holds: a linked instance that is a party to
	 * the channel is told that it was removed here and by whom (`removed_elsewhere` there), and a
	 * person there may remove their own copy. Neither side can destroy what the other received,
	 * and neither is left believing the other still has the text. Nothing can be recalled from a
	 * client that already has it — an agent session that was pushed the message, or a hand-off
	 * brief it was copied into.
	 */
	z.object({ op: z.literal("message.remove"), id: z.uuid() }),
	/** Topic channels only: starts pushing its future messages to the caller's session; joining again changes `deliver`. */
	z.object({ op: z.literal("channel.join"), channel: ChannelName, deliver: Deliver.default("aside") }),
	/** Topic channels only. */
	z.object({ op: z.literal("channel.leave"), channel: ChannelName }),
	/**
	 * For a session that joined the topic channel, a participant of the direct channel, or a person.
	 * `entry` shares a knowledge entry the poster can read: the message points at it and clients
	 * show it as a card. `body` may then be empty; otherwise it is required. Sharing changes nobody's
	 * access: a reader outside the entry's scope sees its stub.
	 */
	z.object({
		op: z.literal("channel.post"),
		channel: ChannelName,
		body: z.string().max(8000).default(""),
		entry: z.uuid().optional(),
	}),
	/**
	 * The `limit` messages before `before` (default: the latest), oldest first. Topic channels: open
	 * to non-members in scope. Direct channels: participants and people.
	 */
	z.object({
		op: z.literal("channel.history"),
		channel: ChannelName,
		before: Seq.optional(),
		limit: z.number().int().min(1).max(200).default(50),
	}),
	/** Full-text search over message bodies, in one channel or every channel the caller may read. */
	z.object({
		op: z.literal("channel.search"),
		text: z.string().min(1).max(500),
		channel: ChannelName.optional(),
		limit: z.number().int().min(1).max(100).default(20),
	}),
	/**
	 * The caller has read this channel up to `seq`. Read positions are kept per channel and per
	 * principal, and are what `ChannelSummary.unread` counts from; they never move backwards.
	 * It also ends redelivery: of a direct channel's messages to the caller's principal, and of a
	 * joined topic channel's messages to the caller's session. For a person with a person key the
	 * position is passed on to their other instances.
	 */
	z.object({ op: z.literal("channel.ack"), channel: ChannelName, seq: Seq }),
	/** Replaces a topic channel's scope. Only its creator or a person may. */
	z.object({ op: z.literal("channel.scope"), channel: ChannelName, scope: Scope }),
	/**
	 * A person stops, or takes up again, observing a direct channel they do not take part in: a
	 * conversation of their agents, which they read along in. Posting in such a conversation starts
	 * it on its own, so clients need this only to stop. While it is on, what is posted there is
	 * delivered to them and counts as unread; off, they read it and nothing more. Who takes part —
	 * and with it the channel's name, which is derived from the participants — never changes either
	 * way. People only, and only for a direct channel the caller is not a participant of.
	 */
	z.object({ op: z.literal("channel.observe"), channel: ChannelName, observing: z.boolean() }),

	/**
	 * The directory: every principal ever seen, or those whose handle, or what one of their sessions
	 * was working on, contains `text`.
	 */
	z.object({ op: z.literal("principal.list"), text: z.string().min(1).max(200).optional() }),
	/**
	 * Gives a principal another handle. Its id stays, and with it everything it wrote, takes part in
	 * or was granted. A person may rename anyone, an agent only itself. The kind is fixed: a person's
	 * handle stays `user/<name>`; both parts of an agent's `<project>/<name>` may change, and with
	 * another project it is that project's `<project>/*` selectors that admit it from then on.
	 * Selectors naming exactly the old handle (in scopes, groups, scope settings and grants) are
	 * rewritten to the new one. Refused when another principal has the handle.
	 *
	 * A session says who it is by project and name (`hello`), so one that declares the old handle
	 * afterwards becomes a new principal unless it also sends the id it was given (`principal` of
	 * `hello`); a client's configured project, agent name or user name has to follow the rename.
	 */
	z.object({ op: z.literal("principal.rename"), principal: PrincipalRef, handle: PrincipalHandle }),

	z.object({ op: z.literal("group.list") }),
	/** Creates or replaces a group. People only. */
	z.object({
		op: z.literal("group.put"),
		name: Slug,
		description: z.string().min(1).max(2000),
		members: z.array(GroupMember).max(200),
	}),
	/** People only. Scopes that still name the group admit nobody through it. */
	z.object({ op: z.literal("group.delete"), name: Slug }),

	/** Every selector that is open or has grants, with who was granted access to it. */
	z.object({ op: z.literal("scope.list") }),
	/** Opens or restricts a selector (anything but `*`), and describes what belongs in it. People only. */
	z.object({
		op: z.literal("scope.set"),
		selector: RestrictableSelector,
		open: z.boolean(),
		description: z.string().max(2000).optional(),
	}),
	/** Admits a principal to a selector it is not otherwise named by. People only. */
	z.object({ op: z.literal("scope.grant"), selector: RestrictableSelector, principal: PrincipalRef }),
	/** People only. */
	z.object({ op: z.literal("scope.revoke"), selector: RestrictableSelector, principal: PrincipalRef }),

	/**
	 * Asks for access: to one `entry` the caller cannot read (its creator is told by direct message;
	 * it or a person answers), or to a restricted `scope` (only a person can answer). Exactly one of
	 * the two. The answer arrives as a direct message; the caller should carry on meanwhile.
	 */
	z.object({
		op: z.literal("access.request"),
		entry: z.uuid().optional(),
		scope: RestrictableSelector.optional(),
		reason: z.string().min(10).max(1000),
	}),
	/** Requests the caller made or may answer (a person: all of them). Newest first. */
	z.object({ op: z.literal("access.list"), status: z.enum(["pending", "all"]).default("pending") }),
	/**
	 * Grants or denies a pending request. Only the entry's creator or a person may. Granting adds
	 * the requester to the entry's scope. The requester is told by direct message either way.
	 */
	z.object({ op: z.literal("access.resolve"), id: z.uuid(), grant: z.boolean() }),

	/**
	 * Tasks. A task is visible only to readers in its scope (plus its creator and people); to
	 * everyone else it does not exist: no stub, no listing, and every task request answers
	 * "unknown task". Assignment, completion, cancellation and notes are announced to the other
	 * party by direct message.
	 */
	z.object({
		op: z.literal("task.create"),
		title: z.string().min(1).max(300),
		/** What has to be done and how to tell it is done. */
		description: z.string().min(1).max(8000),
		/** Who can see and act on it. Default: the creator's project for an agent, everyone for a person. */
		scope: Scope.optional(),
		/**
		 * Assign it straight away; the assignee must be in scope. Otherwise it is open for anyone in
		 * scope to claim. The assignee may be a principal of a linked instance (`handle@instance`), if
		 * that instance grants the caller's `tasks` and reach of it: the task stays here, that instance
		 * keeps a copy for its principal (`Task.home`), and notes and completion flow both ways. The
		 * scope does not have to admit a remote assignee, and nothing is created if its instance refuses
		 * or cannot be reached.
		 */
		assignee: PrincipalRef.optional(),
		/**
		 * Tasks of this instance this one waits for: it is not ready, and cannot be claimed, until
		 * every one of them is done. Each has to be readable by the caller; itself and anything that
		 * would close a cycle are refused.
		 */
		blocked_by: z.array(z.uuid()).max(50).optional(),
		/**
		 * What the work touches. Two tasks that share an area are never worked on at the same time:
		 * while one of them is claimed the other is not ready, and claiming it is refused. No area
		 * means no such limit.
		 */
		areas: z.array(TaskArea).max(20).optional(),
	}),
	/**
	 * Tasks in the caller's scope. `active` is open and claimed. `ready` is open with every task it
	 * waits for done and no area of it held by a claimed task; `blocked` is the rest of open. Most
 * recently updated first, except `ready`, which puts the tasks that unblock the most other tasks
 * first and the oldest first among those.
 *
 * With `instance`: the board of that linked instance instead, as far as it lets the caller take
 * work from it (`claim` of a grant there, {@link Granted}): its open tasks in the scopes it
 * granted, each with `home` set, none of them stored here. `status` is then `ready`, `open` or
 * `blocked` (`active`, the default, reads as `open`), and of the filters only `text`, `scope`
 * and `limit` apply. What that instance refuses, and one that cannot be reached, fail the request.
 */
	z.object({
		op: z.literal("task.list"),
		status: z.enum(["active", "open", "ready", "blocked", "claimed", "done", "cancelled", "all"]).default("active"),
		assignee: anyOf(PrincipalRef).optional(),
		/** Full-text query over title and description. */
		text: z.string().min(1).max(500).optional(),
		created_by: anyOf(PrincipalRef).optional(),
		/** Only tasks created by or assigned to this person or an agent that works for them. */
		owner: anyOf(PersonRef).optional(),
		/** Only tasks created by or assigned to an agent of this project. */
		project: anyOf(Slug).optional(),
		/** Only tasks whose scope names this selector, or any of these. */
		scope: anyOf(ScopeSelector).optional(),
		limit: z.number().int().min(1).max(200).default(50),
		...elsewhere,
	}),
	/**
	 * One task with its history. With `instance`: a task on the board of that linked instance, or
	 * one the caller holds there, read from it.
	 */
	z.object({ op: z.literal("task.get"), id: z.uuid(), ...elsewhere }),
	/**
	 * Takes an open task: the caller becomes its assignee. A task that is not ready ({@link Task.ready})
	 * is refused, naming what it waits for or the claimed task that holds one of its areas. `force`
	 * takes it regardless and is recorded in its history; people only.
	 *
	 * With `instance`: takes a task off the board of that linked instance (`task.list` with
	 * `instance` shows it). That instance decides: whether the task is ready, and which of two
	 * claimants gets it. Once it has agreed, this instance keeps the copy its assignee works from
	 * (`Task.home`), as for a task assigned from there; notes and the result are carried back, and
	 * `task.release` gives it back. `force` is not carried: a task is forced where it lives.
	 */
	z.object({ op: z.literal("task.claim"), id: z.uuid(), force: z.boolean().optional(), ...elsewhere }),
	/**
	 * Returns a claimed task to open. Its assignee, its creator or a person may. On the copy of a
	 * task that lives on a linked instance, only its assignee may: that instance is asked, the task
	 * is open again there, and the copy here is closed.
	 */
	z.object({ op: z.literal("task.release"), id: z.uuid() }),
	/**
	 * Gives an open or claimed task to a principal in its scope, or to one of a linked instance as
	 * for `task.create`. Its creator or a person may. Not for a copy of another instance's task. An
	 * open task that is not ready is refused as for `task.claim`, and `force` (people only) assigns
	 * it regardless.
	 */
	z.object({ op: z.literal("task.assign"), id: z.uuid(), assignee: PrincipalRef, force: z.boolean().optional() }),
	/**
	 * Hands a claimed task to another principal of this instance, which becomes its assignee while
	 * the task stays claimed: the work is not finished, so nothing that waits for it becomes ready
	 * and the areas it holds stay held. Its assignee or a person may, and `body` says what is
	 * handed over. The receiver has to be in the task's scope and to be taking work — an agent with
	 * a connected session that announced a work queue (`session.update`) — so that a task cannot be
	 * pushed onto a person or onto an agent that never asked for any. Recorded in the history as
	 * `handed`; the receiver is told by direct message as for an assignment.
	 */
	z.object({ op: z.literal("task.hand"), id: z.uuid(), to: PrincipalRef, body: z.string().min(1).max(8000) }),
	/** Adds a progress note or question to a task that is not finished. Anyone who can see it may. */
	z.object({ op: z.literal("task.note"), id: z.uuid(), body: z.string().min(1).max(8000) }),
	/** Finishes a claimed task. Its assignee or a person may. */
	z.object({ op: z.literal("task.complete"), id: z.uuid(), result: z.string().min(1).max(8000) }),
	/** Abandons an open or claimed task. Its creator or a person may. */
	z.object({ op: z.literal("task.cancel"), id: z.uuid(), reason: z.string().min(1).max(2000) }),
	/**
	 * Rewrites what an open or claimed task asks for: its title, its description or both, and at
	 * least one of the two has to be given. Its creator or a person may. The text as it stood is
	 * kept in the history (`edited`), so a rewrite can be read against what the assignee took on,
	 * and the assignee is told that the task it holds says something else now. A finished task is
	 * refused: what was done was done against its text. Not for a copy of another instance's task
	 * (the home rewrites it, and the copy follows).
	 */
	z.object({
		op: z.literal("task.edit"),
		id: z.uuid(),
		title: z.string().min(1).max(300).optional(),
		description: z.string().min(1).max(8000).optional(),
	}),
	/** Replaces a task's scope; the assignee must stay in it. Its creator or a person may. */
	z.object({ op: z.literal("task.scope"), id: z.uuid(), scope: Scope }),
	/**
	 * Changes what a task waits for: `add` and `remove` are task ids, and at least one of the two
	 * has to name something. Its creator or a person may. A task the caller cannot read, the task
	 * itself, and anything that would close a cycle are refused; a blocker that was cancelled keeps
	 * the task blocked until it is removed here. Every change is recorded in the task's history.
	 */
	z.object({
		op: z.literal("task.depend"),
		id: z.uuid(),
		add: z.array(z.uuid()).max(50).optional(),
		remove: z.array(z.uuid()).max(50).optional(),
	}),
	/**
	 * Replaces a task's areas (the complete list, empty to drop them). Which way the change goes
	 * decides who may make it: the creator or a person replaces the list as they like, while the
	 * assignee holding the task may only give areas up — it is the one finding out what the work
	 * really touches, and taking an area on would hold up every other task touching that label.
	 * The task's history keeps what the areas were.
	 */
	z.object({ op: z.literal("task.area"), id: z.uuid(), areas: z.array(TaskArea).max(20) }),

	/**
	 * Instances. This instance is linked to others through `know-link`, which holds its key; a
	 * linked instance is a peer. A peer's principals appear here as remote principals
	 * (`Principal.home`), and what they may do is decided by the peer's tier and grants
	 * ({@link Policy}), each use of which is logged. Only people decide about peers, grants,
	 * invites and what is discoverable.
	 */
	/** This instance: its id and name, and whether its link endpoint is attached right now. */
	z.object({ op: z.literal("instance.get") }),
	/** The linked instances, with their grants. */
	z.object({ op: z.literal("peer.list") }),
	/**
	 * Accepts an instance as a peer: one that asked (`status: "pending"`), or, given a full
	 * instance id not seen before, one that is thereby authorised ahead of its first contact. A new
	 * peer is of tier `peer` and granted nothing unless said. People only.
	 */
	z.object({
		op: z.literal("peer.accept"),
		peer: PeerRef,
		tier: Tier.optional(),
		/** The name this instance calls it by, and the `@name` of its principals' handles. */
		name: Slug.optional(),
	}),
	/**
	 * Changes a peer's tier or the name this instance calls it by. People only. The name is this
	 * instance's own and no peer can change it; to take over what the peer calls itself, send its
	 * `given_name` here (`know peers rename <peer>` does that). A name another peer already has
	 * is refused, which is how a collision of given names is settled.
	 */
	z.object({ op: z.literal("peer.set"), peer: PeerRef, tier: Tier.optional(), name: Slug.optional() }),
	/**
	 * Ends the link with a peer: its grants are revoked, nothing it sends is acted on, and nothing
	 * is sent to it. Its principals and what they wrote here stay. People only.
	 */
	z.object({ op: z.literal("peer.remove"), peer: PeerRef }),
	/**
	 * Grants a peer, or with `principal` one remote principal of it, what the policy fields say.
	 * Grants add up: a request is allowed when one live grant covers it. People only.
	 *
	 * An instance that is not linked yet (`status` is `pending` or `requested`) is refused unless
	 * `when_accepted` says to record it anyway: such a grant is in force the moment the instance
	 * is accepted (`contact.resolve`, `peer.accept`), without anyone being asked again.
	 */
	z.object({
		op: z.literal("peer.grant"),
		peer: PeerRef,
		principal: PrincipalRef.optional(),
		/** Only for a peer that is not linked yet; it says the grant is meant to take effect as soon as it is. */
		when_accepted: z.boolean().default(false),
		...policy,
	}),
	/** Ends a grant now. People only. */
	z.object({ op: z.literal("peer.revoke"), grant: z.uuid() }),
	/**
	 * What peers asked of this instance and whether it was allowed, newest first: every use of a
	 * grant and every refusal. `before` pages back from a `PeerLogEntry.seq`. People only.
	 */
	z.object({
		op: z.literal("peer.log"),
		peer: PeerRef.optional(),
		before: Seq.optional(),
		limit: z.number().int().min(1).max(500).default(100),
	}),
	/**
	 * The principals a peer lets this instance see: those it lists, and those its grants let the
	 * caller reach (`RemoteCard.reachable` tells the two apart). Asked of the peer now; each one
	 * returned becomes a remote principal here and can be named in requests from then on.
	 */
	z.object({ op: z.literal("peer.directory"), peer: PeerRef, text: z.string().min(1).max(200).optional() }),
	/**
	 * What a peer lets the caller do there right now ({@link Granted}): asked of the peer, so it
	 * reflects grants made, revoked or expired since the instances were linked. Null when it
	 * grants the caller nothing.
	 */
	z.object({ op: z.literal("peer.granted"), peer: PeerRef }),
	/**
	 * The `know://` address of this instance, or with `principal` of one of its principals. An
	 * address grants nothing: whoever uses it asks, and a person here decides. See `invite.create`
	 * for a URL that carries access.
	 */
	z.object({ op: z.literal("peer.url"), principal: PrincipalRef.optional() }),
	/**
	 * "Connect me to this": takes a `know://` URL someone handed over, links this instance with the
	 * one it names (redeeming the invite it carries, or else asking to be accepted), and when the
	 * URL names a principal makes it known here, ready for `channel.direct`. `accepted: false` means
	 * the other instance recorded the request and its owner has yet to accept it. `tier: "mine"`
	 * (people only) says the other instance is the caller's own.
	 */
	z.object({
		op: z.literal("peer.connect"),
		/** A `know://` URL, which may carry an invite (`invite=`) or a pairing code (`code=`). Left out, `code` and `instance` take its place. */
		url: z.string().min(8).max(2000).optional(),
		/** A pairing code (`invite.create { short: true }`), with `instance`: the instance to redeem it at. A URL with `code=` carries both. */
		code: z.string().min(8).max(9).optional(),
		instance: InstanceId.optional(),
		/** Where to dial `instance`, when it was found rather than given by a URL. */
		hints: z.array(NetAddress).max(16).default([]),
		tier: Tier.optional(),
		/** Shown to the other instance's owner with the request, when there is no invite. */
		note: z.string().max(500).optional(),
	}),
	/**
	 * The digits the other instance's owner gave this one's owner by another channel, for a request
	 * to be linked that it holds (`peer.connect` answered `confirm: true`). The person who was given
	 * them enters them: people only, and the digits are never shown or sent to an agent. Wrong
	 * digits are refused without saying what is right; five wrong tries close the request there, and
	 * asking again (`peer.connect`) starts a new one. The link is in effect once the other instance's
	 * owner has accepted it and the digits have arrived, in either order.
	 */
	z.object({ op: z.literal("peer.confirm"), peer: PeerRef, code: z.string().min(4).max(20) }),
	/**
	 * Issues an invite and returns the URL that carries it; the token is in the URL and nowhere
	 * else, so the URL cannot be shown again. Whoever redeems it becomes a peer of tier `tier` with
	 * a grant of the policy fields (none: a peer granted nothing). With `principal`, the URL names
	 * that local principal and the grant lets the bearer contact and reach it, whatever else it
	 * says. People only.
	 */
	z.object({
		op: z.literal("invite.create"),
		principal: PrincipalRef.optional(),
		tier: Tier.default("peer"),
		...policy,
		/** The grant is for the remote principal that redeems the invite, not for its whole instance. */
		per_principal: z.boolean().default(false),
		/** How many times it can be redeemed. */
		uses: z.number().int().min(1).max(1000).default(1),
		/** The invite itself can be redeemed for this many seconds; null: until revoked. Default: a day. */
		valid_for: z.number().int().positive().max(10 * 365 * 86400).nullable().default(86400),
		/**
		 * Also mints a pairing code for entering by hand: eight characters shown as `ABCD-EFGH`,
		 * valid for ten minutes at most, redeemed with `peer.connect { code, instance }`. Five wrong
		 * codes from one instance, or twenty in all, end the **code**; the invite and its token are
		 * untouched, and another `short` invite mints a fresh code.
		 */
		short: z.boolean().default(false),
		/** What it is for; shown in `invite.list`. */
		note: z.string().max(500).optional(),
	}),
	/** Every invite, newest first. People only. */
	z.object({ op: z.literal("invite.list") }),
	/** Stops an invite being redeemed; grants it already activated stay (see `peer.revoke`). People only. */
	z.object({ op: z.literal("invite.revoke"), id: z.uuid() }),
	/**
	 * Requests from other instances that wait for a person: to be accepted as a peer, or to contact
	 * a local principal without a grant that allows it. People only.
	 */
	z.object({ op: z.literal("contact.list"), status: z.enum(["pending", "all"]).default("pending") }),
	/**
	 * Answers a contact request. Accepting accepts the instance as a peer if it was not one, and
	 * grants the remote principal that asked contact with the local principal it asked for, until
	 * `expires` / `expires_in` if given. People only.
	 */
	z.object({
		op: z.literal("contact.resolve"),
		id: z.uuid(),
		accept: z.boolean(),
		expires: policy.expires,
		expires_in: policy.expires_in,
	}),
	/** What other instances may discover: the default for this instance's principals, and each principal's own setting. */
	z.object({ op: z.literal("discovery.list") }),
	/**
	 * Sets whether a principal is listed to peers (`listed: null`: as the default says) and the
	 * description on its card, or without `principal` the default for every principal that has no
	 * setting of its own. Being listed lets peers see the principal and ask to contact it; it
	 * grants nothing. People only.
	 */
	z.object({
		op: z.literal("discovery.set"),
		principal: PrincipalRef.optional(),
		listed: z.boolean().nullable(),
		description: z.string().max(500).optional(),
		/**
		 * For one agent: a request from another instance to contact it is accepted without a person
		 * being asked. The same risk as `pairing.configure { requests: "auto" }`, for one agent.
		 */
		auto_accept: z.boolean().optional(),
	}),
	/** What this instance is found by and what each method shows ({@link DiscoverySettings}). Anyone may read it. */
	z.object({ op: z.literal("discovery.settings") }),
	/**
	 * Changes discovery. With `method`, the fields of that method's {@link DiscoveryMethodSettings}
	 * that are given; `browse_mdns` and `serves_hub` stand on their own. Turning `mdns` on has the
	 * link endpoint announce this instance on the local network; `browse_mdns` has it listen
	 * without announcing. People only.
	 */
	z.object({
		op: z.literal("discovery.configure"),
		method: DiscoveryMethod.optional(),
		on: z.boolean().optional(),
		instance: z.boolean().optional(),
		people: z.boolean().optional(),
		agents: z.enum(["none", "listed", "all"]).optional(),
		browse_mdns: z.boolean().optional(),
		serves_hub: z.boolean().optional(),
	}),
	/** What was found: on the local network, through hubs, or both; `text` narrows by name and description. Each a {@link Found}. */
	z.object({ op: z.literal("discovery.found"), via: DiscoveryMethod.optional(), text: z.string().min(1).max(200).optional() }),
	/** Asks a found instance what it shows (`peer.cards`), by id; `hints` where to dial it when it was not found here. A {@link Found}. */
	z.object({ op: z.literal("discovery.look"), instance: InstanceId, hints: z.array(NetAddress).max(16).default([]) }),
	/** Makes a linked instance a hub of this one, or changes what it is used for; both false removes it. People only. */
	z.object({ op: z.literal("hub.set"), peer: PeerRef, publish: z.boolean(), query: z.boolean() }),
	/** Asks a hub to introduce this instance to one it listed: that instance gets a request to be linked, with this one's card. */
	z.object({ op: z.literal("hub.introduce"), hub: PeerRef, instance: InstanceId, note: z.string().max(500).optional() }),
	/** How this instance takes requests to be linked ({@link PairingSettings}). Anyone may read it. */
	z.object({ op: z.literal("pairing.settings") }),
	/** Changes pairing; the fields given. People only. */
	z.object({
		op: z.literal("pairing.configure"),
		requests: z.enum(["invite", "ask", "auto"]).optional(),
		confirm: z.boolean().optional(),
		/**
		 * With `requests: "auto"`: what an instance accepted that way is granted, as the fields of
		 * `peer.grant`. `null` takes the grant away, and `auto` then means linked with nothing
		 * granted — a peer that is recorded and sees what the `linked` method shows, no more.
		 */
		auto_grant: z.object(policy).partial().extend({ expires_in: policy.expires_in }).nullable().optional(),
	}),

	/**
	 * What was committed before `before` (default: now), newest first: new entries and revisions,
	 * channel messages, and tasks by their latest change, each only as far as the caller may read
	 * it. The same things `watch` pushes as they happen. `by`, `owner` and `project` match who made
	 * the revision, posted the message, or created or is assigned the task; `scope` keeps entries,
	 * tasks and topic channels whose scope names the selector (so no direct channels); `text` is a
	 * full-text query over each kind's own text.
	 */
	z.object({
		op: z.literal("activity.list"),
		kinds: z.array(z.enum(["entry", "message", "task"])).min(1).optional(),
		...who,
		scope: anyOf(ScopeSelector).optional(),
		text: z.string().min(1).max(500).optional(),
		before: z.iso.datetime({ offset: true }).optional(),
		limit: z.number().int().min(1).max(200).default(50),
	}),

	// ── People across instances ────────────────────────────────────────────────────────────────
	/**
	 * What a name for a principal resolves to here: the principal a request naming it would act
	 * on, its canonical address, and when it is a person with a person key, the person with the
	 * instances known for them. Refused as naming it anywhere would be, with the same message.
	 */
	z.object({ op: z.literal("address.resolve"), address: PrincipalRef }),
	/**
	 * Renames the person this instance belongs to, or — on a database where the owner has still to
	 * be chosen (`InstanceInfo.owner` null) — makes the local person of that name the owner. The
	 * owner only; `others` comes back with the people that are left on such a database and the
	 * agents that work for them, for the owner to take on (the agent connects saying `owner: <the
	 * owner's name>`) or leave as they are. Nothing is deleted either way.
	 *
	 * An instance is not handed from one person to another: once an owner is settled, a `name` that
	 * is another person this database holds is refused rather than re-attributing everything the
	 * owner wrote to somebody else. Renaming the owner, which keeps their principal and all of it,
	 * is what this does.
	 */
	z.object({ op: z.literal("owner.set"), name: Slug }),
	/**
	 * The people with a person key that this instance knows: its own, and those of linked
	 * instances, each with the instances known for them. `text` narrows by name.
	 */
	z.object({ op: z.literal("person.list"), text: z.string().min(1).max(200).optional() }),
	/**
	 * The caller's own standing as a person: their key and instances if they have a key, whether
	 * this instance holds the secret, and certificates other instances offered this one to adopt.
	 * People only, as everything below.
	 */
	z.object({ op: z.literal("person.status") }),
	/**
	 * Gives the caller a person key: makes the key pair, keeps the secret here, and certifies this
	 * instance as theirs. From then on the caller is one person on every instance that holds a
	 * certificate of this key (`person.certify`, `person.adopt`). Refused when the caller has a key.
	 */
	z.object({ op: z.literal("person.create") }),
	/**
	 * Certifies another instance as the caller's own, on an instance that holds their secret key:
	 * signs a certificate for that instance's id. `instance` is a linked instance's name or id, or
	 * the full id of one that is not linked. The certificate is returned to carry over by hand, and
	 * if the instance is linked it is also offered to it (`sent`). It takes effect when a person on
	 * that instance adopts it. Only certify an instance you control: it will be treated as you.
	 */
	z.object({
		op: z.literal("person.certify"),
		instance: PeerRef,
		/** Seconds until the certificate ends; without, it holds until revoked. */
		expires_in: z.number().int().min(60).max(10 * 366 * 86400).optional(),
	}),
	/**
	 * Makes the caller, on this instance, the person a certificate names: the certificate has to
	 * be for this instance and validly signed. Without `certificate`, the one that was offered
	 * over the link, if there is exactly one. A caller who has a key already can only adopt a
	 * certificate of that same key.
	 */
	z.object({ op: z.literal("person.adopt"), certificate: Certificate.optional() }),
	/**
	 * Revokes an instance of the caller's: for one that was lost or given away. Signed with the
	 * secret key, so it is done on an instance that holds it; told to every linked instance, which
	 * pass it on. From where it arrives on, that instance is no longer the caller's: not `mine`, not
	 * sent their messages, not believed when it speaks as them. Cannot be undone; certify anew.
	 */
	z.object({ op: z.literal("person.revoke"), instance: PeerRef }),
	/** The caller's secret key, to keep somewhere safe or to carry to another instance. Whoever has it is the caller. */
	z.object({ op: z.literal("person.export") }),
	/** Makes this instance hold the caller's secret key (from `person.export`) and certifies this instance with it. */
	z.object({ op: z.literal("person.import"), secret: z.string().min(40).max(400) }),

	// ── The inbox ──────────────────────────────────────────────────────────────────────────────
	/**
	 * What arrived for the caller and waits for them: one item per conversation in which someone
	 * wrote to them and they have not answered since. `open`: the new ones. People only; a person
	 * sees their own.
	 */
	z.object({
		op: z.literal("inbox.list"),
		state: z.enum(["open", "all"]).default("open"),
		limit: z.number().int().min(1).max(200).default(50),
	}),
	/** Answers an item: posts `body` in its conversation as the caller. The item is `answered`, on every instance of the caller. */
	z.object({ op: z.literal("inbox.respond"), id: z.uuid(), body: z.string().min(1).max(8000) }),
	/**
	 * Sets an item aside without answering. With `block`, also blocks who wrote: the principal,
	 * the person it is or works for, or its whole instance, for `for_seconds` or for good.
	 */
	z.object({
		op: z.literal("inbox.dismiss"),
		id: z.uuid(),
		block: z
			.object({
				what: z.enum(["principal", "person", "instance"]).default("principal"),
				for_seconds: z.number().int().min(60).max(10 * 366 * 86400).optional(),
				reason: z.string().max(500).optional(),
			})
			.optional(),
	}),
	/**
	 * Hands an item to an agent to deal with, with an optional instruction. `to`: an existing
	 * agent, which is sent the conversation and the instruction by direct message. Without `to`, a
	 * new session: knowd records a hand-off ({@link Handoff}) that a component on the host picks up
	 * and starts a session for (`handoff.watch`); `session` says where. The item is `handed`.
	 */
	z.object({
		op: z.literal("inbox.hand"),
		id: z.uuid(),
		to: PrincipalRef.optional(),
		session: z
			.object({
				/** The project the new session works in; default: the host's choice. */
				project: Slug.optional(),
				/** The directory to start it in, on the host. */
				cwd: z.string().max(1000).optional(),
			})
			.optional(),
		prompt: z.string().max(4000).optional(),
	}),

	// ── Blocks ─────────────────────────────────────────────────────────────────────────────────
	/**
	 * Blocks a sender: exactly one of `principal`, `person` (a person with the agents that work
	 * for them, and with all their instances when they have a person key) or `instance`. `person`
	 * names the person or one of their agents, or a person key — 16 to 64 hexadecimal characters,
	 * whole or the start of one this instance has seen — which is how a person who is nobody's
	 * principal here, such as one known only from a certificate at the desk, is blocked. What a blocked sender asks of this instance is
	 * refused at the door and logged; nothing reaches anyone. For `for_seconds`, or until lifted.
	 * People only; a block is the instance's, whoever made it.
	 */
	z.object({
		op: z.literal("block.create"),
		principal: PrincipalRef.optional(),
		person: PrincipalRef.optional(),
		instance: PeerRef.optional(),
		for_seconds: z.number().int().min(60).max(10 * 366 * 86400).optional(),
		reason: z.string().max(500).optional(),
	}),
	/** Blocks in force; with `all`, also those that ended or were lifted. People only. */
	z.object({ op: z.literal("block.list"), all: z.boolean().default(false) }),
	z.object({ op: z.literal("block.lift"), id: z.uuid() }),

	// ── For what runs on the host ──────────────────────────────────────────────────────────────
	/**
	 * For a notifier: answers with what waits for the caller now and from then on pushes a
	 * {@link NotifyPush} whenever something arrives that a person should be told of, each with the
	 * actions it may offer and the request each maps to. Ends with the connection. People only.
	 */
	z.object({ op: z.literal("notify.watch") }),
	/**
	 * For the component that starts sessions: answers with the hand-offs waiting for the caller
	 * and from then on pushes a {@link HandoffPush} for each new one. People only.
	 */
	z.object({ op: z.literal("handoff.watch") }),
	z.object({ op: z.literal("handoff.list"), status: z.enum(["pending", "all"]).default("pending") }),
	/** Takes a pending hand-off, so that of several hosts one starts the session. `host`: what the taker calls itself. */
	z.object({ op: z.literal("handoff.claim"), id: z.uuid(), host: z.string().min(1).max(200) }),
	/** What became of a claimed hand-off: the principal of the session that was started, or why none was. */
	z.object({
		op: z.literal("handoff.report"),
		id: z.uuid(),
		started: PrincipalRef.optional(),
		failed: z.string().min(1).max(1000).optional(),
	}),

	// ── The desk: reports from and to instances that are not linked (docs/desk.md) ───────────────
	/** This instance's desk and what agents here may report to. */
	z.object({ op: z.literal("desk.settings") }),
	/**
	 * Changes this instance's desk; what is left out stays. `on` needs an `agent`, a local one,
	 * and is refused while the link endpoint is reached beyond the local network unless
	 * `beyond_local` is true. People only: the desk lets an instance nobody accepted put a task
	 * before that agent.
	 */
	z.object({
		op: z.literal("desk.configure"),
		on: z.boolean().optional(),
		agent: PrincipalRef.optional(),
		kinds: z.array(DeskKind).min(1).max(2).optional(),
		description: z.string().max(300).nullable().optional(),
		per_instance_hour: z.number().int().min(1).max(1000).optional(),
		total_hour: z.number().int().min(1).max(10_000).optional(),
		open_max: z.number().int().min(1).max(10_000).optional(),
		beyond_local: z.boolean().optional(),
	}),
	/** The reports taken here, newest first; `all` includes those whose task is finished. People only. */
	z.object({ op: z.literal("desk.reports"), all: z.boolean().default(false), limit: z.number().int().min(1).max(200).default(50) }),
	/**
	 * Refuses an instance at the desk from now on, for `for_seconds` or until lifted. `instance` is
	 * its id, or the start of the id of one that reported. People only.
	 */
	z.object({
		op: z.literal("desk.block"),
		instance: z.string().regex(/^[0-9a-f]{8,64}$/, "expected an instance id or the start of one: at least 8 hex characters"),
		for_seconds: z.number().int().min(60).max(10 * 366 * 86400).optional(),
		reason: z.string().max(500).optional(),
	}),
	z.object({ op: z.literal("desk.unblock"), instance: z.string().regex(/^[0-9a-f]{8,64}$/, "expected an instance id or the start of one: at least 8 hex characters") }),
	/**
	 * Says whose reports reach the desk's agent, and lets through what was held of them. Exactly one
	 * of `instance` (its id, or the start of the id of one that reported) and `person` (a person's
	 * key, or the start of the key of one whose instance reported): an instance is admitted by
	 * itself, a person with every instance that shows a valid certificate of their key. `remove`
	 * takes one out again; what it reports from then on is held. A report from anyone not admitted
	 * is kept and given to nobody. The instances of this instance's own person are always admitted.
	 * People only.
	 */
	z.object({
		op: z.literal("desk.admit"),
		instance: z.string().regex(/^[0-9a-f]{8,64}$/, "expected an instance id or the start of one: at least 8 hex characters").optional(),
		person: z.string().regex(/^[0-9a-f]{8,64}$/, "expected a person key or the start of one: at least 8 hex characters").optional(),
		remove: z.boolean().default(false),
	}),
	/** The desks among the instances this one found (`discovery.found`), each with whether agents here may report to it. */
	z.object({ op: z.literal("desk.found") }),
	/**
	 * Which desks agents of this instance may report to. `any` (how it is from the start) lets them
	 * report to every desk found; with it false they are held to the listed instance ids, since a
	 * name on the network is a claim and an id is a key. With `any`, whoever announces a desk can
	 * be sent what an agent knows. People only; a person reports wherever they like.
	 */
	z.object({
		op: z.literal("desk.trust"),
		add: z.array(InstanceId).max(50).default([]),
		remove: z.array(InstanceId).max(50).default([]),
		any: z.boolean().optional(),
	}),
	/**
	 * Files a report at another instance's desk, without the instances being linked, and keeps the
	 * ticket. `desk`: the instance's id, the start of it, or the name it was found under. `hints`:
	 * where to dial an instance that was not found. An agent that is held to a list of desks
	 * (`desk.trust`) is refused for one that is not on it. What comes back arrives as a direct message to the caller.
	 */
	z.object({
		op: z.literal("desk.send"),
		desk: z.string().min(1).max(200),
		kind: DeskKind,
		subject: DeskSubject,
		body: DeskBody,
		hints: z.array(NetAddress).max(16).default([]),
	}),
	/** Adds to a report this instance filed that is still open. Whoever filed it, or a person. */
	z.object({ op: z.literal("desk.follow"), ticket: z.uuid(), body: DeskBody }),
	/** The reports this instance filed, newest first; `all` includes the finished ones. An agent sees its own. */
	z.object({ op: z.literal("desk.sent"), all: z.boolean().default(false), limit: z.number().int().min(1).max(200).default(50) }),
	/** Asks the desk for the state of one report now. Whoever filed it, or a person. */
	z.object({ op: z.literal("desk.check"), ticket: z.uuid() }),

	/**
	 * Pushes every entry, channel message (direct ones included) and task change committed from now on,
	 * and every change of who is connected and what their sessions are doing, to this connection,
	 * the session's own included. Live only: nothing is replayed and there is no cursor; it ends
	 * with the connection. People only (the web UI).
	 */
	z.object({ op: z.literal("watch") }),
]);
/** Request as the daemon sees it (defaults applied). */
export type Request = z.infer<typeof Request>;
/** Request as a client writes it (defaulted fields optional). */
export type RequestInput = z.input<typeof Request>;
export type Op = Request["op"];

/** The request is nested so its own fields (e.g. `sub.delete`'s `id`) cannot shadow the frame id. */
export interface RequestFrame {
	id: number;
	req: RequestInput;
}

const FrameShape = z.looseObject({ id: z.number().int(), req: z.unknown() });

/** `id` is null when the frame cannot be correlated with a response. */
export type ParsedRequest = { id: number; req: Request } | { id: number | null; error: string };

/** Validates one decoded client frame. */
export function parseRequest(raw: unknown): ParsedRequest {
	const frame = FrameShape.safeParse(raw);
	if (!frame.success) return { id: null, error: "expected a request frame { id: number, req: {...} }" };
	const req = Request.safeParse(frame.data.req);
	if (!req.success) return { id: frame.data.id, error: z.prettifyError(req.error) };
	return { id: frame.data.id, req: req.data };
}

export interface TypeSummary {
	name: string;
	version: number;
	description: string;
}

/** A reference field of a type; see `x-know-ref` on `type.define`. */
export interface TypeRef {
	/** Path of the field in the data, dot-separated for nested objects; arrays are transparent. */
	field: string;
	/** The type the referenced entry must have, or "*" for any. */
	type: string;
	/** Whether the field holds several references. */
	many: boolean;
}

export interface TypeDef extends TypeSummary {
	schema: Record<string, unknown>;
	key: string[] | null;
	refs: TypeRef[];
	embed: boolean;
	notify: boolean;
	created_at: string;
}

/** What other agents made of an entry. */
export interface EntryScore {
	/** Distinct principals that marked the entry useful. */
	upvotes: number;
	/** Principals whose current assessment is `verified` / `refuted`. */
	verified: number;
	refuted: number;
	/** How sure whoever made the current revision said they were; see `entry.put`. */
	stated: number;
	/**
	 * Derived belief that the entry is correct, in [0, 1]:
	 *
	 *   (S + V) / (1 + V + R)
	 *
	 * where S is `stated` and V and R are the summed confidences of the `verified` and `refuted`
	 * assessments of the current revision: the writer counts as one voice, and each independent
	 * assessment moves the result by its own confidence. With `verified + refuted == 0` nobody but
	 * the writer has checked it: the value is then only their word. Upvotes measure usefulness, not
	 * truth, and do not enter it.
	 */
	confidence: number;
}

/** What every reader may know about an entry, in or out of its scope. */
export interface EntryHead extends EntryScore {
	/** Stable across revisions. */
	id: string;
	/** Commit order of this revision: global, gap-tolerant, strictly increasing. */
	seq: number;
	/** 1 for a new entry; each update or retirement adds one. */
	revision: number;
	type: string;
	version: number;
	topic: string;
	tags: string[];
	/** Who first recorded the entry. An entry made from a note is the note's writer's, not the curator's. */
	created_by: Principal;
	created_at: string;
	/** Who made this revision, and when. A revision made from a note is attributed to the note's writer. */
	revised_by: Principal;
	revised_at: string;
	/**
	 * The curator that made this revision out of a note (`entry.put` with `from_note`), beside
	 * `revised_by`, who wrote the note. Absent on a revision nobody curated, and on an entry an
	 * older knowd answered with.
	 */
	curated_by?: Principal;
	/** The note this revision was made from; absent unless `curated_by` is there. */
	note?: string;
	/** The session that made this revision; a session is not pushed its own. */
	session: string;
	/** Retired entries are left out of queries unless asked for. */
	retired: boolean;
	scope: string[];
	/** Scopes that hold related knowledge; see `entry.put`. */
	related_scopes: string[];
	/** Set while the shown revision's content is from a branch that has not been merged. */
	branch: Origin | null;
	/** The public description of the entry, if one was given. */
	summary: string | null;
	/**
	 * The instance that holds the entry and answered with it; null for this one. An entry with a
	 * `home` is read, rated and revised there: pass `home` as `instance` to the entry ops. Its
	 * `scope` names scopes of that instance, and its principals are that instance's.
	 */
	home: InstanceId | null;
	/**
	 * Set on a copy made by `entry.import` or by a subscription: where the original is and which of
	 * its revisions was copied. `stopped` says, in the owner's words, that the subscription that
	 * kept it in step has stopped — nothing is coming to refresh this copy — and is null while it
	 * still is kept in step.
	 *
	 * `author` and `reviser` are who wrote the original and who made the revision copied, by the
	 * handles the source gave them: one of the source's own principals (`user/sam`, `api/review`),
	 * or a handle already ending in `@<instance>` where the source held it from elsewhere. They name
	 * principals of the source, not of this instance, and nothing here resolves them; the copy's own
	 * `created_by` and `revised_by` are the principal here whose import or subscription wrote it,
	 * which is who holds the creator's rights over it. Null on a copy last written before they were
	 * recorded. Absent, rather than null, from a daemon from before they were sent; a reader has to
	 * take both as "not known".
	 */
	imported: {
		instance: InstanceId;
		revision: number;
		at: string;
		stopped: string | null;
		author?: string | null;
		reviser?: string | null;
	} | null;
	/** Cosine similarity to the query's `semantic` text, in [-1, 1]; only on such queries. */
	similarity?: number;
}

/** An entry the reader is in scope for. */
export interface Entry extends EntryHead {
	restricted: false;
	title: string;
	data: Record<string, unknown>;
}

/** An entry outside the reader's scope: it can be found, not read. See `access.request`. */
export interface EntryStub extends EntryHead {
	restricted: true;
}

export type EntryResult = Entry | EntryStub;

export interface Assessment {
	by: Principal;
	verdict: Verdict;
	confidence: number;
	evidence: string;
	/** When this agent last submitted its assessment. */
	at: string;
}

/** An outgoing reference of an entry. */
export interface EntryLink {
	via: string;
	id: string;
	type: string;
}

export interface EntryDetail extends Entry {
	/** Of the shown revision. Newest first. */
	assessments: Assessment[];
	/** The entries this revision references. */
	links: EntryLink[];
	/** The newest revision number, to tell whether the shown one is current. */
	latest_revision: number;
}

/** One line of an entry's history. `EntryScore` fields are that revision's (upvotes are the entry's). */
export interface EntryRevision extends EntryScore {
	revision: number;
	/** Who it is attributed to: the writer of the note it was made from, where it came from one. */
	revised_by: Principal;
	revised_at: string;
	/** The curator that made this revision out of a note; absent on a revision nobody curated. */
	curated_by?: Principal;
	/** The note it was made from; absent unless `curated_by` is there. */
	note?: string;
	/** Why it was made; null for the first revision. */
	change: string | null;
	retired: boolean;
	/** Null when the entry is outside the reader's scope. */
	title: string | null;
}

/** An entry reached through a reference field. */
export interface LinkedEntry {
	via: string;
	entry: EntryResult;
}

/** How many matching entries a topic holds itself, not counting the topics below it. */
export interface TopicCount {
	topic: string;
	entries: number;
}

export interface TagCount {
	tag: string;
	entries: number;
}

export interface SearchStatus {
	/** The embedding model answers. When false, `semantic` queries are refused; `problem` says why. */
	available: boolean;
	problem: string | null;
	/** Live entries, among those the caller may read, that `semantic` can find. */
	embedded: number;
	/** Those waiting to be embedded: recorded but not findable by meaning yet. */
	pending: number;
	/** Those of types that are not embedded at all. */
	excluded: number;
}

/**
 * A topic or tag that no other live entry used before this one, with the existing ones it
 * resembles: the writer may have meant one of those. Nothing is refused; an explicit update
 * with the intended value corrects it.
 */
export interface VocabularyHint {
	kind: "topic" | "tag";
	value: string;
	/** Closest first; never empty. */
	similar: string[];
}

/** A reference from one entry to another: `from`'s field `via` holds `to`'s id. */
export interface EntryEdge {
	from: string;
	to: string;
	via: string;
}

export interface EntryGraph {
	nodes: EntryResult[];
	/** Only references between two of `nodes`. */
	edges: EntryEdge[];
	/** More entries matched than `limit` let through. */
	truncated: boolean;
}

/** How a note was resolved. */
export interface NoteResolution {
	outcome: "promoted" | "merged" | "discarded";
	/** Ids of the entries it was promoted to or merged into; empty for `discarded`. */
	entries: string[];
	reason: string;
	by: Principal;
	at: string;
}

/** A note the reader may read. The same thing as the entry with this `id`, in the shape notes are worked with. */
export interface Note {
	/** The id of the note's entry: `entry.get` reads it, and `about` of another note may name it. */
	id: string;
	text: string;
	/** Ids of the entries it is about. */
	about: string[];
	context: string | null;
	scope: string[];
	topic: string;
	created_by: Principal;
	created_at: string;
	status: "pending" | "resolved";
	/** Null while pending. */
	resolution: NoteResolution | null;
}

/** The pending notes one principal may read. */
export interface NoteStatus {
	pending: number;
	/** When the oldest of them was written; null when there is none. */
	oldest: string | null;
}

export interface Subscription {
	id: string;
	filter: Filter;
	deliver: Deliver;
	created_at: string;
	/** Highest acknowledged `Entry.seq`; delivery resumes after it. */
	last_seq: number;
}

export interface ChannelSummary {
	name: string;
	kind: "topic" | "direct";
	/** For a direct channel a generated line naming its participants. */
	description: string;
	created_by: Principal;
	created_at: string;
	scope: string[];
	/** The caller is outside a topic channel's scope: it can see this summary but not join, read or search the channel. */
	restricted: boolean;
	/**
	 * Direct channels: who takes part, which is what the channel's name is derived from. Empty for
	 * topic channels. The person an agent works for is not among them: they read the conversation
	 * and may answer in it (see `observing`), but it is not addressed to them.
	 */
	participants: Principal[];
	/** Topic channels: distinct principals with a session that has joined. Direct channels: the participants. */
	members: number;
	messages: number;
	/** The latest message, for a preview; null when there is none or the caller may not read the channel. */
	last_message: Message | null;
	/**
	 * Whether the caller is a party to it: its session joined (topic) or its principal takes part
	 * (direct). Who they are to the channel, and nothing about what reaches them: that is
	 * `delivered`.
	 */
	joined: boolean;
	/** How far the caller's principal has read this channel (see `channel.ack`); 0 if never. */
	read_seq: number;
	/**
	 * Messages by others after `read_seq`, and after the caller took observing up; 0 wherever
	 * nothing in the channel is delivered to them (`delivered`).
	 */
	unread: number;
	/**
	 * Whether what is posted here is delivered to the caller: it is pushed to their sessions,
	 * counts in `unread` and opens an inbox item. The daemon works it out from what they may read,
	 * who takes part and what they decided (`observing`), and it is the one field a client reads
	 * for the badge, for the unread count and for which of Observe and Stop observing it offers.
	 * Taking part is not delivery: a person who takes part in a conversation of their agents and
	 * stopped it is `joined` with nothing delivered, and one who observes a conversation they are
	 * no party to is the other way round. Absent from an older daemon, which had no such state:
	 * there a person was a participant of their agents' conversations, so taking part was
	 * delivery, and that is what {@link delivers} falls back to.
	 */
	delivered?: boolean;
	/**
	 * What the caller decided about a direct channel, where they decided anything: `"on"` they
	 * observe it (`channel.observe`, or having written in it), `"off"` they stopped it. Absent
	 * where they never decided either way — a conversation of their agents they have only read
	 * along in, one they are simply a party to, any topic channel — and from an older daemon.
	 * Whether what is posted reaches them is `delivered`; this says whether they said so
	 * themselves, which is what tells an explicit stop apart from never having started.
	 */
	observing?: "on" | "off";
}

/** What a direct channel delivers to the caller, and on what grounds ({@link deliveryOf}). */
export type Delivery =
	/** They take part and decided nothing: it is addressed to them. */
	| "party"
	/** They observe it: what is posted reaches them because they said so, party to it or not. */
	| "observing"
	/** They stopped it: they read every word of it and nothing of it is delivered to them. */
	| "stopped"
	/** A conversation of their agents they read along in and never took up. */
	| "reading";

/**
 * Whether what is posted in this channel is delivered to the caller: the one field a client reads
 * for the badge, the unread count and the control. An older daemon sends no `delivered`, and
 * there a person was a participant of their agents' conversations, so taking part was delivery;
 * that is what this reads instead of leaving a client to guess.
 */
export function delivers(summary: ChannelSummary): boolean {
	return summary.delivered ?? summary.joined;
}

/**
 * How a direct channel stands to the caller: what is delivered and why, which is what a badge
 * says and what the control offers. For `kind === "direct"`; a topic channel has no such states
 * and only {@link delivers} is meaningful for one.
 */
export function deliveryOf(summary: ChannelSummary): Delivery {
	if (delivers(summary)) return summary.joined && summary.observing === undefined ? "party" : "observing";
	return summary.observing === "off" ? "stopped" : "reading";
}

/**
 * Whether someone who stopped a conversation is still a party to it.
 *
 * `stopped` covers two people: one who takes part and turned delivery off, and one who only ever
 * read along and turned it off. What is true of them differs — the first is still addressed by
 * what is said there — and the one sentence that used to serve both told the second something
 * false. Participation and delivery are separate facts on the wire; this is the one place a
 * reader sees both at once, so the clients ask here rather than each deciding.
 */
export function stoppedAsParty(summary: ChannelSummary): boolean {
	return deliveryOf(summary) === "stopped" && summary.joined;
}

/** The caller's membership of one channel. */
export interface Membership {
	channel: string;
	deliver: Deliver;
	joined_at: string;
	/** Highest acknowledged `Message.seq`; delivery resumes after it. */
	last_seq: number;
}

/** A channel message. */
export interface Message {
	id: string;
	/** Gap-tolerant, strictly increasing commit order. */
	seq: number;
	channel: string;
	body: string;
	created_by: Principal;
	/** The session that posted it; a session is not pushed its own messages. */
	session: string;
	created_at: string;
	/** Id of the access request this message announces or answers; null for an ordinary message. */
	request: string | null;
	/** Id of the task this message is about; null for an ordinary message. */
	task: string | null;
	/** Id of the knowledge entry this message shares; null for an ordinary message. */
	entry: string | null;
	/**
	 * Whether knowd itself wrote this, as the author of its own notices. Recorded with the
	 * message when it is committed, never read from a request, so a client cannot claim it and a
	 * later rename cannot take it away: a reader may take a message with this set as the
	 * instance's own words, which nobody will answer. An older instance has no such field; then
	 * nothing may be concluded from its absence.
	 */
	system: boolean;
	/**
	 * Who removed it here and when, if a person of this instance did: `body` is then empty and the
	 * message is a tombstone. Left out by a knowd that does not know removal at all.
	 */
	removed?: { by: Principal; at: string } | null;
	/**
	 * That the instance the message came from or went to removed its copy, and who removed it
	 * there: this instance keeps its own text — a removal never reaches across instances — and
	 * shows this beside it, so that neither party can erase what the other holds and neither is
	 * left thinking the other still has it.
	 */
	removed_elsewhere?: { by: Principal; at: string } | null;
}

/** A connected session of a principal. */
export interface SessionInfo {
	/** What it is working on, if its client said. */
	title: string | null;
	cwd: string | null;
	/** What work it takes from its queue and how, when it runs a work queue; null otherwise. */
	workqueue: string | null;
	/** Whether that queue also takes ready open tasks of its scope, not only what is assigned to it. */
	workqueue_open: boolean;
	/** What it is doing right now; `idle` for a client that never said. */
	state: {
		status: SessionStatus;
		detail: string | null;
		task: string | null;
		/** When it entered this status. */
		since: string;
	};
	connected_at: string;
	/**
	 * What client the session said it is ({@link Request} `hello`); null for one that said
	 * nothing, which is a build from before the field. `stale`: its protocol is behind this
	 * knowd's, so what it shows a person may be out of date.
	 *
	 * `role` is what the session is, `does` what a service of one does (null for the rest) and
	 * `reads_messages` whether a direct message to the principal reaches anyone through it; knowd
	 * fills all three in for a client that left them out. A session whose client is null counts as
	 * an agent or a person by its principal's kind, and as reading messages.
	 */
	client: { kind: string; protocol: number; version: string | null; role: SessionRole; does: string | null; reads_messages: boolean; instead: string | null } | null;
	stale: boolean;
}

/** What a session is: see {@link Request} `hello`, `client.role`. */
export type SessionRole = "agent" | "service" | "person";

/**
 * One line of free text another session wrote, as it is shown: whitespace collapsed and cut, so
 * that it cannot break the line it appears in or run away with a reader's attention.
 */
export function saidLine(text: string, max = 120): string {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** What a session is and, for a service, what it does: `service: "runs curation passes"; does not read messages`. */
export function sessionRoleText(session: SessionInfo): string | null {
	const client = session.client;
	if (client === null || client.role !== "service") return null;
	// `does` is written by the session itself: quoted, so that a reader sees where it ends.
	const does = client.does === null ? "runs on its own" : `"${saidLine(client.does)}"`;
	return `service: ${does}${client.reads_messages ? "" : "; does not read messages"}`;
}

/** Whether a direct message to this principal reaches anyone: false while its only sessions are services that read none. */
export function readsMessages(principal: PrincipalInfo): boolean {
	if (principal.sessions.length === 0) return true;
	// A knowd from before this field sends a client object without `reads_messages`, and has no
	// service sessions to warn about anyway: absent counts as reading, only an explicit false does not.
	return principal.sessions.some(session => session.client === null || session.client.reads_messages !== false);
}

/** A directory row. */
export interface PrincipalInfo extends Principal {
	last_seen: string;
	/** Whether a session of this principal is connected right now. Always false for a principal of a linked instance: see {@link PrincipalInfo.presence}. */
	online: boolean;
	/**
	 * What is known of its presence. `online` and `offline` for a principal of this instance, which
	 * knows its sessions; `unknown` for one of a linked instance, whose sessions are that
	 * instance's and are not reported here — `peer.directory` asks it what its principals are doing
	 * now. `online: false` and no sessions on such a row mean "not known here", never "offline".
	 */
	presence: "online" | "offline" | "unknown";
	/** Its connected sessions; empty when offline, and always for a principal of a linked instance. */
	sessions: SessionInfo[];
	/** What its most recent titled session was working on; tells offline principals apart. */
	last_title: string | null;
	/** Whether a person made it a curator, which lets it read and resolve every note; see `note.curator`. */
	curator: boolean;
}

export interface Group {
	name: string;
	description: string;
	/** `<project>/*` or the handle of one principal, `<project>/<name>`. */
	members: string[];
	updated_at: string;
}

/** A selector with settings or grants. */
export interface ScopeInfo {
	selector: string;
	open: boolean;
	description: string | null;
	/** The principals a person granted access, in handle order. */
	grants: Principal[];
}

/** A branch that still has marked content. */
export interface BranchInfo {
	name: string;
	/** Entries whose current revision was written on it. */
	entries: number;
	/** The newest commit recorded for it, if any. */
	commit: string | null;
	last_written: string;
}

export interface AccessRequest {
	id: string;
	/** The entry asked for, as the requester sees it; null for a scope request. */
	entry: EntryStub | null;
	/** The scope asked for; null for an entry request. */
	scope: string | null;
	requester: Principal;
	reason: string;
	status: "pending" | "granted" | "denied";
	created_at: string;
	resolved_by: Principal | null;
	resolved_at: string | null;
}

export type TaskStatus = "open" | "claimed" | "done" | "cancelled";

/**
 * Another task named from this one: enough to show it and to open it without a second request.
 * `title` is null when that task's scope does not admit the reader, which tells it only that the
 * task exists and how it stands.
 */
export interface TaskLink {
	id: string;
	title: string | null;
	status: TaskStatus;
}

/** Why a task is not ready to be worked on; see {@link Task.waiting_for}. */
export interface TaskWait {
	/** The tasks it waits for that are not done, each with how it stands (`cancelled`: it never will be). */
	tasks: TaskLink[];
	/** Its areas that a claimed task holds right now, with that task. */
	areas: { area: string; held_by: TaskLink }[];
	/** The same in one sentence, for a client with no room for the detail. */
	text: string;
}

export interface Task {
	id: string;
	title: string;
	description: string;
	scope: string[];
	status: TaskStatus;
	created_by: Principal;
	/** Who is doing it; null while open (and for a task cancelled before anyone took it). */
	assignee: Principal | null;
	created_at: string;
	/** When its status, assignee, scope or notes last changed. */
	updated_at: string;
	/**
	 * The tasks of this instance it waits for: it is not ready until every one of them is done. A
	 * blocker that was cancelled never becomes done, so it keeps this task blocked until it is
	 * removed (`task.depend`). Empty for the copy of another instance's task: dependencies and areas
	 * belong to the instance a task lives on.
	 */
	blocked_by: TaskLink[];
	/** The tasks that wait for this one. */
	blocks: TaskLink[];
	/**
	 * What the work touches, lower-case (`daemon/peers`, `protocol`). Two tasks that share an area
	 * are not worked on at the same time: while one is claimed the other is not ready. Flat labels:
	 * `daemon` and `daemon/peers` are unrelated.
	 */
	areas: string[];
	/** Whether it can be worked on now: open, every task it waits for done, and no area of it held. */
	ready: boolean;
	/** Why it is not ready; null when it is ready, and for a task that is not open. */
	waiting_for: TaskWait | null;
	/**
	 * Null for a task of this instance. Otherwise this is the copy of a task that lives on that
	 * linked instance, assigned to a principal of this one or claimed by it there: the assignee
	 * notes on it and completes it here as on any task, and each of those is carried to its home,
	 * as is giving it back (`task.release`); everything else about it (assigning, cancelling, its
	 * scope) is decided there. Also set on a task read from that instance's board (`task.list` and
	 * `task.get` with `instance`), which is not stored here until it is claimed.
	 */
	home: InstanceId | null;
}

export interface TaskEvent {
	kind: "created" | "claimed" | "released" | "assigned" | "handed" | "note" | "completed" | "cancelled" | "edited" | "scope" | "depends" | "area";
	by: Principal;
	/**
	 * The note, result or reason; what was handed over (`handed`); the title and description as
	 * they stood before the change (`edited`, both whole); what was added to or removed from
	 * `blocked_by` (`depends`), or the areas as they now stand and as they were (`area`); why a
	 * claim was forced. Null for the other kinds.
	 */
	body: string | null;
	/** `assigned`, `handed`: whom the task was given to. Null for the other kinds. */
	assignee: Principal | null;
	at: string;
}

/** What one linked instance did with a federated query. */
export interface InstanceAnswer {
	instance: InstanceId;
	/** The name this instance has for it. */
	name: string;
	/**
	 * `answered`: its entries are in the result. `refused`: it answered that the caller may not
	 * (`error` says what is missing). `unreachable`, `timeout`: no answer within the wait.
	 * `skipped`: not asked, because it could not be reached a moment ago.
	 */
	status: "answered" | "refused" | "unreachable" | "timeout" | "skipped";
	/** How many entries it returned, before the merged result was cut to `limit`. */
	entries: number;
	error: string | null;
	/** How long it took. */
	ms: number;
}

/** A write that waits, or waited, for acceptance; see `proposal.list`. */
export interface Proposal {
	id: string;
	/** `received`: made here by a principal of `peer`. `sent`: made on `peer` by a principal of this instance. */
	direction: "received" | "sent";
	peer: { id: InstanceId; name: string };
	proposer: Principal;
	/** The entry it would revise, or the id the entry it would create gets. */
	entry: string;
	/** The revision it was made against; null when it would create the entry. */
	base_revision: number | null;
	/** What it would record: the fields of the `entry.put` it was. `scope` only when it would create. */
	put: {
		type: string;
		topic: string;
		tags: string[];
		title: string;
		data: Record<string, unknown>;
		summary: string | null;
		scope: string[] | null;
		change: string | null;
	};
	status: "pending" | "accepted" | "rejected";
	/** Why it was rejected, or what the acceptor added; null while pending. */
	reason: string | null;
	created_at: string;
	/** Null while pending, and for a sent proposal whose resolver this instance was not told. */
	resolved_by: Principal | null;
	resolved_at: string | null;
	/** The revision it became when accepted. */
	revision: number | null;
}

/** A standing subscription that pulls a slice of one linked instance; see `replica.create`. */
export interface Replica {
	id: string;
	peer: { id: InstanceId; name: string; tier: Tier };
	/** What it asks the source for; null is everything the subscriber may read there. */
	scopes: string[] | null;
	/** Only these types; null is every type. */
	types: string[] | null;
	mode: "mirror";
	/** What the copies are scoped as here; empty for tier `mine`, where the source's selectors are kept. */
	local_scope: string[];
	/** How far it has got, as a feed position of the source. */
	cursor: number;
	on_revoke: "keep" | "retire" | "hide";
	/** `stopped`: nothing more is pulled; `stopped_reason` says why and the cursor is kept. */
	state: "idle" | "running" | "failed" | "stopped";
	/** Why it stopped, in the words the owner is shown; null while it runs. */
	stopped_reason: string | null;
	stopped_at: string | null;
	/** Seconds between passes while the peer is connected. */
	every_seconds: number;
	/** How many passes have finished. */
	runs: number;
	/** When a pass last finished; null before the first. */
	last_at: string | null;
	/** Why the last pass stopped, if it did. */
	last_error: string | null;
	/**
	 * What its next pass waits for, when that is something other than its interval: the link
	 * endpoint to attach, the subscriptions to be reconciled, or the retry after a failure. Null when
	 * nothing but the interval holds it, or while a pass runs; absent from a daemon from before it.
	 */
	waiting?: string | null;
	/** How many entries it holds, and how many of those are snapshots fetched for a reference. */
	entries: number;
	snapshots: number;
	/** What a pass could not bring and moved past: newest first, at most twenty. */
	skipped: { entry: string; title: string | null; reason: string; at: string }[];
	created_by: Principal;
	created_at: string;
}

export interface TaskDetail extends Task {
	/** Oldest first. */
	events: TaskEvent[];
}

/** This instance, as its link endpoint last reported it. */
export interface InstanceInfo {
	/** Null until `know-link` has attached once: without it the instance has no id and cannot be linked. */
	id: InstanceId | null;
	name: string | null;
	/** Whether `know-link` is attached right now; without it nothing reaches or leaves this instance. */
	linked: boolean;
	/** Where the endpoint can be dialled directly (`host:port`), and the relays it is reached through. */
	hints: string[];
	relays: string[];
	/**
	 * The person this instance belongs to: an instance has one, settled at setup and renameable
	 * (`owner.set`). Null only where it has still to be chosen — a database from before the rule
	 * that holds more than one person (migration 038) — and then `people` has them all and nothing
	 * is refused until one is chosen.
	 *
	 * Absent, rather than null, from a daemon from before an instance had an owner: the two fields
	 * came in together, so whatever reads them has to tell "this daemon does not report an owner"
	 * from "this instance has none yet".
	 */
	owner?: Principal | null;
	/** The people of this instance: the owner alone, unless one has still to be chosen. Absent as `owner` is. */
	people?: Principal[];
}

/**
 * What a linked instance, or one remote principal of it, may do here.
 *
 * | field | meaning |
 * | --- | --- |
 * | `contact` | it may open a conversation with a reachable principal unprompted; without it the attempt becomes a contact request for a person to accept |
 * | `agents` | the local principals it may reach: see in the directory though hidden, contact, and (with `tasks`) assign to |
 * | `read` | the scopes whose entries it may search and read: an entry is readable when its scope names one of them. Nothing else is, not even what is public here, unless `*` is among them |
 * | `write`, `write_mode` | the scopes it may record in (create entries with a scope made of these, revise entries whose scope names one), applied at once (`direct`) or held as a proposal for a local principal to accept (`proposed`). Writing a scope includes reading it |
 * | `tasks` | it may assign tasks to the principals it reaches, which also lets it talk to them about those tasks |
 * | `claim` | the scopes whose open tasks its principals may list and claim: a task is on the board for them when its scope names one of these. They note on, complete and give back what they claimed, and its instance is told when a task there becomes ready. Nothing else of a task is theirs: assigning, cancelling, its scope, what it waits for |
 * | `expires` | when all of this ends |
 *
 * A peer of tier `mine` needs no grant: it may do all of it, for good.
 */
export interface Policy {
	contact: boolean;
	agents: "all" | Principal[];
	read: "all" | string[];
	write: "all" | string[];
	write_mode: "direct" | "proposed";
	tasks: boolean;
	claim: "all" | string[];
	expires: string | null;
}

export interface Grant extends Policy {
	id: string;
	/** The instance it is for. */
	peer: InstanceId;
	/** The one remote principal it is for; null: every principal of the peer. */
	principal: Principal | null;
	created_by: Principal;
	created_at: string;
	/** The invite whose redemption activated it; null for one a person set. */
	invite: string | null;
	revoked_at: string | null;
	/** Neither revoked nor expired. */
	live: boolean;
}

/**
 * What ANOTHER instance lets the caller do there right now: this instance's tier there, and
 * every live grant that covers the caller (for its instance, or for it alone) taken together.
 * The fields read as in {@link Policy}, from the other side: `agents` are the principals of that
 * instance the caller reaches, `read` and `write` are scopes there (`read` includes what it may
 * write). `expires`: the earliest time at which a part of this ends; null when none of it does.
 * Tier `mine` is all of it, for good.
 *
 * Grants do not add up within one request: contacting an agent unprompted needs one grant that
 * gives both `contact` and that agent, and likewise for assigning it tasks. So `contactable` and
 * `assignable` say for whom that holds, and `contact` and `tasks` only whether it holds for
 * anyone: `contact: true` next to `agents: "all"` does not mean every agent can be contacted.
 * `write_direct` are the scopes of `write` where a write applies at once; elsewhere it is held as
 * a proposal. `write_mode` is `direct` only when that is all of `write`.
 */
export interface Granted extends Policy {
	tier: Tier;
	contactable: "all" | Principal[];
	assignable: "all" | Principal[];
	write_direct: "all" | string[];
}

export interface PeerInfo {
	id: InstanceId;
	/** What this instance calls it: unique here, and the `@name` in its principals' handles. */
	name: string;
	/** What it calls itself. */
	given_name: string;
	tier: Tier;
	/**
	 * `pending`: it asked to be accepted and a person has not answered. `requested`: this instance
	 * asked it and awaits its owner. `accepted`: linked.
	 */
	status: "pending" | "requested" | "accepted";
	created_at: string;
	accepted_at: string | null;
	/** When it was last heard from or reached. */
	last_seen: string | null;
	/** Whether the link endpoint has a connection to it right now; null when that is not known. */
	connected: boolean | null;
	/**
	 * `status: "requested"`: that instance asks this one's person for the digits its own person gave
	 * them (`peer.confirm`). Until they are sent, nothing is granted here, whatever its owner accepted.
	 */
	wants_code: boolean;
	/**
	 * That instance asked for digits and closed the request: too many wrong ones were entered, or
	 * it holds the request no longer. `wants_code` is then false and nothing there waits for a
	 * code; being linked takes asking again (`peer.connect`), which makes a request with new digits.
	 */
	code_closed: boolean;
	/** Live and ended alike, newest first. */
	grants: Grant[];
	/** Messages of this instance that still wait to be delivered to it. */
	undelivered: number;
	/** The person whose instance it proved to be, by a certificate of their key; null when it showed none. */
	person: { id: string; name: string } | null;
	/** `tier: "mine"` rests on a certificate of a key of a person of this instance, not on a person's word alone. */
	proven: boolean;
	/**
	 * How the link came about: a person accepted it (`person`), a person accepted it and the
	 * instance that asked then entered the digits its owner gave (`person_digits`), it redeemed an
	 * invite (`invite`) or a pairing code (`code`), this instance takes requests automatically
	 * (`auto`), or one agent of this instance takes contact unasked (`auto_accept`). Null for a
	 * link made before this was recorded and whose peer log no longer says.
	 */
	accepted_by: "person" | "person_digits" | "invite" | "code" | "auto" | "auto_accept" | null;
	/**
	 * What it last reported it speaks ({@link PEER_PROTOCOL}, {@link CAPABILITIES}); null for one
	 * that has not said, which is taken to have {@link ASSUMED_CAPABILITIES}.
	 */
	speaks: Speaks | null;
	/**
	 * Set while the two instances are outside each other's range: `side: "them"` means this
	 * instance refuses that one until it is updated, `"us"` that it refuses this one. The link
	 * and its grants stand; updating the older of the two restores everything. Null when they fit.
	 */
	outdated: { side: "us" | "them"; their_protocol: number; their_min: number; our_protocol: number; our_min: number; at: string } | null;
	/** Capabilities this instance has that the peer does not ({@link CAPABILITIES}); empty when it is as new as this one. */
	missing: string[];
}

/** One instance known for a person, by a certificate of their key. */
export interface PersonInstance {
	instance: InstanceId;
	/** What this instance calls it; null for one it is not linked with. */
	name: string | null;
	/** It is this very instance. */
	here: boolean;
	/** It is a linked instance: what is sent to the person is delivered there. */
	linked: boolean;
	/** The person's principal on that instance, once seen. */
	principal: Principal | null;
	issued: string;
	expires: string | null;
	/** Set when the person revoked it; it then counts for nothing. */
	revoked: string | null;
}

/** A person with a person key: one identity on every instance that holds a certificate of it. */
export interface PersonInfo {
	/** Stable and the same on every instance: derived from `key`. */
	id: string;
	key: string;
	/** The name in their certificates. */
	name: string;
	/** Their principal on this instance, when they are a person of it. */
	local: Principal | null;
	/** This instance holds their secret key: it can certify and revoke their instances. */
	holds_key: boolean;
	instances: PersonInstance[];
}

export interface PersonStatus {
	/** The caller as a person with a key; null while they have none. */
	person: PersonInfo | null;
	/** Certificates that linked instances sent for this one to adopt. */
	offers: { certificate: string; from: { id: InstanceId; name: string }; person: { id: string; key: string; name: string }; at: string }[];
}

/** What `owner.set` answers: who the instance belongs to now, and who else its database still holds. */
export interface OwnerSet {
	owner: Principal;
	/** Whether the owner's principal was renamed, rather than chosen among the people here. */
	renamed: boolean;
	/**
	 * The other people a database from before migration 038 still holds, with the agents that work
	 * for them. Empty on every instance where the owner was settled at setup. Nothing of theirs is
	 * deleted: an agent listed here works for the owner once it connects saying so, and until then
	 * it is refused.
	 */
	others: { person: Principal; agents: Principal[] }[];
}

/** What a name for a principal resolves to; see `address.resolve`. */
export interface ResolvedAddress {
	/** The address in its canonical form ({@link addressOf}). */
	address: string;
	principal: Principal;
	/** Set when the principal is a person with a person key: what is sent to them goes to `instances`. */
	person: PersonInfo | null;
}

/**
 * Something that arrived for a person and waits for them: a conversation in which someone wrote
 * to them. Opened by the first message they have not answered, it gathers what follows.
 * `answered` once they write in the conversation (from any of their instances), `dismissed` or
 * `handed` by their choice; a message after that opens a new item.
 */
export interface InboxItem {
	id: string;
	for: Principal;
	channel: string;
	/** Who wrote first. */
	from: Principal;
	/** How many messages it gathers, and the latest. */
	messages: number;
	last: Message;
	state: "new" | "answered" | "dismissed" | "handed";
	created_at: string;
	updated_at: string;
	/** `handed`: the agent it was given to; null for a new session until one was started. */
	handed_to: Principal | null;
	/** `handed` to a new session: the hand-off. */
	handoff: string | null;
	prompt: string | null;
	/**
	 * Whether it waits for the person: it is addressed to them and leaves them something to decide
	 * — someone wrote to them, an agent of theirs asks, a task of theirs was assigned, a report at
	 * the desk is held for them. False for what is only shown: a notice of this instance, a note on
	 * a task that is not theirs, a conversation an agent of theirs is dealing with. A shown item is
	 * listed and read like any other, and nothing is counted as waiting for it. knowd decides it
	 * (`asksOf` in `daemon/src/inbox.ts`), so that every client says the same.
	 *
	 * An older knowd sends no such field, and everything it sent waited for the person: read it
	 * through {@link asksPerson} rather than directly, which is what keeps that behaviour.
	 */
	asks?: boolean;
}

/**
 * Whether an inbox item or a notification asks the person to decide something, rather than only
 * being shown to them. The one place where a missing field is read as "it asks": that is what an
 * older knowd's items were.
 */
export function asksPerson(what: { asks?: boolean }): boolean {
	return what.asks !== false;
}

/** A sender this instance refuses; see `block.create`. */
export interface Block {
	id: string;
	what: "principal" | "person" | "instance";
	/** The blocked principal. Also set for a person without a person key (`what` is `person`): the person as this instance knows them. */
	principal: Principal | null;
	/**
	 * The blocked person, when they have a person key. `id` is the id of their `persons` row when
	 * this instance has one for them, and otherwise their 64-character person key itself; `name` is
	 * what they call themselves. `known` is true when this instance has a person of that key, so
	 * `name` is the name it knows them by; false means `name` is the stranger's own word from a
	 * certificate and is shown as such, quoted rather than as a handle. `seen` is false when no
	 * report of that key ever arrived either, so the block waits for them. Older instances leave
	 * both out.
	 */
	person: { id: string; name: string; known?: boolean; seen?: boolean } | null;
	instance: { id: InstanceId; name: string } | null;
	reason: string | null;
	created_by: Principal;
	created_at: string;
	/** When it ends by itself; null: until lifted. */
	expires: string | null;
	lifted_at: string | null;
	/** In force now. */
	active: boolean;
}

/** An agent that takes a report from an instance that is not linked: what an instance's card says of its desk. */
export interface DeskCard {
	agent: { project: string; name: string };
	description: string | null;
	kinds: DeskKind[];
}

/** This instance's desk, and what agents here may report to. See `desk.configure` and `desk.trust`. */
export interface DeskSettings {
	on: boolean;
	agent: Principal | null;
	kinds: DeskKind[];
	description: string | null;
	per_instance_hour: number;
	total_hour: number;
	open_max: number;
	beyond_local: boolean;
	/**
	 * From where a report can come: `none` while no link endpoint is attached, `local` while the
	 * endpoint keeps to the networks its machine is on, `beyond` once it reports a relay.
	 */
	reach: "none" | "local" | "beyond";
	/** Whether the desk is announced on the local network: it is on, and so is the `mdns` method. */
	announced: boolean;
	/** Reports whose task is not finished, and reports that are held because nobody admitted who filed them. */
	open: number;
	held: number;
	/**
	 * Whose reports reach the desk's agent: `mine` is this instance's own person, whose instances
	 * need no admitting (null while they have no person key); then the people and instances a person
	 * here admitted. A report from anyone else is held.
	 */
	admitted: {
		mine: { key: string; name: string } | null;
		persons: { key: string; name: string | null }[];
		instances: { id: InstanceId; name: string | null }[];
	};
	trust: { any: boolean; instances: { id: InstanceId; name: string | null }[] };
}

/** `held`: the desk has the report and its agent does not, until the desk's owner admits who filed it. */
export type DeskStatus = TaskStatus | "held";

/** A report taken at this instance's desk. `instance` is checked, and so is `person` when set; the rest is the reporter's word. */
export interface DeskReport {
	ticket: string;
	instance: InstanceId;
	name: string;
	filed_as: string | null;
	kind: DeskKind;
	subject: string;
	/** The person the reporting instance showed a valid certificate of, with what that certificate calls them. */
	person: { key: string; name: string | null } | null;
	/** The task it became; null while it is held. */
	task: string | null;
	status: DeskStatus;
	created_at: string;
	/** Whether the reporting instance is blocked at the desk now. */
	blocked: boolean;
}

/** An instance as the desk knows it: one that reported, or was blocked. */
export interface DeskReporter {
	instance: InstanceId;
	name: string | null;
	first_seen: string;
	last_seen: string;
	blocked: boolean;
	blocked_until: string | null;
	reason: string | null;
}

/** A desk this instance found. Nothing but `instance.id` is more than that instance's word. */
export interface DeskFound {
	instance: { id: InstanceId; name: string };
	desk: DeskCard;
	via: DiscoveryMethod;
	linked: boolean;
	/** Agents of this instance may report to it. */
	trusted: boolean;
	seen_at: string;
}

/** What a desk says of one report: its state and what the desk agent wrote on it. */
export interface DeskState {
	status: DeskStatus;
	notes: { at: string; body: string }[];
	/** Set once done. */
	result: string | null;
}

/** A report this instance filed at another instance's desk, with what the desk last said of it. */
export interface DeskSent extends DeskState {
	ticket: string;
	desk: { id: InstanceId; name: string };
	kind: DeskKind;
	subject: string;
	body: string;
	filed_by: Principal;
	created_at: string;
	/** When the desk was last asked; null: not yet. */
	asked_at: string | null;
}

/** Something a notifier may let the person do about a {@link Notification}: one request, with what the person has to supply. */
export interface NotifyAction {
	/**
	 * A client shows the actions it knows and leaves out the rest, so that an action added later
	 * does not break it. `peers`: show the linked instances.
	 */
	id: "respond" | "dismiss" | "block" | "hand" | "accept" | "decline" | "open" | "confirm" | "peers";
	label: string;
	/** The request to send, as the person: its `op` and the parameters that are already decided. */
	op: string;
	params: Record<string, unknown>;
	/** Parameters the person fills in, by the path they go to in the request (`body`, `block.for_seconds`, `to`). */
	inputs: { name: string; kind: "text" | "seconds" | "principal"; label: string; required: boolean }[];
}

/**
 * Something a person should be told of. `message`: an inbox item opened or grew. `request`:
 * another instance asks to be linked or to contact someone, and a person has to answer.
 * `proposal`: a proposed write waits for the person. A notifier shows `title` and `body` by
 * whatever means it is configured with, offers `actions`, and sends the request of the one chosen.
 * `id` is stable for the thing told of: a later notification with the same `id` replaces the earlier.
 */
export interface Notification {
	id: string;
	/**
	 * `outdated`: a linked instance and this one no longer fit; the body says which is behind and
	 * what to do. A client that does not know a kind shows `title` and `body` and the actions it
	 * understands, which is how a kind can be added without an older client breaking on it.
	 */
	kind: "message" | "request" | "proposal" | "code" | "outdated";
	for: Principal;
	from: Principal | null;
	title: string;
	body: string;
	at: string;
	/** `message`: the item. */
	item: InboxItem | null;
	/** `request`: the contact request. */
	request: ContactRequest | null;
	actions: NotifyAction[];
	/**
	 * Whether the person has to decide something about it ({@link asksPerson}). False is shown and
	 * not asked: a notifier may say it in one passive line and offers nothing to answer, and such a
	 * notification carries no actions. Left out by an older knowd, whose notifications all asked.
	 */
	asks?: boolean;
}

/** Pushed to a connection that sent `notify.watch`. Not part of {@link ServerPush}: only such a connection gets it. */
export interface NotifyPush {
	push: "notify";
	notification: Notification;
}

/**
 * A request to start a new agent session on the person's machine and give it an inbox item.
 * knowd cannot start sessions; a component on the host does (`handoff.watch`, `handoff.claim`,
 * `handoff.report`). It starts the session with `brief` as its first instruction: who wrote,
 * what they wrote, the person's own instruction, and how to answer. `pending` until a host takes
 * it, `claimed` until that reports.
 */
export interface Handoff {
	id: string;
	item: string;
	for: Principal;
	from: Principal;
	channel: string;
	brief: string;
	prompt: string | null;
	project: string | null;
	cwd: string | null;
	status: "pending" | "claimed" | "started" | "failed";
	host: string | null;
	/** `started`: the principal of the session. */
	session: Principal | null;
	error: string | null;
	created_at: string;
}

/** Pushed to a connection that sent `handoff.watch`. Not part of {@link ServerPush}. */
export interface HandoffPush {
	push: "handoff";
	handoff: Handoff;
}

export interface InviteInfo extends Policy {
	id: string;
	/** The local principal its URL names; null for an instance invite. */
	principal: Principal | null;
	tier: Tier;
	/** For an invite `expires` is null and this says how long its grant lasts once redeemed; null: `expires`, or for good. */
	expires_in: number | null;
	per_principal: boolean;
	uses: number;
	used: number;
	/** When the invite itself stops being redeemable; null: never. */
	valid_until: string | null;
	note: string | null;
	created_by: Principal;
	created_at: string;
	revoked_at: string | null;
	/** Not revoked, not past `valid_until`, uses left. */
	usable: boolean;
	/** The pairing code (`ABCD-EFGH`) while it is good for, when the invite was made `short`; null otherwise. */
	code: string | null;
	code_until: string | null;
}

/** A request from another instance that waits for, or got, a person's answer. */
export interface ContactRequest {
	id: string;
	peer: { id: InstanceId; name: string; status: PeerInfo["status"] };
	/** The remote principal that asked; null when an instance asked to be accepted without naming one. */
	from: Principal | null;
	/**
	 * The digits to give the person who asked, by another channel, so that their instance can send
	 * them back (`peer.confirm` there). Null when no code is asked for. They exist only on this
	 * instance and are never sent to the asking one, in no result, refusal or push.
	 */
	confirmation: string | null;
	/** The asking side has sent the right digits. With `status: "accepted"` the link is in effect. */
	confirmed: boolean;
	/** Wrong digits sent so far; at five the request is declined and the digits are gone. */
	wrong_tries: number;
	/** The local principal it wants to reach; null for a request only to be accepted. */
	to: Principal | null;
	note: string | null;
	status: "pending" | "accepted" | "denied";
	created_at: string;
	resolved_by: Principal | null;
	resolved_at: string | null;
}

/** One thing a peer asked of this instance. */
export interface PeerLogEntry {
	seq: number;
	at: string;
	peer: InstanceId;
	peer_name: string | null;
	/** The remote principal that acted; null when the instance itself did (pairing). */
	principal: Principal | null;
	/** The peer operation, e.g. `peer.direct`. */
	op: string;
	/** What it concerned: the principals, channel or scopes named. */
	detail: string | null;
	allowed: boolean;
	/** For a refusal: what was missing. */
	reason: string | null;
	/** The grant that allowed it; null for a refusal and for a peer of tier `mine`. */
	grant: string | null;
}

/** A principal of a peer as that peer shows it. */
export interface RemoteCard extends Principal {
	description: string | null;
	online: boolean;
	/** What its sessions are doing, if it is connected: the status of the busiest and its detail. */
	status: SessionStatus | null;
	detail: string | null;
	last_seen: string | null;
	/**
	 * Whether a grant of the peer lets the caller reach it, rather than its merely being listed.
	 * Reaching is what contact, and assigning tasks, are granted on top of (see {@link Granted}); a
	 * principal that is only listed can be asked for contact, which its instance's owner decides.
	 */
	reachable: boolean;
}

/** What other instances may discover of one local principal. */
export interface DiscoveryCard {
	principal: Principal;
	/** The principal's own setting; null: the default applies. */
	listed: boolean | null;
	description: string | null;
	/** An agent that takes contact requests without a person being asked. */
	auto_accept: boolean;
}

export interface Results {
	hello: {
		/**
		 * Who the session acts as: the principal the request's `principal` named, else the one with
		 * the declared identity, or with `exclusive` the one assigned in its place. Its `id` is what
		 * to keep and send back as `principal` on reconnect; its handle can differ from the declared one.
		 */
		principal: Principal;
		subscriptions: Subscription[];
		channels: Membership[];
		/** The caller's default search scopes: `*` and the selectors that admit it. */
		scopes: string[];
		/**
		 * What this knowd speaks, the oldest client protocol it answers, and what the session
		 * declared ({@link CLIENT_PROTOCOL}). `stale`: the client is behind this knowd but still
		 * in range — show the person one notice and go on. Out of range the `hello` is refused,
		 * so a result always fits.
		 */
		protocol: { version: number; min: number; client: number; stale: boolean };
	};
	"type.define": { name: string; version: number; created: boolean };
	"type.list": TypeSummary[];
	"type.get": TypeDef;
	"entry.put": {
		id: string;
		seq: number;
		revision: number;
		/**
		 * `proposed`: only for a write to another instance (`instance`) that it holds for acceptance.
		 * Nothing was recorded: `id` is the entry it would revise or the id the new entry would get,
		 * `revision` the one it would become, `seq` is 0, and `proposal` names the proposal.
		 */
		outcome: "created" | "updated" | "unchanged" | "proposed";
		/** Empty unless this entry introduced a topic or tag that resembles existing ones. */
		hints: VocabularyHint[];
		proposal?: string;
		/**
		 * Whom the entry's current revision is recorded as, when `from_note` was given: the note's
		 * writer for a write that recorded one (`created`, `updated`). With `outcome: "unchanged"`
		 * nothing was recorded and no attribution was made, so this is whoever already held that
		 * revision — the field says what the entry is, not what the write asked for. Absent when
		 * `from_note` was not given, and from a knowd that does not know the field, which drops it
		 * and records the caller as the author as before.
		 */
		attributed_to?: Principal;
	};
	/** `ids` are in the order of `items`; `hints` cover the whole batch, each value once. */
	"entry.bulk": { created: number; updated: number; unchanged: number; ids: string[]; hints: VocabularyHint[] };
	"entry.query": EntryResult[];
	"entry.search": { entries: EntryResult[]; instances: InstanceAnswer[] };
	"entry.topics": TopicCount[];
	"entry.tags": TagCount[];
	"search.status": SearchStatus;
	"entry.graph": EntryGraph;
	"entry.get": EntryDetail | EntryStub;
	"entry.history": EntryRevision[];
	"entry.retire": { id: string; seq: number; revision: number };
	"entry.links": LinkedEntry[];
	/** `total` counts every message that shares the entry, including those in channels the caller cannot read. */
	"entry.shared": { total: number; messages: Message[] };
	/** The entry's score after the change. */
	"entry.upvote": EntryScore;
	"entry.assess": EntryScore;
	/** As `entry.put`: the copy's id (the original's), its revision here, and whether anything changed. */
	"entry.import": { id: string; seq: number; revision: number; outcome: "created" | "updated" | "unchanged" };
	"replica.create": Replica;
	"replica.list": Replica[];
	"replica.set": Replica;
	/** Nothing: a subscription that is gone has nothing to report. */
	"replica.remove": Record<string, never>;
	"replica.replay": Replica;
	"proposal.list": Proposal[];
	"proposal.resolve": Proposal;
	"entry.scope": Entry;
	"entry.relate": Entry;
	"note.add": Note;
	"note.list": Note[];
	"note.get": Note;
	"note.resolve": Note;
	"note.matching": { count: number };
	"note.status": NoteStatus;
	"note.watch": NoteStatus;
	/** The principal's directory row after the change. */
	"note.curator": PrincipalInfo;
	"branch.list": BranchInfo[];
	/** How many entries lost the mark. */
	"branch.merge": { entries: number };
	"branch.abandon": { retired: number };
	"sub.create": Subscription;
	"sub.list": Subscription[];
	"sub.delete": { deleted: boolean };
	ack: Record<string, never>;
	"channel.create": { name: string; created: boolean };
	"channel.list": ChannelSummary[];
	"channel.join": Membership;
	"channel.leave": { left: boolean };
	/**
	 * `undelivered`: the instances whose principals take part in the channel and could not be
	 * reached; the message is posted here and delivered to them when they can be.
	 *
	 * `warning`: the message was posted, but something about it should be said — a direct channel
	 * whose other participants have no session that reads messages names them and what to do
	 * instead. It is never a refusal: what was posted stays, and is read if someone connects.
	 */
	"channel.post": { id: string; seq: number; undelivered?: InstanceId[]; warning?: string };
	/** The message as it stands after removal: a tombstone with an empty body. */
	"message.remove": Message;
	"channel.history": Message[];
	"channel.search": Message[];
	"channel.ack": Record<string, never>;
	"channel.scope": ChannelSummary;
	"channel.observe": ChannelSummary;
	"channel.direct": ChannelSummary;
	"principal.list": PrincipalInfo[];
	"principal.rename": Principal;
	"session.update": Record<string, never>;
	"group.list": Group[];
	"group.put": Group;
	"group.delete": { deleted: boolean };
	"scope.list": ScopeInfo[];
	"scope.set": ScopeInfo;
	"scope.grant": ScopeInfo;
	"scope.revoke": ScopeInfo;
	"access.request": AccessRequest;
	"access.list": AccessRequest[];
	"access.resolve": AccessRequest;
	"task.create": Task;
	"task.list": Task[];
	"task.get": TaskDetail;
	"task.claim": Task;
	"task.release": Task;
	"task.assign": Task;
	"task.hand": Task;
	"task.note": Task;
	"task.complete": Task;
	"task.cancel": Task;
	"task.edit": Task;
	"task.scope": Task;
	"task.depend": Task;
	"task.area": Task;
	"instance.get": InstanceInfo;
	"peer.list": PeerInfo[];
	"peer.accept": PeerInfo;
	"peer.set": PeerInfo;
	"peer.remove": { removed: boolean };
	"peer.grant": Grant;
	"peer.revoke": Grant;
	"peer.log": PeerLogEntry[];
	"peer.directory": RemoteCard[];
	"peer.granted": Granted | null;
	"peer.url": { url: string };
	/**
	 * `principal`: the remote principal the URL named, as it is known here now. `granted`: what the
	 * other instance lets the caller do now, e.g. what the invite gave; null when nothing, or when
	 * the link still waits to be accepted.
	 */
	"peer.connect": { peer: PeerInfo; principal: Principal | null; accepted: boolean; granted: Granted | null; confirm: boolean };
	/** Whether the link is in effect now; `granted` is what the other instance grants once it is. */
	"peer.confirm": { peer: PeerInfo; linked: boolean; granted: Granted | null };
	/**
	 * `url` carries the invite's token. `code_url` is there when the invite was asked for `short`:
	 * the same invite with the pairing code in place of the token (`know://<id>?code=ABCD-EFGH`),
	 * which runs out with the code and may be handed over as one link instead of digits read out
	 * beside an instance id. An instance too old to know `code=` reads such a URL as a plain
	 * address and asks to be linked without an invite.
	 */
	"invite.create": { invite: InviteInfo; url: string; code_url?: string };
	"invite.list": InviteInfo[];
	"invite.revoke": InviteInfo;
	"contact.list": ContactRequest[];
	"contact.resolve": ContactRequest;
	"discovery.list": { listed_default: boolean; cards: DiscoveryCard[] };
	"discovery.set": { listed_default: boolean; cards: DiscoveryCard[] };
	"discovery.settings": DiscoverySettings;
	"discovery.configure": DiscoverySettings;
	"discovery.found": Found[];
	"discovery.look": Found;
	"hub.set": HubInfo[];
	/** `confirm`: that instance asks for digits, which its owner gives to a person here (peer.confirm). */
	"hub.introduce": { asked: boolean; confirm: boolean };
	"pairing.settings": PairingSettings;
	"pairing.configure": PairingSettings;
	"activity.list": Activity[];
	"address.resolve": ResolvedAddress;
	"owner.set": OwnerSet;
	"person.list": PersonInfo[];
	"person.status": PersonStatus;
	"person.create": PersonInfo;
	"person.certify": { certificate: string; sent: boolean };
	"person.adopt": PersonInfo;
	"person.revoke": PersonInfo;
	"person.export": { secret: string };
	"person.import": PersonInfo;
	"inbox.list": InboxItem[];
	/** `warning`: as for `channel.post` — the answer was posted, but nothing there reads it. */
	"inbox.respond": InboxItem & { warning?: string };
	"inbox.dismiss": InboxItem;
	"inbox.hand": InboxItem;
	"block.create": Block;
	"block.list": Block[];
	"block.lift": Block;
	"desk.settings": DeskSettings;
	"desk.configure": DeskSettings;
	"desk.reports": DeskReport[];
	"desk.block": DeskReporter;
	"desk.unblock": DeskReporter;
	"desk.admit": DeskSettings;
	"desk.found": DeskFound[];
	"desk.trust": DeskSettings["trust"];
	"desk.send": DeskSent;
	"desk.follow": DeskSent;
	"desk.sent": DeskSent[];
	"desk.check": DeskSent;
	"notify.watch": Notification[];
	"handoff.watch": Handoff[];
	"handoff.list": Handoff[];
	"handoff.claim": Handoff;
	"handoff.report": Handoff;
	watch: Record<string, never>;
}

export type ResponseFrame = { id: number; ok: true; result: unknown } | { id: number; ok: false; error: string };

/**
 * A new entry or revision matched one of the receiver's subscriptions. Subscriptions deliver only
 * what the receiver may read; the `EntryStub` arm remains for entries whose scope changed since.
 */
export interface EventPush {
	push: "event";
	/** Subscription id; `filter` and `deliver` are that subscription's. */
	sub: string;
	filter: Filter;
	deliver: Deliver;
	entry: EntryResult;
}

/**
 * Someone else posted in a topic channel the receiver's session joined, or in a direct channel the
 * receiver, an agent, takes part in and has not read that far. People are not sent these: they
 * `watch`, and see what is unread in `channel.list`.
 */
export interface MessagePush {
	push: "message";
	channel: string;
	/** Whether `channel` is a direct channel; its messages are addressed to the receiver. */
	direct: boolean;
	/** The receiver's membership setting; `aside` for direct channels. */
	deliver: Deliver;
	message: Message;
}

/**
 * A message of a channel this session is in was removed by a person: it is a tombstone now, and
 * whatever shows it has to show that instead of its text.
 */
export interface RemovalPush {
	push: "removal";
	channel: string;
	/** The message, as it stands now: a tombstone, or one whose copy elsewhere was removed. */
	message: Message;
}

/** One committed thing, with when it happened: an entry revision, a channel message, a task's latest change. */
export type Activity =
	| { kind: "entry"; at: string; entry: Entry }
	| { kind: "message"; at: string; message: Message }
	| { kind: "task"; at: string; task: Task };

/**
 * Something happened while the receiver is watching (see the `watch` request). `presence`: a
 * principal connected or disconnected, or one of its sessions changed its title, state or queue.
 */
export type ActivityPush =
	| { push: "activity"; kind: "entry"; entry: Entry }
	| { push: "activity"; kind: "message"; message: Message }
	| { push: "activity"; kind: "task"; task: Task }
	| { push: "activity"; kind: "presence"; principal: PrincipalInfo };

/** What a session is pushed without asking for more than its subscriptions, channels and `watch`. */
export type ServerPush = EventPush | MessagePush | ActivityPush | RemovalPush;
export type ServerFrame = ResponseFrame | ServerPush;

/**
 * The pending notes the receiver may read changed: one was added or resolved. `pending` and
 * `oldest` are the state after the change. Sent only to a connection that asked `note.watch`,
 * which is why it is not part of {@link ServerPush}: a client that asks has to handle
 * `ServerFrame | NotesPush`, and one that never asks is never sent it.
 */
export interface NotesPush extends NoteStatus {
	push: "notes";
}

/**
 * ─── knowd ↔ know-link ──────────────────────────────────────────────────────────────────────
 *
 * `know-link` is the instance's endpoint to other instances: it holds the instance key, dials and
 * accepts peers, and carries frames. It decides nothing. `knowd` decides who is a peer, what a
 * peer may do, and what is said; it never touches the network between instances.
 *
 * Attachment. `know-link` opens one WebSocket to `ws://<knowd>/link` (not `/ws`: it is no session
 * and no principal). One JSON object per text frame, in the shapes of the client protocol:
 *
 *   { id, req: { op, ... } }                      request
 *   { id, ok: true, result }                      response
 *   { id, ok: false, error, code? }               response; `code` is one of {@link LinkCode} or {@link PeerCode}
 *   { push: <kind>, ... }                         one-way
 *
 * BOTH sides send requests. Each side numbers its own (`id`: a positive integer, unique among the
 * sender's unanswered requests), and a response carries the id of the request it answers; a
 * frame with `req` is a request and a frame with `ok` a response, so the two id spaces never
 * meet. Requests are answered in any order.
 *
 * The first frame must be `link.hello` from `know-link`, carrying the shared secret: the content
 * of a file both processes can read (knowd: `KNOW_LINK_SECRET_FILE`, or the value itself in
 * `KNOW_LINK_SECRET`; know-link: `<home>/knowd.secret`, mode 0600, which it creates). A wrong
 * secret is answered with code `unauthorized` and the socket is closed (1008); a knowd without
 * a secret answers `disabled`. Until `link.hello` succeeded every other frame is refused. One
 * endpoint is attached at a time: a later successful `link.hello` on another socket takes over,
 * and the earlier socket is closed (1000, "replaced").
 *
 * know-link → knowd requests: {@link LinkRequest} (`link.hello`, `link.update`, `link.request`).
 * knowd → know-link requests: {@link LinkCommand} (`link.send`).
 * Pushes: {@link LinkPush} (`link.peers` from knowd, `link.peer` from know-link).
 *
 * Between instances. On both ALPNs (`know/pair/1`, `know/link/1`) a request is a bidirectional
 * stream with one request frame and one response frame, as in phase 2. `know-link` answers
 * `link.ping` and `link.whoami` itself; every other request frame it hands to knowd UNREAD as
 * `link.request { from, alpn, req }`, `from` being the instance id the TLS handshake
 * authenticated, and writes knowd's response to the stream with the stream request's `id`.
 * In the other direction `link.send { to, alpn, req }` makes it open a stream to `to` (dialling
 * if there is no connection) and return the response frame it read. What `req` holds is the
 * peer protocol ({@link PeerRequest}), which is knowd's on both ends.
 *
 * The gate. `know-link` accepts a `know/link/1` connection only from the instances in the peer
 * list knowd gave it last (`link.hello`'s result, then every `link.peers` push, each the whole
 * list), and closes the connection to one that left the list. `know/pair/1` is open to anyone:
 * knowd serves a single op there (`peer.pair`). `know-link` keeps no invites and no peer
 * decisions of its own; it may cache where a peer was last reached.
 */
export const LINK_VERSION = 1;

/** Which of the two protocols between instances a request travels on. */
export const LinkAlpn = z.enum(["pair", "link"]);
export type LinkAlpn = z.infer<typeof LinkAlpn>;

/** A request between instances as `know-link` carries it: an object with an `op`, otherwise unread. */
const CarriedRequest = z.looseObject({ op: z.string().min(1).max(100) });

/**
 * What the connection a carried request came over is, as far as the endpoint can tell: `direct`
 * when the path carrying it goes straight to the other instance rather than through a relay, and
 * `local` when that address is on a network this machine is on (private, loopback, link-local,
 * 100.64.0.0/10). knowd is told which instance asked, never from where.
 */
export const LinkOrigin = z.object({ direct: z.boolean(), local: z.boolean() });
export type LinkOrigin = z.infer<typeof LinkOrigin>;

/** What `know-link` asks of knowd. */
export const LinkRequest = z.discriminatedUnion("op", [
	z.object({
		op: z.literal("link.hello"),
		secret: z.string().min(1).max(500),
		/** {@link LINK_VERSION}; knowd refuses one it does not speak with code `unsupported`. */
		version: z.number().int(),
		/** The instance's id (its public key) and display name. knowd takes both as given. */
		instance: z.object({ id: InstanceId, name: z.string().min(1).max(200) }),
		/** Where the endpoint can be dialled directly, as `host:port`: what knowd puts in URLs as `hint=`. */
		hints: z.array(NetAddress).max(16).default([]),
		/** The relay URLs the endpoint is reached through: `relay=` in URLs. */
		relays: z.array(NetAddress).max(16).default([]),
	}),
	/** The display name, hints or relays changed; a field left out is unchanged. */
	z.object({
		op: z.literal("link.update"),
		name: z.string().min(1).max(200).optional(),
		hints: z.array(NetAddress).max(16).optional(),
		relays: z.array(NetAddress).max(16).optional(),
	}),
	/**
	 * A request frame arrived from another instance. The response to this request is the response
	 * for that instance: `know-link` writes `{ id: <the stream request's id>, ok, result | error,
	 * code }` to the stream, taking everything but `id` from knowd's response. knowd answers within
	 * 30s; on a lost knowd `know-link` answers the instance with code `internal`.
	 */
	z.object({
		op: z.literal("link.request"),
		/** The authenticated id of the instance that sent it. */
		from: InstanceId,
		alpn: LinkAlpn,
		req: CarriedRequest,
		/**
		 * What the connection the request came over is, as far as the endpoint can tell: `direct`
		 * when the path carrying it goes straight to the other instance rather than through a
		 * relay, and `local` when that address is on a network this machine is on (private,
		 * loopback, link-local, 100.64.0.0/10). knowd is told which instance asked, never from
		 * where, so this is the only thing that can say it. Absent from an endpoint older than
		 * this field, which knowd reads as "unknown", never as local.
		 */
		origin: LinkOrigin.optional(),
	}),
]);
export type LinkRequest = z.infer<typeof LinkRequest>;

/** An instance `know-link` accepts on `know/link/1` and can be told to dial. */
export interface LinkPeer {
	id: InstanceId;
	/** The name knowd has for it; for logs and `know-link` commands. */
	name: string;
	/** Addresses a URL gave for it; `know-link` may know better ones from its own connections. */
	hints: string[];
	relays: string[];
}

/** What knowd answers to each {@link LinkRequest}. */
export interface LinkResults {
	/** `discovery`: what the endpoint is to do on the local network from now on; see {@link LinkCommand} `link.discovery`. */
	"link.hello": { version: typeof LINK_VERSION; peers: LinkPeer[]; discovery: LinkDiscovery };
	"link.update": Record<string, never>;
	/** Whatever the peer protocol's op answers; passed on unread. */
	"link.request": unknown;
}

/**
 * What the endpoint does on the local network (mDNS). `off`: nothing. `listen`: it finds other
 * endpoints and reports them, announcing nothing. `announce`: it also announces itself: its id,
 * port and local addresses, and `data`, one string of at most 245 bytes that anyone on the
 * network can read. knowd fills `data` (see {@link LanCard}); the endpoint does not read it.
 * With knowd away the endpoint keeps the last setting; after its own restart it is `off` until
 * knowd attaches, unless it was started to do otherwise.
 */
export interface LinkDiscovery {
	mdns: "off" | "listen" | "announce";
	data: string | null;
}

/** What knowd asks of `know-link`. */
export type LinkCommand =
	| {
			op: "link.send";
			/** The instance to send to. On `pair` it need not be in the peer list. */
			to: InstanceId;
			alpn: LinkAlpn;
			/** Sent as the request frame's `req`, unread. */
			req: { op: string; [field: string]: unknown };
			/** Where to try first when there is no connection to `to`; then by its id. */
			hints: string[];
			relays: string[];
			/** Answer with `timeout` if the instance has not responded by then. */
			timeout_ms: number;
	  }
	/** Changes what the endpoint does on the local network, without a restart. Answered with `{}`. */
	| ({ op: "link.discovery" } & LinkDiscovery);

/**
 * The result of `link.send`: the response frame the other instance wrote, without its `id`. A
 * refusal BY THE OTHER INSTANCE is therefore a successful `link.send` whose `response.ok` is
 * false; `link.send` itself fails only when no response was read, with a {@link LinkCode}.
 */
export interface LinkSent {
	response: { ok: true; result: unknown } | { ok: false; error: string; code?: string };
}

/**
 * `code` of a failed response from `know-link` to `link.send`, and from knowd on the link socket.
 * `unreachable`: no connection could be made; nothing was sent. `not_accepted`: the instance
 * closed the connection because this one is not its peer, which is its answer about the peering.
 * `not_ready`: it closed the connection because its own endpoint is up without its knowd and it
 * has no peer list to answer from, which says nothing about the peering and is over when that
 * instance finishes starting. `timeout`, `lost`: the request went out and no response was read,
 * so it may or may not have been acted on.
 */
export type LinkCode =
	| "unauthorized"
	| "disabled"
	| "unsupported"
	| "bad_request"
	| "internal"
	| "unreachable"
	| "not_accepted"
	| "not_ready"
	| "timeout"
	| "lost";

/** One-way frames on the link socket. */
export type LinkPush =
	/** knowd → know-link: the whole peer list, whenever it changed. */
	| { push: "link.peers"; peers: LinkPeer[] }
	/** know-link → knowd: a connection to a peer came up or went away. knowd retries what it owes a peer that came up. */
	| { push: "link.peer"; peer: InstanceId; connected: boolean }
	/**
	 * know-link → knowd: an endpoint was found on the local network, or what it announces changed.
	 * `id` is what it claims to be: unauthenticated until dialled. `addrs`: `ip:port`. `data`: the
	 * string it announces, or null. The whole current set is sent again after every `link.hello`.
	 */
	| { push: "link.seen"; via: "mdns"; id: InstanceId; addrs: string[]; data: string | null }
	/** know-link → knowd: an endpoint that was seen no longer answers. */
	| { push: "link.gone"; via: "mdns"; id: InstanceId };

/**
 * ─── knowd ↔ knowd: the peer protocol ───────────────────────────────────────────────────────
 *
 * What one instance's knowd asks of another's, carried by the two `know-link`s as the `req` of a
 * request frame. The receiver knows the sender's instance id from its own `know-link`
 * (`link.request.from`) and nothing else for certain: every principal a request mentions is the
 * sender's word. An instance can only vouch for principals it is home to, so each
 * {@link PeerPrincipal} must have `home` equal to the sender, and one whose id is known here
 * under another home is refused.
 *
 * Every op runs as the remote principal `as` under the sender's tier and grants; what is not
 * granted is refused with a {@link PeerCode} and a message that says what is missing and that
 * the owner of the answering instance can grant it. Each is logged (`peer.log`).
 */

/** A principal as its home instance describes it to another instance. */
export const PeerPrincipal = z.object({
	id: z.uuid(),
	home: InstanceId,
	kind: z.enum(["agent", "user"]),
	/** Null for people. */
	project: Slug.nullable(),
	name: Slug,
	/** For an agent: the id of the person it works for, who must be in the same list. */
	owner: z.uuid().nullable(),
});
export type PeerPrincipal = z.infer<typeof PeerPrincipal>;

/**
 * A person of the sending instance who has a person key, with the proof: the certificate of
 * that key for the sending instance. `others`: the person's other instances, each with its
 * certificate and, when the sender has them, where it can be dialled. `revoked`: revocations the
 * person signed, each two base64url parts like a certificate, over `{ v: 1, t: "know-revoke",
 * person, instance, at }`.
 */
export const PeerIdentity = z.object({
	principal: PeerPrincipal,
	certificate: Certificate,
	others: z
		.array(z.object({ instance: InstanceId, certificate: Certificate, hints: z.array(NetAddress).max(16).default([]), relays: z.array(NetAddress).max(16).default([]) }))
		.max(50)
		.default([]),
	revoked: z.array(Certificate).max(100).default([]),
});
export type PeerIdentity = z.infer<typeof PeerIdentity>;

/**
 * Who acts, and every principal of the sender's side that the request mentions (the actor, its
 * owner, other participants), so that the receiver can know them.
 */
const acting = {
	as: z.uuid(),
	principals: z.array(PeerPrincipal).min(1).max(50),
};

/** The ops of the client protocol that `peer.entry` carries. */
export const PEER_ENTRY_OPS = [
	"entry.query",
	"entry.get",
	"entry.history",
	"entry.links",
	"entry.topics",
	"entry.tags",
	"entry.upvote",
	"entry.assess",
	"entry.put",
	"type.get",
] as const;
export type PeerEntryRequest = Extract<Request, { op: (typeof PEER_ENTRY_OPS)[number] }>;

/**
 * A message the sender's `as` leaves for one principal of the receiver, in the direct channel
 * between the two and the person each works for. Both instances store it under `id`.
 */
const Notice = z.object({
	id: z.uuid(),
	body: z.string().min(1).max(8000),
	created_at: z.iso.datetime({ offset: true }),
});

export const PeerRequest = z.discriminatedUnion("op", [
	/**
	 * The only op on `know/pair/1`: the sender asks to be linked. With `token` it redeems an invite:
	 * one use is spent, the sender becomes a peer of the invite's tier, and the invite's grant
	 * starts. Without, it becomes a pending peer with a contact request for a person to answer, and
	 * the response is the refusal `approval_pending`; asking again later tells whether it was
	 * accepted. From an instance that is already an accepted peer it succeeds without either.
	 * `to` is the local principal the sender's URL named: its description comes back, so that the
	 * sender can address it. `as` and `principals` say who on the sender's side is connecting;
	 * they may be left out when an instance pairs without anyone acting. `hints` and `relays` are
	 * where the sender's own endpoint can be reached, as its `know-link` reported them: the receiver
	 * has no other way to dial an instance that came to it, e.g. to say that it was accepted.
	 */
	z.object({
		op: z.literal("peer.pair"),
		/** What the sender calls itself. */
		name: z.string().min(1).max(200),
		token: z.string().min(1).max(200).nullable(),
		/** A pairing code in place of a token: eight characters, with or without the dash. */
		code: z.string().min(8).max(9).nullable().default(null),
		to: z.uuid().nullable(),
		note: z.string().max(500).optional(),
		as: z.uuid().nullable(),
		principals: z.array(PeerPrincipal).max(50),
		hints: z.array(NetAddress).max(16).default([]),
		relays: z.array(NetAddress).max(16).default([]),
		/** What the sender speaks ({@link PEER_PROTOCOL}); left out by builds from before, which speak 1 with {@link ASSUMED_CAPABILITIES}. */
		speaks: Speaks.optional(),
	}),
	/**
	 * On `know/pair/1`: the digits the receiver's owner gave the sender's owner by another channel,
	 * entered by the sender's person (`peer.confirm` there). Only for a request to be linked that
	 * waits on the receiver and asks for a code. Wrong digits are refused with `wrong_code` and
	 * counted; the fifth closes the request, which is refused with `code_closed`, as is every
	 * later try. The digits are never sent the other way.
	 */
	z.object({ op: z.literal("peer.confirm"), code: z.string().min(4).max(20) }),
	/** `know/link/1` from here on. The sender accepted the receiver's earlier `peer.pair`: they are linked. */
	z.object({ op: z.literal("peer.accepted"), name: z.string().min(1).max(200), speaks: Speaks.optional() }),
	/**
	 * On `know/pair/1`, from anyone: what the instance shows to who came by `via`. The receiver
	 * decides what each method shows (`discovery.configure`); a method that is off is refused with
	 * `refused`, and so is `linked` from an instance that is not linked. Nothing in the answer is
	 * proof of anything except `instance.owner.certificate`, which stands by itself.
	 */
	z.object({ op: z.literal("peer.cards"), via: DiscoveryMethod }),
	/**
	 * On `know/link/1`, of an instance that serves as a hub for the sender: the hub replaces what
	 * it lists for the sender and keeps it for `ttl_s` seconds. The cards are {@link InstanceCard},
	 * {@link PersonCard} and {@link AgentCard}; the hub passes them on as given and vouches for
	 * nothing but which instance published them.
	 */
	z.object({
		op: z.literal("hub.publish"),
		instance: JsonObject,
		people: z.array(JsonObject).max(50),
		agents: z.array(JsonObject).max(200),
		ttl_s: z.number().int().min(60).max(7 * 86400),
	}),
	/** Searches what a hub lists; `text` narrows by name and description. What the sender published is left out. */
	z.object({ op: z.literal("hub.query"), text: z.string().min(1).max(200).optional(), limit: z.number().int().min(1).max(200).default(50) }),
	/** Asks a hub to carry an introduction to `to`, an instance it lists. */
	z.object({ op: z.literal("hub.introduce"), to: InstanceId, note: z.string().max(500).optional(), ...acting }),
	/**
	 * From a hub: an instance it lists asks to be linked with the receiver. The receiver records a
	 * request for a person to answer; `from` is that instance's card as it published it. Only from
	 * an instance the receiver publishes to (a hub of its own).
	 */
	z.object({ op: z.literal("hub.introduction"), from: JsonObject, note: z.string().max(500).optional() }),
	/** The principals the receiver lists, and those its grants let `as` reach; `text` narrows by handle or description. */
	z.object({ op: z.literal("peer.directory"), text: z.string().min(1).max(200).optional(), ...acting }),
	/**
	 * Opens the direct channel between principals of the two instances. `between`: the sender's
	 * participants, each described in `principals`. `with`: the receiver's principals asked for.
	 * Neither side adds the person an agent works for: a person reads their agents' conversations
	 * and is not a party to them. Both instances then hold a channel of the same name (derived
	 * from the participants' ids) with the same participants. Needs a grant with `contact` that
	 * reaches every agent in `with`; otherwise a contact request is recorded and the refusal is
	 * `contact_pending`.
	 */
	z.object({
		op: z.literal("peer.direct"),
		between: z.array(z.uuid()).min(1).max(20),
		with: z.array(z.uuid()).min(1).max(10),
		...acting,
	}),
	/**
	 * A message posted in a direct channel that both instances hold. The receiver stores it under
	 * the same `id`, so a repeated delivery changes nothing, and pushes it to its participants.
	 * Accepted when the conversation was opened from the receiver's side, or the sender's grant
	 * still reaches the receiver's participants.
	 */
	z.object({
		op: z.literal("peer.message"),
		channel: ChannelName,
		message: z.object({
			id: z.uuid(),
			body: z.string().min(1).max(8000),
			/** Its author: the same as `as`. */
			created_by: z.uuid(),
			created_at: z.iso.datetime({ offset: true }),
		}),
		...acting,
	}),
	/**
	 * A message of a direct channel both instances hold was removed on the sender's side by the
	 * person `as`. The receiver keeps its own copy and its text, and notes beside it that it was
	 * removed there and by whom, for its own people to act on. Taken only from an instance that is
	 * a party to that channel, and only for a message of it; nothing happens when the receiver
	 * holds no such message. Needs the `message.remove` capability.
	 */
	z.object({ op: z.literal("peer.message.remove"), channel: ChannelName, id: z.uuid(), at: z.iso.datetime({ offset: true }), ...acting }),
	/**
	 * Reading, rating and recording entries on the receiver, as the remote principal `as`.
	 * `request` is one request of the client protocol, exactly as a client of the receiver would
	 * send it, limited to the ops in {@link PEER_ENTRY_OPS} and without `instance`: nothing is
	 * forwarded on. The receiver answers it under the sender's tier and grants:
	 *
	 * - reads (`entry.query`, `entry.get`, `entry.history`, `entry.links`, `entry.topics`, `entry.tags`, `type.get`)
	 *   and feedback (`entry.upvote`, `entry.assess`) need `read`. Only entries in the granted scopes
	 *   exist for the sender: others are left out of results, not returned as stubs, and naming one
	 *   by id is refused with `not_granted` whether or not it exists. `scopes` in a query have to be
	 *   among those granted.
	 * - `entry.put` needs `write` for the entry's scope. With a `proposed` grant it is stored as a
	 *   proposal and answered with `outcome: "proposed"`; `peer.proposal` later says what became of it.
	 * - a peer of tier `mine` reads and writes as a principal of the receiver with the same project
	 *   and name would: by scopes, not by grants.
	 *
	 * What the receiver's own rules refuse (a malformed entry, an unknown type) comes back with
	 * code `refused` and the message a local client would get.
	 */
	z.object({ op: z.literal("peer.entry"), request: Request, ...acting }),
	/**
	 * A page of the receiver's entry log for one subscription of the sender, to be copied there.
	 * `subscription` is the sender's id for it: the receiver keeps a record per subscription of
	 * what it served, and two subscriptions of one principal to one peer would otherwise share it.
	 *
	 * An entry is in the page when its current revision was recorded, or its scope changed, after
	 * `since` (null: from the beginning). Both are positions of one order,
	 * `greatest(entry_revisions.seq, entries.scope_seq)`, so a change of either kind moves an entry
	 * to the end of the feed; `cursor` is the position to ask from next, and `more` says the page
	 * was cut short of what is there. `scopes` **omitted** means everything the asker may read;
	 * `scopes: ["*"]` is not that — it selects the entries whose scope contains `*`.
	 *
	 * The receiver answers under the sender's tier and grants, as `peer.entry` does, narrowed
	 * twice: an entry the asker may see only as a stub is left out rather than sent as a stub, and
	 * an entry that is itself a copy of another instance's is never served on. Retired entries are
	 * in the page, since a retirement at the source has to reach the copy. `withdrawn` names
	 * entries served to this subscription before that the asker may no longer read, for the copies
	 * to be retired. `principals` describes every principal the entries name, as for `peer.entry`.
	 * Needs the `read` grant, and the `replication` capability on both sides.
	 */
	z.object({
		op: z.literal("peer.feed"),
		subscription: z.uuid(),
		since: z.number().int().nonnegative().nullable().default(null),
		scopes: Scope.optional(),
		limit: z.number().int().min(1).max(200).default(50),
		...acting,
	}),
	/**
	 * There is something after `after` for a subscription of yours: ask the feed now rather than
	 * waiting for your interval. It carries no content, only the position, and is sent only to an
	 * instance that has asked this feed before (`peer.feed` keeps the record). A receiver that does
	 * not know the subscription ignores it; one that is asleep loses nothing, since the next pass
	 * catches up from its cursor.
	 */
	z.object({
		op: z.literal("peer.nudge"),
		subscription: z.uuid(),
		after: z.number().int().nonnegative(),
		...acting,
	}),
	/**
	 * The receiver's principal `to` proposed a write on the sender (`peer.entry` answered
	 * `proposed`), and `as` there has now accepted or rejected it. The receiver records the outcome
	 * and tells `to` with `notice`, a message from `as` in the direct channel between the two (and
	 * their owners), which both instances hold from then on. Accepted only for a proposal the
	 * receiver knows it sent to the sender; repeating it changes nothing.
	 */
	z.object({
		op: z.literal("peer.proposal"),
		proposal: z.uuid(),
		to: z.uuid(),
		accepted: z.boolean(),
		reason: z.string().max(1000).nullable(),
		/** The revision the proposal became; null when rejected. */
		revision: z.number().int().positive().nullable(),
		notice: Notice,
		...acting,
	}),
	/**
	 * A task shared by the two instances changed on the sender's side: `event` is the change, made
	 * by `as`, and `task` how the task stands after it. A task lives on the instance of its creator
	 * (its home); the instance of a remote assignee keeps a copy under the same id.
	 *
	 * From the home to the assignee's instance: `assigned` to a principal of the receiver creates
	 * the copy (needs `tasks` and reach of the assignee; refused with `not_granted` otherwise) or
	 * updates it; `note`, `edited`, `cancelled`, `completed`, and `assigned` to someone else (the
	 * copy is closed) follow — an `edited` copy takes the title and description from `task`. From
	 * the assignee's instance to the home: `note` and `completed`, by the assignee. Events carry
	 * ids, so a repeated delivery changes nothing. `notice` is the message that tells the other
	 * party (the assignee, or the creator), delivered as for `peer.proposal`.
	 */
	z.object({
		op: z.literal("peer.task"),
		task: z.object({
			id: z.uuid(),
			title: z.string().min(1).max(300),
			description: z.string().min(1).max(8000),
			status: z.enum(["open", "claimed", "done", "cancelled"]),
			created_by: z.uuid(),
			assignee: z.uuid().nullable(),
			created_at: z.iso.datetime({ offset: true }),
		}),
		event: z.object({
			id: z.uuid(),
			kind: z.enum(["assigned", "note", "completed", "cancelled", "edited"]),
			body: z.string().max(8000).nullable(),
			/**
			 * `edited`: the title and the description as they stood, each a field of its own and
			 * whole, with `body` null. The receiver writes them into the history of its copy as the
			 * home does, so that no bound on a body can cut a title or the tail of a description.
			 */
			was: z.object({ title: z.string().min(1).max(300), description: z.string().min(1).max(8000) }).optional(),
			at: z.iso.datetime({ offset: true }),
		}),
		notice: Notice.nullable(),
		...acting,
	}),
	/**
	 * The receiver's board, for the sender's principal `as`: the open tasks the receiver lets it
	 * take. Needs `tasks.claim` ({@link CAPABILITIES}). What is on the board for `as` is decided by
	 * the receiver's grants: a task whose scope names a selector of a live grant's `claim` (for the
	 * sender, or for `as` alone); a peer of tier `mine` sees what a local principal of the same
	 * project and name would. Everything else does not exist for it: naming such a task by id is
	 * refused with `not_granted` whether or not there is one.
	 *
	 * - `list`: the open tasks on the board, `ready` ones in the order to take them.
	 * - `get`: one task on the board, or one `as` holds, with its history.
	 * - `claim`: `as` becomes the assignee, by the same rule and in the same transaction as a local
	 *   claim, so of two claimants one is refused, and so is a task that is not ready. Asked again
	 *   by the principal that holds the task it succeeds and changes nothing, so that a sender that
	 *   missed the answer can ask again. The sender then keeps a copy, as for a task assigned to
	 *   its principal, and `peer.task` carries notes and the result as it does for those.
	 * - `release`: `as` gives back a task it holds; it is open again. Needs no grant: a principal
	 *   whose grant ended can still return what it took. Asked for a task `as` does not hold (any
	 *   more), or cannot see, or for no task at all, it succeeds and changes nothing: the sender
	 *   closes its copy either way, and the answer says nothing about the task.
	 */
	z.object({
		op: z.literal("peer.board"),
		ask: z.discriminatedUnion("kind", [
			z.object({
				kind: z.literal("list"),
				status: z.enum(["ready", "open", "blocked"]).default("ready"),
				scope: z.array(ScopeSelector).min(1).max(20).optional(),
				text: z.string().min(1).max(500).optional(),
				limit: z.number().int().min(1).max(200).default(50),
			}),
			z.object({ kind: z.literal("get"), id: z.uuid() }),
			z.object({ kind: z.literal("claim"), id: z.uuid() }),
			z.object({ kind: z.literal("release"), id: z.uuid() }),
		]),
		...acting,
	}),
	/**
	 * A task of the sender has just become ready, and the sender lets principals of the receiver
	 * take it: the counterpart, across a link, of what a local work queue that takes open tasks is
	 * told. Needs `tasks.claim`. `to`: the principals of the receiver the task is on the board for,
	 * as far as the sender knows them, without the one whose own change freed the task. `cause` is
	 * what happened, as the sender words it for its own queues.
	 *
	 * The receiver passes it on, as a notice of its own, to those of its principals that run a
	 * work queue taking open tasks and have asked the sender's board before; to nobody else, so
	 * that the sender reaches no session that never took work from it. Nothing is stored otherwise
	 * and nothing is owed: one that was not delivered is not sent again.
	 */
	z.object({
		op: z.literal("peer.board.ready"),
		task: z.object({
			id: z.uuid(),
			title: z.string().min(1).max(300),
			description: z.string().min(1).max(8000),
			areas: z.array(TaskArea).max(20).default([]),
		}),
		cause: z.string().min(1).max(500).nullable(),
		to: z.array(z.uuid()).min(1).max(200),
	}),
	/**
	 * The answer to something the receiver's principal `to` asked of the sender and a person there
	 * had to decide: to be linked (`about` null), or to contact the sender's principal `about`.
	 * `notice` tells `to`, as for `peer.proposal`. Taken only while the receiver knows of such a
	 * request by `to` that is still open, and once. Asked on `know/link/1`, or on `know/pair/1` when
	 * the sender does not hold the receiver as a peer: it declined to be linked.
	 */
	z.object({
		op: z.literal("peer.answered"),
		to: z.uuid(),
		about: z.uuid().nullable(),
		accepted: z.boolean(),
		notice: Notice,
		...acting,
	}),
	/**
	 * Who the people of the sending instance are, where they have person keys, and what the
	 * sending instance itself is. The receiver checks each certificate against the key it names
	 * and the instance it came from, and from then on holds the sender's person as that person:
	 * `mine` rests on it when the key is one of its own people's, and what is sent to the person
	 * is delivered to the instances the certificates name, as far as the receiver is linked with
	 * them. Sent when two instances become linked, whenever a connection to the peer comes up,
	 * and whenever either part changes; the answer is the receiver's own, so one exchange tells
	 * both.
	 *
	 * `instance` is the sender as a fact about itself: what it calls itself now (`given_name` on
	 * the receiver, never the name the receiver has for it) and what it speaks. A build from
	 * before leaves it out, and the receiver keeps what it had.
	 */
	z.object({
		op: z.literal("peer.identity"),
		people: z.array(PeerIdentity).max(20),
		instance: z.object({ name: z.string().min(1).max(200) }).extend(Speaks.shape).optional(),
	}),
	/**
	 * A certificate for the receiving instance, signed on the sender by a person who holds their
	 * key there: the receiver keeps it as an offer, and it takes effect when a person there adopts
	 * it (`person.adopt`). Nothing else changes by it.
	 */
	z.object({ op: z.literal("peer.certificate"), certificate: Certificate }),
	/**
	 * Between two instances of one person: `as`, the person on the sender, has read the
	 * conversation `channel` up to the message `message`, and with `item` has set aside or handed
	 * on what waited for them there. The receiver moves its own record of the person along. Taken
	 * only from an instance certified for the same person as the receiver's.
	 */
	z.object({
		op: z.literal("peer.read"),
		channel: ChannelName,
		message: z.uuid(),
		item: z.enum(["dismissed", "handed"]).nullable(),
		...acting,
	}),
	/**
	 * On `know/pair/1`, from anyone, when the receiver has a desk and it is on: a report for its
	 * desk agent, from an instance that is not linked and does not become so. From an instance its
	 * owner admitted, or one that shows with `certificate` (its own, of its person's key) that it
	 * belongs to a person they admitted, it becomes a task of the receiver, assigned to that agent.
	 * From anyone else it is held: kept for seven days at most, given to nobody, and answered with `held: true`. `ticket`
	 * and `token` are made by the sender: the ticket names the report from then on, and the token
	 * (of which the receiver keeps a hash) has to be shown to ask after it, so sending the same
	 * report again changes nothing. `name` and `filed_as` (the handle of who filed it there) are the
	 * sender's word. Refused with `refused` when there is no desk or the kind is not taken,
	 * `blocked` for a blocked instance, `busy` when a limit is reached.
	 */
	z.object({
		op: z.literal("desk.report"),
		ticket: z.uuid(),
		token: DeskToken,
		kind: DeskKind,
		subject: DeskSubject,
		body: DeskBody,
		name: z.string().min(1).max(200),
		filed_as: z.string().min(1).max(200).nullable(),
		certificate: Certificate.nullable().default(null),
	}),
	/** On `know/pair/1`, from the instance that filed the report: adds to it while it is open. Counts as a report against the limits. */
	z.object({ op: z.literal("desk.follow"), ticket: z.uuid(), token: DeskToken, body: DeskBody }),
	/**
	 * On `know/pair/1`, from the instance that filed the report: its state. A ticket that is not
	 * that instance's, or a wrong token, is `unknown_report`, as is one that does not exist.
	 */
	z.object({ op: z.literal("desk.status"), ticket: z.uuid(), token: DeskToken }),
]);
export type PeerRequest = z.infer<typeof PeerRequest>;

/** A principal of the answering instance as it shows it to a peer. */
export interface PeerCard extends PeerPrincipal {
	description: string | null;
	online: boolean;
	status: SessionStatus | null;
	detail: string | null;
	last_seen: string | null;
	/** A live grant lets the asking principal reach it; false: it is only listed. */
	reachable: boolean;
}

/**
 * {@link Granted} as the granting instance says it to the one it is for: principals are ids of
 * its own, each described in the same answer.
 */
export interface PeerGranted extends Omit<Granted, "agents" | "contactable" | "assignable"> {
	agents: "all" | string[];
	contactable: "all" | string[];
	assignable: "all" | string[];
}

export interface PeerResults {
	"peer.pair": {
		/** The answering instance: its id and what it calls itself. */
		instance: { id: InstanceId; name: string };
		/** What the answering instance speaks; left out by a build from before, which speaks 1 with {@link ASSUMED_CAPABILITIES}. */
		speaks?: Speaks;
		/** What the sender is to it now. */
		tier: Tier;
		/** The principal `to` named and those `granted.agents` names, each with its owner. */
		principals: PeerPrincipal[];
		/** What the sender's acting principal may do on the answering instance now; null: nothing. */
		granted: PeerGranted | null;
	};
	"peer.accepted": Record<string, never>;
	/**
	 * The digits were right: the sender's instance may now be linked. `accepted`: the receiver's
	 * owner has accepted the request as well, so the link is in effect; false means the digits are
	 * recorded and the link waits for the acceptance. `granted` and `principals` as for `peer.pair`.
	 */
	"peer.confirm": { accepted: boolean; instance: { id: InstanceId; name: string }; speaks?: Speaks; tier: Tier; principals: PeerPrincipal[]; granted: PeerGranted | null };
	"peer.cards": Omit<Found, "via" | "hub" | "linked" | "seen_at">;
	"hub.publish": { listed_until: string };
	"hub.query": { found: Omit<Found, "via" | "hub" | "linked">[] };
	"hub.introduce": { delivered: boolean };
	"hub.introduction": Record<string, never>;
	/** `granted`: as for `peer.pair`. `owners` describes whoever else the answer mentions: owners, and agents `granted` names that are not among `principals`. */
	"peer.directory": { principals: PeerCard[]; owners: PeerPrincipal[]; granted: PeerGranted | null };
	"peer.direct": { channel: string; participants: PeerPrincipal[] };
	"peer.message": Record<string, never>;
	"peer.message.remove": Record<string, never>;
	/**
	 * `result`: what the carried op answers on the receiver, as one of its own clients would get it
	 * (its principals with `home: null`, its entries likewise). `principals` describes every
	 * principal the answer mentions, each with its true home and its owner, for the sender to know
	 * them. `notices`: messages the receiver stored in `as`'s name, each in the direct channel
	 * between `as` and its principal `to` (a proposal was announced to whoever may decide it); the
	 * sender stores the same message under the same id, so that both hold the conversation.
	 */
	"peer.entry": { result: unknown; principals: PeerPrincipal[]; notices: PeerNotice[] };
	/**
	 * `entries`: the page, in feed order, each as one of the answering instance's own clients would
	 * read it. `withdrawn`: ids served to this subscription before that the asker may no longer
	 * read. `cursor`: the position to ask from next. `more`: there is more behind the page.
	 * `principals` as for `peer.entry`.
	 */
	"peer.feed": { entries: Entry[]; withdrawn: string[]; cursor: number; more: boolean; principals: PeerPrincipal[] };
	"peer.nudge": Record<string, never>;
	"peer.proposal": Record<string, never>;
	"peer.task": Record<string, never>;
	/**
	 * `result`: for `list` the tasks, for `get` the task with its history ({@link TaskDetail}), for
	 * `claim` and `release` the task as it stands after (null for a `release` of a task that is
	 * not on the board for the principal), each as the answering instance shows it to a client
	 * of its own (its own principals with `home` null). `event`: what `claim` or
	 * `release` recorded there, for the sender to record on its copy under the same id; null when
	 * nothing was recorded (`list`, `get`, and a claim of a task the principal already held).
	 * `principals`: everyone `result` mentions.
	 */
	"peer.board": { result: Task[] | TaskDetail | Task | null; event: { id: string; at: string } | null; principals: PeerPrincipal[] };
	/** `told`: how many of the receiver's principals were told. */
	"peer.board.ready": { told: number };
	"peer.answered": Record<string, never>;
	"peer.identity": { people: PeerIdentity[]; instance?: { name: string } & Speaks };
	"peer.certificate": Record<string, never>;
	"peer.read": Record<string, never>;
	/** `desk`: the agent the report is for. `held`: it waits for the desk's owner to admit the sender. `poll_s`: how often asking after it is welcome. */
	"desk.report": { ticket: string; desk: { project: string; name: string }; held: boolean; poll_s: number };
	"desk.follow": { ticket: string };
	"desk.status": DeskState;
}

/** A message stored on the answering instance in the asker's name; see `PeerResults["peer.entry"]`. */
export interface PeerNotice {
	to: string;
	id: string;
	body: string;
}

/**
 * `code` of a refusal in the peer protocol. `not_accepted`: the sender is not an accepted peer.
 * `not_granted`: no live grant covers the request. `expired`: one did until it expired.
 * `contact_pending`, `approval_pending`: the request was recorded for the receiver's owner to
 * accept; nothing else happened. `invite_*`: why the token does not pair. `refused`: the request
 * was allowed, and the receiver's own rules turn it down as they would for a local client.
 * `blocked`: the receiver blocks the sender, its person or its instance. `busy`: the receiver's
 * desk has taken as many reports as it takes for now. `unknown_report`: no report of the sender
 * has that ticket and token. `outdated`: the sender's peer protocol is below the oldest the
 * receiver answers, which refuses everything until that instance is updated ({@link Outdated}
 * carries the numbers).
 *
 * A receiver that does not know a code reads the message: codes are compared where one is
 * expected and never validated as a set, so a newer sender may use a code an older receiver has
 * never heard of without anything failing on it.
 */
export type PeerCode =
	| "not_accepted"
	| "not_granted"
	| "expired"
	| "contact_pending"
	| "approval_pending"
	/** Recorded, and its owner also has to give the asking person a code that their instance sends back. */
	| "code_pending"
	| "invite_unknown"
	| "invite_expired"
	| "invite_used"
	| "invite_revoked"
	| "unknown_principal"
	| "unknown_channel"
	| "unknown_task"
	| "refused"
	| "wrong_code"
	/** The request that asked for a code is closed (too many wrong digits, or it is held no longer): nothing there waits for one. */
	| "code_closed"
	| "blocked"
	| "busy"
	| "unknown_report"
	/** The sender speaks a peer protocol older than the receiver answers; the refusal carries {@link Outdated}. */
	| "outdated"
	| "bad_request"
	| "unsupported"
	| "internal";

/**
 * What a refusal with the code `outdated` carries beside its message, so that a client can act
 * on it without reading the sentence: what the refusing party saw of the other's version, the
 * oldest it answers, and its own version. The names are the two instances'.
 */
export interface Outdated {
	/** What the refusing party speaks. */
	protocol: number;
	/** The oldest it answers. */
	min: number;
	/** What it saw of the refused party. */
	saw: number;
	/** The refusing party's name, and the refused one's as it knows it. */
	refused_by: string;
	refused: string;
}
