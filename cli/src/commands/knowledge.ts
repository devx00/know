/** Knowledge: searching, reading, recording and assessing entries, and the types they have. */
import { type ConfigPaths, getValue, isStringList, readLayer, setValue } from "@know/config";
import type { EntryResult, EntryScore, LinkedEntry, SearchStatus } from "@know/protocol";
import { type Command, type FlagDef, type Input, UsageError } from "../args.ts";
import type { Context } from "../context.ts";
import {
	bold,
	confidenceText,
	count,
	dim,
	entryBlock,
	entryDetail,
	hintLines,
	indent,
	listing,
	searchCaveat,
	sharedBlock,
	table,
	topicTree,
	when,
	yaml,
} from "../format.ts";
import { checkout } from "../git.ts";
import { STARTER_TYPES } from "../starter.ts";
import { asObject, choice, given, limitFlag, originHere, ownerFlags, ownerOf, PRINCIPAL_FORMS, project, type RequestOf, SELECTORS, scopeFlag } from "./shared.ts";

const ORDERS = ["newest", "top"] as const;
const VERDICTS = ["verified", "refuted"] as const;
const MODES = ["create", "update"] as const;
const NOTES_MODES = ["exclude", "include", "only"] as const;

const ID = { name: "id", description: "The entry's id." } as const;

function score(result: EntryScore): string {
	return `${confidenceText(result)} · ${count(result.upvotes, "upvote")}`;
}

/** `--confidence` of `put` and `bulk`: refused here so that a slip is named before anything is sent. */
function statedConfidence(input: Input): number | undefined {
	const confidence = input.number("confidence");
	if (confidence !== undefined && !(confidence >= 0 && confidence <= 1)) {
		throw new UsageError(`--confidence is how sure you are that the content is correct, from 0 to 1; got ${confidence}.`);
	}
	return confidence;
}

const STATED_FLAG = {
	name: "confidence",
	kind: "number",
	value: "0..1",
	description:
		"How sure you are that it is correct: what its confidence starts from. 0.9 for an agent and 1 for a person when not given; state less for what is inferred, second-hand or likely to change.",
} as const;

const CONFIDENCE_NOTE =
	"Confidence starts from what the writer states (--confidence) and is only their word, shown as unchecked, until someone else checks the revision with `know assess`.";

/** Unrelated text still scores a little below this with the model knowd uses: without a floor a meaning search returns everything, merely reordered. */
const MIN_SIMILARITY = 0.55;

/** What `search`, `topics` and `tags` all narrow by. */
type EntryFilter = Omit<RequestOf<"entry.topics">, "op" | "text">;

/** The filter the `FILTER_FLAGS` given stand for, and the scopes it makes knowd look in, given the caller's default ones. */
async function narrowing(ctx: Context, input: Input): Promise<{ filter: EntryFilter; searched(defaults: readonly string[]): string[] }> {
	const only = input.texts("scope");
	if (only.length > 0 && input.texts("add-scope").length > 0) {
		throw new UsageError("--scope names the only scopes to search and --add-scope adds to the default ones: give one or the other.");
	}
	const added = [...new Set([...ctx.config.scope.search, ...input.texts("add-scope")])];
	const where = input.json("where");
	// `isolate`: what other unmerged branches wrote describes code this checkout does not have.
	const head = ctx.config.branches.mode === "isolate" ? await checkout(ctx.cwd) : null;
	const filter: EntryFilter = {
		type: input.text("type"),
		topic: input.text("topic"),
		tags: given(input.texts("tag")),
		where: where === undefined ? undefined : asObject(where, "--where"),
		include_retired: input.on("include-retired"),
		min_confidence: input.number("min-confidence"),
		on_branch: head === null || head.branch === null ? undefined : { project: await project(ctx, undefined), name: head.branch },
		by: input.text("by"),
		...ownerOf(input),
		notes: choice(NOTES_MODES, input.text("notes")),
	};
	if (only.length > 0) filter.scopes = only;
	else if (added.length > 0) filter.add_scopes = added;
	return { filter, searched: defaults => (only.length > 0 ? only : [...new Set([...defaults, ...added])]) };
}

async function search(ctx: Context, input: Input): Promise<void> {
	const text = input.optionalArg("text");
	const byMeaning = text !== undefined && !input.on("exact");
	const floor = input.number("min-similarity");
	if (floor !== undefined && !byMeaning) throw new UsageError("--min-similarity applies to a search by meaning: give the text to look for, without --exact.");
	if (floor !== undefined && !(floor >= -1 && floor <= 1)) throw new UsageError(`--min-similarity is a similarity from -1 to 1 (0 for everything); got ${floor}.`);
	const min_similarity = floor ?? MIN_SIMILARITY;
	const { filter, searched } = await narrowing(ctx, input);
	const query: RequestOf<"entry.query"> = { op: "entry.query", ...filter, order: choice(ORDERS, input.text("order")), limit: input.number("limit") };

	const knowd = await ctx.knowd();
	// What knowd was asked in the end: `note.matching` is asked the same.
	let sent = query;
	let how = "newest first";
	let close = false;
	if (text !== undefined && !byMeaning) {
		sent = { ...query, text };
		how = "best match first";
	} else if (text !== undefined) {
		sent = { ...query, semantic: text, min_similarity };
		how = "closest in meaning first";
		close = min_similarity > 0;
	}
	let results: EntryResult[];
	try {
		results = await knowd.request(sent);
	} catch (err) {
		if (!byMeaning || !(err instanceof Error) || !/semantic search is unavailable/i.test(err.message)) throw err;
		sent = { ...query, text };
		results = await knowd.request(sent);
		how = "best match first";
		close = false;
		ctx.note(`know: searched for the exact words instead of by meaning, because knowd answered: ${err.message}`);
	}
	// Notes are left out unless asked for; a search for something says how many it left out.
	const hidden = text !== undefined && (filter.notes ?? "exclude") === "exclude" ? (await knowd.request({ ...sent, op: "note.matching" })).count : 0;
	const unshown =
		hidden === 0
			? null
			: `${count(hidden, "note")} not shown also ${hidden === 1 ? "matches" : "match"}: unreviewed. \`--notes include\` shows them with the entries, \`--notes only\` alone.`;
	if (unshown !== null && ctx.json) ctx.note(`know: ${unshown}`);
	if (query.order !== undefined) how = query.order === "top" ? "highest weight first" : "newest first";
	// Only a search by meaning depends on the index; the others are not held up for it.
	const status: SearchStatus | null = byMeaning ? await knowd.request({ op: "search.status" }) : null;
	ctx.show(results, () => {
		const found = close
			? `${count(results.length, "entry", "entries")} close in meaning (similarity at least ${min_similarity.toFixed(2)}; \`--min-similarity 0\` shows everything)`
			: count(results.length, "entry", "entries");
		const caveat = status === null ? null : searchCaveat(status);
		return [
			listing(results.map(entryBlock), close ? "No entries are close in meaning." : "No entries match."),
			dim(
				[`${found}, ${how}. Searched in: ${searched(knowd.hello.scopes).join(", ")}.`, caveat, unshown]
					.filter(line => line !== null)
					.join("\n"),
			),
		].join("\n\n");
	});
}

async function topics(ctx: Context, input: Input): Promise<void> {
	const { filter, searched } = await narrowing(ctx, input);
	const knowd = await ctx.knowd();
	const counts = await knowd.request({ op: "entry.topics", ...filter, text: input.text("text") });
	ctx.show(counts, () => {
		const entries = counts.reduce((sum, topic) => sum + topic.entries, 0);
		return [
			counts.length === 0 ? "No entries match." : topicTree(counts),
			dim(`${count(entries, "entry", "entries")} in ${count(counts.length, "topic")}. Searched in: ${searched(knowd.hello.scopes).join(", ")}.`),
		].join("\n\n");
	});
}

async function tags(ctx: Context, input: Input): Promise<void> {
	const { filter, searched } = await narrowing(ctx, input);
	const knowd = await ctx.knowd();
	const counts = await knowd.request({ op: "entry.tags", ...filter, text: input.text("text") });
	ctx.show(counts, () =>
		[
			counts.length === 0 ? "No tagged entries match." : table(counts.map(tag => [bold(tag.tag), count(tag.entries, "entry", "entries")])),
			dim(`${count(counts.length, "tag")}, most used first. Searched in: ${searched(knowd.hello.scopes).join(", ")}.`),
		].join("\n\n"),
	);
}

/** The most `entry.shared` returns. */
const SHARED_LIMIT = 200;

async function get(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const entry = await knowd.request({ op: "entry.get", id: input.arg("id"), revision: input.number("revision") });
	if (entry.restricted) {
		ctx.show(entry, () => entryBlock(entry));
		return;
	}
	const shared = await knowd.request({ op: "entry.shared", id: entry.id, limit: SHARED_LIMIT });
	ctx.show({ ...entry, shared }, () => (shared.total === 0 ? entryDetail(entry) : `${entryDetail(entry)}\n\n${sharedBlock(shared, SHARED_LIMIT)}`));
}

async function history(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const revisions = await knowd.request({ op: "entry.history", id: input.arg("id") });
	ctx.show(revisions, () =>
		revisions
			.map(revision => {
				const lines = [
					`${bold(`revision ${revision.revision}`)} · ${when(revision.revised_at)} · by ${revision.revised_by.handle} · ${score(revision)}${revision.retired ? " · RETIRED" : ""}`,
					`  ${revision.title ?? "(restricted: the title is not readable by you)"}`,
				];
				if (revision.change !== null) lines.push(`  change: ${revision.change}`);
				return lines.join("\n");
			})
			.join("\n"),
	);
}

async function links(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const directions: ("out" | "in")[] = input.on("in") === input.on("out") ? ["out", "in"] : input.on("in") ? ["in"] : ["out"];
	const found = await Promise.all(
		directions.map(direction =>
			knowd.request({ op: "entry.links", id: input.arg("id"), direction, via: input.text("via"), limit: input.number("limit") }),
		),
	);
	const byDirection = new Map<"out" | "in", LinkedEntry[]>(directions.map((direction, index) => [direction, found[index] ?? []]));
	ctx.show(directions.length === 1 ? found[0] : Object.fromEntries(byDirection), () =>
		[...byDirection]
			.map(([direction, linked]) => {
				const heading = direction === "out" ? "This entry references:" : "Referenced by:";
				return `${heading}\n${listing(
					linked.map(link => `${dim(`through ${link.via}:`)}\n${entryBlock(link.entry)}`),
					"  nothing",
					"\n",
				)}`;
			})
			.join("\n\n"),
	);
}

/** The topic given, else the project's `topics.root`. */
function topicOf(ctx: Context, input: Input): string {
	const topic = input.text("topic") ?? ctx.config.topics.root;
	if (topic === null) {
		throw new UsageError("--topic is required: where the entry is filed, e.g. know.daemon.schema. (A project can set `topics.root` as the default.)");
	}
	return topic;
}

async function put(ctx: Context, input: Input): Promise<void> {
	const update = input.on("update");
	const scope = given(input.texts("scope"));
	const related = given(input.texts("related-scope"));
	if (update && scope !== undefined) throw new UsageError("--scope applies when an entry is created. Change an existing entry's scope with `know rescope <id> <selector>...`.");
	if (update && related !== undefined) {
		throw new UsageError("--related-scope applies when an entry is created. Change an existing entry's pointers with `know relate <id> <selector>...`.");
	}
	if (!update && (input.text("id") !== undefined || input.text("change") !== undefined)) {
		throw new UsageError("--id and --change belong to --update, which records a new revision of an existing entry.");
	}
	const request: RequestOf<"entry.put"> = {
		op: "entry.put",
		type: input.need("type"),
		version: input.number("version"),
		topic: topicOf(ctx, input),
		tags: input.texts("tag"),
		title: input.need("title"),
		data: asObject(input.json("data"), "--data"),
		summary: input.text("summary"),
		confidence: statedConfidence(input),
		origin: input.on("no-branch") ? undefined : await originHere(ctx),
		update,
		id: input.text("id"),
		change: input.text("change"),
	};
	if (!update) {
		request.scope = scope ?? ctx.config.scope.entries ?? undefined;
		request.related_scopes = related;
	}
	const knowd = await ctx.knowd();
	const result = await knowd.request(request);
	ctx.show(result, () => {
		const branch = request.origin === undefined ? "" : `, marked as written on branch ${request.origin.branch}`;
		const done = `${result.outcome} ${result.id} (revision ${result.revision}${result.outcome === "unchanged" ? "" : branch})`;
		const fix = `know put --update --id ${result.id} --change "<what you corrected>", with the rest of this command and the --topic or --tag you meant`;
		return result.hints.length === 0 ? done : `${done}\n\n${hintLines(result.hints, fix)}`;
	});
}

async function bulk(ctx: Context, input: Input): Promise<void> {
	const items = input.json("items");
	if (!Array.isArray(items)) throw new UsageError('--items must be a JSON array of entries, e.g. \'[{"title": "...", "data": {...}}]\'.');
	const mode = choice(MODES, input.text("mode"));
	if (mode === undefined) throw new UsageError("--mode is required: create or update.");
	const confidence = statedConfidence(input);
	const knowd = await ctx.knowd();
	const result = await knowd.request({
		op: "entry.bulk",
		type: input.need("type"),
		version: input.number("version"),
		mode,
		change: input.text("change"),
		confidence,
		topic: topicOf(ctx, input),
		tags: input.texts("tag"),
		scope: given(input.texts("scope")) ?? ctx.config.scope.entries ?? undefined,
		origin: input.on("no-branch") ? undefined : await originHere(ctx),
		// The daemon checks each item; here it only has to be a list.
		items: items as RequestOf<"entry.bulk">["items"],
	});
	ctx.show(result, () => {
		const done = `${result.created} created, ${result.updated} updated, ${result.unchanged} unchanged`;
		const fix = "`know put --update --id <id> ...` for each entry concerned, or for a keyed type this batch again with `--mode update` and the value you meant";
		return result.hints.length === 0 ? done : `${done}\n\n${hintLines(result.hints, fix)}`;
	});
}

async function upvote(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const result = await knowd.request({ op: "entry.upvote", id: input.arg("id"), retract: input.on("retract") });
	ctx.show(result, () => `${input.on("retract") ? "Upvote retracted" : "Upvoted"}: ${score(result)}`);
}

async function assess(ctx: Context, input: Input): Promise<void> {
	const verdict = choice(VERDICTS, input.text("verdict"));
	const confidence = input.number("confidence");
	if (verdict === undefined || confidence === undefined) throw new UsageError("--verdict and --confidence are required.");
	const knowd = await ctx.knowd();
	const result = await knowd.request({ op: "entry.assess", id: input.arg("id"), verdict, confidence, evidence: input.need("evidence") });
	ctx.show(result, () => `Assessment recorded: ${score(result)}`);
}

async function retire(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const result = await knowd.request({ op: "entry.retire", id: input.arg("id"), reason: input.need("reason") });
	ctx.show(result, () => `Retired ${result.id} (revision ${result.revision}). Its history stays; updating it brings it back.`);
}

async function rescope(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const entry = await knowd.request({ op: "entry.scope", id: input.arg("id"), scope: [...input.rest] });
	ctx.show(entry, () => `Scope of ${entry.id} is now ${entry.scope.join(", ")}`);
}

async function relate(ctx: Context, input: Input): Promise<void> {
	if (input.rest.length === 0 && !input.on("clear")) {
		throw new UsageError("Name the scopes that hold related knowledge, or pass --clear to remove the entry's pointers.");
	}
	if (input.rest.length > 0 && input.on("clear")) throw new UsageError("--clear removes every pointer: give it without selectors.");
	const knowd = await ctx.knowd();
	const entry = await knowd.request({ op: "entry.relate", id: input.arg("id"), scopes: [...input.rest] });
	ctx.show(entry, () =>
		entry.related_scopes.length === 0 ? `${entry.id} points to no other scopes now` : `${entry.id} now points to: ${entry.related_scopes.join(", ")}`,
	);
}

async function typesList(ctx: Context): Promise<void> {
	const knowd = await ctx.knowd();
	const types = await knowd.request({ op: "type.list" });
	ctx.show(types, () =>
		types.length === 0 ? "No types are defined." : table(types.map(type => [bold(type.name), `v${type.version}`, type.description])),
	);
}

async function typesShow(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const type = await knowd.request({ op: "type.get", name: input.arg("name"), version: input.number("version") });
	ctx.show(type, () =>
		[
			`${bold(type.name)} v${type.version} · defined ${when(type.created_at)}`,
			indent(type.description, "  "),
			table([
				["  key", type.key === null ? "none: every entry is separate" : type.key.join(", ")],
				[
					"  references",
					type.refs.length === 0
						? "none"
						: type.refs.map(ref => `${ref.field} -> ${ref.type === "*" ? "any entry" : ref.type}${ref.many ? " (many)" : ""}`).join(", "),
				],
				["  semantic search", type.embed ? "entries are embedded" : "entries are not embedded"],
				["  notifications", type.notify ? "entries are pushed to subscribers" : "entries are not pushed"],
			]),
			`Schema:\n${indent(yaml(type.schema), "  ")}`,
		].join("\n\n"),
	);
}

async function typesDefine(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const result = await knowd.request({
		op: "type.define",
		name: input.need("name"),
		description: input.need("description"),
		schema: asObject(input.json("schema"), "--schema"),
		key: given(input.texts("key")),
		embed: !input.on("no-embed"),
		notify: !input.on("no-notify"),
	});
	ctx.show(result, () => `${result.created ? "Defined" : "Unchanged:"} ${result.name} v${result.version}`);
}

/** What became of the starter types. */
export interface StarterResult {
	/** `exists`: knowd already had a type of that name, which was left as it is. */
	types: { name: string; outcome: "defined" | "exists"; version: number }[];
	/** The project file whose `types.use` lists them now; null outside a project. */
	config: string | null;
	/** The names `types.use` did not have yet. */
	added: string[];
}

/** Defines the starter types knowd lacks, and lists the whole set in `types.use` of the project at `paths`. */
export async function defineStarter(ctx: Context, paths: ConfigPaths): Promise<StarterResult> {
	const knowd = await ctx.knowd();
	const existing = new Map((await knowd.request({ op: "type.list" })).map(type => [type.name, type.version]));
	const types: StarterResult["types"] = [];
	for (const type of STARTER_TYPES) {
		const version = existing.get(type.name);
		// A type of that name is somebody's own design: defining over it would give it a new version with another schema.
		if (version !== undefined) {
			types.push({ name: type.name, outcome: "exists", version });
			continue;
		}
		const defined = await knowd.request({ op: "type.define", ...type });
		types.push({ name: type.name, outcome: "defined", version: defined.version });
	}
	if (paths.root === null) return { types, config: null, added: [] };
	const layer = readLayer(paths, "project");
	const held = getValue(layer.entries, "types.use")?.value;
	const used = isStringList(held) ? held : [];
	const added = STARTER_TYPES.map(type => type.name).filter(name => !used.includes(name));
	if (added.length > 0) setValue(paths, "project", "types.use", [...used, ...added]);
	return { types, config: layer.path, added };
}

export function starterText(result: StarterResult): string {
	const lines = [
		table(
			result.types.map(type => [
				type.outcome,
				`${bold(type.name)} v${type.version}`,
				type.outcome === "defined" ? "" : `already there, left as it is: \`know types show ${type.name}\` shows what it holds`,
			]),
		),
	];
	if (result.config === null) lines.push("No project here, so no `types.use` to list them in.");
	else if (result.added.length === 0) lines.push(`\`types.use\` in ${result.config} lists them already.`);
	else lines.push(`Added to \`types.use\` in ${result.config}: ${result.added.join(", ")}`);
	return lines.join("\n");
}

async function typesStarter(ctx: Context): Promise<void> {
	const result = await defineStarter(ctx, ctx.loaded.paths);
	ctx.show(result, () => starterText(result));
}

const TAG_FLAG = { name: "tag", kind: "string", value: "tag", many: true } as const;
const NO_BRANCH = {
	name: "no-branch",
	kind: "boolean",
	description: "Record it as main-line content even though a feature branch is checked out.",
} as const;

/** What narrows `search` and `topics` alike; `narrowing` reads them. */
const FILTER_FLAGS: readonly FlagDef[] = [
	{ name: "type", kind: "string", value: "name", description: "Only entries of this type." },
	{ name: "topic", kind: "string", value: "topic", description: "Only entries under this topic." },
	{ ...TAG_FLAG, description: "Only entries with this tag." },
	{ name: "where", kind: "json", value: "json", description: "Only entries whose data contains this JSON object." },
	{ name: "by", kind: "string", value: "principal", description: `Only entries first recorded or last revised by this principal: ${PRINCIPAL_FORMS}.` },
	...ownerFlags("entries", "first recorded or last revised by"),
	scopeFlag("Search these scopes instead of the default ones."),
	{ name: "add-scope", kind: "string", value: "selector", many: true, description: "Search this scope in addition to the default ones." },
	{
		name: "min-confidence",
		kind: "number",
		value: "0..1",
		description: "Only entries at least this likely to be correct. An unchecked entry counts with what its writer stated.",
	},
	{ name: "include-retired", kind: "boolean", description: "Retired entries too." },
	{
		name: "notes",
		kind: "string",
		choices: NOTES_MODES,
		description:
			"What to do with notes, which are unreviewed: `exclude` leaves them out (when not given), `include` shows them with the entries, marked, `only` shows nothing else.",
	},
];

const SCOPES_NOTE =
	"It looks only in the scopes it names: by default everyone's (`*`) and those that admit you, plus the project's `scope.search`. An open scope can always be added. A restricted scope that does not admit you is refused: leave it out and run it again; `know access request --scope` asks for it meanwhile.";

export const KNOWLEDGE: readonly Command[] = [
	{
		path: ["search"],
		summary: "Search the knowledge base.",
		details: `By meaning unless --exact, leaving out what is not close to the text (--min-similarity); when knowd cannot search by meaning it searches for the exact words and says so. Entries recorded moments ago are found by meaning only once indexed: the result says when some are waiting. Without text, the filters alone select, newest first.\n\n${SCOPES_NOTE}`,
		args: [{ name: "text", description: "What to look for.", optional: true, text: true }],
		flags: [
			{ name: "exact", kind: "boolean", description: "Search for these words (web-search syntax) instead of by meaning." },
			{
				name: "min-similarity",
				kind: "number",
				value: "n",
				description: `By meaning: leave out entries less similar to the text than this; ${MIN_SIMILARITY} when not given, 0 for everything, merely ordered.`,
			},
			...FILTER_FLAGS,
			{ name: "order", kind: "string", choices: ORDERS, description: "`newest`, or `top` for the most upvoted and trusted first." },
			limitFlag(100, 20),
		],
		run: search,
	},
	{
		path: ["topics"],
		summary: "Show the topic tree: how many entries are filed under each topic.",
		details: `Takes the filters of \`know search\`, so the tree can be of one type, one author, one scope. \`know search --topic <topic>\` lists what is under one of them.\n\n${SCOPES_NOTE}`,
		flags: [{ name: "text", kind: "string", value: "words", description: "Only entries containing these words (web-search syntax)." }, ...FILTER_FLAGS],
		run: topics,
	},
	{
		path: ["tags"],
		summary: "Show the tags in use and how many entries carry each, most used first.",
		details: `Takes the filters of \`know search\`. With \`know topics\`, the vocabulary to reuse when recording.\n\n${SCOPES_NOTE}`,
		flags: [{ name: "text", kind: "string", value: "words", description: "Only entries containing these words (web-search syntax)." }, ...FILTER_FLAGS],
		run: tags,
	},
	{
		path: ["get"],
		summary: "Show one entry: content, assessments, references, pointers to related scopes, branch mark, and where it was shared in channels.",
		details:
			"\"Shared in channels\" lists the messages that share the entry (`know share`), newest first: who, where, when and what they said about it, and how many more are in channels you cannot read. With --json they are under `shared`.",
		args: [ID],
		flags: [{ name: "revision", kind: "integer", value: "n", description: "An earlier revision instead of the current one." }],
		run: get,
	},
	{ path: ["history"], summary: "Show every revision of an entry, newest first.", args: [ID], run: history },
	{
		path: ["links"],
		summary: "Show the entries an entry references and those that reference it.",
		args: [ID],
		flags: [
			{ name: "in", kind: "boolean", description: "Only the entries that reference it." },
			{ name: "out", kind: "boolean", description: "Only the entries it references." },
			{ name: "via", kind: "string", value: "field", description: "Only through this reference field." },
			limitFlag(200, 50),
		],
		run: links,
	},
	{
		path: ["put"],
		summary: "Record an entry, or with --update a new revision of one.",
		details:
			`A revision replaces title, data, topic, tags and summary whole. On a feature branch the entry is marked with it until \`know branches sync\` (or \`merge\`) finds the branch merged; see \`branches.mode\`.\n\n${CONFIDENCE_NOTE}`,
		flags: [
			{ name: "type", kind: "string", value: "name", required: true, description: "The entry's type (`know types list`)." },
			{ name: "topic", kind: "string", value: "topic", description: "Where it is filed, e.g. know.daemon.schema; the project's `topics.root` when not given." },
			{ name: "title", kind: "text", value: "text", required: true, description: "One line that says what it is." },
			{ name: "data", kind: "json", value: "json", required: true, description: "The content: a JSON object matching the type's schema." },
			{ ...TAG_FLAG, description: "A tag." },
			scopeFlag("Who may read it; the project's `scope.entries`, else everyone, when not given."),
			{ name: "summary", kind: "text", value: "text", description: "Shown to readers who cannot read the entry. Must not give the content away." },
			STATED_FLAG,
			{ name: "related-scope", kind: "string", value: "selector", many: true, description: "Another scope that holds related knowledge: a pointer for readers." },
			{ name: "version", kind: "integer", value: "n", description: "The type version; the latest when not given." },
			{ name: "update", kind: "boolean", description: "Revise an existing entry: named by --id, or for a keyed type found by the key in the data." },
			{ name: "id", kind: "string", value: "id", description: "With --update: the entry to revise." },
			{ name: "change", kind: "text", value: "text", description: "With --update, required: what changed and why." },
			NO_BRANCH,
		],
		run: put,
	},
	{
		path: ["bulk"],
		summary: "Record many entries of one type at once: all of them or none.",
		details:
			`\`--mode create\` refuses keys that already exist. \`--mode update\` (keyed types) creates new keys, revises changed ones and leaves identical ones alone: what a re-scan needs.\n\n${CONFIDENCE_NOTE}`,
		flags: [
			{ name: "type", kind: "string", value: "name", required: true, description: "The entries' type." },
			{ name: "mode", kind: "string", choices: MODES, required: true, description: "`create` or `update`." },
			{ name: "topic", kind: "string", value: "topic", description: "For items without their own; the project's `topics.root` when not given." },
			{ name: "items", kind: "json", value: "json", required: true, description: "A JSON array of { title, data, summary?, topic?, tags? }, at most 1000." },
			{ name: "change", kind: "text", value: "text", description: "With `--mode update`, required: what this batch is, e.g. \"re-scan of 2026-11-23\"." },
			{ ...TAG_FLAG, description: "A tag for items without their own." },
			scopeFlag("Who may read the entries this creates; the project's `scope.entries`, else everyone, when not given."),
			{ ...STATED_FLAG, description: `For every entry and revision this batch records. ${STATED_FLAG.description}` },
			{ name: "version", kind: "integer", value: "n", description: "The type version; the latest when not given." },
			NO_BRANCH,
		],
		run: bulk,
	},
	{
		path: ["upvote"],
		summary: "Mark an entry as useful.",
		args: [ID],
		flags: [{ name: "retract", kind: "boolean", description: "Take the upvote back." }],
		run: upvote,
	},
	{
		path: ["assess"],
		summary: "Record that you checked an entry's current revision yourself.",
		details:
			"An entry nobody but its writer has assessed is unchecked: its confidence is only what they stated. Each assessment then moves it by its own confidence: (stated + verified) / (1 + verified + refuted), counted over the current revision.",
		args: [ID],
		flags: [
			{ name: "verdict", kind: "string", choices: VERDICTS, required: true, description: "What the check found." },
			{ name: "confidence", kind: "number", value: "0..1", required: true, description: "How sure you are of the verdict, above 0 and at most 1." },
			{ name: "evidence", kind: "text", value: "text", required: true, description: "What you checked and what you observed (at least 20 characters)." },
		],
		run: assess,
	},
	{
		path: ["retire"],
		summary: "Retire an entry whose subject no longer exists or holds.",
		args: [ID],
		flags: [{ name: "reason", kind: "text", value: "text", required: true, description: "Why it no longer holds." }],
		run: retire,
	},
	{
		path: ["rescope"],
		summary: "Replace an entry's scope: who may read it.",
		args: [ID, { name: "selector", description: `The new scope: ${SELECTORS}.`, rest: true }],
		run: rescope,
	},
	{
		path: ["relate"],
		summary: "Replace an entry's pointers: the other scopes that hold related knowledge.",
		args: [ID, { name: "selector", description: `A scope readers should also look in: ${SELECTORS}.`, rest: true, optional: true }],
		flags: [{ name: "clear", kind: "boolean", description: "Remove every pointer." }],
		run: relate,
	},
	{ path: ["types", "list"], summary: "List the entry types.", run: typesList },
	{
		path: ["types", "show"],
		summary: "Show one type: schema, key, reference fields, settings.",
		args: [{ name: "name", description: "The type's name, e.g. bug.report." }],
		flags: [{ name: "version", kind: "integer", value: "n", description: "An earlier version instead of the latest." }],
		run: typesShow,
	},
	{
		path: ["types", "define"],
		summary: "Define a type, or a new version of one.",
		flags: [
			{ name: "name", kind: "string", value: "name", required: true, description: "Dot-separated lowercase, e.g. bug.report." },
			{ name: "description", kind: "text", value: "text", required: true, description: "What entries of the type record." },
			{
				name: "schema",
				kind: "json",
				value: "json",
				required: true,
				description: 'JSON Schema with `type: "object"` at the root. A string property with `"x-know-ref": "<type>"` holds the id of an entry of that type; `"x-know-ref": "*"` allows an entry of any type.',
			},
			{ name: "key", kind: "string", value: "field", many: true, description: "A data field that identifies what an entry describes; at most one live entry exists per key." },
			{ name: "no-embed", kind: "boolean", description: "Keep its entries out of search by meaning (for bulk inventory data)." },
			{ name: "no-notify", kind: "boolean", description: "Do not push its entries to subscribers and watchers." },
		],
		run: typesDefine,
	},
	{
		path: ["types", "starter"],
		summary: "Define the starter types where knowd lacks them, and list them in the project's `types.use`.",
		details: `The set: ${STARTER_TYPES.map(type => `\`${type.name}\``).join(", ")}. Notes (decision, finding, how-to) refer to the components they are about; components and facts are keyed, so recording one again is an update. A type that already exists under one of these names is left as it is and reported. \`know init\` does the same for a new project.`,
		run: typesStarter,
	},
];
