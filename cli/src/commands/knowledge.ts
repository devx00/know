/** Knowledge: searching, reading, recording and assessing entries, and the types they have. */
import { type ConfigPaths, getValue, isStringList, readLayer, setValue } from "@know/config";
import type { EntryResult, EntryScore, InstanceAnswer, LinkedEntry, SearchStatus } from "@know/protocol";
import { type Command, type FlagDef, type Input, UsageError } from "../args.ts";
import type { Context } from "../context.ts";
import {
	bold,
	confidenceText,
	count,
	curatedMark,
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
import {
	asObject,
	choice,
	entryRef,
	given,
	INSTANCE_FORMS,
	instanceNames,
	limitFlag,
	originHere,
	ownerFlags,
	ownerOf,
	PRINCIPAL_FORMS,
	project,
	type RequestOf,
	SELECTORS,
	scopeFlag,
} from "./shared.ts";

const ORDERS = ["newest", "top"] as const;
const VERDICTS = ["verified", "refuted"] as const;
const MODES = ["create", "update"] as const;
const NOTES_MODES = ["exclude", "include", "only"] as const;

const ID = { name: "id", description: "The entry's id." } as const;
/** For the commands that also reach an entry held by a linked instance. */
const ID_ANYWHERE = { name: "id", description: "The entry's id; `<id>@<instance>` for one held by a linked instance, as search results print it." } as const;
const INSTANCE_FLAG = {
	name: "instance",
	kind: "string",
	value: "peer",
	description: `The linked instance that holds the entry, instead of writing it as \`<id>@<instance>\`: ${INSTANCE_FORMS}.`,
} as const;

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

/** Which instances a search asks besides this one, as the flags say; null for this instance alone. */
function federation(input: Input): Pick<RequestOf<"entry.search">, "instances" | "local" | "wait_ms"> | null {
	const named = input.texts("instance");
	const said = [input.on("local") ? "--local" : null, named.length > 0 ? "--instance" : null, input.on("all-instances") ? "--all-instances" : null].filter(flag => flag !== null);
	if (said.length > 1) throw new UsageError(`${said.join(" and ")} each say where to search: give one. Without any, this instance and your other own instances are searched.`);
	const wait = input.number("wait");
	if (wait !== undefined && !(wait >= 0.2 && wait <= 20)) throw new UsageError(`--wait is how many seconds each other instance has to answer, 0.2 to 20; got ${wait}.`);
	if (input.on("local")) {
		if (input.on("remote-only") || wait !== undefined) throw new UsageError("--local searches this instance alone: it does not go with --remote-only or --wait.");
		return null;
	}
	return {
		instances: named.length > 0 ? named : input.on("all-instances") ? "all" : "mine",
		local: !input.on("remote-only"),
		wait_ms: wait === undefined ? undefined : Math.round(wait * 1000),
	};
}

/** What one other instance did with the search, for the line under the results. */
function answerText(answer: InstanceAnswer): string {
	switch (answer.status) {
		case "answered":
			return `${answer.name} answered (${count(answer.entries, "entry", "entries")})`;
		case "refused":
			return `${answer.name} ${bold("refused")}${answer.error === null ? "" : `: ${answer.error.split(/\. /)[0]}`}`;
		case "unreachable":
			return `${answer.name} ${bold("could not be reached")}`;
		case "timeout":
			return `${answer.name} ${bold("did not answer")} within ${(answer.ms / 1000).toFixed(1)}s (--wait gives it longer)`;
		case "skipped":
			return `${answer.name} ${bold("was skipped")}: it could not be reached a moment ago (--instance ${answer.name} asks it anyway)`;
	}
}

async function search(ctx: Context, input: Input): Promise<void> {
	const text = input.optionalArg("text");
	const byMeaning = text !== undefined && !input.on("exact");
	const floor = input.number("min-similarity");
	if (floor !== undefined && !byMeaning) throw new UsageError("--min-similarity applies to a search by meaning: give the text to look for, without --exact.");
	if (floor !== undefined && !(floor >= -1 && floor <= 1)) throw new UsageError(`--min-similarity is a similarity from -1 to 1 (0 for everything); got ${floor}.`);
	const min_similarity = floor ?? MIN_SIMILARITY;
	const elsewhere = federation(input);
	const { filter, searched } = await narrowing(ctx, input);
	const query: RequestOf<"entry.query"> = { op: "entry.query", ...filter, order: choice(ORDERS, input.text("order")), limit: input.number("limit") };

	const knowd = await ctx.knowd();
	/** The query here, and unless `--local` on the other instances too. */
	const ask = async (sent: RequestOf<"entry.query">): Promise<{ entries: EntryResult[]; instances: InstanceAnswer[] }> =>
		elsewhere === null ? { entries: await knowd.request(sent), instances: [] } : await knowd.request({ ...sent, ...elsewhere, op: "entry.search" });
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
	let found: { entries: EntryResult[]; instances: InstanceAnswer[] };
	try {
		found = await ask(sent);
	} catch (err) {
		if (!byMeaning || !(err instanceof Error) || !/semantic search is unavailable/i.test(err.message)) throw err;
		sent = { ...query, text };
		found = await ask(sent);
		how = "best match first";
		close = false;
		ctx.note(`know: searched for the exact words instead of by meaning, because knowd answered: ${err.message}`);
	}
	const results = found.entries;
	const names = new Map(found.instances.map(answer => [answer.instance, answer.name]));
	// Notes are left out unless asked for; a search for something says how many it left out. Only this instance's are counted.
	const local = elsewhere === null || elsewhere.local !== false;
	const hidden = local && text !== undefined && (filter.notes ?? "exclude") === "exclude" ? (await knowd.request({ ...sent, op: "note.matching" })).count : 0;
	const unshown =
		hidden === 0
			? null
			: `${count(hidden, "note")} not shown also ${hidden === 1 ? "matches" : "match"}: unreviewed. \`--notes include\` shows them with the entries, \`--notes only\` alone.`;
	if (unshown !== null && ctx.json) ctx.note(`know: ${unshown}`);
	// With --json the entries are the result, as before; what an instance did not deliver must not go unsaid.
	if (ctx.json) for (const answer of found.instances.filter(candidate => candidate.status !== "answered")) ctx.note(`know: ${answerText(answer)}`);
	if (query.order !== undefined) how = query.order === "top" ? "highest weight first" : "newest first";
	// Only a search by meaning depends on the index; the others are not held up for it.
	const status: SearchStatus | null = byMeaning && local ? await knowd.request({ op: "search.status" }) : null;
	ctx.show(results, () => {
		const total = close
			? `${count(results.length, "entry", "entries")} close in meaning (similarity at least ${min_similarity.toFixed(2)}; \`--min-similarity 0\` shows everything)`
			: count(results.length, "entry", "entries");
		const caveat = status === null ? null : searchCaveat(status);
		const here = local ? `Searched here in: ${searched(knowd.hello.scopes).join(", ")}.` : "This instance was not searched.";
		const others =
			elsewhere === null
				? null
				: found.instances.length === 0
					? elsewhere.instances === "mine"
						? "No other instance of yours is linked (`know peers`); --all-instances asks the others too."
						: "No other instance was asked."
					: `Other instances: ${found.instances.map(answerText).join("; ")}.${elsewhere.instances === "mine" ? " Only your own were asked; --all-instances asks the others too." : ""}`;
		const reading = results.some(entry => entry.home !== null) ? "`know get <id>@<instance>` reads one held elsewhere; `know import` copies it here." : null;
		return [
			listing(results.map(entry => entryBlock(entry, names)), close ? "No entries are close in meaning." : "No entries match."),
			dim([`${total}, ${how}. ${here}`, others, reading, caveat, unshown].filter(line => line !== null).join("\n")),
		].join("\n\n");
	});
}

/** `--instance` of `topics` and `tags`: the one linked instance whose vocabulary is shown instead of this one's. */
const VOCABULARY_INSTANCE = {
	name: "instance",
	kind: "string",
	value: "peer",
	description: `Show what a linked instance holds instead, as far as it lets you read: ${INSTANCE_FORMS}. Scopes and principals in the other flags are then that instance's.`,
} as const;

async function topics(ctx: Context, input: Input): Promise<void> {
	const { filter, searched } = await narrowing(ctx, input);
	const instance = input.text("instance");
	const knowd = await ctx.knowd();
	const counts = await knowd.request({ op: "entry.topics", ...filter, text: input.text("text"), instance });
	ctx.show(counts, () => {
		const entries = counts.reduce((sum, topic) => sum + topic.entries, 0);
		const where = instance === undefined ? `Searched in: ${searched(knowd.hello.scopes).join(", ")}.` : `On ${instance}, as far as it lets you read.`;
		return [counts.length === 0 ? "No entries match." : topicTree(counts), dim(`${count(entries, "entry", "entries")} in ${count(counts.length, "topic")}. ${where}`)].join("\n\n");
	});
}

async function tags(ctx: Context, input: Input): Promise<void> {
	const { filter, searched } = await narrowing(ctx, input);
	const instance = input.text("instance");
	const knowd = await ctx.knowd();
	const counts = await knowd.request({ op: "entry.tags", ...filter, text: input.text("text"), instance });
	ctx.show(counts, () => {
		const where = instance === undefined ? `Searched in: ${searched(knowd.hello.scopes).join(", ")}.` : `On ${instance}, as far as it lets you read.`;
		return [
			counts.length === 0 ? "No tagged entries match." : table(counts.map(tag => [bold(tag.tag), count(tag.entries, "entry", "entries")])),
			dim(`${count(counts.length, "tag")}, most used first. ${where}`),
		].join("\n\n");
	});
}

/** The most `entry.shared` returns. */
const SHARED_LIMIT = 200;

async function get(ctx: Context, input: Input): Promise<void> {
	const { id, instance } = entryRef(input.arg("id"), input.text("instance"));
	const knowd = await ctx.knowd();
	const entry = await knowd.request({ op: "entry.get", id, revision: input.number("revision"), instance });
	const names = await instanceNames(knowd, [entry.home, entry.imported?.instance]);
	// Where it was shared is this instance's to know, and only of its own entries.
	if (entry.restricted || entry.home !== null) {
		ctx.show(entry, () =>
			entry.restricted
				? entryBlock(entry, names)
				: `${entryDetail(entry, names)}\n\n${dim(`Held by ${names.get(entry.home ?? "") ?? instance}: \`know import ${entry.id} --from ${names.get(entry.home ?? "") ?? instance}\` copies it here; upvote, assess and links take the same <id>@<instance>.`)}`,
		);
		return;
	}
	const shared = await knowd.request({ op: "entry.shared", id: entry.id, limit: SHARED_LIMIT });
	ctx.show({ ...entry, shared }, () => (shared.total === 0 ? entryDetail(entry, names) : `${entryDetail(entry, names)}\n\n${sharedBlock(shared, SHARED_LIMIT)}`));
}

async function history(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const revisions = await knowd.request({ op: "entry.history", id: input.arg("id") });
	ctx.show(revisions, () =>
		revisions
			.map(revision => {
				const lines = [
					`${bold(`revision ${revision.revision}`)} · ${when(revision.revised_at)} · by ${revision.revised_by.handle} · ${score(revision)}${revision.retired ? " · RETIRED" : ""}${curatedMark(revision)}`,
					`  ${revision.title ?? "(restricted: the title is not readable by you)"}`,
				];
				if (revision.change !== null) lines.push(`  change: ${revision.change}`);
				return lines.join("\n");
			})
			.join("\n"),
	);
}

async function links(ctx: Context, input: Input): Promise<void> {
	const { id, instance } = entryRef(input.arg("id"), input.text("instance"));
	const knowd = await ctx.knowd();
	const directions: ("out" | "in")[] = input.on("in") === input.on("out") ? ["out", "in"] : input.on("in") ? ["in"] : ["out"];
	const found = await Promise.all(directions.map(direction => knowd.request({ op: "entry.links", id, direction, via: input.text("via"), limit: input.number("limit"), instance })));
	const names = await instanceNames(knowd, found.flat().flatMap(link => [link.entry.home, link.entry.imported?.instance]));
	const byDirection = new Map<"out" | "in", LinkedEntry[]>(directions.map((direction, index) => [direction, found[index] ?? []]));
	ctx.show(directions.length === 1 ? found[0] : Object.fromEntries(byDirection), () =>
		[...byDirection]
			.map(([direction, linked]) => {
				const heading = direction === "out" ? "This entry references:" : "Referenced by:";
				return `${heading}\n${listing(
					linked.map(link => `${dim(`through ${link.via}:`)}\n${entryBlock(link.entry, names)}`),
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
	const tags = given(input.texts("tag"));
	if (input.on("no-tags")) {
		if (!update) throw new UsageError("--no-tags clears the tags of an entry being revised; an entry recorded without --tag has none anyway.");
		if (tags !== undefined) throw new UsageError("--no-tags and --tag say different things: leave --no-tags out to set the tags given.");
	}
	// `--id <id>@<instance>` says where the entry to revise is, as `--instance` does.
	const named = input.text("id");
	const { id, instance } = named === undefined ? { id: undefined, instance: input.text("instance") } : entryRef(named, input.text("instance"));
	if (instance !== undefined && related !== undefined) throw new UsageError("--related-scope is not carried to another instance: leave it out with --instance.");
	const request: RequestOf<"entry.put"> = {
		op: "entry.put",
		type: input.need("type"),
		version: input.number("version"),
		topic: topicOf(ctx, input),
		// Left out by an update, the entry keeps its tags; --no-tags is how an update clears them.
		tags: update ? (input.on("no-tags") ? [] : tags) : (tags ?? []),
		title: input.need("title"),
		data: asObject(input.json("data"), "--data"),
		summary: input.text("summary"),
		confidence: statedConfidence(input),
		// A branch of the repository here says nothing to another instance.
		origin: input.on("no-branch") || instance !== undefined ? undefined : await originHere(ctx),
		update,
		id,
		change: input.text("change"),
		instance,
	};
	if (!update) {
		// The project's default scope names scopes of this instance; another instance is told only what was said.
		request.scope = scope ?? (instance === undefined ? (ctx.config.scope.entries ?? undefined) : undefined);
		request.related_scopes = related;
	}
	const knowd = await ctx.knowd();
	const result = await knowd.request(request);
	ctx.show(result, () => {
		if (result.outcome === "proposed") {
			return [
				`PROPOSED, not recorded: ${instance} lets you write there only as a proposal, so nothing has changed yet.`,
				`Someone there has to accept it; it would ${update ? `become revision ${result.revision} of` : "create"} ${result.id}@${instance}. You are told by direct message when it is accepted or rejected, and \`know proposals --sent\` shows where it stands${result.proposal === undefined ? "" : ` (proposal ${result.proposal})`}.`,
			].join("\n");
		}
		const branch = request.origin === undefined ? "" : `, marked as written on branch ${request.origin.branch}`;
		const where = instance === undefined || result.outcome === "unchanged" ? "" : `: recorded there at once, as ${instance} lets you write directly`;
		const done = `${result.outcome} ${result.id}${instance === undefined ? "" : `@${instance}`} (revision ${result.revision}${result.outcome === "unchanged" ? "" : branch})${where}`;
		const fix = `know put --update --id ${result.id}${instance === undefined ? "" : `@${instance}`} --change "<what you corrected>", with the rest of this command and the --topic or --tag you meant`;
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
	const { id, instance } = entryRef(input.arg("id"), input.text("instance"));
	const knowd = await ctx.knowd();
	const result = await knowd.request({ op: "entry.upvote", id, retract: input.on("retract"), instance });
	ctx.show(result, () => `${input.on("retract") ? "Upvote retracted" : "Upvoted"}${instance === undefined ? "" : ` on ${instance}`}: ${score(result)}`);
}

async function assess(ctx: Context, input: Input): Promise<void> {
	const verdict = choice(VERDICTS, input.text("verdict"));
	const confidence = input.number("confidence");
	if (verdict === undefined || confidence === undefined) throw new UsageError("--verdict and --confidence are required.");
	const { id, instance } = entryRef(input.arg("id"), input.text("instance"));
	const knowd = await ctx.knowd();
	const result = await knowd.request({ op: "entry.assess", id, verdict, confidence, evidence: input.need("evidence"), instance });
	ctx.show(result, () => `Assessment recorded${instance === undefined ? "" : ` on ${instance}`}: ${score(result)}`);
}

async function importEntry(ctx: Context, input: Input): Promise<void> {
	const { id, instance } = entryRef(input.arg("id"), input.text("from"));
	if (instance === undefined) throw new UsageError("Say which linked instance holds the entry: --from <peer>, or the id as <id>@<instance>.");
	const knowd = await ctx.knowd();
	const result = await knowd.request({ op: "entry.import", id, instance, scope: given(input.texts("scope")) });
	ctx.show(result, () => {
		if (result.outcome === "unchanged") return `The copy of ${result.id} here is up to date with ${instance}: nothing was changed (revision ${result.revision}).`;
		const what = result.outcome === "created" ? "Copied" : "Brought the copy up to date:";
		return `${what} ${result.id} from ${instance} (revision ${result.revision} here). The copy is this instance's own from now on: it has its own scope, revisions and feedback, and does not follow the original. \`know get ${result.id}\` reads it; \`know rescope\` changes who may.`;
	});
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
		summary: "Search the knowledge base: this instance and your other own instances.",
		details: [
			"By meaning unless --exact, leaving out what is not close to the text (--min-similarity); when knowd cannot search by meaning it searches for the exact words and says so. Entries recorded moments ago are found by meaning only once indexed: the result says when some are waiting. Without text, the filters alone select, newest first.",
			"Where it searches: this instance, and at the same time every linked instance that is your own (`know peers`). --all-instances also asks the linked instances of other people, each of which answers only with what it granted you to read; --instance names the ones to ask; --local asks none. An entry held elsewhere is marked `[on <instance>]` and its id is printed as `<id>@<instance>`, which `know get`, `links`, `upvote`, `assess` and `import` take as it is. No instance can hold the search up or fail it: each has a few seconds (--wait), and the line under the results says which answered, refused, could not be reached or were skipped.",
			"The filters mean on each instance what they mean there: --scope and --by name scopes and principals of the instance asked, so a search that uses them is best put to one instance (--instance <peer> --remote-only).",
			SCOPES_NOTE,
		].join("\n\n"),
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
			{ name: "instance", kind: "string", value: "peer", many: true, description: `Ask this linked instance, whoever it belongs to, instead of your own ones: ${INSTANCE_FORMS}.` },
			{ name: "all-instances", kind: "boolean", description: "Ask every linked instance, other people's included; each answers as far as it lets you read." },
			{ name: "local", kind: "boolean", description: "Search this instance alone." },
			{ name: "remote-only", kind: "boolean", description: "Leave this instance out: only the other instances are asked." },
			{ name: "wait", kind: "number", value: "seconds", description: "How long each other instance has to answer, 0.2 to 20; 4 when not given." },
		],
		run: search,
	},
	{
		path: ["topics"],
		summary: "Show the topic tree: how many entries are filed under each topic.",
		details: `Takes the filters of \`know search\`, so the tree can be of one type, one author, one scope. \`know search --topic <topic>\` lists what is under one of them.\n\n${SCOPES_NOTE}`,
		flags: [{ name: "text", kind: "string", value: "words", description: "Only entries containing these words (web-search syntax)." }, ...FILTER_FLAGS, VOCABULARY_INSTANCE],
		run: topics,
	},
	{
		path: ["tags"],
		summary: "Show the tags in use and how many entries carry each, most used first.",
		details: `Takes the filters of \`know search\`. With \`know topics\`, the vocabulary to reuse when recording.\n\n${SCOPES_NOTE}`,
		flags: [{ name: "text", kind: "string", value: "words", description: "Only entries containing these words (web-search syntax)." }, ...FILTER_FLAGS, VOCABULARY_INSTANCE],
		run: tags,
	},
	{
		path: ["get"],
		summary: "Show one entry: content, assessments, references, pointers to related scopes, branch mark, and where it was shared in channels.",
		details:
			"\"Shared in channels\" lists the messages that share the entry (`know share`), newest first: who, where, when and what they said about it, and how many more are in channels you cannot read. With --json they are under `shared`.\n\nAn entry held by a linked instance (`<id>@<instance>`) is read there, as far as that instance lets you; its scope and the principals named are that instance's. A copy made with `know import` says where it came from.",
		args: [ID_ANYWHERE],
		flags: [{ name: "revision", kind: "integer", value: "n", description: "An earlier revision instead of the current one." }, INSTANCE_FLAG],
		run: get,
	},
	{ path: ["history"], summary: "Show every revision of an entry, newest first.", args: [ID], run: history },
	{
		path: ["links"],
		summary: "Show the entries an entry references and those that reference it.",
		args: [ID_ANYWHERE],
		flags: [
			{ name: "in", kind: "boolean", description: "Only the entries that reference it." },
			{ name: "out", kind: "boolean", description: "Only the entries it references." },
			{ name: "via", kind: "string", value: "field", description: "Only through this reference field." },
			limitFlag(200, 50),
			INSTANCE_FLAG,
		],
		run: links,
	},
	{
		path: ["put"],
		summary: "Record an entry, or with --update a new revision of one; with --instance on a linked instance.",
		details:
			`A revision replaces title, data and topic whole. What it leaves out it keeps: without --tag the entry keeps its tags (--no-tags clears them), without --summary it keeps its summary (\`--summary ""\` clears it). On a feature branch the entry is marked with it until \`know branches sync\` (or \`merge\`) finds the branch merged; see \`branches.mode\`.\n\nWith --instance the entry is recorded on that linked instance, as you, in a scope it granted you to write. Where it granted direct writing the entry is recorded at once. Otherwise it is PROPOSED: nothing is recorded until someone there accepts it, and you are told by direct message (\`know proposals --sent\` lists yours). --scope then names scopes of that instance.\n\n${CONFIDENCE_NOTE}`,
		flags: [
			{ name: "type", kind: "string", value: "name", required: true, description: "The entry's type (`know types list`)." },
			{ name: "topic", kind: "string", value: "topic", description: "Where it is filed, e.g. know.daemon.schema; the project's `topics.root` when not given." },
			{ name: "title", kind: "text", value: "text", required: true, description: "One line that says what it is." },
			{ name: "data", kind: "json", value: "json", required: true, description: "The content: a JSON object matching the type's schema." },
			{ ...TAG_FLAG, description: "A tag. With --update: the tags the revision has, replacing the entry's; left out, the entry keeps them." },
			scopeFlag("Who may read it; the project's `scope.entries`, else everyone, when not given."),
			{ name: "summary", kind: "text", value: "text", description: 'Shown to readers who cannot read the entry. Must not give the content away. With --update, left out it is kept; `--summary ""` clears it.' },
			STATED_FLAG,
			{ name: "related-scope", kind: "string", value: "selector", many: true, description: "Another scope that holds related knowledge: a pointer for readers." },
			{ name: "version", kind: "integer", value: "n", description: "The type version; the latest when not given." },
			{ name: "update", kind: "boolean", description: "Revise an existing entry: named by --id, or for a keyed type found by the key in the data." },
			{ name: "id", kind: "string", value: "id", description: "With --update: the entry to revise; `<id>@<instance>` for one held by a linked instance." },
			{ name: "change", kind: "text", value: "text", description: "With --update, required: what changed and why." },
			{ name: "no-tags", kind: "boolean", description: "With --update: the revision has no tags, clearing the entry's." },
			NO_BRANCH,
			{ name: "instance", kind: "string", value: "peer", description: `Record it on this linked instance instead of here: ${INSTANCE_FORMS}.` },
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
		args: [ID_ANYWHERE],
		flags: [{ name: "retract", kind: "boolean", description: "Take the upvote back." }, INSTANCE_FLAG],
		run: upvote,
	},
	{
		path: ["assess"],
		summary: "Record that you checked an entry's current revision yourself.",
		details:
			"An entry nobody but its writer has assessed is unchecked: its confidence is only what they stated. Each assessment then moves it by its own confidence: (stated + verified) / (1 + verified + refuted), counted over the current revision.",
		args: [ID_ANYWHERE],
		flags: [
			{ name: "verdict", kind: "string", choices: VERDICTS, required: true, description: "What the check found." },
			{ name: "confidence", kind: "number", value: "0..1", required: true, description: "How sure you are of the verdict, above 0 and at most 1." },
			{ name: "evidence", kind: "text", value: "text", required: true, description: "What you checked and what you observed (at least 20 characters)." },
			INSTANCE_FLAG,
		],
		run: assess,
	},
	{
		path: ["import"],
		summary: "Copy an entry of a linked instance here, or bring the copy made earlier up to date.",
		details:
			"You read the entry there, so that instance has to let you. The copy keeps the entry's id and records where it came from, and is this instance's own from then on: its own scope, revisions, upvotes and assessments, and it does not follow the original. Importing again makes a new revision when the original changed.\n\nThe entry's type is defined here from the other instance's when this one has none of that name. The entries it references have to be here already: import those first.",
		args: [ID_ANYWHERE],
		flags: [
			{ name: "from", kind: "string", value: "peer", description: `The linked instance that holds it, instead of writing it as \`<id>@<instance>\`: ${INSTANCE_FORMS}.` },
			scopeFlag("Who may read the copy here; everyone when not given (you are a person)."),
		],
		run: importEntry,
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
