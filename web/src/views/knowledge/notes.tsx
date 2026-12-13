/** Notes in the Knowledge view: how many are hidden, a note's own page, the notes an entry came from, and leaving and resolving one. */
import type { EntryDetail, Note, NoteResolution } from "@know/protocol";
import { useMutation } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { useEntry, useEntryChanged, useEntryRescoped, useGroups } from "../../data.ts";
import { count, fullTime } from "../../format.ts";
import { useKnowd } from "../../knowd.tsx";
import { Markdown, plainText } from "../../markdown.tsx";
import { ScopeChips, ScopeEditor, ScopeField, scopeProblem, splitLines } from "../../scope.tsx";
import { Problem, QueryNote, Time } from "../../ui.tsx";
import { type Attached, EntryPicker } from "../channels/share.tsx";
import { useNav } from "./place.ts";
import { entryLabel, useNote, useNoteStatus, useNotes, useNotesMatching, useOutLinks } from "./queries.ts";

const TEXT_MAX = 8000;
const REASON_MIN = 3;
const REASON_MAX = 1000;
/** The most entries a resolution names. */
const ENTRIES_MAX = 50;

type Outcome = NoteResolution["outcome"];
const OUTCOMES: { outcome: Outcome; label: string; means: string }[] = [
	{ outcome: "discarded", label: "Discard", means: "It repeats what is known, can be read off the code or the docs, or is wrong." },
	{ outcome: "promoted", label: "Promoted", means: "Proper entries were recorded from it. Name them." },
	{ outcome: "merged", label: "Merged", means: "What it says was added to existing entries. Name them." },
];
const OUTCOME_WORDS: Record<Outcome, string> = {
	discarded: "Discarded",
	promoted: "Promoted to",
	merged: "Merged into",
};

/** The first line of a note's text, which is what it is listed by. */
function firstLine(text: string): string {
	return plainText(text.split("\n", 1)[0] ?? "") || "Empty note";
}

/**
 * Under the filters: how many notes they also match while notes are hidden, with one click to
 * show them; what a note is while they are shown; and the way to leave one.
 */
export function NotesLine() {
	const { spot, narrowed } = useNav();
	const { find } = spot;
	const matching = useNotesMatching(find);
	const status = useNoteStatus();
	const [writing, setWriting] = useState(false);
	const hidden = find.notes === "exclude" ? (matching.data?.count ?? 0) : 0;
	const pending = status.data?.pending ?? 0;
	return (
		<div className="knowledge-notes">
			<p className="knowledge-notes-line" role="status">
				{find.notes === "exclude" ? (
					hidden > 0 && (
						<span>
							<strong>
								{count(hidden, "note")} not shown also {hidden === 1 ? "matches" : "match"}.
							</strong>{" "}
							<a href={narrowed({ notes: "include" })}>Show {hidden === 1 ? "it" : "them"}</a>
							{" · "}
							<a href={narrowed({ notes: "only" })}>Only notes</a>
						</span>
					)
				) : (
					<span>
						{find.notes === "only" ? "Only notes are listed." : "Notes are listed with the entries."} A note is what someone
						thought worth knowing, in their own words: nobody has reviewed it.{" "}
						{pending > 0 && status.data?.oldest
							? `${count(pending, "note waits", "notes wait")} for review, the oldest since ${fullTime(status.data.oldest)}. `
							: "None waits for review. "}
						{!find.retired && (
							<>
								Resolved notes are retired: <a href={narrowed({ retired: true })}>show those too</a>.{" "}
							</>
						)}
						<a href={narrowed({ notes: "exclude" })}>Hide notes</a>
					</span>
				)}
				<button type="button" className="knowledge-link" aria-expanded={writing} onClick={() => setWriting(open => !open)}>
					Leave a note
				</button>
			</p>
			<Problem error={matching.error} />
			{writing && <NoteForm onDone={() => setWriting(false)} />}
		</div>
	);
}

/**
 * Leaves a note, about `about` when given. `context` says what the person was looking at, which
 * an agent's client fills in for it.
 */
export function NoteForm({ about, context, onDone }: { about?: string; context?: string; onDone?(): void }) {
	const { connection } = useKnowd();
	const nav = useNav();
	const changed = useEntryChanged();
	const groups = useGroups();
	const [text, setText] = useState("");
	// What the daemon would default to for a person, shown so that it is a choice rather than a surprise.
	const [scopeText, setScopeText] = useState("*");
	const scope = splitLines(scopeText);
	const problem = (text.trim() === "" ? "Say what is worth knowing." : null) ?? scopeProblem(scope, groups.data);
	const add = useMutation({
		mutationFn: () =>
			connection.request({
				op: "note.add",
				text: text.trim(),
				about: about === undefined ? [] : [about],
				context: context ?? "Written by hand in the web UI.",
				scope,
			}),
		onSuccess: note => {
			changed(note.id);
			setText("");
		},
	});
	return (
		<form
			className="knowledge-form"
			noValidate
			onSubmit={event => {
				event.preventDefault();
				if (problem === null) add.mutate();
			}}
		>
			<p className="hint">
				A note is the quick way to add what you know: plain text, no type or topic. It stays out of searches unless they ask
				for notes, until someone reviews it and turns it into an entry, merges it into one, or discards it. Worth a note:
				what another agent would get wrong or lose real time over a month from now, and could not read off the code or the
				docs.
			</p>
			<label>
				Note
				<textarea
					rows={4}
					maxLength={TEXT_MAX}
					value={text}
					onChange={event => setText(event.target.value)}
					placeholder="What is worth knowing. The first line serves as its title."
				/>
			</label>
			<details className="scope-edit">
				<summary>Who may read it: {scope.join(", ") || "nobody"}</summary>
				<ScopeField text={scopeText} onChange={setScopeText} groups={groups.data} />
			</details>
			<div className="actions">
				<button type="submit" disabled={problem !== null || add.isPending}>
					Leave note
				</button>
				{onDone && (
					<button type="button" className="quiet" onClick={onDone}>
						Close
					</button>
				)}
				{add.data && (
					<span className="hint">
						Left. <a href={nav.entry(add.data.id)}>Open it</a>
					</span>
				)}
			</div>
			<Problem error={groups.error} />
			<Problem error={add.error} />
		</form>
	);
}

/** One note in a list of them: its first line, who wrote it and what became of it. */
function NoteItem({ note }: { note: Note }) {
	const nav = useNav();
	return (
		<li>
			<div className="knowledge-byline">
				<a href={nav.entry(note.id)}>{firstLine(note.text)}</a>
				<span className="who">{note.created_by.handle}</span>
				<Time at={note.created_at} />
				{note.resolution ? (
					<span title={note.resolution.reason}>
						{note.resolution.outcome} by {note.resolution.by.handle}
					</span>
				) : (
					<span className="note-mark">unreviewed</span>
				)}
			</div>
		</li>
	);
}

/** On an entry: the notes it was promoted or merged from, the unreviewed notes about it, and the form to leave one about it. */
export function EntryNotes({ entry }: { entry: EntryDetail }) {
	const sources = useNotes({ entry: entry.id, status: "resolved" });
	const pending = useNotes({ about: entry.id, status: "pending" });
	const from = sources.data ?? [];
	const about = pending.data ?? [];
	return (
		<>
			<QueryNote query={sources} />
			<Problem error={pending.error} />
			{sources.data && pending.data && from.length === 0 && about.length === 0 && (
				<p className="note">No note led to this entry, and none about it waits for review.</p>
			)}
			{from.length > 0 && (
				<>
					<p className="hint">It came from {count(from.length, "note")}, promoted to it or merged into it:</p>
					<ul className="knowledge-cards">
						{from.map(note => (
							<NoteItem key={note.id} note={note} />
						))}
					</ul>
				</>
			)}
			{about.length > 0 && (
				<>
					<p className="hint">
						{count(about.length, "unreviewed note is", "unreviewed notes are")} about it. What they say is not part of the
						entry:
					</p>
					<ul className="knowledge-cards">
						{about.map(note => (
							<NoteItem key={note.id} note={note} />
						))}
					</ul>
				</>
			)}
			<details className="scope-edit">
				<summary>Leave a note about this entry</summary>
				<NoteForm about={entry.id} context={`Written by hand in the web UI, while reading "${entry.title}".`} />
			</details>
		</>
	);
}

/** The entries a note or its resolution names, each a link; ids until their titles are known. */
function EntryLinks({ ids, titles }: { ids: readonly string[]; titles: ReadonlyMap<string, string> }) {
	const nav = useNav();
	return (
		<ul className="knowledge-note-entries">
			{ids.map(id => (
				<li key={id}>
					<a href={nav.entry(id)}>{titles.get(id) ?? <span className="mono">{id}</span>}</a>
				</li>
			))}
		</ul>
	);
}

/** What became of a resolved note: the outcome, who decided and why, and the entries it led to. */
function Resolution({ entry }: { entry: EntryDetail }) {
	const note = useNote(entry.id);
	const resolution = note.data?.resolution ?? null;
	if (resolution === null) return <QueryNote query={note} empty="This note is resolved." />;
	return (
		<div className="knowledge-banner" role="status">
			<p>
				<strong>
					{OUTCOME_WORDS[resolution.outcome]}
					{resolution.entries.length > 0 && ` ${count(resolution.entries.length, "entry", "entries")}`}
				</strong>{" "}
				by {resolution.by.handle} on {fullTime(resolution.at)}. {resolution.reason}
			</p>
			{resolution.entries.length > 0 && (
				<ul className="knowledge-note-entries">
					{resolution.entries.map(id => (
						<li key={id}>
							<ResolvedEntry id={id} />
						</li>
					))}
				</ul>
			)}
		</div>
	);
}

/** An entry a note led to, by its title once it is read. */
function ResolvedEntry({ id }: { id: string }) {
	const nav = useNav();
	const entry = useEntry(id, null).data;
	const label = entry === undefined ? null : entry.restricted ? (entry.summary ?? "Restricted entry") : entry.title;
	return <a href={nav.entry(id)}>{label ?? <span className="mono">{id}</span>}</a>;
}

/**
 * A note's own page: what it says, what it is about, who wrote it doing what, and what became of
 * it or the form to decide that. `heading`: the title's element, which differs between the pane
 * and the wiki page.
 */
export function NoteBody({ entry, heading }: { entry: EntryDetail; heading(title: string): ReactNode }) {
	const { connection } = useKnowd();
	const rescoped = useEntryRescoped();
	const linked = useOutLinks(entry.id);
	const { text, context } = entry.data;
	const about = entry.links.filter(link => link.via === "about").map(link => link.id);
	const titles = new Map<string, string>(linked.data?.map(({ entry: target }) => [target.id, entryLabel(target)]));
	return (
		<>
			{heading(entry.title)}
			{entry.retired ? (
				<Resolution entry={entry} />
			) : (
				<p className="knowledge-banner" role="status">
					<strong>A note, not reviewed.</strong> {entry.created_by.handle} thought this worth knowing and wrote it down as it
					is. Nobody has checked it or turned it into an entry yet.
				</p>
			)}
			<Markdown text={typeof text === "string" ? text : ""} className="knowledge-note-text" />

			<h3>About</h3>
			{about.length === 0 ? <p className="note">It names no entry.</p> : <EntryLinks ids={about} titles={titles} />}
			<Problem error={linked.error} />

			<dl className="knowledge-facts">
				<dt>Written by</dt>
				<dd>{entry.created_by.handle}</dd>
				<dt>Written</dt>
				<dd>{fullTime(entry.created_at)}</dd>
				<dt>While</dt>
				<dd>{typeof context === "string" && context !== "" ? context : "not said"}</dd>
				<dt>Topic</dt>
				<dd className="mono">{entry.topic}</dd>
				<dt>Scope</dt>
				<dd>
					<ScopeChips scope={entry.scope} />
				</dd>
				<dt>Id</dt>
				<dd className="mono">{entry.id}</dd>
			</dl>
			{!entry.retired && (
				<>
					<ScopeEditor
						scope={entry.scope}
						save={async scope => rescoped(await connection.request({ op: "entry.scope", id: entry.id, scope }))}
					/>
					<ResolveForm id={entry.id} />
				</>
			)}
		</>
	);
}

/** Resolves a pending note by hand: discards it, or says which entries it was promoted to or merged into. */
function ResolveForm({ id }: { id: string }) {
	const { connection } = useKnowd();
	const changed = useEntryChanged();
	const [outcome, setOutcome] = useState<Outcome>("discarded");
	const [entries, setEntries] = useState<Attached[]>([]);
	const [picking, setPicking] = useState(false);
	const [reason, setReason] = useState("");
	const named = outcome === "discarded" ? [] : entries;
	const problem =
		(outcome !== "discarded" && named.length === 0 ? "Name at least one entry." : null) ??
		(reason.trim().length < REASON_MIN ? "Give a reason." : null);
	const resolve = useMutation({
		mutationFn: () =>
			connection.request({ op: "note.resolve", id, outcome, entries: named.map(entry => entry.id), reason: reason.trim() }),
		onSuccess: () => changed(id),
	});
	return (
		<form
			className="knowledge-form"
			noValidate
			onSubmit={event => {
				event.preventDefault();
				if (problem === null) resolve.mutate();
			}}
		>
			<h3>Resolve this note</h3>
			<p className="hint">
				Reviewing a note ends it: it is retired, with what became of it. That cannot be changed afterwards. The web UI does
				not record entries, so to promote a note, record the entry first (an agent, or <code>know put</code>) and name it
				here.
			</p>
			<fieldset>
				<legend>What became of it</legend>
				{OUTCOMES.map(option => (
					<label key={option.outcome} className="choice" title={option.means}>
						<input type="radio" name="outcome" checked={outcome === option.outcome} onChange={() => setOutcome(option.outcome)} />
						{option.label}
						<span className="hint">{option.means}</span>
					</label>
				))}
			</fieldset>
			{outcome !== "discarded" && (
				<div className="knowledge-note-named">
					{entries.length > 0 && (
						<ul className="knowledge-note-entries">
							{entries.map(entry => (
								<li key={entry.id}>
									{entry.label}{" "}
									<button type="button" className="quiet" onClick={() => setEntries(entries.filter(other => other.id !== entry.id))}>
										Remove
									</button>
								</li>
							))}
						</ul>
					)}
					{picking ? (
						<EntryPicker
							onPick={entry => {
								setEntries(current => (current.some(other => other.id === entry.id) ? current : [...current, entry]));
								setPicking(false);
							}}
							onCancel={() => setPicking(false)}
						/>
					) : (
						<button type="button" disabled={entries.length >= ENTRIES_MAX} onClick={() => setPicking(true)}>
							{entries.length === 0 ? "Name an entry" : "Name another entry"}
						</button>
					)}
				</div>
			)}
			<label>
				Reason
				<textarea
					rows={2}
					maxLength={REASON_MAX}
					value={reason}
					onChange={event => setReason(event.target.value)}
					placeholder={outcome === "discarded" ? "Why it is not worth keeping." : "What of it went where."}
				/>
			</label>
			<div className="actions">
				<button type="submit" disabled={problem !== null || resolve.isPending}>
					{outcome === "discarded" ? "Discard note" : "Resolve note"}
				</button>
				{problem !== null && <span className="hint">{problem}</span>}
			</div>
			<Problem error={resolve.error} />
		</form>
	);
}
