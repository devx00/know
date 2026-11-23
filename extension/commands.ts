/**
 * `/know`: commands for the person driving the session, to steer how it uses Know without asking
 * the agent to do it. What a command shows is drawn in the transcript and saved with the session
 * but never sent to the model; only `search --share` and `message` reach the agent, because that
 * is their purpose.
 *
 * The identity and default scope a session is given, here or by knowd, are recorded as session entries
 * and re-applied whenever the session or its branch changes, as `toolsets.ts` does for loaded toolsets.
 */
import type { AccessRequest, EntryResult, Filter, Principal, Subscription } from "@know/protocol";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { formatChannel, formatDm, formatPrincipal, formatThread, indent } from "./channels.ts";
import { type AgentIdentity, type Assignment, type Client, type DeclaredIdentity, KNOWD_URL, readers } from "./client.ts";
import { formatEntry, formatEntryDetail, formatHistory, formatLinks, formatRequestAsk, formatSubscription } from "./knowledge.ts";
import { formatTaskDetail, formatTaskLine } from "./tasks.ts";
import type { Toolset, Toolsets } from "./toolsets.ts";

/** `customType` of the transcript rows that show a command's output to the user only. */
const OUTPUT_TYPE = "know.command";
/** `customType` of search results the user shared with the agent. */
const SHARED_TYPE = "know.search";
/** `customType` of the session entry that records the identity and default scope chosen for a session. */
const STATE_ENTRY = "know.session";
const OPEN_TIMEOUT_MS = 10_000;

// @know/protocol is imported for types only (omp loads these files with no dependencies), so the
// rules checked before a command changes session state or instructs the agent are restated from it.
/** `Slug`: one segment of a principal id. */
const SLUG = /^[a-z0-9][a-z0-9._-]*$/;
const SLUG_MAX = 80;
/** `PrincipalId`. */
const PRINCIPAL_ID = /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/;
const PRINCIPAL_ID_MAX = 170;
/** `ScopeSelector`; a `Scope` holds 1 to `SCOPE_MAX` of them. */
const SCOPE_SELECTOR = /^(\*|@[a-z0-9][a-z0-9._-]*|[a-z0-9][a-z0-9._-]*\/(\*|[a-z0-9][a-z0-9._-]*))$/;
const SELECTOR_MAX = 170;
const SCOPE_MAX = 20;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** `customType` of the context-only notes that tell the agent who it acts as. */
const IDENTITY_TYPE = "know.identity";

/** How a session came by its identity, completing "it acts as <id>, ...". */
function describeOrigin({ origin, wanted }: DeclaredIdentity): string {
	switch (origin) {
		case "derived":
			return "derived from the repository name and the agent's role";
		case "assigned":
			return `assigned by knowd because ${wanted === null ? "its derived identity" : idOf(wanted)}, derived from the repository name and the agent's role, was held by another connected session`;
		case "environment":
			return "named by KNOW_PROJECT or KNOW_AGENT in the environment, and shared with any other session that names it";
		case "chosen":
			return "chosen for this session with /know identity, and shared with any other session that names it";
	}
}

const IDENTITY_EFFECT =
	"What follows the identity: authorship of what this session records, its upvotes and assessments, the direct messages it sends and receives, and the tasks assigned to it. What stays with the session: its subscriptions and channel memberships.";

/** Payload of a {@link STATE_ENTRY} session entry: the whole state, so the newest one on a branch is that branch's. */
interface SessionState {
	/** Chosen with `/know identity`. */
	identity: AgentIdentity | null;
	/** Given by knowd in place of the derived identity; asked for again so that the session keeps it. */
	assigned: Assignment | null;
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
export class UsageError extends Error {}

/**
 * Draws a command's output in the transcript and saves it with the session, without ever sending
 * it to the model. `command` is the invocation as typed, shown above `body`.
 */
export function showOutput(pi: ExtensionAPI, ctx: ExtensionCommandContext, command: string, body: string): void {
	pi.sendMessage({ customType: OUTPUT_TYPE, content: `${command}\n\n${body}`, display: true, excludeFromContext: true });
	// omp holds such a row back while the agent is running; without this the command would seem to do nothing.
	if (!ctx.isIdle()) ctx.ui.notify("know: the output appears in the transcript when the current run ends", "info");
}

export function errorText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function idOf(identity: AgentIdentity): string {
	return `${identity.project}/${identity.name}`;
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
			`"${value}" is not an identity: expected <name> or <project>/<name>, each part lowercase letters, digits, \`.\`, \`_\` or \`-\`, starting with a letter or digit, at most ${SLUG_MAX} characters`,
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
			`not a scope selector: ${bad.join(", ")}; expected \`*\`, \`<project>/*\`, \`<project>/<name>\` or \`@<group>\``,
		);
	}
	return selectors;
}

/** `value` as a principal id, or a usage error saying what one looks like. */
export function principalArg(value: string): string {
	if (value === "") throw new UsageError("name a principal as <project>/<name>");
	if (value.length > PRINCIPAL_ID_MAX || !PRINCIPAL_ID.test(value)) {
		throw new UsageError(`"${value}" is not a principal id; expected <project>/<name>, e.g. billing/main (/know agents lists them)`);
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

/** The web UI knowd serves from the origin of its WebSocket endpoint. */
function webUrl(): string {
	const url = new URL(KNOWD_URL);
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
	let state: SessionState = { identity: null, assigned: null, scope: null };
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
		scope: z.array(z.string().max(SELECTOR_MAX).regex(SCOPE_SELECTOR)).min(1).max(SCOPE_MAX).nullable(),
	});

	const restore = (_event: unknown, ctx: ExtensionContext): void => {
		let restored: SessionState = { identity: null, assigned: null, scope: null };
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type !== "custom" || entry.customType !== STATE_ENTRY) continue;
			const stored = storedState.safeParse(entry.data);
			if (!stored.success) continue;
			const { identity, assigned, scope } = stored.data;
			restored = { identity, assigned: assigned ?? null, scope };
		}
		state = restored;
		known = {};
		// `setIdentity` reconnects a session that stays connected: bound first, that is this session
		// and not the one the client served before.
		client.bind(ctx);
		client.setIdentity(restored.identity, restored.assigned);
		client.defaultScope = restored.scope;
	};
	pi.on("session_start", restore);
	pi.on("session_switch", restore);
	pi.on("session_branch", restore);
	pi.on("session_tree", restore);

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

	const save = (next: SessionState): void => {
		state = next;
		pi.appendEntry<SessionState>(STATE_ENTRY, next);
	};

	const show = (ctx: ExtensionCommandContext, invocation: string, body: string): void =>
		showOutput(pi, ctx, `/know ${invocation}`, body);

	/** A pending access request, with what the user can do about it. */
	const describeRequest = (request: AccessRequest, me: string): string => {
		const next =
			request.requester.id === me
				? `asked by ${me}: waiting for ${request.entry.created_by.id} or a person`
				: `to answer: /know grant ${request.id} or /know deny ${request.id} (/know get ${request.entry.id} shows the entry)`;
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

	const status = async (): Promise<string> => {
		const wasConnected = client.connected;
		const scope = client.defaultScope;
		const toolsetState = toolsets.state();
		const loaded = toolsetState.filter(toolset => toolset.loaded).map(toolset => toolset.id);
		const unloaded = toolsetState.filter(toolset => !toolset.loaded).map(toolset => toolset.id);
		const local = [
			scope === null
				? "Default scope: not set; what this session creates without a scope gets the daemon's default"
				: `Default scope: ${scope.join(", ")}; what this session creates without a scope is readable by ${readers(scope)}`,
			`Toolsets loaded: ${loaded.length > 0 ? loaded.join(", ") : "none"}${unloaded.length > 0 ? ` (not loaded: ${unloaded.join(", ")})` : ""}`,
			...deps.work.describe(),
		];
		let me: Principal;
		try {
			me = await client.identify();
		} catch (err) {
			const last = client.lastHello;
			const declared = await client.declared();
			return [
				`Identity: ${idOf(declared.identity)}, ${describeOrigin(declared)}`,
				`Connection: not connected to ${KNOWD_URL}: ${errorText(err)}`,
				...(last === null
					? []
					: [
							`  last connected as ${last.principal.id}, with ${last.subscriptions.length} subscriptions and ${last.channels.length} joined channels`,
						]),
				...local,
			].join("\n");
		}
		const [subscriptions, channelList, threads, requests, tasks] = await Promise.all([
			client.request({ op: "sub.list" }),
			client.request({ op: "channel.list" }),
			client.request({ op: "dm.threads" }),
			client.request({ op: "access.list" }),
			client.request({ op: "task.list", assignee: me.id }),
		]);
		const joined = channelList.filter(channel => channel.joined).map(channel => `#${channel.name}`);
		const answerable = requests.filter(request => request.requester.id !== me.id);
		const unread = threads.flatMap(thread => {
			if (thread.unread === 0) return [];
			const other = thread.participants.find(participant => participant.id !== me.id) ?? thread.participants[0];
			return [`${thread.unread} from ${other.id}`];
		});
		known.subscriptions = subscriptions;
		known.channels = channelList.map(channel => channel.name);
		known.requests = answerable.map(request => request.id);
		known.tasks = tasks.map(task => task.id);
		// Read once connected: only knowd's answer says whether the derived identity was free.
		const declared = await client.declared();
		return [
			`Identity: ${me.id}, ${describeOrigin(declared)}`,
			wasConnected
				? `Connection: connected to ${KNOWD_URL}`
				: `Connection: was not connected; connected to ${KNOWD_URL} for this command`,
			...local,
			section("Subscriptions", subscriptions.map(formatSubscription)),
			`Joined channels: ${joined.length > 0 ? joined.join(", ") : "none"}`,
			`Unread direct messages: ${unread.length > 0 ? unread.join(", ") : "none"}`,
			section(
				"Access requests to answer",
				answerable.map(request => describeRequest(request, me.id)),
			),
			section(
				`Active tasks assigned to ${me.id}`,
				tasks.map(task => formatTaskLine(task, me)),
			),
		].join("\n");
	};

	const switchIdentity = async (args: string): Promise<string> => {
		const [value, extra] = shift(args);
		if (extra !== "") throw new UsageError("give one identity");
		// Connected first where possible: only knowd's answer says whether the derived identity was free.
		await client.identify().catch(() => {});
		const before = await client.declared();
		const was = idOf(before.identity);
		if (value === "") return `This session acts as ${was}, ${describeOrigin(before)}.\n${IDENTITY_EFFECT}`;
		if (value === "reset" && before.origin !== "chosen" && before.origin !== "assigned") {
			return `Nothing to reset: this session acts as ${was}, ${describeOrigin(before)}.`;
		}
		const next = value === "reset" ? null : parseIdentity(value, before.identity.project);
		// Naming the identity a session already has by derivation or assignment still changes
		// something: it becomes an explicit choice, which other sessions may share.
		if (next !== null && before.origin === "chosen" && idOf(next) === was) {
			return `This session already acts as ${was}, ${describeOrigin(before)}.`;
		}
		// A reset also drops what knowd assigned: the derived identity is asked for afresh.
		client.setIdentity(next);
		save({ ...state, identity: next, assigned: null });
		let connection: string;
		try {
			const me = await client.identify();
			connection = `Reconnected to knowd as ${me.id}.`;
		} catch (err) {
			connection = `knowd could not be reached (${errorText(err)}); this session identifies itself when it next connects.`;
		}
		const after = await client.declared();
		const now = idOf(after.identity);
		if (now === was) return `This session still acts as ${was}, now ${describeOrigin(after)}.\n${connection}`;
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
			`From here on, as ${now}: what this session records, its upvotes and assessments, the direct messages it sends and receives, and the tasks assigned to it. What it did as ${was} stays with ${was}, whose inbox and tasks this session no longer sees.`,
			"Unchanged, because they belong to the session: its subscriptions and channel memberships.",
		].join("\n");
	};

	const setScope = async (args: string): Promise<string> => {
		const value = args.trim();
		const current = client.defaultScope;
		if (value === "") {
			return current === null
				? "No session default scope: what this session creates without a scope gets the daemon's default (entries and channels: everyone; tasks: this identity's project)."
				: `Session default scope: ${current.join(", ")}. Entries, channels and tasks this session creates without a scope of their own are readable by ${readers(current)}.`;
		}
		if (value === "reset") {
			if (current === null) return "No session default scope is set.";
			client.defaultScope = null;
			save({ ...state, scope: null });
			return `Cleared the session default scope (was ${current.join(", ")}). What this session creates without a scope gets the daemon's default again; what it already created keeps its scope.`;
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
		return `Session default scope: ${next.join(", ")}. From here on, entries, channels and tasks this session creates without a scope of their own, from the agent's tools or from /know, are readable by ${readers(next)}. A resume of this session keeps it; what already exists keeps its scope (/know rescope changes one item).`;
	};

	const open = async (_args: string, ctx: ExtensionCommandContext): Promise<undefined> => {
		const url = webUrl();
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

	const search = async (args: string, ctx: ExtensionCommandContext): Promise<string | undefined> => {
		const [first, rest] = shift(args);
		const share = first === "--share";
		const query = share ? rest : args.trim();
		if (query === "") throw new UsageError("give the text to search for");
		let entries: EntryResult[];
		let how = "closest in meaning first";
		let fallback = "";
		try {
			entries = await client.request({ op: "entry.query", semantic: query });
		} catch (err) {
			if (!/semantic search is unavailable/i.test(errorText(err))) throw err;
			entries = await client.request({ op: "entry.query", text: query });
			how = "best text match first";
			fallback = `Searched by text instead of by meaning, because knowd answered: ${errorText(err)}\n\n`;
		}
		known.entries = entries.map(entry => entry.id);
		const results =
			entries.length === 0
				? `No entries match "${query}".`
				: `${entries.length} entries for "${query}", ${how}:\n\n${entries.map(formatEntry).join("\n\n")}`;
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
		const to = principalArg(word);
		if (matter === "") throw new UsageError(`say what to tell or ask ${to}`);
		const me = await client.identify();
		if (to === me.id) throw new UsageError(`${to} is this session's own identity`);
		const matches = await client.request({ op: "principal.list", text: to });
		const recipient = matches.find(principal => principal.id === to);
		// Checked here rather than left to the agent's first know_dm: a turn spent on a mistyped id is wasted.
		if (recipient === undefined) {
			throw new Error(`unknown principal ${to}: nobody has connected under that id yet; /know agents lists who exists`);
		}
		await toolsets.load(deps.messaging);
		// The replies are pushed: stay connected to receive them.
		client.start();
		const presence = recipient.online
			? "online now"
			: `offline, last seen ${recipient.last_seen}; a message wakes its next session`;
		const prompt = [
			`Exchange direct messages through Know with ${to} (${presence}) about this. You act as ${me.id} there; that is who ${to} sees the messages come from.`,
			"",
			matter,
			"",
			`The messaging tools are loaded. Send with know_dm (to "${to}"): ${to} has none of this conversation's context, so give it the files, ids and facts it needs. Its replies are pushed into this session as direct messages and wake you, so do not poll; know_dms with op "history" and with "${to}" shows the thread so far. Keep the exchange going until the matter is settled or ${to} stops answering, then report back to me: what was said, and what was agreed or learned.`,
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
		return `Created task ${task.id} ("${task.title}"), visible to ${readers(task.scope)}. It is assigned to ${task.assignee?.id ?? assignee}, who was told by direct message.`;
	};

	const groups: { title: string; commands: Subcommand[] }[] = [
		{
			title: "Session",
			commands: [
				{
					name: "status",
					usage: "",
					description:
						"who this session is and how it came by that identity, its connection, subscriptions, channels, unread direct messages, access requests to answer, assigned tasks, loaded toolsets and default scope",
					run: status,
				},
				{
					name: "identity",
					usage: "[<name>|<project>/<name>|reset]",
					description:
						"show who this session acts as and why (derived, assigned by knowd, named by the environment, or chosen), switch it to an identity of your choosing (a bare name stays in the current project; other sessions may share it), or return to the derived one",
					run: switchIdentity,
					complete: index => (index === 0 ? ["reset"] : []),
				},
				{
					name: "scope",
					usage: "[<selector>...|reset]",
					description:
						"show, set or clear the scope given to what this session creates without one; selectors are `*`, `<project>/*`, `<project>/<name>`, `@<group>`",
					run: setScope,
					complete: index => (index === 0 ? ["reset", ...selectors()] : selectors()),
				},
				{ name: "open", usage: "", description: "open the Know web UI in the browser", run: open },
				{
					name: "help",
					usage: "",
					description: "this list",
					run: async () =>
						[
							"/know steers how this session uses Know. What a subcommand shows stays in this transcript and is not sent to the model, except for `search --share` and `message`. Two more commands set up standing work: /workqueue (work on the tasks assigned to this session as they arrive) and /delegate (have the agent hand work to another agent).",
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
			title: "Knowledge",
			commands: [
				{
					name: "search",
					usage: "[--share] <query>",
					description: "search entries by meaning; --share also puts the results into the agent's context",
					run: search,
					complete: index => (index === 0 ? ["--share"] : []),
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
						const entry = await client.request({ op: "entry.get", id, revision });
						// Outside the scope there is only the stub: no references or change notes to show.
						if (entry.restricted) return formatEntryDetail(entry);
						const [referrers, history] = await Promise.all([
							client.request({ op: "entry.links", id, direction: "in" }),
							client.request({ op: "entry.history", id }),
						]);
						return [formatEntryDetail(entry), formatLinks(id, "in", referrers), formatHistory(history)].join("\n\n");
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
						const me = (await client.identify()).id;
						const requests = await client.request({ op: "access.list" });
						known.requests = requests.filter(request => request.requester.id !== me).map(request => request.id);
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
								? "grant an access request: the requester is added to the entry's scope and told"
								: "deny an access request: the requester is told",
						run: async args => {
							const [id, extra] = shift(args);
							if (id === "" || extra !== "") throw new UsageError("give one access request id; /know access lists them");
							const request = await client.request({ op: "access.resolve", id, grant: verdict === "grant" });
							const outcome =
								request.status === "granted"
									? `Granted: ${request.requester.id} can now read entry ${request.entry.id}`
									: `Denied: entry ${request.entry.id} stays outside the scope of ${request.requester.id}`;
							return `${outcome}. ${request.requester.id} was told by direct message.`;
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
						"the directory of agents and people: who is online and what each is working on; the filter matches ids and session titles",
					run: async args => {
						const filter = args.trim();
						const listed = await client.request({ op: "principal.list", text: filter === "" ? undefined : filter });
						const me = client.principal?.id;
						if (filter === "") known.principals = listed.map(principal => principal.id);
						return listed.length === 0
							? "No matching agents or people."
							: listed.map(principal => formatPrincipal(principal, me)).join("\n");
					},
				},
				{
					name: "message",
					usage: "<principal> <matter>",
					description:
						"have the agent exchange direct messages with that principal about what you say or ask, and report back (starts an agent turn)",
					run: message,
					complete: principals,
				},
				{
					name: "dm",
					usage: "<principal> <text>",
					description: "send the text as it is, as a direct message from this session's identity, without involving the model",
					run: async args => {
						const [word, body] = shift(args);
						const to = principalArg(word);
						if (body === "") throw new UsageError("give the text to send");
						const result = await client.request({ op: "dm.send", to, body });
						// The reply is pushed: stay connected to receive it.
						client.start();
						return `Sent to ${to} as ${client.principal?.id ?? "this session"} (seq=${result.seq}). A reply is pushed into this session as a direct message, where the agent sees it.`;
					},
					complete: principals,
				},
				{
					name: "inbox",
					usage: "[<principal>]",
					description: "direct message threads with their unread counts, or the thread with one principal",
					run: async args => {
						const [word, extra] = shift(args);
						if (extra !== "") throw new UsageError("give one principal");
						const me = (await client.identify()).id;
						if (word === "") {
							const threads = await client.request({ op: "dm.threads" });
							return threads.length === 0
								? `No direct messages for ${me} yet.`
								: `Direct message threads of ${me}, most recently active first:\n${threads.map(thread => formatThread(thread, me)).join("\n")}`;
						}
						const other = principalArg(word);
						const messages = await client.request({ op: "dm.history", with: other });
						return messages.length === 0
							? `No direct messages between ${me} and ${other} yet.`
							: `The latest ${messages.length} direct messages between ${me} and ${other}, oldest first:\n\n${messages.map(formatDm).join("\n\n")}`;
					},
					complete: principals,
				},
				{
					name: "channels",
					usage: "",
					description: "every channel, with its activity and whether this session has joined",
					run: async () => {
						const listed = await client.request({ op: "channel.list" });
						known.channels = listed.map(channel => channel.name);
						return listed.length === 0 ? "No channels yet." : listed.map(formatChannel).join("\n\n");
					},
				},
				{
					name: "join",
					usage: "<channel>",
					description: "join a channel: its new messages are pushed into this session",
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
					description: "leave a channel",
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
					description: "post the text to a channel this session has joined, as this session's identity",
					run: async args => {
						const [word, body] = shift(args);
						if (word === "" || body === "") throw new UsageError("give a channel name and the text to post");
						const channel = word.replace(/^#/, "");
						const result = await client.request({ op: "channel.post", channel, body });
						return `Posted to #${channel} as ${client.principal?.id ?? "this session"} (seq=${result.seq}).`;
					},
					complete: channels,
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
						const whose = which === "mine" ? `assigned to ${me.id}` : `visible to ${me.id}`;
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
		description: "Steer how this session uses Know: identity, scope, search, subscriptions, messages, tasks (/know help)",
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
