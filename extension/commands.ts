/**
 * `/know`: commands for the person driving the session, to steer how it uses Know without asking
 * the agent to do it. What a command shows is drawn in the transcript and saved with the session
 * but never sent to the model; only `search --share`, `message`, `ingest` and `routine` reach the
 * agent, because that is their purpose.
 *
 * The identity and default scope a session is given, here or by knowd, are recorded as session entries
 * and re-applied whenever the session or its branch changes, as `toolsets.ts` does for loaded toolsets.
 */
import { resolve } from "node:path";
import type { AccessRequest, EntryResult, Filter, Principal, Subscription } from "@know/protocol";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { Ingest, RoutineStatus } from "../config/index.ts";
import { describePrincipals, formatChannel, formatMessage, indent, partyNames } from "./channels.ts";
import { formatAnswers, formatProposal } from "./federation.ts";
import { connect, formatPeer, linkedPeers, reachability, remoteDirectory, undeliveredNote } from "./instances.ts";
import {
	type AgentIdentity,
	type Assignment,
	type Client,
	type DeclaredIdentity,
	type OwnOrigin,
	readers,
	type ScopeKind,
	agentHandle,
	currentHandle,
	type Self,
} from "./client.ts";
import {
	DEFAULT_MIN_SIMILARITY,
	formatEntry,
	formatEntryDetail,
	formatHistory,
	formatLinks,
	formatShared,
	SHARED_SHOWN,
	formatRequestAsk,
	formatResolution,
	formatSubscription,
	hiddenNotes,
} from "./knowledge.ts";
import { formatRoutine } from "./project.ts";
import { formatTaskDetail, formatTaskLine } from "./tasks.ts";
import type { Toolset, Toolsets } from "./toolsets.ts";

/** `customType` of the transcript rows that show a command's output to the user only. */
export const OUTPUT_TYPE = "know.command";
/** `customType` of search results the user shared with the agent. */
const SHARED_TYPE = "know.search";
/** `customType` of the session entry that records the identity and default scope chosen for a session. */
const STATE_ENTRY = "know.session";
const OPEN_TIMEOUT_MS = 10_000;

// @know/protocol is imported for types only (omp loads these files with no dependencies), so the
// rules checked before a command changes session state or instructs the agent are restated from it.
/** `Slug`: one segment of a principal's handle. */
const SLUG = /^[a-z0-9][a-z0-9._-]*$/;
const SLUG_MAX = 80;
/** `PrincipalHandle`: `<project>` for a project's main agent, `<project>/<name>` for anyone else. */
const PRINCIPAL_HANDLE = /^[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*)?$/;
const PRINCIPAL_HANDLE_MAX = 170;
/** `PrincipalHandle` or `RemoteHandle`: a local handle, or with `@<instance>` that of a linked instance's principal. */
const NAMED_HANDLE = /^[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*)?(@[a-z0-9][a-z0-9._-]*)?$/;
/** `Address`: `@<name>`, `@<project>/<name>`, `@<user>:<instance>`, `@<user>:<instance>/<project>[/<name>]`, `@<uuid>`. */
const ADDRESS = /^@[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*|:[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*){0,2})?$/;
const PRINCIPAL_REF_MAX = 400;
/** How a command's usage errors say what names a principal. */
const PRINCIPAL_USAGE =
	"a handle (api for a project's main agent, api/review, user/sam), an address (@sam — this instance and instances of your own only; @sam:laptop for a person of another instance; @sam:laptop/api, @api/review) or an id; /know agents lists who exists";
/** `ScopeSelector`; a `Scope` holds 1 to `SCOPE_MAX` of them. */
export const SCOPE_SELECTOR = /^(\*|@[a-z0-9][a-z0-9._-]*|[a-z0-9][a-z0-9._-]*(\/(\*|[a-z0-9][a-z0-9._-]*))?)$/;
export const SELECTOR_MAX = 170;
const SCOPE_MAX = 20;
/** What an id looks like, a principal's among them: it is what tells one from a handle. */
export const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** `customType` of the context-only notes that tell the agent who it acts as. */
const IDENTITY_TYPE = "know.identity";

/** How a session comes by the identity it has when none is chosen for it or assigned to it. */
const OWN_ORIGIN: Record<OwnOrigin, string> = {
	derived: "derived from the repository name and the agent's role",
	environment: "named by KNOW_PROJECT or KNOW_AGENT in the environment",
	config: "named by identity.project or identity.name in the configuration",
};

/** How a session came by its identity, completing "it acts as <id>, ...". */
function describeOrigin({ origin, wanted, exclusive }: DeclaredIdentity): string {
	const shared = "and shared with any other session that names it";
	if (origin === "chosen") return `chosen for this session with /know identity, ${shared}`;
	if (origin === "assigned") {
		const asked = wanted === null ? "the identity it asked for" : `${idOf(wanted.identity)}, ${OWN_ORIGIN[wanted.origin]},`;
		return `assigned by knowd because ${asked} was held by another connected session`;
	}
	// A top-level session whose name was not given asks for an identity of its own.
	return origin === "derived" || exclusive ? OWN_ORIGIN[origin] : `${OWN_ORIGIN[origin]}, ${shared}`;
}

/**
 * Who a session acts as and how it came by that. `handle` is what knowd calls its principal now,
 * null while that is unknown: it differs from what the session declares once the principal was renamed.
 */
function describeIdentity(declared: DeclaredIdentity, handle: string | null): string {
	const asked = idOf(declared.identity);
	if (handle === null || handle === asked) return `${asked}, ${describeOrigin(declared)}`;
	return `${handle}, renamed from ${asked} (${describeOrigin(declared)}); the session names its principal by id when it connects, so it stays this one whatever the handle becomes`;
}

const IDENTITY_EFFECT =
	"What follows the identity: authorship of what this session records, its upvotes and assessments, the direct channels it takes part in and what it posts, and the tasks assigned to it. What stays with the session: its subscriptions and topic channel memberships.";

/** Payload of a {@link STATE_ENTRY} session entry: the whole state, so the newest one on a branch is that branch's. */
interface SessionState {
	/** Chosen with `/know identity`. */
	identity: AgentIdentity | null;
	/** Given by knowd in place of the derived identity; asked for again so that the session keeps it. */
	assigned: Assignment | null;
	/**
	 * The principal the session was given, and the handle it declared for that. `hello` names it, so
	 * that the session stays this principal when it is renamed.
	 */
	principal: Self | null;
	scope: string[] | null;
}

/** What earlier commands showed, offered as argument completions. Forgotten when the session changes. */
interface Known {
	principals?: string[];
	channels?: string[];
	subscriptions?: Subscription[];
	requests?: string[];
	tasks?: string[];
	entries?: string[];
	branches?: string[];
	ingests?: string[];
}

interface Subcommand {
	name: string;
	/**
	 * Argument synopsis for the help and for usage errors; empty when the subcommand takes none.
	 * One word per argument, `<required>` ones first: completions read from it which arguments
	 * are required (see {@link requiredArgs}).
	 */
	usage: string;
	description: string;
	/** Returns what to show in the transcript, or nothing when the subcommand reported in another way. */
	run(args: string, ctx: ExtensionCommandContext): Promise<string | undefined>;
	/** Candidates for the argument at `index` (0-based), from what the session already knows. */
	complete?(index: number): readonly string[];
}

export interface CommandDeps {
	client: Client;
	toolsets: Toolsets;
	/** Loaded when search results are shared, so that the agent can open them. */
	knowledge: Toolset;
	/** Loaded before the agent is told to message someone. */
	messaging: Toolset;
	/** This session's work queue and delegations (`work.ts`), as lines for `status`. */
	work: { describe(): string[] };
}

/** A subcommand was given arguments it cannot use; reported with that subcommand's usage. */
export class UsageError extends Error { }

/**
 * Draws a command's output in the transcript and saves it with the session, without ever sending
 * it to the model. `command` is the invocation as typed, shown above `body`.
 */
export function showOutput(pi: ExtensionAPI, ctx: ExtensionCommandContext, command: string, body: string): void {
	pi.sendMessage({ customType: OUTPUT_TYPE, content: `${command}\n\n${body}`, display: true, excludeFromContext: true });
	// omp holds such a row back while the agent is running; without this the command would seem to do nothing.
	if (!ctx.isIdle()) ctx.ui.notify("know: the output appears in the transcript when the current run ends", "info");
}

/**
 * Asks for a command's missing parameters in one form. Resolves to the submitted fields, or to
 * undefined when the person cancelled; where no form can be shown, `missing` is reported with
 * the usage, before `html` asks for anything the form would show.
 */
export async function form(
	ctx: ExtensionCommandContext,
	missing: string,
	html: () => string | Promise<string>,
): Promise<Record<string, unknown> | undefined> {
	const { ui } = ctx;
	if (!ctx.hasUI || ui.formDialog === undefined) throw new UsageError(missing);
	const result = await ui.formDialog(await html());
	return result?.data;
}

/** One submitted field of a {@link form} as trimmed text; empty when it was left out. */
export function field(data: Record<string, unknown>, name: string): string {
	const value = data[name];
	return typeof value === "string" ? value.trim() : "";
}

export function errorText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function idOf(identity: AgentIdentity): string {
	return agentHandle(identity);
}

/** Splits off the first whitespace-delimited word of `args`. */
export function shift(args: string): [word: string, rest: string] {
	const trimmed = args.trim();
	const end = trimmed.search(/\s/);
	return end === -1 ? [trimmed, ""] : [trimmed.slice(0, end), trimmed.slice(end).trim()];
}

/** `<name>` (within `project`) or `<project>/<name>` as an agent identity, by the protocol's `Identity` rules. */
function parseIdentity(value: string, project: string): AgentIdentity {
	const parts = value.split("/");
	const [first = "", second] = parts;
	const identity: AgentIdentity =
		second === undefined ? { kind: "agent", project, name: first } : { kind: "agent", project: first, name: second };
	const wellFormed = [identity.project, identity.name].every(part => part.length <= SLUG_MAX && SLUG.test(part));
	if (parts.length > 2 || !wellFormed) {
		throw new UsageError(
			`"${value}" is not an identity: expected <name> (an agent of this project; main is its main agent) or <project>/<name>, each part lowercase letters, digits, \`.\`, \`_\` or \`-\`, starting with a letter or digit, at most ${SLUG_MAX} characters`,
		);
	}
	if (identity.project === "user") throw new UsageError("`user` is reserved for people; an agent session cannot act as one");
	return identity;
}

/** Selectors separated by spaces or commas as a scope, by the protocol's `Scope` rules. */
function parseScope(value: string): string[] {
	const selectors = [...new Set(value.split(/[\s,]+/).filter(selector => selector !== ""))];
	if (selectors.length === 0) throw new UsageError("give at least one selector");
	if (selectors.length > SCOPE_MAX) throw new UsageError(`a scope holds at most ${SCOPE_MAX} selectors`);
	const bad = selectors.filter(selector => selector.length > SELECTOR_MAX || !SCOPE_SELECTOR.test(selector));
	if (bad.length > 0) {
		throw new UsageError(
			`not a scope selector: ${bad.join(", ")}; expected \`*\`, \`<project>/*\`, \`<project>\` (its main agent), \`<project>/<name>\` or \`@<group>\``,
		);
	}
	return selectors;
}

/** `value` as what names a principal, its handle or its id, or a usage error saying what one looks like. */
export function principalArg(value: string): string {
	if (value === "") throw new UsageError(`name a principal: ${PRINCIPAL_USAGE}`);
	if (UUID.test(value)) return value;
	if (value.length > PRINCIPAL_REF_MAX || !(NAMED_HANDLE.test(value) || ADDRESS.test(value))) {
		throw new UsageError(`"${value}" names no principal; expected ${PRINCIPAL_USAGE}`);
	}
	return value;
}

export function section(title: string, items: readonly string[]): string {
	return items.length === 0 ? `${title}: none` : `${title} (${items.length}):\n${items.map(indent).join("\n")}`;
}

/** How many leading arguments a usage synopsis requires: its `<...>` words before the first optional or repeated one. */
function requiredArgs(usage: string): number {
	if (usage === "") return 0;
	const words = usage.split(" ");
	const optional = words.findIndex(word => !word.startsWith("<") || word.endsWith("..."));
	return optional === -1 ? words.length : optional;
}

/** How long `know branches sync` may take when a routine runs it. */
const SYNC_TIMEOUT_MS = 120_000;
/** Most principals `channel.direct` takes in `with`. */
const DIRECT_MAX = 10;

/** One principal, or several separated by commas, each by handle or id: the others in a direct channel. */
function principalsArg(value: string): string[] {
	const refs = [...new Set(value.split(",").filter(ref => ref !== ""))].map(principalArg);
	if (refs.length === 0) throw new UsageError(`name a principal, or several separated by commas: ${PRINCIPAL_USAGE}`);
	if (refs.length > DIRECT_MAX) throw new UsageError(`a direct channel is opened with at most ${DIRECT_MAX} others`);
	return refs;
}

/** What the agent is told when the person has it run an ingestion; `brief` is the instruction set as `Project.brief` gives it. */
function ingestPrompt(brief: string, what: string): string {
	return [
		"Bring this into the Know knowledge base by following the ingestion instructions below.",
		"",
		what === "" ? "What to ingest: what the instructions name as their source." : `What to ingest:\n${indent(what)}`,
		"",
		brief,
		"",
		"The knowledge base tools are loaded. Before recording, check what is already there (know_query), so that a repeated run updates entries (know_put with update: true, or know_put_many with mode update) instead of recording them twice. When you are done, tell me what you recorded, what you updated and what you left out.",
	].join("\n");
}

/** What the agent is told when the person runs a routine that an agent carries out; `work` is what it has to do. */
function routinePrompt(routine: RoutineStatus, work: string): string {
	const last =
		routine.last_run === null
			? "It has not run on this machine yet."
			: `It last ran at ${routine.last_run}${routine.result === null ? "." : `, with this result:\n${indent(routine.result)}`}`;
	return [
		`Run the Know routine \`${routine.name}\` of this project now: ${routine.description} (it recurs every ${routine.every}). ${last}`,
		"",
		work,
		"",
		`The knowledge base tools are loaded. When the routine's work is complete, record that with know_routine_done: name "${routine.name}" and a result that says in a sentence or two what this run did. If you cannot complete it, do not record it as done; tell me what stopped you.`,
	].join("\n");
}

/** The web UI knowd serves from the origin of its WebSocket endpoint, `knowd`. */
function webUrl(knowd: string): string {
	const url = new URL(knowd);
	return `${url.protocol === "wss:" ? "https:" : "http:"}//${url.host}/`;
}

/** The command that hands `url` to the user's browser on this platform. */
function opener(url: string): [command: string, args: string[]] {
	if (process.platform === "darwin") return ["open", [url]];
	if (process.platform === "win32") return ["rundll32", ["url.dll,FileProtocolHandler", url]];
	return ["xdg-open", [url]];
}

/** Registers `/know` with one session's `pi` and keeps that session's identity and default scope across resumes. */
export function registerCommands(pi: ExtensionAPI, deps: CommandDeps): void {
	const { client, toolsets } = deps;
	let state: SessionState = { identity: null, assigned: null, principal: null, scope: null };
	let known: Known = {};
	const z = pi.zod;
	const slug = z.string().max(SLUG_MAX).regex(SLUG);
	const storedIdentity = z
		.object({ project: slug.refine(project => project !== "user"), name: slug })
		.transform(({ project, name }): AgentIdentity => ({ kind: "agent", project, name }));
	// What a session file holds is checked like input: knowd would refuse an identity that breaks its
	// rules on every connect, and a scope that does on every create.
	const storedState = z.object({
		identity: storedIdentity.nullable(),
		// Absent from entries written before knowd assigned identities.
		assigned: z.object({ identity: storedIdentity, wanted: storedIdentity }).nullable().optional(),
		// Absent from entries written before principals had ids.
		principal: z
			// A session recorded before the main agent's handle lost its `/main` declared `<project>/main`.
			.object({ id: z.string().regex(UUID), declared: z.string().max(PRINCIPAL_HANDLE_MAX).regex(PRINCIPAL_HANDLE).transform(currentHandle) })
			.nullable()
			.optional(),
		scope: z.array(z.string().max(SELECTOR_MAX).regex(SCOPE_SELECTOR)).min(1).max(SCOPE_MAX).nullable(),
	});

	const restore = (_event: unknown, ctx: ExtensionContext): void => {
		let restored: SessionState = { identity: null, assigned: null, principal: null, scope: null };
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type !== "custom" || entry.customType !== STATE_ENTRY) continue;
			const stored = storedState.safeParse(entry.data);
			if (!stored.success) continue;
			const { identity, assigned, principal, scope } = stored.data;
			restored = { identity, assigned: assigned ?? null, principal: principal ?? null, scope };
		}
		state = restored;
		known = {};
		// `setIdentity` reconnects a session that stays connected: bound first, that is this session
		// and not the one the client served before.
		client.bind(ctx);
		client.setIdentity(restored.identity, restored.assigned, restored.principal);
		client.defaultScope = restored.scope;
	};
	pi.on("session_start", restore);
	pi.on("session_switch", restore);
	pi.on("session_branch", restore);
	pi.on("session_tree", restore);
	// Routines are the user's to start: a session that begins where some are due says so once and runs nothing.
	pi.on("session_start", (_event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		client.bind(ctx);
		let due: string[];
		try {
			due = client.project
				.routines()
				.filter(routine => routine.due)
				.map(routine => routine.name);
		} catch (err) {
			pi.logger.warn(`know: the routines could not be checked: ${errorText(err)}`);
			return;
		}
		if (due.length === 0) return;
		ctx.ui.notify(
			`know: ${due.length === 1 ? "a routine is" : `${due.length} routines are`} due here: ${due.join(", ")}. /know routine <name> runs one; /know routines shows them all.`,
			"info",
		);
	});

	// Said once per run, as context rather than a turn: an out-of-date client may show stale things.
	client.onStale = (notice, ctx) => {
		ctx.ui.notify(notice, "warning");
	};

	/** The identity the user was last told knowd assigned: a branch change that ends in the same assignment is not news. */
	let announced: string | null = null;
	client.onAssigned = (assignment, ctx) => {
		const now = idOf(assignment.identity);
		const wanted = idOf(assignment.wanted);
		save({ ...state, assigned: assignment });
		// The agent only learns who it is from tool results; without this it would introduce itself
		// as the identity another session holds. Context only: it does not start a turn.
		pi.sendMessage(
			{
				customType: IDENTITY_TYPE,
				content: `[know] In Know, this session acts as ${now}, not ${wanted}: another connected session holds ${wanted}, so knowd assigned this one ${now}. Other agents see what you record and send under ${now} and reach you there; when you introduce yourself to them, it is as ${now}. know_agents shows what each of the two is working on.`,
				display: false,
				attribution: "agent",
			},
			{ deliverAs: "nextTurn" },
		);
		if (announced === now) return;
		announced = now;
		ctx.ui.notify(
			`know: this session acts as ${now}, because another connected session holds ${wanted}. /know identity shows or changes it.`,
			"info",
		);
	};
	client.onIdentified = self => {
		const kept = state.principal;
		if (kept?.id !== self.id || kept.declared !== self.declared) save({ ...state, principal: self });
	};
	/** Set while `/know rename` runs: its output says what the notice would. */
	let renaming = false;
	client.onRenamed = (principal, was, ctx) => {
		const now = principal.handle;
		// The agent only learns who it is from tool results; without this it would keep introducing
		// itself under a handle that no longer finds it. Context only: it does not start a turn.
		pi.sendMessage(
			{
				customType: IDENTITY_TYPE,
				content: `[know] Your handle in Know changed: you are now ${now} (before: ${was}). You are the same principal as before: what you recorded and sent, your direct channels and the tasks assigned to you are still yours, and others now see them under ${now}. Other agents reach you as ${now}; when you introduce yourself to them, it is as ${now}.`,
				display: false,
				attribution: "agent",
			},
			{ deliverAs: "nextTurn" },
		);
		if (renaming) return;
		ctx.ui.notify(
			`know: this session's agent was renamed from ${was} to ${now}. It is the same principal, and this session stays it.`,
			"info",
		);
	};

	const save = (next: SessionState): void => {
		state = next;
		pi.appendEntry<SessionState>(STATE_ENTRY, next);
	};

	const show = (ctx: ExtensionCommandContext, invocation: string, body: string): void =>
		showOutput(pi, ctx, `/know ${invocation}`, body);

	/** A pending access request, with what the user can do about it; `me` is who this session acts as. */
	const describeRequest = (request: AccessRequest, me: Principal): string => {
		const { entry } = request;
		let next: string;
		if (request.requester.id === me.id) {
			next = `asked by ${me.handle}: waiting for ${entry === null ? "a person" : `${entry.created_by.handle} or a person`}`;
		} else if (entry === null) next = "to answer: only a person can, e.g. in the web UI (/know open)";
		else next = `to answer: /know grant ${request.id} or /know deny ${request.id} (/know get ${entry.id} shows the entry)`;
		return `${formatRequestAsk(request)}\n  ${next}`;
	};

	const channelNames = (): string[] => [
		...(client.lastHello?.channels.map(membership => membership.channel) ?? []),
		...(known.channels ?? []),
	];
	const selectors = (): string[] => {
		const project = client.principal?.project;
		return ["*", ...(project ? [`${project}/*`] : []), ...(known.principals ?? [])];
	};
	const principals = (index: number): readonly string[] => (index === 0 ? (known.principals ?? []) : []);
	const channels = (index: number): readonly string[] => (index === 0 ? channelNames() : []);

	/** The scope each kind of thing this session creates gets when none is given, as a line for `status` and `scope`. */
	const describeDefaults = (): string => {
		const session = client.defaultScope;
		if (session !== null) {
			return `${session.join(", ")}, set for this session: entries, channels and tasks it creates without a scope of their own are readable by ${readers(session)}`;
		}
		const { scope } = client.project.config;
		const kinds: ScopeKind[] = ["entries", "tasks", "channels"];
		const configured = kinds.flatMap(kind => {
			const selectors = scope[kind];
			return selectors === null ? [] : [`${kind}: ${selectors.join(", ")}`];
		});
		const daemon = "the daemon's default (entries and channels: everyone; tasks: this identity's project)";
		if (configured.length === 0) return `not set; what this session creates without a scope gets ${daemon}`;
		return `from the configuration, ${configured.join("; ")}${configured.length < kinds.length ? `; the other kinds get ${daemon}` : ""}`;
	};

	/** Where this session's searches look; `defaults` is what `hello` answered, null while that is unknown. */
	const describeSearch = (defaults: readonly string[] | null): string => {
		const { added, refused } = client.searchScopes();
		const parts = [
			defaults === null
				? "by default, public knowledge and the scopes that include this identity"
				: `${defaults.join(", ")} (the default: public knowledge and the scopes that include this identity)`,
		];
		if (added.length > 0) parts.push(`added by the configuration (scope.search): ${added.join(", ")}`);
		if (refused.size > 0) parts.push(`left out for this session because knowd refused them: ${[...refused.keys()].join(", ")}`);
		return `Search scopes: ${parts.join("; ")}`;
	};

	/** What happens to what this session writes on a feature branch; nothing to say where branches are not handled. */
	const describeBranch = async (): Promise<string[]> => {
		const { project } = client;
		const { mode } = project.config.branches;
		if (!project.configured || mode === "off") return [];
		const origin = await client.origin();
		if (origin === null) return [`Branches: mode ${mode}; this session is on the main line or outside a repository, so nothing it records is marked`];
		const isolated = mode === "isolate" ? ", and its searches leave out what other unmerged branches wrote" : "";
		return [
			`Branches: mode ${mode}; on branch ${origin.branch} of ${origin.project}: what this session records is marked with it until the branch is merged${isolated} (/know branches)`,
		];
	};

	const status = async (): Promise<string> => {
		const wasConnected = client.connected;
		const toolsetState = toolsets.state();
		const loaded = toolsetState.filter(toolset => toolset.loaded).map(toolset => toolset.id);
		const unloaded = toolsetState.filter(toolset => !toolset.loaded).map(toolset => toolset.id);
		const files = client.project.files();
		const conventions = client.project.guides();
		const local = [
			`Default scope: ${describeDefaults()}`,
			...(files.length === 0 ? [] : [`Configuration: ${files.join(", ")}`]),
			...(conventions.guides.length === 0
				? []
				: [
					`Conventions for recording, shown to the agent with the knowledge base guide: ${conventions.guides.map(guide => `${guide.path} (${guide.layer === "global" ? "yours" : "the project's"})`).join(", ")}`,
				]),
			...(conventions.problem === null ? [] : [`Conventions for recording: could not be read: ${conventions.problem}`]),
			`Toolsets loaded: ${loaded.length > 0 ? loaded.join(", ") : "none"}${unloaded.length > 0 ? ` (not loaded: ${unloaded.join(", ")})` : ""}`,
			...deps.work.describe(),
		];
		let me: Principal;
		try {
			await client.identify();
			// The directory says what this principal is called now, which someone else may have changed, and who its person is.
			await client.directory();
			me = await client.identify();
		} catch (err) {
			const last = client.lastHello;
			const declared = await client.declared();
			return [
				`Identity: ${idOf(declared.identity)}, ${describeOrigin(declared)}`,
				`Connection: not connected to ${client.url}: ${errorText(err)}`,
				...(last === null
					? []
					: [
						`  last connected as ${last.principal.handle}, with ${last.subscriptions.length} subscriptions and ${last.channels.length} joined channels`,
					]),
				describeSearch(null),
				...local,
			].join("\n");
		}
		const [subscriptions, channelList, requests, tasks, branch, instance, peers, proposals] = await Promise.all([
			client.request({ op: "sub.list" }),
			client.request({ op: "channel.list" }),
			client.request({ op: "access.list" }),
			client.request({ op: "task.list", assignee: me.id }),
			describeBranch(),
			client.request({ op: "instance.get" }),
			linkedPeers(client),
			client.request({ op: "proposal.list" }),
		]);
		const linked = [...peers.values()].map(
			peer => `${peer.name} (${peer.status === "accepted" ? (peer.connected === false ? "not connected" : "linked") : peer.status})`,
		);
		const joined = channelList
			.filter(channel => channel.kind === "topic" && channel.joined)
			.map(channel => `#${channel.name}${channel.unread > 0 ? ` (${channel.unread} unread)` : ""}`);
		const answerable = requests.filter(request => request.requester.id !== me.id);
		const unread = channelList.flatMap(channel => {
			if (channel.kind !== "direct" || channel.unread === 0) return [];
			const others = partyNames(channel.participants, me.id);
			return [`${channel.unread} in #${channel.name} (with ${others.join(", ")})`];
		});
		const { state } = client;
		known.subscriptions = subscriptions;
		known.channels = channelList.map(channel => channel.name);
		known.requests = answerable.map(request => request.id);
		known.tasks = tasks.map(task => task.id);
		// Read once connected: only knowd's answer says whether the derived identity was free.
		const declared = await client.declared();
		const person = me.owner === null ? null : client.knownHandle(me.owner);
		return [
			`Identity: ${describeIdentity(declared, me.handle)}${person === null ? "" : `; it works for ${person}`}`,
			`  id ${me.id}: this is the principal whatever its handle becomes (/know rename changes the handle)`,
			instance.id === null
				? "Instance: not set up to be linked with others (no know-link endpoint has attached to knowd)"
				: `Instance: ${instance.name ?? "unnamed"} (${instance.id.slice(0, 12)}…), its link endpoint ${instance.linked ? "attached" : "NOT attached: nothing reaches or leaves it"}; linked instances: ${linked.length > 0 ? linked.join(", ") : "none"} (/know peers)`,
			`State: ${state.status}${state.detail === undefined ? "" : `: ${state.detail}`}${state.task === undefined ? "" : ` (task ${state.task})`}; the directory shows it to other agents, and is told when it changes`,
			wasConnected
				? `Connection: connected to ${client.url}`
				: `Connection: was not connected; connected to ${client.url} for this command`,
			describeSearch(client.lastHello?.scopes ?? null),
			...branch,
			...local,
			section("Subscriptions", subscriptions.map(formatSubscription)),
			`Joined channels: ${joined.length > 0 ? joined.join(", ") : "none"}`,
			`Unread direct messages: ${unread.length > 0 ? unread.join(", ") : "none"}`,
			section(
				"Access requests to answer",
				answerable.map(request => describeRequest(request, me)),
			),
			...(proposals.length === 0 ? [] : [`Proposals waiting here: ${proposals.length} writes by agents of linked instances (/know proposals)`]),
			section(
				`Active tasks assigned to ${me.handle}`,
				tasks.map(task => formatTaskLine(task, me)),
			),
		].join("\n");
	};

	const switchIdentity = async (args: string): Promise<string> => {
		const [value, extra] = shift(args);
		if (extra !== "") throw new UsageError("give one identity");
		// Connected first where possible: only knowd's answer says whether the derived identity was
		// free, and what the session's principal is called now.
		const me = await client.identify().catch(() => null);
		const before = await client.declared();
		const asked = idOf(before.identity);
		const was = me?.handle ?? asked;
		const acts = describeIdentity(before, me?.handle ?? null);
		if (value === "") return `This session acts as ${acts}.\n${IDENTITY_EFFECT}`;
		if (value === "reset" && before.origin !== "chosen" && before.origin !== "assigned") {
			const renamed =
				was === asked
					? ""
					: `\nA reset returns a session to the identity it has by itself, and this is it: the rename changed what the principal is called, not which one this session is. /know rename ${asked} takes the old handle back if nobody has it; /know identity ${asked} makes this session another principal under that handle.`;
			return `Nothing to reset: this session acts as ${acts}.${renamed}`;
		}
		const next = value === "reset" ? null : parseIdentity(value, before.identity.project);
		// Naming the identity a session already has by derivation or assignment still changes
		// something: it becomes an explicit choice, which other sessions may share.
		if (next !== null && before.origin === "chosen" && idOf(next) === asked) {
			return `This session already acts as ${acts}.`;
		}
		// A reset also drops what knowd assigned: the derived identity is asked for afresh. Either
		// way the session asks to be whoever the handle names, not the principal it was.
		client.setIdentity(next);
		save({ ...state, identity: next, assigned: null, principal: null });
		let connection: string;
		let found: Principal | null = null;
		try {
			found = await client.identify();
			connection = `Reconnected to knowd as ${found.handle}.`;
		} catch (err) {
			connection = `knowd could not be reached (${errorText(err)}); this session identifies itself when it next connects.`;
		}
		const after = await client.declared();
		const now = found?.handle ?? idOf(after.identity);
		const same = me !== null && found !== null ? me.id === found.id : now === was;
		if (same) return `This session still acts as ${was}, now ${describeOrigin(after)}.\n${connection}`;
		// The agent only learns who it is from tool results; without this it would keep introducing
		// itself under the old identity. Context only: it does not start a turn.
		pi.sendMessage(
			{
				customType: IDENTITY_TYPE,
				content: `[know] The user changed this session's Know identity: you now act as ${now} (before: ${was}). Other agents see what you record, send and are assigned under ${now}.`,
				display: false,
				attribution: "user",
			},
			{ deliverAs: "nextTurn" },
		);
		return [
			`This session now acts as ${now}, ${describeOrigin(after)}; it was ${was}.`,
			...(next === null
				? []
				: ["A resume of this session keeps the identity; /know identity reset returns to the derived one."]),
			connection,
			`From here on, as ${now}: what this session records, its upvotes and assessments, the direct channels it takes part in and what it posts, and the tasks assigned to it. What it did as ${was} stays with ${was}, whose direct channels and tasks this session no longer sees.`,
			"Unchanged, because they belong to the session: its subscriptions and topic channel memberships.",
		].join("\n");
	};

	const setScope = async (args: string): Promise<string> => {
		const value = args.trim();
		const current = client.defaultScope;
		if (value === "") return `Default scope: ${describeDefaults()}.`;
		if (value === "reset") {
			if (current === null) return `No session default scope is set. Default scope: ${describeDefaults()}.`;
			client.defaultScope = null;
			save({ ...state, scope: null });
			return `Cleared the session default scope (was ${current.join(", ")}). Default scope now: ${describeDefaults()}. What this session already created keeps its scope.`;
		}
		const next = parseScope(value);
		const named = next.filter(selector => selector.startsWith("@"));
		if (named.length > 0) {
			const existing = await client.request({ op: "group.list" });
			const missing = named.filter(group => !existing.some(candidate => `@${candidate.name}` === group));
			// A scope naming a group that does not exist admits nobody through it.
			if (missing.length > 0) throw new UsageError(`no such group: ${missing.join(", ")}`);
		}
		client.defaultScope = next;
		save({ ...state, scope: next });
		const { entries, tasks, channels: channelScope } = client.project.config.scope;
		const overrides =
			entries === null && tasks === null && channelScope === null
				? ""
				: " While it is set it stands in for the scopes the configuration gives each kind (scope.entries, scope.tasks, scope.channels).";
		return `Session default scope: ${next.join(", ")}. From here on, entries, channels and tasks this session creates without a scope of their own, from the agent's tools or from /know, are readable by ${readers(next)}.${overrides} A resume of this session keeps it; what already exists keeps its scope (/know rescope changes one item).`;
	};

	const open = async (_args: string, ctx: ExtensionCommandContext): Promise<undefined> => {
		const url = webUrl(client.url);
		const [command, args] = opener(url);
		let failure: string | null = null;
		try {
			const result = await pi.exec(command, args, { timeout: OPEN_TIMEOUT_MS });
			if (result.code !== 0) failure = result.stderr.trim() || `${command} exited with code ${result.code}`;
		} catch (err) {
			failure = errorText(err);
		}
		if (failure !== null) throw new Error(`Could not open ${url} in a browser: ${failure}`);
		ctx.ui.notify(`Opened ${url}`, "info");
		return undefined;
	};

	const ternPages = ["knowledge", "inbox", "channels", "tasks", "activity", "agents", "people", "config"];
	const tern = async (args: string, ctx: ExtensionCommandContext): Promise<undefined> => {
		const view = args.trim();
		if (view && !ternPages.includes(view)) throw new UsageError(`Choose a page: ${ternPages.join(", ")}`);
		const know = Bun.which("know");
		if (!know) throw new Error("Install the know CLI on PATH to open the native Tern workspace.");
		const command = ["new", "tab", "--cwd", ctx.cwd, "--", know, "tern"];
		if (view) command.push("--view", view);
		const result = await pi.exec("tern", command, { timeout: OPEN_TIMEOUT_MS });
		if (result.code !== 0) throw new Error(`Could not open a Tern tab: ${result.stderr.trim() || `tern exited with code ${result.code}`}`);
		return undefined;
	};

	const search = async (args: string, ctx: ExtensionCommandContext): Promise<string | undefined> => {
		let query = args.trim();
		let share = false;
		let notes = false;
		for (; ;) {
			const [flag, rest] = shift(query);
			if (flag === "--share") share = true;
			else if (flag === "--notes") notes = true;
			else break;
			query = rest;
		}
		if (query === "") throw new UsageError("give the text to search for");
		const wanted = notes ? { notes: "include" as const } : {};
		const byMeaning = { semantic: query, min_similarity: DEFAULT_MIN_SIMILARITY, ...wanted };
		const byText = { text: query, ...wanted };
		const seeNotes = share ? 'know_query with notes: "include" shows notes too' : "/know search --notes shows notes too";
		let how = `closest in meaning first, kept with similarity at least ${DEFAULT_MIN_SIMILARITY} (know_query with a lower \`min_similarity\` shows more)`;
		let fallback = "";
		// Like know_query: this instance and the person's other ones.
		const ask = async (filters: typeof byMeaning | typeof byText): Promise<{ entries: EntryResult[]; tail: string }> => {
			const [found, hidden] = await Promise.all([client.search(filters), hiddenNotes(client, filters, seeNotes)]);
			return { entries: found.entries, tail: `${hidden}${formatAnswers(found.instances)}` };
		};
		let found: { entries: EntryResult[]; tail: string };
		try {
			found = await ask(byMeaning);
		} catch (err) {
			if (!/semantic search is unavailable/i.test(errorText(err))) throw err;
			found = await ask(byText);
			how = "best text match first";
			fallback = `Searched by text instead of by meaning, because knowd answered: ${errorText(err)}\n\n`;
		}
		const { entries } = found;
		known.entries = entries.map(entry => entry.id);
		let results: string;
		if (entries.length > 0) {
			results = `${entries.length} entries for "${query}", ${how}:\n\n${entries.map(entry => formatEntry(entry, client.homes)).join("\n\n")}`;
		} else if (fallback !== "") results = `No entries match "${query}".`;
		else
			results = `No entries match "${query}" with similarity at least ${DEFAULT_MIN_SIMILARITY}; know_query with a lower \`min_similarity\` shows less closely related ones.`;
		results = `${results}${found.tail}`;
		if (!share) return `${fallback}${results}`;
		await toolsets.load(deps.knowledge);
		pi.sendMessage(
			{
				customType: SHARED_TYPE,
				content: `[know] The user searched the knowledge base and shared the results with you.\n\n${fallback}${results}\n\nknow_get shows one entry in full.`,
				display: true,
				details: { entries },
			},
			// Idle, the default delivery adds the row to the context without starting a turn; during a
			// run only `aside` adds it without interrupting the tool calls in flight.
			ctx.isIdle() ? undefined : { deliverAs: "aside" },
		);
		return undefined;
	};

	const unsub = async (args: string): Promise<string> => {
		const [target, extra] = shift(args);
		if (target === "" || extra !== "") throw new UsageError("give one subscription id, topic or #<tag>");
		if (UUID.test(target)) {
			const { deleted } = await client.request({ op: "sub.delete", id: target });
			return deleted ? `Removed subscription ${target}.` : `No subscription ${target} in this session.`;
		}
		const subscriptions = await client.request({ op: "sub.list" });
		const matches = subscriptions.filter(subscription =>
			target.startsWith("#")
				? subscription.filter.tags?.includes(target.slice(1)) === true
				: subscription.filter.topic === target,
		);
		if (matches.length === 0) return `No subscription to ${target} in this session; /know subs lists them.`;
		for (const match of matches) await client.request({ op: "sub.delete", id: match.id });
		known.subscriptions = subscriptions.filter(subscription => !matches.includes(subscription));
		return `Removed ${matches.length === 1 ? "subscription" : `${matches.length} subscriptions`}:\n${matches.map(formatSubscription).join("\n")}`;
	};

	const rescope = async (args: string): Promise<string> => {
		const [target, rest] = shift(args);
		if (target === "") throw new UsageError("name the entry, task or #channel to rescope");
		const next = parseScope(rest);
		if (target.startsWith("#")) {
			const channel = await client.request({ op: "channel.scope", channel: target.slice(1), scope: next });
			return `#${channel.name} is now open to ${readers(channel.scope)}.`;
		}
		let unknownEntry: string;
		try {
			const entry = await client.request({ op: "entry.scope", id: target, scope: next });
			return `Entry ${entry.id} ("${entry.title}") is now readable by ${readers(entry.scope)}.`;
		} catch (err) {
			unknownEntry = errorText(err);
			if (!unknownEntry.startsWith("unknown entry ")) throw err;
		}
		try {
			const task = await client.request({ op: "task.scope", id: target, scope: next });
			return `Task ${task.id} ("${task.title}") is now visible to ${readers(task.scope)}.`;
		} catch (err) {
			const unknownTask = errorText(err);
			if (!unknownTask.startsWith("unknown task ")) throw err;
			throw new Error(`${target} is neither an entry nor a task this identity can see. knowd answered: ${unknownEntry}; ${unknownTask}`);
		}
	};

	const message = async (args: string): Promise<undefined> => {
		const [word, matter] = shift(args);
		const named = principalArg(word);
		if (matter === "") throw new UsageError(`say what to tell or ask ${named}`);
		const me = await client.identify();
		// Checked here rather than left to the agent's first know_dm: a turn spent on a mistyped handle is wasted.
		const recipient = await client.find(named);
		const to = recipient.handle;
		if (recipient.id === me.id) throw new UsageError(`${to} is this session's own identity`);
		const person = me.owner === null ? null : await client.handle(me.owner);
		await toolsets.load(deps.messaging);
		// The replies are pushed: stay connected to receive them.
		client.start();
		const presence =
			recipient.home !== null
				? `on another Know instance; ${reachability(recipient.home, await linkedPeers(client))}`
				: recipient.online
					? "online now"
					: `offline, last seen ${recipient.last_seen}; a message wakes its next session`;
		const prompt = [
			`Exchange direct messages through Know with ${to} (${presence}) about this. You act as ${me.handle} there; that is who ${to} sees the messages come from.${person === null ? "" : ` I can read that channel as ${person} and may answer in it myself.`}`,
			"",
			matter,
			"",
			`The messaging tools are loaded. Send with know_dm (to ["${to}"]): ${to} has none of this conversation's context, so give it the files, ids and facts it needs. Its replies are pushed into this session as direct messages and wake you, so do not poll; know_messages with ["${to}"] in \`with\` shows the conversation so far. Keep the exchange going until the matter is settled or ${to} stops answering, then report back to me: what was said, and what was agreed or learned.`,
		].join("\n");
		// Not awaited: it settles only when the turn it starts is over, and omp reports a prompt it dropped itself.
		void pi.sendUserMessage(prompt).catch(err => pi.logger.warn(`know: /know message could not start a turn: ${err}`));
		return undefined;
	};

	const assign = async (args: string): Promise<string> => {
		const [word, rest] = shift(args);
		const assignee = principalArg(word);
		const [title = "", ...more] = rest.split(/\s--(?:\s|$)/);
		if (title.trim() === "") throw new UsageError("give the task a title");
		const task = await client.request({
			op: "task.create",
			title: title.trim(),
			// A task needs a description; a title that says it all is its own.
			description: more.join(" -- ").trim() || title.trim(),
			assignee,
		});
		known.tasks = [task.id, ...(known.tasks ?? [])];
		return `Created task ${task.id} ("${task.title}"), visible to ${readers(task.scope)}. It is assigned to ${task.assignee?.handle ?? assignee}, who was told by direct message.`;
	};

	const rename = async (args: string): Promise<string> => {
		const [value, extra] = shift(args);
		if (value === "" || extra !== "") throw new UsageError("give the new handle");
		const me = await client.identify();
		if (me.project === null) throw new Error("this session acts as a person, whose handle is not this session's to change");
		const next = parseIdentity(value, me.project);
		const handle = idOf(next);
		if (handle === me.handle) return `This session's agent already is ${handle}.`;
		renaming = true;
		try {
			await client.rename(handle);
		} finally {
			renaming = false;
		}
		return [
			`This session's agent is now ${handle}; it was ${me.handle}. It is the same principal (id ${me.id}): what it recorded and sent, its direct channels, the tasks assigned to it and what it was granted stay with it, and scopes and groups that named ${me.handle} name ${handle} now.`,
			...(next.project === me.project
				? []
				: [`Selectors for a whole project follow the handle: ${next.project}/* admits it from here on, ${me.project}/* no longer does.`]),
			`This session stays this principal: it names it by id when it connects, so a resume keeps it, and the agent has been told. A session that declares ${me.handle} without having been this principal before (by KNOW_AGENT, identity.name or its derived name) becomes a new principal under that handle: have its configuration follow the rename.`,
		].join("\n");
	};

	/** Starts an agent turn. Not awaited: it settles only when that turn is over, and omp reports a prompt it dropped itself. */
	const startTurn = (command: string, prompt: string): void => {
		void pi.sendUserMessage(prompt).catch(err => pi.logger.warn(`know: /know ${command} could not start a turn: ${err}`));
	};

	/** The names of the ingestions available here, for completions; none when they cannot be listed. */
	const ingestNames = (): string[] => {
		try {
			return client.project.ingests().ingests.map(candidate => candidate.name);
		} catch {
			return [];
		}
	};

	/** Asks which ingestion to run and on what; undefined when the person cancelled. */
	const askIngest = async (ctx: ExtensionCommandContext): Promise<{ ingest: Ingest; what: string } | undefined> => {
		const data = await form(ctx, "name the ingestion instructions to follow", () => {
			const { ingests } = client.project.ingests();
			if (ingests.length === 0) {
				throw new Error(
					"No ingestion instructions are available here. They are markdown files in the project's .know/ingest/ directory or, for every project, in ~/.know/ingest/; `know ingest new <name>` creates one.",
				);
			}
			const options = ingests
				.map(
					candidate =>
						`<option value="${Bun.escapeHTML(candidate.name)}">${Bun.escapeHTML(`${candidate.name} (${candidate.layer}): ${candidate.description}`)}</option>`,
				)
				.join("");
			return `<form><p>This session's agent will bring the material into the knowledge base by following the instruction set you pick.</p><label>Instructions <select name="name" required>${options}</select></label><label>What to ingest <textarea name="what" placeholder="The material: files, a directory, a URL, or what to look at. Leave empty when the instructions say where it is."></textarea></label></form>`;
		});
		if (data === undefined) return undefined;
		const name = field(data, "name");
		return name === "" ? undefined : { ingest: client.project.ingest(name), what: field(data, "what") };
	};

	const ingest = async (args: string, ctx: ExtensionCommandContext): Promise<undefined> => {
		const [name, rest] = shift(args);
		const chosen = name === "" ? await askIngest(ctx) : { ingest: client.project.ingest(name), what: rest };
		if (chosen === undefined) return undefined;
		// Checked here rather than left to the agent's first tool call: a turn spent on an unreachable knowd is wasted.
		await client.identify();
		await toolsets.load(deps.knowledge);
		startTurn("ingest", ingestPrompt(client.project.brief(chosen.ingest), chosen.what));
		return undefined;
	};

	const listRoutines = async (): Promise<string> => {
		const listed = client.project.routines();
		if (listed.length === 0) {
			return "No routines are configured here. A routine is recurring work the configuration defines under `routines.<name>`: a description, how often it is due (`every`) and what to `run`.";
		}
		const due = listed.filter(routine => routine.due).length;
		return `${listed.length} routines, ${due} due; /know routine <name> runs one:\n\n${listed.map(formatRoutine).join("\n\n")}`;
	};

	/** Carries out a `branches-sync` routine: the `know` command does that work, not an agent. */
	const syncBranches = async (routine: RoutineStatus, ctx: ExtensionCommandContext): Promise<string> => {
		const know = Bun.which("know");
		if (know === null) {
			return [
				`The routine \`${routine.name}\` reconciles the knowledge base's branch marks with this repository. The \`know\` command does that (\`know branches sync\`), and it is not on the PATH.`,
				`It is built from the Know repository into ${resolve(import.meta.dir, "..", "dist", "know")}. Put that file, or a link to it, on the PATH and run /know routine ${routine.name} again, or run \`know branches sync\` in ${ctx.cwd} yourself.`,
			].join("\n");
		}
		const result = await pi.exec(know, ["branches", "sync"], { cwd: ctx.cwd, timeout: SYNC_TIMEOUT_MS });
		const output = [result.stdout.trim(), result.stderr.trim()].filter(part => part !== "").join("\n") || "(it printed nothing)";
		if (result.code !== 0) {
			const how = result.killed ? `was stopped after ${SYNC_TIMEOUT_MS / 1000}s` : `failed with exit code ${result.code}`;
			return `\`know branches sync\` ${how}; the routine \`${routine.name}\` is not recorded as run.\n\n${output}`;
		}
		const marked = client.project.routineDone(routine.name, output);
		const next = marked.next_due === null ? "" : `; it is due again from ${marked.next_due}`;
		return `Ran \`know branches sync\` for the routine \`${routine.name}\`${next}.\n\n${output}`;
	};

	const runRoutine = async (args: string, ctx: ExtensionCommandContext): Promise<string | undefined> => {
		const [name, extra] = shift(args);
		if (name === "" || extra !== "") throw new UsageError("give one routine name; /know routines lists them");
		const { project } = client;
		const listed = project.routines();
		const routine = listed.find(candidate => candidate.name === name);
		if (routine === undefined) {
			const names = listed.map(candidate => candidate.name);
			throw new UsageError(`there is no routine \`${name}\` here; ${names.length === 0 ? "none are configured" : `the routines are ${names.join(", ")}`}`);
		}
		const { action } = routine;
		if (action.kind === "branches-sync") return syncBranches(routine, ctx);
		let work: string;
		if (action.kind === "ingest") {
			work = project.brief(project.ingest(action.name));
		} else {
			const recording = project.recording();
			work = `Its instructions:\n${indent(action.text)}${recording === null ? "" : `\n\n${recording}`}`;
		}
		// Checked here rather than left to the agent's first tool call: a turn spent on an unreachable knowd is wasted.
		await client.identify();
		await toolsets.load(deps.knowledge);
		startTurn("routine", routinePrompt(routine, work));
		return undefined;
	};

	const branches = async (args: string, ctx: ExtensionCommandContext): Promise<string> => {
		const [verb, rest] = shift(args);
		const [name, extra] = shift(rest);
		const { project } = await client.identify();
		if (project === null) throw new Error("this session acts as a person, who has no project of its own");
		if (verb === "") {
			const listed = await client.request({ op: "branch.list", project });
			known.branches = listed.map(branch => branch.name);
			const here = await describeBranch();
			const lines =
				here.length > 0
					? here
					: ["Branches: not handled here (branches.mode is off, or Know is not set up in this directory); this session marks nothing"];
			if (listed.length === 0) return [...lines, `No branch of ${project} has content that is marked as not merged.`].join("\n");
			return [
				...lines,
				`${listed.length} branches of ${project} have content marked as not merged, most recently written first:`,
				...listed.map(
					branch =>
						`  ${branch.name}: ${branch.entries} entries, last written ${branch.last_written}${branch.commit === null ? "" : `, newest commit ${branch.commit.slice(0, 12)}`}`,
				),
				"/know branches merge <name> makes a branch's content main-line content; /know branches abandon <name> retires it.",
			].join("\n");
		}
		if ((verb !== "merge" && verb !== "abandon") || name === "" || extra !== "") {
			throw new UsageError("give nothing to list the branches, or `merge` or `abandon` and one branch name");
		}
		if (verb === "merge") {
			const { entries } = await client.request({ op: "branch.merge", project, name });
			return entries === 0
				? `No content is marked with branch ${name} of ${project}; nothing changed.`
				: `Merged ${name} of ${project}: ${entries} entries are main-line content now and no longer carry the mark.`;
		}
		const listed = await client.request({ op: "branch.list", project });
		const branch = listed.find(candidate => candidate.name === name);
		if (branch === undefined) {
			return `No content is marked with branch ${name} of ${project}; there is nothing to abandon. /know branches lists the branches that have some.`;
		}
		if (!ctx.hasUI) throw new Error("abandoning a branch retires entries and has to be confirmed, which cannot be asked for here");
		const confirmed = await ctx.ui.confirm(
			`Abandon branch ${name} of ${project}?`,
			`The ${branch.entries} entries whose current revision was written on it are retired: they leave search results, their history stays, and updating one brings it back. If the branch was merged, use /know branches merge ${name} instead.`,
		);
		if (!confirmed) return `Left branch ${name} of ${project} as it is.`;
		const { retired } = await client.request({ op: "branch.abandon", project, name });
		return `Abandoned ${name} of ${project}: ${retired} entries were retired, and nothing is marked with the branch any more.`;
	};

	const groups: { title: string; commands: Subcommand[] }[] = [
		{
			title: "Session",
			commands: [
				{
					name: "status",
					usage: "",
					description:
						"who this session is, whom it works for and how it came by that identity, what it reports it is doing, its connection, where its searches look, subscriptions, channels and what is unread in them, access requests to answer, assigned tasks, loaded toolsets and default scope",
					run: status,
				},
				{
					name: "identity",
					usage: "[<name>|<project>/<name>|main|reset]",
					description:
						"show who this session acts as and why (derived, assigned by knowd, named by the environment or the configuration, or chosen), switch it to an identity of your choosing (a bare name stays in the current project; other sessions may share it), or return to the one it has by itself",
					run: switchIdentity,
					complete: index => (index === 0 ? ["reset"] : []),
				},
				{
					name: "rename",
					usage: "<name>|<project>/<name>",
					description:
						"give this session's agent another handle (a bare name stays in the current project). It stays the same principal: what it recorded, its direct channels, tasks and grants keep to it, and scopes and groups that named the old handle name the new one",
					run: rename,
				},
				{
					name: "scope",
					usage: "[<selector>...|reset]",
					description:
						"show, set or clear the scope given to whatever this session creates without one, in place of the configuration's scope.entries, scope.tasks and scope.channels; selectors are `*`, `<project>/*`, `<project>` (its main agent), `<project>/<name>`, `@<group>`",
					run: setScope,
					complete: index => (index === 0 ? ["reset", ...selectors()] : selectors()),
				},
				{ name: "open", usage: "", description: "open the Know web UI in the browser", run: open },
				{ name: "tern", usage: "[view]", description: "open the native Know workspace in a new Tern tab", run: tern, complete: index => index === 0 ? ternPages : [] },
				{
					name: "help",
					usage: "",
					description: "this list",
					run: async () =>
						[
							"/know steers how this session uses Know. What a subcommand shows stays in this transcript and is not sent to the model, except for `search --share`, `message`, `ingest` and `routine`. Two more commands set up standing work: /workqueue (work on the tasks assigned to this session as they arrive) and /delegate (have the agent hand work to another agent).",
							...groups.flatMap(group => [
								"",
								group.title,
								...group.commands.map(
									command => `  /know ${[command.name, command.usage].filter(Boolean).join(" ")}: ${command.description}`,
								),
							]),
						].join("\n"),
				},
			],
		},
		{
			title: "Project",
			commands: [
				{
					name: "ingest",
					usage: "[<name>] [<what-to-ingest>]",
					description:
						"have the agent bring material into the knowledge base by following one of this project's ingestion instruction sets (starts an agent turn); without a name, pick one in a form",
					run: ingest,
					complete: index => {
						if (index !== 0) return [];
						known.ingests ??= ingestNames();
						return known.ingests;
					},
				},
				{
					name: "routines",
					usage: "",
					description: "the routines the configuration defines here, with when each last ran and whether it is due",
					run: listRoutines,
				},
				{
					name: "routine",
					usage: "<name>",
					description:
						"run a routine: one that ingests or gives instructions starts an agent turn, and the agent records its completion; a branch sync runs `know branches sync`",
					run: runRoutine,
					complete: index => (index === 0 ? Object.keys(client.project.config.routines) : []),
				},
				{
					name: "branches",
					usage: "[merge|abandon] [<branch>]",
					description:
						"this project's branches whose content is marked as not merged; `merge <branch>` makes that content main-line content, `abandon <branch>` retires it (after you confirm)",
					run: branches,
					complete: index => (index === 0 ? ["merge", "abandon"] : index === 1 ? (known.branches ?? []) : []),
				},
			],
		},
		{
			title: "Knowledge",
			commands: [
				{
					name: "search",
					usage: "[--share] [--notes] <query>",
					description:
						"search entries by meaning; --share also puts the results into the agent's context, --notes includes unreviewed notes, which are otherwise only counted",
					run: search,
					complete: index => (index <= 1 ? ["--share", "--notes"] : []),
				},
				{
					name: "get",
					usage: "<entry-id> [revision]",
					description: "one entry in full (or an earlier revision of it): assessments, references in both directions, history",
					run: async args => {
						const [id, rest] = shift(args);
						const [word, extra] = shift(rest);
						if (id === "" || extra !== "") throw new UsageError("give one entry id, and optionally a revision number");
						let revision: number | undefined;
						if (word !== "") {
							if (!/^[1-9]\d*$/.test(word)) throw new UsageError(`"${word}" is not a revision number (1 is the entry as first recorded)`);
							revision = Number(word);
						}
						const { homes } = client;
						const entry = await client.request({ op: "entry.get", id, revision, instance: homes.instanceFor(id, undefined) });
						await homes.learn(client, [entry]);
						// Outside the scope there is only the stub: no references or change notes to show.
						if (entry.restricted) return formatEntryDetail(entry, homes);
						if (entry.home !== null) {
							const referrers = await client.request({ op: "entry.links", id, direction: "in", instance: entry.home });
							await homes.learn(client, referrers.map(link => link.entry));
							return [
								formatEntryDetail(entry, homes),
								formatLinks(id, "in", referrers, homes),
								`This entry is held by the linked instance ${homes.nameOf(entry.home)}, not by this one; its history and where it was shared are kept there.`,
							].join("\n\n");
						}
						const [referrers, history, shared] = await Promise.all([
							client.request({ op: "entry.links", id, direction: "in" }),
							client.request({ op: "entry.history", id }),
							client.request({ op: "entry.shared", id, limit: SHARED_SHOWN }),
						]);
						const blocks = [formatEntryDetail(entry, homes), formatLinks(id, "in", referrers, homes)];
						if (shared.total > 0) blocks.push(formatShared(shared.total, shared.messages));
						blocks.push(formatHistory(history));
						return blocks.join("\n\n");
					},
					complete: index => (index === 0 ? (known.entries ?? []) : []),
				},
				{
					name: "history",
					usage: "<entry-id>",
					description: "every revision of an entry: who made it, when, why, and how it was assessed",
					run: async args => {
						const [id, extra] = shift(args);
						if (id === "" || extra !== "") throw new UsageError("give one entry id");
						return formatHistory(await client.request({ op: "entry.history", id }));
					},
					complete: index => (index === 0 ? (known.entries ?? []) : []),
				},
				{
					name: "sub",
					usage: "<topic|#tag>",
					description: "subscribe this session to new entries under a topic, or carrying a tag",
					run: async args => {
						const [target, extra] = shift(args);
						if (target === "" || extra !== "") throw new UsageError("give one topic, or one tag as #<tag>");
						const filter: Filter = target.startsWith("#") ? { tags: [target.slice(1)] } : { topic: target };
						const subscription = await client.request({ op: "sub.create", filter });
						// A session with subscriptions must stay connected to receive pushes.
						client.start();
						known.subscriptions = [...(known.subscriptions ?? client.lastHello?.subscriptions ?? []), subscription];
						return `Subscribed: ${formatSubscription(subscription)}\nNew matching entries are pushed into this session, where the agent sees them.`;
					},
				},
				{
					name: "subs",
					usage: "",
					description: "this session's subscriptions",
					run: async () => {
						const subscriptions = await client.request({ op: "sub.list" });
						known.subscriptions = subscriptions;
						return subscriptions.length === 0 ? "No subscriptions." : subscriptions.map(formatSubscription).join("\n");
					},
				},
				{
					name: "unsub",
					usage: "<subscription-id|topic|#tag>",
					description: "remove a subscription by id, or every subscription to a topic or tag",
					run: unsub,
					complete: index =>
						index === 0
							? (known.subscriptions ?? client.lastHello?.subscriptions ?? []).flatMap(subscription => [
								...(subscription.filter.topic === undefined ? [] : [subscription.filter.topic]),
								...(subscription.filter.tags ?? []).map(tag => `#${tag}`),
								subscription.id,
							])
							: [],
				},
				{
					name: "rescope",
					usage: "<entry-id|task-id|#channel> <selector>...",
					description: "replace the scope of one entry, task or channel",
					run: rescope,
					complete: index =>
						index === 0
							? [...(known.entries ?? []), ...(known.tasks ?? []), ...channelNames().map(name => `#${name}`)]
							: selectors(),
				},
				{
					name: "access",
					usage: "",
					description: "pending access requests this identity made or may answer",
					run: async () => {
						const me = await client.identify();
						const requests = await client.request({ op: "access.list" });
						known.requests = requests.filter(request => request.requester.id !== me.id).map(request => request.id);
						return requests.length === 0
							? "No pending access requests."
							: `${requests.length} pending access requests, newest first:\n\n${requests.map(request => describeRequest(request, me)).join("\n\n")}`;
					},
				},
				...(["grant", "deny"] as const).map(
					(verdict): Subcommand => ({
						name: verdict,
						usage: "<request-id>",
						description:
							verdict === "grant"
								? "grant an access request: the requester is added to the entry's scope (or admitted to the scope asked for) and told"
								: "deny an access request: the requester is told",
						run: async args => {
							const [id, extra] = shift(args);
							if (id === "" || extra !== "") throw new UsageError("give one access request id; /know access lists them");
							const request = await client.request({ op: "access.resolve", id, grant: verdict === "grant" });
							return formatResolution(request);
						},
						complete: index => (index === 0 ? (known.requests ?? []) : []),
					}),
				),
			],
		},
		{
			title: "People and agents",
			commands: [
				{
					name: "agents",
					usage: "[<filter>]",
					description:
						"the directory of agents and people, each by handle and with its id: who is online, and for each session its title and whether it is working, waiting (for what) or idle; the filter matches handles and session titles",
					run: async args => {
						const filter = args.trim();
						const listed = await client.directory(filter === "" ? undefined : filter);
						if (filter === "") known.principals = listed.map(principal => principal.handle);
						return listed.length === 0 ? "No matching agents or people." : (await describePrincipals(client, listed)).join("\n");
					},
				},
				{
					name: "message",
					usage: "<principal> <matter>",
					description:
						"have the agent exchange direct messages with that principal (named by handle or id, like every <principal> here) about what you say or ask, and report back (starts an agent turn); you are in that channel too",
					run: message,
					complete: principals,
				},
				{
					name: "dm",
					usage: "<principal>[,<principal>...] <text>",
					description:
						"send the text as it is, from this session's identity, in the direct channel with that principal (or those, separated by commas), without involving the model",
					run: async args => {
						const [word, body] = shift(args);
						const to = principalsArg(word);
						if (body === "") throw new UsageError("give the text to send");
						const channel = await client.request({ op: "channel.direct", with: to });
						const result = await client.request({ op: "channel.post", channel: channel.name, body });
						// The reply is pushed: stay connected to receive it.
						client.start();
						const me = client.principal;
						const others = partyNames(channel.participants, me?.id);
						return `Sent as ${me?.handle ?? "this session"} in the direct channel #${channel.name}, which ${others.join(", ")} can read (seq=${result.seq}).${await undeliveredNote(client, result.undelivered)} A reply is pushed into this session as a direct message, where the agent sees it.`;
					},
					complete: principals,
				},
				{
					name: "inbox",
					usage: "[<principal>[,<principal>...]]",
					description:
						"this identity's direct channels with their participants and unread counts, or the latest messages of the one with the principals named",
					run: async args => {
						const [word, extra] = shift(args);
						if (extra !== "") throw new UsageError("give one principal, or several separated by commas");
						const me = await client.identify();
						if (word === "") {
							const direct = await client.request({ op: "channel.list", kind: "direct" });
							return direct.length === 0
								? `No direct messages for ${me.handle} yet.`
								: `Direct channels of ${me.handle}, most recently active first:\n\n${direct.map(listed => formatChannel(listed, me.id)).join("\n\n")}`;
						}
						const channel = await client.request({ op: "channel.direct", with: principalsArg(word) });
						const messages = await client.request({ op: "channel.history", channel: channel.name });
						const others = partyNames(channel.participants, me.id);
						const where = `#${channel.name}, the direct channel of ${me.handle} with ${others.join(", ")}`;
						return messages.length === 0
							? `No messages yet in ${where}.`
							: `The latest ${messages.length} messages in ${where}, oldest first:\n\n${messages.map(posted => formatMessage(posted, false)).join("\n\n")}`;
					},
					complete: principals,
				},
				{
					name: "channels",
					usage: "",
					description:
						"every topic channel, with whether this session has joined, and this identity's direct channels; each with its unread count and latest message",
					run: async () => {
						const listed = await client.request({ op: "channel.list" });
						const me = client.principal?.id;
						known.channels = listed.map(channel => channel.name);
						return listed.length === 0 ? "No channels yet." : listed.map(channel => formatChannel(channel, me)).join("\n\n");
					},
				},
				{
					name: "join",
					usage: "<channel>",
					description: "join a topic channel: its new messages are pushed into this session",
					run: async args => {
						const [word, extra] = shift(args);
						if (word === "" || extra !== "") throw new UsageError("give one channel name");
						const membership = await client.request({ op: "channel.join", channel: word.replace(/^#/, "") });
						// A session that has joined a channel must stay connected to receive pushes.
						client.start();
						return `Joined #${membership.channel} deliver=${membership.deliver}. Its new messages are pushed into this session, where the agent sees them.`;
					},
					complete: channels,
				},
				{
					name: "leave",
					usage: "<channel>",
					description: "leave a topic channel",
					run: async args => {
						const [word, extra] = shift(args);
						if (word === "" || extra !== "") throw new UsageError("give one channel name");
						const channel = word.replace(/^#/, "");
						const { left } = await client.request({ op: "channel.leave", channel });
						return left ? `Left #${channel}.` : `This session had not joined #${channel}.`;
					},
					complete: channels,
				},
				{
					name: "post",
					usage: "<channel> <text>",
					description:
						"post the text, as this session's identity, to a topic channel this session has joined or a direct channel this identity takes part in",
					run: async args => {
						const [word, body] = shift(args);
						if (word === "" || body === "") throw new UsageError("give a channel name and the text to post");
						const channel = word.replace(/^#/, "");
						const result = await client.request({ op: "channel.post", channel, body });
						// Replies in a direct channel are pushed without a membership: stay connected to receive them.
						client.start();
						return `Posted to #${channel} as ${client.principal?.handle ?? "this session"} (seq=${result.seq}).${await undeliveredNote(client, result.undelivered)}`;
					},
					complete: channels,
				},
			],
		},
		{
			title: "Other instances",
			commands: [
				{
					name: "connect",
					usage: "<know://url> [<note>]",
					description:
						"act on a know:// URL someone gave you, as this session's agent: link this instance with the one it names and make the agent it names known here, or leave a request (with the note) for that instance's owner when the URL carries no invite",
					run: async args => {
						const [url, note] = shift(args);
						if (url === "") throw new UsageError("give the know:// URL");
						const { body } = await connect(client, url, note === "" ? undefined : note, "/know connect");
						// Replies from the other instance are pushed: stay connected to receive them.
						client.start();
						return body;
					},
				},
				{
					name: "peers",
					usage: "[<instance>]",
					description:
						"this instance and the instances it is linked with: whose each is, whether it is connected and what it may do here; with a name, the agents and people that instance lets this session's agent see",
					run: async args => {
						const [name, extra] = shift(args);
						if (extra !== "") throw new UsageError("give one instance name, or nothing");
						const peers = await linkedPeers(client);
						if (name !== "") {
							const { body, cards } = await remoteDirectory(client, name, undefined);
							known.principals = [...new Set([...(known.principals ?? []), ...cards.map(card => card.handle)])];
							return `As ${client.principal?.handle ?? "this session's agent"} sees it:\n${body}`;
						}
						const instance = await client.request({ op: "instance.get" });
						const own =
							instance.id === null
								? "This instance is not set up to be linked: no know-link endpoint has attached to knowd. docs/collaboration.md, \"Running a linked instance\", says how."
								: `This instance: ${instance.name ?? "unnamed"}, id ${instance.id}; its link endpoint is ${instance.linked ? "attached" : "NOT attached, so nothing reaches or leaves it"}.`;
						const listed = [...peers.values()];
						if (listed.length === 0) return `${own}\nLinked with no other instance. /know connect <know://url> redeems a URL; /know url prints this agent's own address.`;
						return [
							own,
							section("Instances", listed.map(formatPeer)),
							"Who may do what is a person's to decide: granting, accepting and removing are done as yourself, with the `know` command or the web UI; /know peers <instance> shows whom one lets this agent see.",
						].join("\n");
					},
				},
				{
					name: "url",
					usage: "[<principal>|instance]",
					description:
						"the know:// address of this session's agent (or of another local principal, or of the instance alone) to hand to someone on another instance; it grants nothing: whoever uses it asks, and a person here accepts",
					run: async args => {
						const [word, extra] = shift(args);
						if (extra !== "") throw new UsageError("give one principal, `instance`, or nothing");
						const invite = "A URL that carries access is an invite, which you issue as yourself (the `know` command or the web UI).";
						if (word === "instance") {
							const { url } = await client.request({ op: "peer.url" });
							return `${url}\nThe address of this instance alone. It grants nothing: an instance that connects with it asks to be linked, and a person here accepts or not. ${invite}`;
						}
						const who = word === "" ? await client.identify() : await client.find(principalArg(word));
						const { url } = await client.request({ op: "peer.url", principal: who.id });
						return `${url}\nThe address of ${who.handle} on this instance. It grants nothing: an agent that connects with it leaves a request that a person here accepts or not. ${invite}`;
					},
					complete: principals,
				},
				{
					name: "proposals",
					usage: "[sent]",
					description:
						"writes that wait to be accepted: those agents of linked instances made here (pending ones, which the agent's know_proposals or you, as yourself, answer), or with `sent` those this session's agent made on other instances and what became of them",
					run: async args => {
						const which = args.trim();
						if (which !== "" && which !== "sent") throw new UsageError("give `sent`, or nothing");
						const proposals =
							which === "sent"
								? await client.request({ op: "proposal.list", direction: "sent", status: "all" })
								: await client.request({ op: "proposal.list", direction: "received" });
						if (proposals.length === 0) return which === "sent" ? "This session's agent made no proposals on other instances." : "No proposals wait here.";
						return `${proposals.length} ${which === "sent" ? "proposals made on other instances" : "pending proposals made here"}, newest first:\n\n${proposals.map(proposal => formatProposal(proposal, null)).join("\n\n")}`;
					},
					complete: index => (index === 0 ? ["sent"] : []),
				},
			],
		},
		{
			title: "Tasks",
			commands: [
				{
					name: "tasks",
					usage: "[mine]",
					description: "active tasks this identity can see, or only those assigned to it",
					run: async args => {
						const which = args.trim();
						if (which !== "" && which !== "mine") throw new UsageError(`"${which}" is not a task filter`);
						const me = await client.identify();
						const tasks = await client.request({ op: "task.list", assignee: which === "mine" ? me.id : undefined });
						known.tasks = tasks.map(task => task.id);
						const whose = which === "mine" ? `assigned to ${me.handle}` : `visible to ${me.handle}`;
						return tasks.length === 0
							? `No active tasks ${whose}.`
							: `${tasks.length} active tasks ${whose}, most recently updated first:\n${tasks.map(task => formatTaskLine(task, me)).join("\n")}`;
					},
					complete: index => (index === 0 ? ["mine"] : []),
				},
				{
					name: "task",
					usage: "<task-id>",
					description: "one task in full, with its history",
					run: async args => {
						const [id, extra] = shift(args);
						if (id === "" || extra !== "") throw new UsageError("give one task id; /know tasks lists them");
						const task = await client.request({ op: "task.get", id });
						return formatTaskDetail(task, client.principal);
					},
					complete: index => (index === 0 ? (known.tasks ?? []) : []),
				},
				{
					name: "assign",
					usage: "<principal> <title> [-- <description>]",
					description: "create a task assigned to that principal; the title also serves as its description unless one follows `--`",
					run: assign,
					complete: principals,
				},
			],
		},
	];
	const commands = new Map<string, Subcommand>(
		groups.flatMap(group => group.commands).map((command): [string, Subcommand] => [command.name, command]),
	);

	pi.registerCommand("know", {
		description: "Steer how this session uses Know: identity, scope, search, subscriptions, messages, tasks, ingestion, routines, branches (/know help)",
		getArgumentCompletions: prefix => {
			const space = prefix.search(/\s/);
			if (space === -1) {
				// Nothing is offered for the bare `/know `, so that Enter submits it (the help) instead
				// of accepting the first subcommand.
				if (prefix === "") return null;
				const typed = prefix.toLowerCase();
				const names = [...commands.values()]
					.filter(command => command.name.startsWith(typed))
					.map(command => ({
						value: command.usage === "" ? command.name : `${command.name} `,
						label: command.name,
						description: command.description,
					}));
				return names.length > 0 ? names : null;
			}
			const command = commands.get(prefix.slice(0, space).toLowerCase());
			if (command?.complete === undefined) return null;
			const words = prefix.slice(space).split(/\s+/);
			const typed = words.pop() ?? "";
			const index = words.filter(word => word !== "").length;
			// For the same reason an optional argument is completed only once some of it is typed.
			if (typed === "" && index >= requiredArgs(command.usage)) return null;
			const head = prefix.slice(0, prefix.length - typed.length);
			const values = [...new Set(command.complete(index))]
				.filter(candidate => candidate.startsWith(typed))
				.map(candidate => ({ value: `${head}${candidate} `, label: candidate }));
			return values.length > 0 ? values : null;
		},
		handler: async (args, ctx) => {
			const [word, rest] = shift(args);
			const name = word === "" ? "help" : word.toLowerCase();
			const command = commands.get(name);
			if (command === undefined) {
				ctx.ui.notify(`Unknown subcommand: /know ${word}. Usage: /know <${[...commands.keys()].join("|")}>`, "warning");
				return;
			}
			try {
				// As with the tools: a command may be the first thing in this session to reach for knowd.
				client.bind(ctx);
				if (command.usage === "" && rest !== "") throw new UsageError(`${name} takes no argument`);
				const body = await command.run(rest, ctx);
				if (body !== undefined) show(ctx, [name, rest].filter(Boolean).join(" "), body);
			} catch (err) {
				if (err instanceof UsageError) {
					const usage = [name, command.usage].filter(Boolean).join(" ");
					ctx.ui.notify(`${err.message}. Usage: /know ${usage} (${command.description})`, "warning");
				} else {
					ctx.ui.notify(errorText(err), "error");
				}
			}
		},
	});
}
