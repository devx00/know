/** One entry, read in a pane: its data by its type's schema, what is known about it, and everything that can be done to it. */
import type { EntryDetail, EntryResult, EntryStub, LinkedEntry, Note, TypeDef } from "@know/protocol";
import { confidenceText, count, curatedMark, partyNames, sourceWriters, when, yaml } from "../../format.ts";
import { type App, docFor, SCOPE_HINT, scopeOf, scopeProblem } from "../app.ts";
import type { Choice } from "../forms.ts";
import { entryLabel, entryMarks, NOTE_TYPE } from "../show.ts";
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
	readonly #doc = new Doc();
	readonly #app: App;
	/** Shows another entry in this pane's place: a reference was followed. */
	readonly #navigate: (open: Open) => void;

	constructor(app: App, navigate: (open: Open) => void) {
		super();
		this.#app = app;
		this.#navigate = navigate;
	}

	show(open: Open | null): void {
		const same = open !== null && this.open !== null && open.id === this.open.id && open.instance === this.open.instance && open.revision === this.open.revision;
		this.open = open;
		if (!same) this.#doc.toStart();
	}

	#where(): { instance?: string } {
		return this.open?.instance === null || this.open === null ? {} : { instance: this.open.instance };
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
			doc.text(`A copy of an entry on ${from}, of its revision ${entry.imported.revision}, imported ${when(entry.imported.at)}. It does not follow the original.`, st.accent);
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
		const out = app.use(`e|out|${open.id}|${open.instance ?? ""}`, () => app.request({ op: "entry.links", id: open.id, direction: "out", limit: LINKS_MAX, ...this.#where() })).data ?? [];
		if (entry.type === NOTE_TYPE && !remote) this.#note(doc, entry, out);
		else {
			// A type of another instance is known here only if it is defined here too; without it the data is shown as it is stored.
			const type = app.use(`types|get|${entry.type}|${entry.version}`, () => app.request({ op: "type.get", name: entry.type, version: entry.version })).data;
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

		const referrers = app.use(`e|in|${open.id}|${open.instance ?? ""}`, () => app.request({ op: "entry.links", id: open.id, direction: "in", limit: LINKS_MAX, ...this.#where() }));
		doc.heading(`Referenced by (${referrers.data?.length ?? "…"})`);
		if (referrers.data?.length === 0) doc.note("No entry refers to this one.");
		for (const link of referrers.data ?? []) this.#linkLine(doc, `${link.via}: `, link.entry);
		if (referrers.error !== null) doc.text(referrers.error, st.bad);
		if (remote) return;

		const shared = app.use(`e|shared|${open.id}`, () => app.request({ op: "entry.shared", id: open.id, limit: SHARED_LIMIT })).data;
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

		const history = app.use(`e|hist|${open.id}`, () => app.request({ op: "entry.history", id: open.id })).data ?? [];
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
		const note: Note | undefined = app.use(`e|note|${entry.id}`, () => app.request({ op: "note.get", id: entry.id })).data;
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
		const app = this.#app;
		const from = app.use(`e|notes|from|${entry.id}`, () => app.request({ op: "note.list", status: "resolved", entry: entry.id })).data ?? [];
		const about = app.use(`e|notes|about|${entry.id}`, () => app.request({ op: "note.list", status: "pending", about: entry.id })).data ?? [];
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
		app.form({
			title: "Assess this revision",
			intro: `Record that you checked revision ${entry.revision} of “${entry.title}” yourself. One assessment per person and revision; a later one replaces it.`,
			fields: [
				{ kind: "choice", id: "verdict", label: "Verdict", options: [{ value: "verified", label: "verified: it holds" }, { value: "refuted", label: "refuted: it does not" }] },
				{ kind: "text", id: "confidence", label: "Confidence", value: "0.8", hint: "How sure you are of the verdict: above 0, up to 1." },
				{ kind: "area", id: "evidence", label: "Evidence", hint: "What you checked and what you observed; at least 20 characters." },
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
			if (instance !== null) actions.push({ key: "i", label: "import", help: "Import a copy of the entry into this instance.", run: () => this.#import(entry, instance, false) });
		}
		actions.push(copy);
		return actions;
	}
}
