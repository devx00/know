/** One entry, read in a pane: its data by its type's schema, what is known about it, and everything that can be done to it. */
import type { Entry, EntryDetail, EntryResult, EntryStub, LinkedEntry, Note, TypeDef } from "@know/protocol";
import { type Children, type Node, span, toJson, ui } from "@stencil-hq/tern";
import { confidenceText, count, curatedMark, elapsed, partyNames, sourceWriters, when, yaml } from "../../format.ts";
import { banner, entryBadges, entryData, fact, heading, link, muted, scopeBadges } from "../../tern/knowledge.ts";
import type { Native } from "../../tern/ui.ts";
import { type App, docFor, SCOPE_HINT, scopeOf, scopeProblem } from "../app.ts";
import type { Choice } from "../forms.ts";
import { entryLabel, entryMarks, NOTE_TYPE, scoreText } from "../show.ts";
import type { KeyEvent } from "../term/input.ts";
import type { Canvas } from "../term/screen.ts";
import { oneLine } from "../term/text.ts";
import { type Action, Doc, type DocBuilder, Pane, seg, st } from "../ui.ts";

/** Which entry a pane shows. `instance`: the linked instance that holds it, null for one of this instance. `revision` null: the current one. */
export interface Open {
	id: string;
	instance: string | null;
	revision: number | null;
}

/** The most `entry.links` returns. */
const LINKS_MAX = 200;
const SHARED_LIMIT = 50;

/** The parts of an entry read beside a list on the native screen, one at a time. */
const TABS = ["fields", "references", "notes", "assessments", "history"] as const;
type Tab = (typeof TABS)[number];
const TAB_LABELS: Record<Tab, string> = { fields: "Fields", references: "References", notes: "Notes", assessments: "Assessments", history: "History" };
const OUTCOME_WORDS: Record<NonNullable<Note["resolution"]>["outcome"], string> = { promoted: "Promoted to", merged: "Merged into", discarded: "Discarded" };

/** Something an entry names that the view around it can be narrowed by. */
export interface NarrowBy {
	topic?: string;
	tags?: string[];
	scope?: string[];
}

/** Items in their first-seen order of reference field. */
function byField<T extends { via: string }>(items: readonly T[]): [string, T[]][] {
	const fields = new Map<string, T[]>();
	for (const item of items) {
		const group = fields.get(item.via);
		if (group !== undefined) group.push(item);
		else fields.set(item.via, [item]);
	}
	return [...fields];
}

/** Entries found by their words, for a list to pick from; the newest while nothing is typed. */
export function entrySearch(app: App): (text: string) => Promise<Choice[]> {
	return async text => {
		const found = await app.request(text === "" ? { op: "entry.query", limit: 20 } : { op: "entry.query", text, limit: 20 });
		return found.map(entry => ({ value: entry.id, label: entryLabel(entry), hint: `${entry.type} · ${entry.topic}` }));
	};
}

/** A note left by the person: about `about` when given, else about nothing in particular. */
export function leaveNote(app: App, about: { id: string; title: string } | null): void {
	app.form({
		title: about === null ? "Leave a note" : "Leave a note about this entry",
		intro: `A note is free text that is not reviewed: searches leave it out unless asked, and whoever curates turns it into entries or discards it.${about === null ? "" : ` About: ${about.title}`}`,
		fields: [
			{ kind: "area", id: "text", label: "Note", hint: "What is worth knowing, in your words. Its first line serves as its title." },
			{ kind: "text", id: "scope", label: "Scope", placeholder: "everyone", hint: `Who may read it. Empty: everyone. ${SCOPE_HINT}` },
		],
		submit: "Leave the note",
		check: values => (values.text("text") === "" ? "Write the note first." : scopeProblem(values.text("scope"), true)),
		run: async values => {
			const scope = scopeOf(values.text("scope"));
			await app.request({ op: "note.add", text: values.text("text"), about: about === null ? [] : [about.id], context: "Written in the terminal UI.", ...(scope.length > 0 ? { scope } : {}) });
			app.store.invalidate("e|");
			return "The note was left; it waits for review.";
		},
	});
}

export class EntryPane extends Pane {
	override min = 44;
	override grow = 3;
	open: Open | null = null;
	#preview: EntryResult | null = null;
	readonly #doc = new Doc();
	readonly #app: App;
	/** Shows another entry in this pane's place: a reference was followed. */
	readonly #navigate: (open: Open) => void;
	/** Narrows the view around the pane by something the entry names: its topic, a tag, a scope. */
	readonly #narrow: (by: NarrowBy) => void;
	/** Which part of the entry the native screen shows beside a list. */
	#tab: Tab = "fields";

	constructor(app: App, navigate: (open: Open) => void, narrow: (by: NarrowBy) => void) {
		super();
		this.#app = app;
		this.#navigate = navigate;
		this.#narrow = narrow;
	}

	show(target: Open | EntryResult | null): void {
		const open = target && "home" in target ? { id: target.id, instance: target.home, revision: null } : target;
		this.#preview = target && "home" in target ? target : null;
		const same = open !== null && this.open !== null && open.id === this.open.id && open.instance === this.open.instance && open.revision === this.open.revision;
		// Another revision of the entry is read where the last one was; another entry from its start.
		if (open?.id !== this.open?.id || open?.instance !== this.open?.instance) this.#tab = "fields";
		this.open = open;
		if (!same) this.#doc.toStart();
		// Start the selected result's request before the next frame builds the surrounding
		// list or wiki. The render reads the same store slot; it never issues a second get.
		if (!same && this.#preview !== null) this.#detail();
	}

	#where(): { instance?: string } {
		return this.open?.instance === null || this.open === null ? {} : { instance: this.open.instance };
	}

	/** The entries `open` refers to (`out`) or that refer to it (`in`). */
	#links(open: Open, direction: "in" | "out") {
		return this.#app.use(`e|${direction}|${open.id}|${open.instance ?? ""}`, () => this.#app.request({ op: "entry.links", id: open.id, direction, limit: LINKS_MAX, ...this.#where() }));
	}

	#shared(id: string) {
		return this.#app.use(`e|shared|${id}`, () => this.#app.request({ op: "entry.shared", id, limit: SHARED_LIMIT }));
	}

	#history(open: Open) {
		return this.#app.use(`e|hist|${open.id}|${open.instance ?? ""}`, () => this.#app.request({ op: "entry.history", id: open.id, ...this.#where() }));
	}

	/** The notes an entry came from (`from`), or the unreviewed ones about it (`about`). */
	#noteList(id: string, which: "from" | "about") {
		return this.#app.use(`e|notes|${which}|${id}`, () => this.#app.request(which === "from" ? { op: "note.list", status: "resolved", entry: id } : { op: "note.list", status: "pending", about: id }));
	}

	#noteOf(id: string) {
		return this.#app.use(`e|note|${id}`, () => this.#app.request({ op: "note.get", id }));
	}

	/** A type of another instance is known here only if it is defined here too; without it the data is shown as it is stored. */
	#type(entry: Entry): TypeDef | undefined {
		return this.#app.use(`types|get|${entry.type}|${entry.version}`, () => this.#app.request({ op: "type.get", name: entry.type, version: entry.version })).data;
	}

	/** What this instance holds under the id of an entry that is read on another: a copy of it, as a rule. Undefined when it holds none. */
	#copy(): EntryDetail | EntryStub | undefined {
		const open = this.open;
		return open === null || open.instance === null ? undefined : this.#app.use(`e|get|${open.id}||`, () => this.#app.request({ op: "entry.get", id: open.id })).data;
	}

	#detail() {
		const open = this.open;
		if (open === null) return null;
		return this.#app.use(`e|get|${open.id}|${open.revision ?? ""}|${open.instance ?? ""}`, () =>
			this.#app.request({ op: "entry.get", id: open.id, ...(open.revision === null ? {} : { revision: open.revision }), ...this.#where() }),
		);
	}

	/** The entry as it is loaded; null while it is not. */
	get entry(): EntryDetail | EntryStub | null {
		return this.#detail()?.data ?? null;
	}

	title(): string {
		const entry = this.entry;
		if (entry === null) return "Entry";
		return entry.type === NOTE_TYPE ? "Note" : `Entry · ${entry.type}`;
	}

	render(c: Canvas, focused: boolean): void {
		const detail = this.#detail();
		this.#doc.set(
			docFor(c.w - 2, doc => {
				if (detail === null) doc.note("Select an entry to read it here.");
				else if (detail.data === undefined) doc.note(detail.error ?? "Loading…");
				else {
					if (detail.error !== null) doc.text(`Could not be read again: ${detail.error}`, st.bad);
					this.#build(doc, detail.data);
				}
			}),
		);
		this.#doc.render(c, focused);
	}

	override key(event: KeyEvent): boolean {
		return this.#doc.key(event);
	}

	override click(_x: number, y: number): void {
		this.#doc.click(y);
	}

	#follow(entry: EntryResult): () => void {
		return () => this.#navigate({ id: entry.id, instance: entry.home ?? this.open?.instance ?? null, revision: null });
	}

	#linkLine(doc: DocBuilder, prefix: string, entry: EntryResult): void {
		doc.link([seg(prefix, st.dim), ...entryMarks(this.#app, entry), seg(entryLabel(entry), st.link), seg(`  ${entry.type}`, st.dim)], this.#follow(entry), `link:${prefix}${entry.id}`);
	}

	#build(doc: DocBuilder, entry: EntryDetail | EntryStub): void {
		const app = this.#app;
		const open = this.open;
		if (open === null) return;
		const remote = open.instance !== null;
		const where = entry.home === null ? null : app.peerName(entry.home);
		const marks = entryMarks(app, entry);
		if (marks.length > 0) doc.line(marks);
		doc.text(entryLabel(entry), st.bold);
		if (where !== null) doc.text(`Kept on ${where}, and read there each time. Upvotes and assessments are recorded there, under your name; its history, notes, scope and retiring it are that instance's.`, st.accent);
		if (entry.imported !== null) {
			const from = app.peerName(entry.imported.instance);
			doc.text(`A local copy. Its source is ${from}; it was last copied at revision ${entry.imported.revision} of the original, on ${when(entry.imported.at)}.`, st.accent);
			const writers = sourceWriters(entry.imported, from);
			if (writers !== null) doc.text(`On ${from}: ${writers}.`, st.accent);
			doc.link("Open the original", () => this.#navigate({ id: entry.id, instance: entry.imported?.instance ?? null, revision: null }), "original");
		}
		if (entry.branch !== null) doc.text(`Written on branch ${entry.branch.branch} of ${entry.branch.project}, which is not merged: it may describe code the main line does not have.`, st.warn);
		if (entry.restricted) {
			doc.blank().text(where === null ? "This entry is outside your scope: only this much of it can be shown." : `${where} does not let you read it: its owner decides what this instance may read there.`, st.warn);
			if (where === null) doc.link("Request access (A)", () => this.#requestAccess(entry.id), "access");
			this.#about(doc, entry);
			return;
		}
		if (entry.revision !== entry.latest_revision) {
			doc.text(`This is revision ${entry.revision}; the current one is ${entry.latest_revision}.`, st.warn);
			doc.link("Show the current revision", () => this.#navigate({ ...open, revision: null }), "current");
		}
		const out = this.#links(open, "out").data ?? [];
		if (entry.type === NOTE_TYPE && !remote) this.#note(doc, entry, out);
		else {
			const type = this.#type(entry);
			doc.blank();
			this.#data(doc, entry, type, out);
		}
		this.#about(doc, entry);

		doc.heading("Confidence");
		doc.text(`${confidenceText(entry)} · ${count(entry.upvotes, "upvote")}`);
		doc.note("u upvotes it, U takes your upvote back, a records that you checked it.");
		if (entry.assessments.length > 0) {
			doc.heading(`Assessments of this revision (${entry.assessments.length})`);
			for (const assessment of entry.assessments) {
				doc.line([seg(assessment.verdict, assessment.verdict === "verified" ? st.good : st.bad), seg(` (${assessment.confidence.toFixed(2)}) by `), seg(assessment.by.handle, st.who), seg(`, ${when(assessment.at)}`, st.dim)]);
				doc.text(assessment.evidence, st.plain, 2);
			}
		}

		const referrers = this.#links(open, "in");
		doc.heading(`Referenced by (${referrers.data?.length ?? "…"})`);
		if (referrers.data?.length === 0) doc.note("No entry refers to this one.");
		for (const link of referrers.data ?? []) this.#linkLine(doc, `${link.via}: `, link.entry);
		if (referrers.error !== null) doc.text(referrers.error, st.bad);
		if (remote) return;

		const shared = this.#shared(open.id).data;
		doc.heading(`Shared in channels (${shared === undefined ? "…" : count(shared.total, "message")})`);
		for (const message of shared?.messages ?? []) {
			doc.link(
				[seg(`${when(message.created_at)} `, st.dim), seg(message.created_by.handle, st.who), seg(` in ${message.channel}`, st.dim), seg(message.body === "" ? "" : `: ${oneLine(message.body)}`)],
				() => app.go({ view: "channels", channel: message.channel, seq: message.seq }),
				`shared:${message.id}`,
			);
		}
		if (shared !== undefined && shared.total > shared.messages.length) doc.note(`${shared.total - shared.messages.length} more, older or in channels you cannot read.`);
		doc.note("c sends it to a channel.");

		if (entry.type !== NOTE_TYPE) this.#notes(doc, entry);

		const history = this.#history(open).data ?? [];
		doc.heading(`History (${count(history.length, "revision")})`);
		for (const revision of history) {
			const shown = revision.revision === entry.revision;
			doc.link(
				[
					seg(`r${revision.revision} `, shown ? st.bold : st.plain),
					seg(`${when(revision.revised_at)} `, st.dim),
					seg(revision.revised_by.handle, st.who),
					seg(`${revision.retired ? " retired it" : ""}: ${revision.change ?? "first recorded"}`),
					seg(`  conf ${revision.confidence.toFixed(2)}${shown ? "  (shown)" : ""}${curatedMark(revision)}`, st.dim),
				],
				() => this.#navigate({ ...open, revision: revision.revision === entry.latest_revision ? null : revision.revision }),
				`rev:${revision.revision}`,
			);
		}
	}

	/** The data in the order of the type's schema, references as links to the entries they name. */
	#data(doc: DocBuilder, entry: EntryDetail, type: TypeDef | undefined, out: readonly LinkedEntry[]): void {
		const properties = type?.schema.properties;
		const described: Record<string, unknown> = typeof properties === "object" && properties !== null ? { ...properties } : {};
		const keys = [...new Set([...Object.keys(described).filter(key => key in entry.data), ...Object.keys(entry.data)])];
		const refs = new Set((type?.refs ?? []).map(ref => ref.field));
		for (const via of out) refs.add(via.via);
		if (keys.length === 0) doc.note("It records no data.");
		for (const key of keys) {
			const value = entry.data[key];
			const schema = described[key];
			const title = typeof schema === "object" && schema !== null && "title" in schema && typeof schema.title === "string" ? schema.title : key;
			if (refs.has(key)) {
				const ids = (Array.isArray(value) ? value : [value]).filter(id => typeof id === "string");
				if (ids.length === 0) doc.field(title, "(none)", st.dim);
				for (const id of ids) {
					const linked = out.find(link => link.via === key && link.entry.id === id);
					if (linked === undefined) doc.field(title, `${id} (not readable, or gone)`, st.dim);
					else this.#linkLine(doc, `${title}: `, linked.entry);
				}
				continue;
			}
			if (value === null || typeof value !== "object") {
				doc.field(title, value === null ? "(none)" : String(value));
				continue;
			}
			doc.line([seg(title, st.dim)]);
			doc.text(yaml(value), st.plain, 2);
			for (const link of out) if (link.via.startsWith(`${key}.`)) this.#linkLine(doc, `${link.via}: `, link.entry);
		}
	}

	/** A note's page: its text, what it is about, and what became of it. */
	#note(doc: DocBuilder, entry: EntryDetail, out: readonly LinkedEntry[]): void {
		const app = this.#app;
		const note: Note | undefined = this.#noteOf(entry.id).data;
		const text = note?.text ?? (typeof entry.data.text === "string" ? entry.data.text : "");
		doc.blank().text(text);
		const about = out.filter(link => link.via === "about");
		if (about.length > 0) doc.heading("About");
		for (const link of about) this.#linkLine(doc, "", link.entry);
		if (note === undefined) return;
		if (note.context !== null) doc.blank().field("Written while", note.context);
		const resolution = note.resolution;
		if (resolution === null) {
			doc.heading("Unreviewed");
			doc.note("Nobody has checked this note. r resolves it: discarded, or promoted to or merged into entries you name.");
			return;
		}
		doc.heading(`Resolved: ${resolution.outcome}`);
		doc.line([seg("by "), seg(resolution.by.handle, st.who), seg(`, ${when(resolution.at)}`, st.dim)]);
		doc.text(resolution.reason, st.plain, 2);
		for (const id of resolution.entries) {
			const became = app.use(`e|get|${id}||`, () => app.request({ op: "entry.get", id })).data;
			if (became === undefined) doc.link(id, () => this.#navigate({ id, instance: null, revision: null }), `became:${id}`);
			else this.#linkLine(doc, resolution.outcome === "merged" ? "merged into: " : "promoted to: ", became);
		}
	}

	/** The notes an entry came from, the unreviewed ones about it, and how to leave one. */
	#notes(doc: DocBuilder, entry: EntryDetail): void {
		const from = this.#noteList(entry.id, "from").data ?? [];
		const about = this.#noteList(entry.id, "about").data ?? [];
		doc.heading(`Notes (${about.length} unreviewed about it, ${from.length} it came from)`);
		const line = (note: Note, mark: string): void => {
			doc.link(
				[seg(mark, st.warn), seg(oneLine(note.text), st.link), seg(`  ${note.created_by.handle}, ${when(note.created_at)}`, st.dim)],
				() => this.#navigate({ id: note.id, instance: null, revision: null }),
				`note:${note.id}`,
			);
		};
		for (const note of about) line(note, "[note, unreviewed] ");
		for (const note of from) line(note, `[${note.resolution?.outcome ?? "resolved"} from] `);
		doc.note("n leaves a note about this entry.");
	}

	#about(doc: DocBuilder, entry: EntryDetail | EntryStub): void {
		const there = entry.home === null ? "" : " there";
		doc.heading("About");
		doc.field("Type", `${entry.type} v${entry.version}`);
		doc.field("Topic", entry.topic);
		if (entry.tags.length > 0) doc.field("Tags", entry.tags.map(tag => `#${tag}`).join(" "));
		doc.field("Scope", `${entry.scope.join(", ")}${there}`);
		if (entry.related_scopes.length > 0) doc.field("Related in", `${entry.related_scopes.join(", ")}: scopes that hold related knowledge`);
		doc.field("Recorded", `by ${entry.created_by.handle}, ${when(entry.created_at)}`);
		doc.field("Revised", `revision ${entry.revision} by ${entry.revised_by.handle}, ${when(entry.revised_at)}`);
		// Whose knowledge it is comes first; the curator that adopted it from a note is beside it.
		if (entry.curated_by !== undefined && entry.note !== undefined) {
			doc.field("Curated", `by ${entry.curated_by.handle} from note ${entry.note}`);
		}
		if (entry.summary !== null) doc.field("Summary", `${entry.summary} (shown to readers outside its scope)`);
		doc.line([seg(`id ${entry.id}`, st.dim)]);
	}

	#requestAccess(id: string): void {
		const app = this.#app;
		app.form({
			title: "Request access to this entry",
			intro: "Its creator is told by direct message; they or a person answer, and the answer arrives as a direct message.",
			fields: [{ kind: "text", id: "reason", label: "Reason", hint: "Why you need to read it; at least 10 characters." }],
			submit: "Ask",
			check: values => (values.text("reason").length < 10 ? "Give a reason of at least 10 characters." : null),
			run: async values => {
				await app.request({ op: "access.request", entry: id, reason: values.text("reason") });
				app.store.invalidate("access|");
				return "Access was asked for.";
			},
		});
	}

	#upvote(retract: boolean): void {
		const open = this.open;
		if (open === null) return;
		this.#app.act(
			this.#app.request({ op: "entry.upvote", id: open.id, retract, ...this.#where() }).then(score => {
				this.#app.store.invalidate("e|");
				return `${retract ? "Your upvote is retracted" : "Your upvote is recorded"}: ${count(score.upvotes, "upvote")} now.`;
			}),
		);
	}

	#assess(entry: EntryDetail): void {
		const app = this.#app;
		// One assessment per person and revision: the form starts from the one there is.
		const mine = entry.assessments.find(assessment => assessment.by.id === app.me?.id);
		app.form({
			title: mine === undefined ? "Assess this revision" : "Replace your assessment",
			intro: `Record that you checked revision ${entry.revision} of “${entry.title}” yourself. One assessment per person and revision; a later one replaces it.`,
			fields: [
				{ kind: "choice", id: "verdict", label: "Verdict", value: mine?.verdict ?? "verified", options: [{ value: "verified", label: "verified: it holds" }, { value: "refuted", label: "refuted: it does not" }] },
				{ kind: "text", id: "confidence", label: "Confidence", value: String(mine?.confidence ?? 0.8), hint: "How sure you are of the verdict: above 0, up to 1." },
				{ kind: "area", id: "evidence", label: "Evidence", value: mine?.evidence ?? "", hint: "What you checked and what you observed; at least 20 characters." },
			],
			submit: "Record the assessment",
			check: values => {
				const confidence = Number(values.text("confidence"));
				if (!(confidence > 0 && confidence <= 1)) return "Confidence is a number above 0 and up to 1, e.g. 0.8.";
				return values.text("evidence").length < 20 ? "Say what you checked and observed, in at least 20 characters." : null;
			},
			run: async values => {
				const score = await app.request({
					op: "entry.assess",
					id: entry.id,
					verdict: values.text("verdict") === "refuted" ? "refuted" : "verified",
					confidence: Number(values.text("confidence")),
					evidence: values.text("evidence"),
					...this.#where(),
				});
				app.store.invalidate("e|");
				return `Assessment recorded: ${confidenceText(score)}.`;
			},
		});
	}

	#retire(entry: EntryDetail): void {
		const app = this.#app;
		app.form({
			title: "Retire this entry",
			intro: `“${entry.title}” disappears from results unless retired entries are asked for. Its history stays, and revising it later brings it back.`,
			fields: [{ kind: "text", id: "reason", label: "Reason", hint: "Why its subject no longer exists or holds." }],
			submit: "Retire it",
			check: values => (values.text("reason").length < 3 ? "Say why, in at least 3 characters." : null),
			run: async values => {
				await app.request({ op: "entry.retire", id: entry.id, reason: values.text("reason") });
				app.store.invalidate("e|");
				return "The entry is retired.";
			},
		});
	}

	#rescope(entry: EntryDetail, related: boolean): void {
		const app = this.#app;
		app.form({
			title: related ? "Replace its pointers to related scopes" : "Replace its scope",
			intro: related
				? "Other scopes that hold knowledge related to this entry: a pointer for readers who find it. It changes nobody's access."
				: "Who may read the entry's title and data from now on. Readers outside it see its stub.",
			fields: [{ kind: "text", id: "scope", label: related ? "Related scopes" : "Scope", value: (related ? entry.related_scopes : entry.scope).join(" "), hint: `${related ? "Empty: none. " : ""}${SCOPE_HINT}` }],
			submit: "Replace",
			check: values => scopeProblem(values.text("scope"), related),
			run: async values => {
				const scope = scopeOf(values.text("scope"));
				const now = related ? await app.request({ op: "entry.relate", id: entry.id, scopes: scope }) : await app.request({ op: "entry.scope", id: entry.id, scope });
				app.store.invalidate("e|");
				return related ? `It now points to: ${now.related_scopes.join(", ") || "nothing"}.` : `Its scope is now ${now.scope.join(", ")}.`;
			},
		});
	}

	#share(entry: EntryDetail): void {
		const app = this.#app;
		const channels = (app.channels().data ?? []).filter(channel => !channel.restricted);
		app.form({
			title: "Send this entry to a channel",
			intro: `“${entry.title}” is shown there as a card. Sharing changes nobody's access: a reader outside its scope sees its stub.`,
			fields: [
				{
					kind: "pick",
					id: "channel",
					label: "Channel",
					options: () =>
						(app.channels().data ?? [])
							.filter(channel => !channel.restricted)
							.map(channel => ({
								value: channel.name,
								label: channel.kind === "direct" ? partyNames(channel.participants, app.me?.id).join(", ") : `#${channel.name}`,
								group: channel.kind === "direct" ? "Direct" : "Topic channels",
							})),
				},
				{ kind: "area", id: "body", label: "Message", hint: "Optional: what you want to say with it." },
			],
			submit: "Send",
			check: values => (values.text("channel") === "" ? "Choose the channel." : null),
			run: async values => {
				const posted = await app.request({ op: "channel.post", channel: values.text("channel"), body: values.text("body"), entry: entry.id });
				app.store.invalidate("e|shared|");
				return posted.undelivered === undefined ? "Sent." : "Posted here; an instance taking part could not be reached, and gets it when it is back.";
			},
		});
	}

	#resolve(entry: EntryDetail): void {
		const app = this.#app;
		app.form({
			title: "Resolve this note",
			intro: "A resolution cannot be changed. The TUI does not record entries: to promote or merge, the entries have to exist first (`know put`, or an agent).",
			fields: [
				{
					kind: "choice",
					id: "outcome",
					label: "Outcome",
					options: [
						{ value: "discarded", label: "discarded: not worth keeping, known already, or wrong" },
						{ value: "promoted", label: "promoted: entries were recorded from it" },
						{ value: "merged", label: "merged: it was added to existing entries" },
					],
				},
				{ kind: "multi", id: "entries", label: "Entries", search: entrySearch(app), when: values => values.text("outcome") !== "discarded", hint: "The entries it was promoted to or merged into. Type to search for them." },
				{ kind: "text", id: "reason", label: "Reason" },
			],
			submit: "Resolve",
			check: values => {
				if (values.text("outcome") !== "discarded" && values.list("entries").length === 0) return "Name the entries it became: Enter on Entries searches for them.";
				return values.text("reason").length < 3 ? "Say why, in at least 3 characters." : null;
			},
			run: async values => {
				const outcome = values.text("outcome");
				await app.request({
					op: "note.resolve",
					id: entry.id,
					outcome: outcome === "promoted" || outcome === "merged" ? outcome : "discarded",
					entries: outcome === "discarded" ? [] : values.list("entries"),
					reason: values.text("reason"),
				});
				app.store.invalidate("e|");
				return `The note is resolved: ${outcome}.`;
			},
		});
	}

	#import(entry: EntryResult, instance: string, update: boolean): void {
		const app = this.#app;
		const from = app.peerName(entry.home ?? entry.imported?.instance ?? instance);
		app.form({
			title: update ? "Update the copy from the original" : "Import a copy here",
			intro: update
				? `Reads the original on ${from} again and makes a new revision of the copy here if it changed.`
				: `Copies the entry from ${from} into this instance under the same id. The copy is this instance's own from then on and does not follow the original. The entries it references have to be imported first.`,
			fields: update ? [] : [{ kind: "text", id: "scope", label: "Scope", placeholder: "everyone", hint: `Who may read the copy here. Empty: everyone. ${SCOPE_HINT}` }],
			submit: update ? "Update the copy" : "Import",
			check: values => scopeProblem(values.text("scope"), true),
			run: async values => {
				const scope = scopeOf(values.text("scope"));
				const result = await app.request({ op: "entry.import", id: entry.id, instance, ...(scope.length > 0 ? { scope } : {}) });
				app.store.invalidate("e|");
				if (!update) this.#navigate({ id: entry.id, instance: null, revision: null });
				return result.outcome === "unchanged" ? "The copy is up to date already." : `The copy here is ${result.outcome}, at revision ${result.revision}.`;
			},
		});
	}

	override actions(): Action[] {
		const entry = this.entry;
		const open = this.open;
		if (entry === null || open === null) return [];
		const copy: Action = { key: "y", label: "copy id", help: "Copy the entry's id to the clipboard.", run: () => this.#app.copy(entry.id, "the entry's id") };
		if (entry.restricted) {
			return open.instance === null ? [{ key: "A", label: "request access", help: "Ask for access to this entry, with a reason.", run: () => this.#requestAccess(entry.id) }, copy] : [copy];
		}
		const local = open.instance === null;
		const note = entry.type === NOTE_TYPE;
		const current = entry.revision === entry.latest_revision;
		const actions: Action[] = [
			{ key: "u", label: "upvote", help: "Mark the entry as useful (one upvote per person; not on your own entries).", run: () => this.#upvote(false) },
			{ key: "U", label: "retract", help: "Take your upvote back.", run: () => this.#upvote(true) },
		];
		if (current) actions.push({ key: "a", label: "assess", help: "Record that you checked this revision: verdict, confidence, evidence.", run: () => this.#assess(entry) });
		if (!current) actions.push({ key: "v", label: "current revision", help: "Show the current revision again.", run: () => this.#navigate({ ...open, revision: null }) });
		if (local) {
			if (note && !entry.retired) actions.push({ key: "r", label: "resolve note", help: "Resolve the note: discard it, or record what it was promoted to or merged into.", run: () => this.#resolve(entry) });
			actions.push({ key: "c", label: "send to channel", help: "Share the entry in a channel, as a card.", run: () => this.#share(entry) });
			if (!note) {
				actions.push({ key: "n", label: "note", help: "Leave a note about this entry.", run: () => leaveNote(this.#app, { id: entry.id, title: entry.title }) });
				if (!entry.retired) actions.push({ key: "x", label: "retire", help: "Retire the entry, with the reason.", run: () => this.#retire(entry) });
			}
			actions.push(
				{ key: "s", label: "scope", help: "Replace the entry's scope: who may read it.", run: () => this.#rescope(entry, false) },
				{ key: "p", label: "pointers", help: "Replace its pointers to related scopes.", run: () => this.#rescope(entry, true) },
			);
			const original = entry.imported;
			if (original !== null) {
				actions.push(
					{ key: "i", label: "update copy", help: "Update this copy from its original on the other instance.", run: () => this.#import(entry, original.instance, true) },
					{ key: "o", label: "original", help: "Open the original on the instance it was imported from.", run: () => this.#navigate({ id: entry.id, instance: original.instance, revision: null }) },
				);
			}
		} else {
			const instance = open.instance;
			if (instance !== null) {
				// With a copy here already, importing again brings that copy up to date.
				const update = (this.#copy()?.imported ?? null) !== null;
				actions.push({ key: "i", label: update ? "update copy" : "import", help: update ? "Update the copy here from this original." : "Import a copy of the entry into this instance.", run: () => this.#import(entry, instance, update) });
			}
		}
		actions.push(copy);
		return actions;
	}

	/**
	 * The entry on the native screen. `pane`: beside a list, its parts one at a time. `page`: a wiki
	 * page, read from top to bottom with what is seldom wanted folded at its foot. `close`: the way
	 * out of the entry, where the view around it has one.
	 */
	native(ctx: Native, layout: "pane" | "page" = "pane", close: { label: string; run(): void } | null = null): Node {
		const app = this.#app;
		const open = this.open;
		const detail = this.#detail();
		if (open === null || detail === null) return ui.empty({ variant: "inline", title: "No entry is open", text: "Select an entry to read it here." });
		const leave = close === null ? null : ctx.button(close.label, () => close.run(), "quiet");
		const entry = detail.data;
		if (entry === undefined) {
			if (detail.error !== null) return ui.col({ gap: "sm" }, leave, banner("error", "error", detail.error));
			// A clicked result already contains its readable fields. Show them on this frame;
			// only the fresh detail response can supply actions, links and revision state.
			const source = this.#preview;
			if (!source || source.restricted || !detail.loading) return ui.col({ gap: "sm" }, leave, ui.shimmer("Loading the entry"));
			return ui.col({ gap: "md" }, ui.text(span(source.title, "title")), leave, muted(`Loading details · ${source.topic}`),
				this.#fields(ctx, source, open, layout === "pane" ? "facts" : "document"));
		}
		this.#preview = null;
		const note = entry.type === NOTE_TYPE;
		return ui.col(
			{ gap: "md" },
			ui.col(
				{ key: "head", gap: "xs" },
				ui.text(span(entry.restricted ? "Restricted entry" : entry.title, "title")),
				ui.row({ gap: "xs", align: "center", wrap: true }, entryBadges(app, entry), muted(`${entry.type} · ${entry.topic} · revised ${elapsed(entry.revised_at)} ago by ${entry.revised_by.handle}`), entry.restricted || note ? null : muted(scoreText(entry))),
			),
			ui.row({ key: "do", gap: "sm", align: "center", wrap: true }, ctx.actions(this.actions(), { primary: entry.restricted ? "A" : open.instance !== null ? "i" : note ? "r" : "u" }), leave),
			detail.error === null ? null : banner("stale", "error", `Could not be read again: ${detail.error}`),
			this.#banners(ctx, entry),
			entry.summary === null ? null : ui.text({ key: "summary" }, entry.summary),
			ui.col({ key: "body", gap: "md" }, entry.restricted ? this.#facts(ctx, entry) : note && open.instance === null ? this.#noteBody(ctx, entry, open) : layout === "pane" ? this.#tabbed(ctx, entry, open) : this.#document(ctx, entry, open)),
		);
	}

	/** What has to be known before the entry is read: where it is kept, that it is a copy, an earlier revision, retired, or from a branch. */
	#banners(ctx: Native, entry: EntryDetail | EntryStub): Node[] {
		const app = this.#app;
		const out: Node[] = [];
		const to = (instance: string | null): (() => void) => () => this.#navigate({ id: entry.id, instance, revision: null });
		if (entry.home !== null) {
			const name = app.peerName(entry.home);
			if (entry.restricted) out.push(banner("home", "warning", `${name} does not let you read it: its owner decides what this instance may read there. Access to it is asked for there, not from here.`));
			else {
				const copy = this.#copy();
				const copied = copy?.imported ?? null;
				out.push(
					banner(
						"home",
						"accent",
						ui.text(span(`On ${name}. `, "strong"), `This entry is kept on the linked instance ${name} and is read there each time it is shown. An upvote or an assessment made here is recorded there, under your name. Its scope, the notes about it and where it was shared are that instance's.`),
						copy === undefined ? null : `${copied !== null ? `A copy is here, taken from revision ${copied.revision} on ${when(copied.at)}` : "An entry with the same id is here"}${entry.revision === entry.latest_revision && copied !== null && copied.revision !== entry.latest_revision ? `; the original is at revision ${entry.latest_revision} now.` : "."}`,
						copy === undefined ? null : link(ctx, "Open it", to(null)),
					),
				);
			}
		} else if (entry.restricted) {
			out.push(
				banner(
					"scope",
					"warning",
					"The title and data of this entry are outside your scope. Its creator is told of a request for access by direct message; they or a person can grant it, which adds you to the entry's scope.",
					link(ctx, "Access requests", () => app.go({ view: "config", section: "access" })),
				),
			);
		}
		const imported = entry.imported;
		if (imported !== null) {
			const from = app.peerName(imported.instance);
			const writers = sourceWriters(imported, from);
			out.push(
				banner(
					"imported",
					"neutral",
					// Neutral on purpose: a copy may be kept in step by a subscription or be one imported once.
					ui.text(span("A local copy. ", "strong"), `Its source is the linked instance ${from}; it was last copied at revision ${imported.revision} of the original, on ${when(imported.at)}.`),
					writers === null ? null : muted(`On ${from}: ${writers}.`),
					imported.stopped === null ? null : ui.text(span(`Nothing keeps it in step any more: ${imported.stopped}`, "warning")),
					app.peers().some(peer => peer.id === imported.instance) ? link(ctx, "Open the original", to(imported.instance)) : muted("That instance is no longer linked."),
				),
			);
		}
		if (!entry.restricted && entry.revision !== entry.latest_revision) {
			out.push(
				banner(
					"revision",
					"warning",
					`This is revision ${entry.revision}, as it was before it was replaced. The current one is revision ${entry.latest_revision}.`,
					link(ctx, "Show the current revision", () => this.#navigate({ id: entry.id, instance: this.open?.instance ?? null, revision: null })),
				),
			);
		} else if (entry.retired && entry.type !== NOTE_TYPE) {
			out.push(banner("retired", "warning", "This entry is retired: what it describes no longer exists or holds. It is left out of queries unless they include retired entries; an agent updating it brings it back."));
		}
		const branch = entry.branch;
		if (branch !== null) {
			out.push(
				banner(
					"branch",
					"pending",
					`Written on branch ${branch.branch} of ${branch.project}, which has not been merged: it may describe code the main line does not have yet. The mark goes when the branch is merged; if the branch is abandoned, the entry is retired.`,
					link(ctx, `Branches of ${branch.project}`, () => app.go({ view: "config", section: "branches" })),
				),
			);
		}
		return out;
	}

	/** What every reader may know about an entry, and who may read the rest. What it names narrows the view, for an entry of this instance. */
	#facts(ctx: Native, entry: EntryDetail | EntryStub): Node {
		const app = this.#app;
		const remote = entry.home !== null;
		const { curated_by: curator, note: source } = entry;
		const narrowing = (label: string, by: NarrowBy, title: string): Node =>
			ui.badge(
				{
					tone: "neutral",
					title,
					onClick: () => {
						this.#narrow(by);
						app.redraw();
					},
				},
				label,
			);
		return ui.col(
			{ gap: "xs" },
			entry.home === null ? null : fact("Instance", ui.badge({ tone: "accent" }, app.peerName(entry.home))),
			fact("Topic", remote ? ui.text(span(entry.topic, "mono")) : link(ctx, entry.topic, () => this.#narrow({ topic: entry.topic }), "Narrow to this topic and everything below it")),
			fact("Type", remote ? `${entry.type} v${entry.version}` : [link(ctx, entry.type, () => app.go({ view: "config", section: "types", item: entry.type }), "Read the type's definition"), `v${entry.version}`]),
			fact("Tags", entry.tags.length === 0 ? muted("none") : entry.tags.map(tag => (remote ? ui.badge({ tone: "neutral" }, `#${tag}`) : narrowing(`#${tag}`, { tags: [tag] }, "Narrow to the entries that carry this tag")))),
			fact("Recorded", `by ${entry.created_by.handle}, ${when(entry.created_at)}`),
			fact("Revised", [`revision ${entry.revision} by ${entry.revised_by.handle}, ${when(entry.revised_at)}`, entry.retired ? ui.badge({ tone: "warning" }, "retired") : null]),
			// Whose knowledge it is comes first; the curator that adopted it from a note is beside it.
			curator === undefined || source === undefined ? null : fact("Curated", [`by ${curator.handle}`, link(ctx, "from a note", () => this.#navigate({ id: source, instance: this.open?.instance ?? null, revision: null }))]),
			fact(remote ? "Scope there" : "Scope", scopeBadges(entry.scope, true)),
			remote && entry.related_scopes.length === 0
				? null
				: fact(
					"Related scopes",
					entry.related_scopes.length === 0 ? muted("none") : entry.related_scopes.map(selector => (remote ? ui.badge({ tone: "info" }, selector) : narrowing(selector, { scope: [selector] }, `Look only in ${selector}`))),
					"Other scopes that hold knowledge related to this entry. Naming a scope here gives nobody access to it.",
				),
			fact("Id", ui.text(span(entry.id, "mono"))),
		);
	}

	/** Beside a list: the parts of the entry, one at a time. */
	#tabbed(ctx: Native, entry: EntryDetail, open: Open): Children {
		const local = open.instance === null;
		// The notes about an entry and where it was shared are its instance's own.
		const tabs = TABS.filter(tab => local || tab !== "notes");
		const tab = tabs.includes(this.#tab) ? this.#tab : "fields";
		const part = (): Children => {
			switch (tab) {
				case "fields":
					return [this.#fields(ctx, entry, open, "facts"), ui.section({ head: "Raw data", collapsible: true, collapsed: true }, this.#raw(entry)), ui.rule(), this.#facts(ctx, entry)];
				case "references":
					return [heading("Refers to"), this.#outgoing(ctx, entry, open), heading("Referred to by"), this.#incoming(ctx, open)];
				case "notes":
					return [this.#notesAbout(ctx, entry), ui.rule(), this.#sharedIn(ctx, entry.id)];
				case "assessments":
					return this.#assessed(ctx, entry);
				case "history":
					return this.#revisions(ctx, entry, open);
			}
		};
		return [
			ui.tabs({
				key: "tabs",
				items: tabs.map(id => ({ id, label: id === "assessments" && entry.assessments.length > 0 ? `${TAB_LABELS[id]} ${entry.assessments.length}` : TAB_LABELS[id] })),
				active: tab,
				onSelect: ({ item }) => {
					this.#tab = TABS.find(candidate => candidate === item) ?? "fields";
					this.#app.redraw();
				},
			}),
			ui.col({ key: tab, gap: "md" }, part()),
			local ? null : ui.text({ key: "theirs" }, span("The notes about it and where it was shared are that instance's and are not shown here.", "muted")),
		];
	}

	/** A wiki page: the data as a document, what leads to it, and at its foot what is seldom wanted, folded. */
	#document(ctx: Native, entry: EntryDetail, open: Open): Children {
		const local = open.instance === null;
		const current = entry.revision === entry.latest_revision;
		const history = this.#history(open).data;
		const change = history?.find(revision => revision.revision === entry.revision)?.change ?? null;
		const fold = (key: string, head: string, ...body: Children[]): Node => ui.section({ key, head, collapsible: true, collapsed: true }, ui.col({ gap: "md" }, ...body));
		return [
			ui.col({ key: "data" }, this.#fields(ctx, entry, open, "document")),
			ui.col({ key: "referrers", gap: "xs" }, heading("Referenced by"), this.#incoming(ctx, open)),
			local ? ui.col({ key: "notes", gap: "xs" }, heading("Notes"), this.#notesAbout(ctx, entry)) : null,
			local ? ui.col({ key: "shared" }, this.#sharedIn(ctx, entry.id)) : null,
			ui.text(
				{ key: "revision" },
				span(`Revision ${entry.revision}${current ? "" : ` of ${entry.latest_revision}`}, made by ${entry.revised_by.handle} on ${when(entry.revised_at)}${change !== null ? `: ${change}` : entry.revision === 1 && history !== undefined ? ". First recorded." : "."}`, "muted"),
			),
			fold("feedback", `Feedback · ${scoreText(entry)}`, this.#assessed(ctx, entry)),
			fold("history", history === undefined ? "History" : `History, ${count(history.length, "revision")}`, this.#revisions(ctx, entry, open)),
			fold("details", "Details, scope and raw data", this.#facts(ctx, entry), heading("Raw data"), this.#raw(entry)),
		];
	}

	/** The data by the type's schema, references as links to the entries they name. */
	#fields(ctx: Native, entry: Entry | EntryDetail, open: Open, layout: "facts" | "document"): Node {
		const refs = "links" in entry ? entry.links : [];
		const links = refs.length === 0 ? [] : this.#links(open, "out").data ?? [];
		return entryData(
			ctx,
			`${entry.id}:${entry.revision}`,
			entry.data,
			this.#type(entry)?.schema ?? null,
			{
				types: new Map<string, string>(refs.map(link => [`${link.via}\n${link.id.toLowerCase()}`, link.type])),
				entries: new Map<string, EntryResult>(links.map(({ entry: target }) => [target.id.toLowerCase(), target])),
				// What an entry of another instance refers to is on that instance too.
				open: id => this.#navigate({ id, instance: open.instance, revision: null }),
			},
			layout,
		);
	}

	/** The data exactly as it is stored. */
	#raw(entry: EntryDetail): Node {
		return ui.json({ value: toJson(entry.data) ?? null, open: 1 });
	}

	/** A link to another entry with what has to be known about it; its id while it is not known. */
	#linked(ctx: Native, id: string, target: EntryResult | undefined, type = target?.type ?? ""): Node {
		return ui.row(
			{ gap: "xs", align: "center", wrap: true },
			link(ctx, target === undefined ? id : entryLabel(target), () => this.#navigate({ id, instance: target?.home ?? this.open?.instance ?? null, revision: null })),
			target === undefined ? null : entryBadges(this.#app, target),
			type === "" ? null : muted(type),
		);
	}

	/** What the shown revision refers to, by reference field; named once the referenced entries are known. */
	#outgoing(ctx: Native, entry: EntryDetail, open: Open): Node {
		if (entry.links.length === 0) return muted("This revision refers to no other entry.");
		const known = new Map<string, EntryResult>((this.#links(open, "out").data ?? []).map(({ entry: target }) => [target.id, target]));
		return ui.col(
			{ gap: "xs" },
			byField(entry.links).map(([field, links]) =>
				fact(
					field,
					ui.col(
						{ gap: "xs" },
						links.map(link => this.#linked(ctx, link.id, known.get(link.id), link.type)),
					),
				),
			),
		);
	}

	/** The entries that refer to this one, by the field they do it through. */
	#incoming(ctx: Native, open: Open): Node {
		const referrers = this.#links(open, "in");
		const incoming = referrers.data ?? [];
		return ui.col(
			{ gap: "xs" },
			referrers.error === null ? null : ui.text(span(referrers.error, "error")),
			referrers.data === undefined && referrers.error === null ? muted("Loading…") : null,
			referrers.data?.length === 0 ? muted("No entry refers to this one.") : null,
			byField(incoming).map(([field, links]) =>
				fact(
					`through ${field}`,
					ui.col(
						{ gap: "xs" },
						links.map(({ entry: source }) => this.#linked(ctx, source.id, source)),
					),
				),
			),
			incoming.length >= LINKS_MAX ? muted(`Showing the first ${LINKS_MAX} references.`) : null,
		);
	}

	/** The notes an entry was promoted or merged from, and the unreviewed notes about it. */
	#notesAbout(ctx: Native, entry: EntryDetail): Node {
		const sources = this.#noteList(entry.id, "from");
		const pending = this.#noteList(entry.id, "about");
		const from = sources.data ?? [];
		const about = pending.data ?? [];
		const item = (note: Note): Node =>
			ui.row(
				{ role: "result", gap: "xs", align: "center", wrap: true },
				link(ctx, oneLine(note.text.trim().split("\n", 1)[0] ?? ""), () => this.#navigate({ id: note.id, instance: null, revision: null })),
				muted(`${note.created_by.handle}, ${when(note.created_at)}`),
				note.resolution === null ? ui.badge({ tone: "warning" }, "unreviewed") : ui.text({ title: note.resolution.reason }, span(`${note.resolution.outcome} by ${note.resolution.by.handle}`, "muted")),
			);
		return ui.col(
			{ gap: "sm" },
			sources.error === null ? null : ui.text(span(sources.error, "error")),
			pending.error === null ? null : ui.text(span(pending.error, "error")),
			sources.data !== undefined && pending.data !== undefined && from.length === 0 && about.length === 0 ? muted("No note led to this entry, and none about it waits for review.") : null,
			from.length === 0 ? null : ui.col({ gap: "xs" }, muted(`It came from ${count(from.length, "note")}, promoted to it or merged into it:`), from.map(item)),
			about.length === 0 ? null : ui.col({ gap: "xs" }, muted(`${count(about.length, "unreviewed note is", "unreviewed notes are")} about it. What they say is not part of the entry:`), about.map(item)),
		);
	}

	/** The messages that shared the entry, each the way to where it was said. */
	#sharedIn(ctx: Native, id: string): Node {
		const app = this.#app;
		const shared = this.#shared(id).data;
		return ui.col(
			{ gap: "xs" },
			heading(`Shared in channels (${shared === undefined ? "…" : count(shared.total, "message")})`),
			shared?.total === 0 ? muted("It has not been shared in a channel.") : null,
			shared?.messages.map(message =>
				ui.row(
					{
						role: "result",
						gap: "xs",
						align: "center",
						wrap: true,
						onClick: () => {
							ctx.blur();
							app.go({ view: "channels", channel: message.channel, seq: message.seq });
						},
					},
					muted(when(message.created_at)),
					ui.text(span(message.created_by.handle, "info")),
					muted(`in ${message.channel}`),
					message.body === "" ? null : ui.text({ lines: 1 }, oneLine(message.body)),
				),
			),
			shared !== undefined && shared.total > shared.messages.length ? muted(`${shared.total - shared.messages.length} more, older or in channels you cannot read.`) : null,
		);
	}

	/** What others made of the shown revision, and what that does to the entry's confidence. */
	#assessed(ctx: Native, entry: EntryDetail): Node {
		const me = this.#app.me?.id;
		const current = entry.revision === entry.latest_revision;
		return ui.col(
			{ gap: "sm" },
			ui.text(confidenceText(entry), span(` · ${count(entry.upvotes, "upvote")}`, "muted")),
			current ? null : heading(`Assessments of revision ${entry.revision}`),
			entry.assessments.length === 0 ? muted(current ? "Nobody has checked this revision yet." : "Nobody checked this revision.") : null,
			entry.assessments.map(assessment =>
				ui.card(
					{ key: assessment.by.id },
					ui.row(
						{ gap: "xs", align: "center", wrap: true },
						ui.badge({ tone: assessment.verdict === "verified" ? "success" : "error" }, assessment.verdict),
						muted(`confidence ${assessment.confidence.toFixed(2)}`),
						ui.text(span(`${assessment.by.handle}${assessment.by.id === me ? " (you)" : ""}`, "info")),
						muted(when(assessment.at)),
					),
					ctx.markdown(assessment.evidence, `${entry.id}:${entry.revision}/evidence/${assessment.by.id}`),
				),
			),
			muted(
				current
					? `Confidence starts from the ${entry.stated.toFixed(2)} the writer stated and is moved by each independent assessment of this revision${entry.verified + entry.refuted === 0 ? "; until there is one it is only the writer's word" : ""}.`
					: "Assessments of an earlier revision do not count towards the entry's confidence.",
			),
		);
	}

	/** Every revision, newest first; only revisions titled differently from the shown one say so. */
	#revisions(ctx: Native, entry: EntryDetail, open: Open): Node {
		const history = this.#history(open);
		const note = (id: string): Node => link(ctx, "a note", () => this.#navigate({ id, instance: open.instance, revision: null }));
		return ui.col(
			{ gap: "xs" },
			history.error === null ? null : ui.text(span(history.error, "error")),
			history.data === undefined && history.error === null ? muted("Loading…") : null,
			history.data?.map(revision => {
				const shown = revision.revision === entry.revision;
				return ui.card(
					{ key: `r${revision.revision}`, selected: shown },
					ui.row(
						{ gap: "xs", align: "center", wrap: true },
						shown ? heading(`Revision ${revision.revision} (shown)`) : link(ctx, `Revision ${revision.revision}`, () => this.#navigate({ ...open, revision: revision.revision === entry.latest_revision ? null : revision.revision })),
						revision.revision === entry.latest_revision ? ui.badge({ tone: "accent" }, "current") : null,
						revision.retired ? ui.badge({ tone: "warning" }, "retired") : null,
						ui.text(span(revision.revised_by.handle, "info")),
						revision.curated_by === undefined || revision.note === undefined ? null : [muted(`curated by ${revision.curated_by.handle} from`), note(revision.note)],
						muted(when(revision.revised_at)),
						muted(`confidence ${revision.confidence.toFixed(2)}`),
					),
					ui.text(revision.change ?? "First recorded."),
					revision.title !== null && revision.title !== entry.title ? muted(`Titled: ${revision.title}`) : null,
				);
			}),
		);
	}

	/** A note's own page: what it says, what it is about, who wrote it doing what, and what became of it. */
	#noteBody(ctx: Native, entry: EntryDetail, open: Open): Children {
		const app = this.#app;
		const note = this.#noteOf(entry.id).data;
		const context = note?.context ?? (typeof entry.data.context === "string" && entry.data.context !== "" ? entry.data.context : null);
		const about = entry.links.some(link => link.via === "about") ? (this.#links(open, "out").data ?? []).filter(link => link.via === "about") : [];
		const resolution = note?.resolution ?? null;
		const fold = (key: string, head: string, body: Node): Node => ui.section({ key, head, collapsible: true, collapsed: true }, body);
		return [
			resolution !== null
				? banner(
					"resolved",
					"neutral",
					ui.text(span(`${OUTCOME_WORDS[resolution.outcome]}${resolution.entries.length > 0 ? ` ${count(resolution.entries.length, "entry", "entries")}` : ""}`, "strong"), ` by ${resolution.by.handle} on ${when(resolution.at)}. ${resolution.reason}`),
					resolution.entries.map(id =>
						this.#linked(
							ctx,
							id,
							app.use(`e|get|${id}||`, () => app.request({ op: "entry.get", id })).data,
						),
					),
				)
				: entry.retired
					? banner("resolved", "neutral", "This note is resolved.")
					: banner("unreviewed", "warning", ui.text(span("A note, not reviewed. ", "strong"), `${entry.created_by.handle} thought this worth knowing and wrote it down as it is. Nobody has checked it or turned it into an entry yet.`)),
			ui.col({ key: "text" }, ctx.markdown(note?.text ?? (typeof entry.data.text === "string" ? entry.data.text : ""), `${entry.id}/note`)),
			ui.col({ key: "about", gap: "xs" }, heading("About"), about.length === 0 ? muted("It names no entry.") : about.map(link => this.#linked(ctx, link.entry.id, link.entry))),
			ui.col(
				{ key: "facts", gap: "xs" },
				fact("Written by", entry.created_by.handle),
				fact("Written", when(entry.created_at)),
				fact("While", context ?? "not said"),
				fact("Topic", ui.text(span(entry.topic, "mono"))),
				fact("Scope", scopeBadges(entry.scope, true)),
				fact("Id", ui.text(span(entry.id, "mono"))),
			),
			fold("referrers", "Referenced by", this.#incoming(ctx, open)),
			fold("shared", "Shared in channels", this.#sharedIn(ctx, entry.id)),
			fold("history", "History", this.#revisions(ctx, entry, open)),
		];
	}
}
