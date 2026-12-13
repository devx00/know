/** Notes in the Knowledge view: how many are hidden, a note's own page, the notes an entry came from, and leaving and resolving one. */
import type { EntryDetail, Note, NoteResolution } from "@know/protocol";
import { Alert, Anchor, Badge, Button, Card, Group, Modal, Radio, Stack, Text, Textarea } from "@mantine/core";
import { IconInfoCircle, IconNote } from "@tabler/icons-react";
import { useMutation } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { preview, Prose } from "../../boundary.tsx";
import { useEntry, useEntryChanged, useGroups } from "../../data.ts";
import { count, fullTime } from "../../format.ts";
import { useKnowd } from "../../knowd.tsx";
import { scopeProblem, splitLines } from "../../scope.tsx";
import { Time } from "../../ui.tsx";
import { type Attached, EntryPicker } from "../channels/share.tsx";
import { Fault, Field, QueryState, ScopeBadges, ScopeInput } from "../tasks/parts.tsx";
import { ScopeChange } from "./rescope.tsx";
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
	return preview(text.split("\n", 1)[0] ?? "") || "Empty note";
}

/** The page's one primary action: leaving a note, in a dialogue of its own. */
export function LeaveNote() {
	const [writing, setWriting] = useState(false);
	return (
		<>
			<Button leftSection={<IconNote size={16} />} onClick={() => setWriting(true)}>
				Leave a note
			</Button>
			<Modal opened={writing} onClose={() => setWriting(false)} title={<Text fw={700}>Leave a note</Text>} size="lg" padding="lg">
				<NoteForm onDone={() => setWriting(false)} />
			</Modal>
		</>
	);
}

/**
 * Under the filters: how many notes they also match while notes are hidden, with one click to
 * show them, and what a note is while they are shown.
 */
export function NotesLine() {
	const { spot, narrowed } = useNav();
	const { find } = spot;
	const matching = useNotesMatching(find);
	const status = useNoteStatus();
	const hidden = find.notes === "exclude" ? (matching.data?.count ?? 0) : 0;
	const pending = status.data?.pending ?? 0;
	if (find.notes === "exclude" && hidden === 0) return <Fault error={matching.error} />;
	return (
		<Stack gap="xs">
			<Alert variant="light" color="gray" icon={<IconInfoCircle size={18} />} py="xs" role="status">
				{find.notes === "exclude" ? (
					<Group gap="xs" wrap="wrap">
						<Text size="sm" fw={600}>
							{count(hidden, "note")} not shown also {hidden === 1 ? "matches" : "match"}.
						</Text>
						<Anchor size="sm" href={narrowed({ notes: "include" })}>
							Show {hidden === 1 ? "it" : "them"}
						</Anchor>
						<Anchor size="sm" href={narrowed({ notes: "only" })}>
							Only notes
						</Anchor>
					</Group>
				) : (
					<Group gap="xs" wrap="wrap">
						<Text size="sm">
							{find.notes === "only" ? "Only notes are listed." : "Notes are listed with the entries."} A note is what someone
							thought worth knowing, in their own words: nobody has reviewed it.{" "}
							{pending > 0 && status.data?.oldest
								? `${count(pending, "note waits", "notes wait")} for review, the oldest since ${fullTime(status.data.oldest)}.`
								: "None waits for review."}
						</Text>
						{!find.retired && (
							<Anchor size="sm" href={narrowed({ retired: true })}>
								Resolved notes are retired: show those too
							</Anchor>
						)}
						<Anchor size="sm" href={narrowed({ notes: "exclude" })}>
							Hide notes
						</Anchor>
					</Group>
				)}
			</Alert>
			<Fault error={matching.error} />
		</Stack>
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
			noValidate
			onSubmit={event => {
				event.preventDefault();
				if (problem === null) add.mutate();
			}}
		>
			<Stack gap="sm">
				<Text size="xs" c="dimmed">
					A note is the quick way to add what you know: plain text, no type or topic. It stays out of searches unless they ask for
					notes, until someone reviews it and turns it into an entry, merges it into one, or discards it. Worth a note: what
					another agent would get wrong or lose real time over a month from now, and could not read off the code or the docs.
				</Text>
				<Textarea
					label="Note"
					rows={4}
					maxLength={TEXT_MAX}
					value={text}
					onChange={event => setText(event.currentTarget.value)}
					placeholder="What is worth knowing. The first line serves as its title."
				/>
				<ScopeInput text={scopeText} onChange={setScopeText} groups={groups.data} label="Who may read it, one selector per line" />
				<Group gap="sm">
					<Button type="submit" disabled={problem !== null || add.isPending}>
						Leave note
					</Button>
					{onDone && (
						<Button variant="default" onClick={onDone}>
							Close
						</Button>
					)}
					{problem !== null && (
						<Text size="xs" c="dimmed">
							{problem}
						</Text>
					)}
					{add.data && (
						<Text size="xs" c="dimmed">
							Left.{" "}
							<Anchor size="xs" href={nav.entry(add.data.id)}>
								Open it
							</Anchor>
						</Text>
					)}
				</Group>
				<Fault error={groups.error} />
				<Fault error={add.error} />
			</Stack>
		</form>
	);
}

/** One note in a list of them: its first line, who wrote it and what became of it. */
function NoteItem({ note }: { note: Note }) {
	const nav = useNav();
	return (
		<Card withBorder padding="xs">
			<Group gap="xs" wrap="wrap" align="baseline">
				<Anchor size="sm" fw={500} href={nav.entry(note.id)}>
					{firstLine(note.text)}
				</Anchor>
				<Text size="xs" c="dimmed">
					{note.created_by.handle}
				</Text>
				<Time at={note.created_at} />
				{note.resolution ? (
					<Text size="xs" c="dimmed" title={note.resolution.reason}>
						{note.resolution.outcome} by {note.resolution.by.handle}
					</Text>
				) : (
					<Badge size="xs" variant="light" color="gray">
						unreviewed
					</Badge>
				)}
			</Group>
		</Card>
	);
}

/** On an entry: the notes it was promoted or merged from, the unreviewed notes about it, and the form to leave one about it. */
export function EntryNotes({ entry }: { entry: EntryDetail }) {
	const sources = useNotes({ entry: entry.id, status: "resolved" });
	const pending = useNotes({ about: entry.id, status: "pending" });
	const [writing, setWriting] = useState(false);
	const from = sources.data ?? [];
	const about = pending.data ?? [];
	return (
		<Stack gap="sm">
			<QueryState query={sources} />
			<Fault error={pending.error} />
			{sources.data && pending.data && from.length === 0 && about.length === 0 && (
				<Text size="sm" c="dimmed">
					No note led to this entry, and none about it waits for review.
				</Text>
			)}
			{from.length > 0 && (
				<Stack gap={6}>
					<Text size="xs" c="dimmed">
						It came from {count(from.length, "note")}, promoted to it or merged into it:
					</Text>
					{from.map(note => (
						<NoteItem key={note.id} note={note} />
					))}
				</Stack>
			)}
			{about.length > 0 && (
				<Stack gap={6}>
					<Text size="xs" c="dimmed">
						{count(about.length, "unreviewed note is", "unreviewed notes are")} about it. What they say is not part of the entry:
					</Text>
					{about.map(note => (
						<NoteItem key={note.id} note={note} />
					))}
				</Stack>
			)}
			{writing ? (
				<NoteForm
					about={entry.id}
					context={`Written by hand in the web UI, while reading "${entry.title}".`}
					onDone={() => setWriting(false)}
				/>
			) : (
				<Button variant="default" size="xs" w="fit-content" onClick={() => setWriting(true)}>
					Leave a note about this entry
				</Button>
			)}
		</Stack>
	);
}

/** The entries a note or its resolution names, each a link; ids until their titles are known. */
function EntryLinks({ ids, titles }: { ids: readonly string[]; titles: ReadonlyMap<string, string> }) {
	const nav = useNav();
	return (
		<Stack gap={4}>
			{ids.map(id => (
				<Anchor key={id} size="sm" href={nav.entry(id)}>
					{titles.get(id) ?? (
						<Text span ff="monospace" inherit>
							{id}
						</Text>
					)}
				</Anchor>
			))}
		</Stack>
	);
}

/** What became of a resolved note: the outcome, who decided and why, and the entries it led to. */
function Resolution({ entry }: { entry: EntryDetail }) {
	const note = useNote(entry.id);
	const resolution = note.data?.resolution ?? null;
	if (resolution === null) return <QueryState query={note} empty="This note is resolved." />;
	return (
		<Alert variant="light" color="gray" role="status" py="xs">
			<Stack gap="xs">
				<Text size="sm">
					<Text span fw={600} inherit>
						{OUTCOME_WORDS[resolution.outcome]}
						{resolution.entries.length > 0 && ` ${count(resolution.entries.length, "entry", "entries")}`}
					</Text>{" "}
					by {resolution.by.handle} on {fullTime(resolution.at)}. {resolution.reason}
				</Text>
				{resolution.entries.length > 0 && (
					<Stack gap={4}>
						{resolution.entries.map(id => (
							<ResolvedEntry key={id} id={id} />
						))}
					</Stack>
				)}
			</Stack>
		</Alert>
	);
}

/** An entry a note led to, by its title once it is read. */
function ResolvedEntry({ id }: { id: string }) {
	const nav = useNav();
	const entry = useEntry(id, null).data;
	const label = entry === undefined ? null : entry.restricted ? (entry.summary ?? "Restricted entry") : entry.title;
	return (
		<Anchor size="sm" href={nav.entry(id)}>
			{label ?? (
				<Text span ff="monospace" inherit>
					{id}
				</Text>
			)}
		</Anchor>
	);
}

/**
 * A note's own page: what it says, what it is about, who wrote it doing what, and what became of
 * it or the form to decide that. `heading`: the title's element, which differs between the pane
 * and the wiki page.
 */
export function NoteBody({ entry, heading }: { entry: EntryDetail; heading(title: string): ReactNode }) {
	const linked = useOutLinks(entry.id);
	const { text, context } = entry.data;
	const about = entry.links.filter(link => link.via === "about").map(link => link.id);
	const titles = new Map<string, string>(linked.data?.map(({ entry: target }) => [target.id, entryLabel(target)]));
	return (
		<Stack gap="md">
			{heading(entry.title)}
			{entry.retired ? (
				<Resolution entry={entry} />
			) : (
				<Alert variant="light" color="gray" role="status" py="xs">
					<Text size="sm">
						<Text span fw={600} inherit>
							A note, not reviewed.
						</Text>{" "}
						{entry.created_by.handle} thought this worth knowing and wrote it down as it is. Nobody has checked it or turned it
						into an entry yet.
					</Text>
				</Alert>
			)}
			<Prose text={typeof text === "string" ? text : ""} />

			<Stack gap={6}>
				<Text fw={600}>About</Text>
				{about.length === 0 ? (
					<Text size="sm" c="dimmed">
						It names no entry.
					</Text>
				) : (
					<EntryLinks ids={about} titles={titles} />
				)}
				<Fault error={linked.error} />
			</Stack>

			<Group gap="xl" wrap="wrap" align="flex-start">
				<Field label="Written by">{entry.created_by.handle}</Field>
				<Field label="Written">{fullTime(entry.created_at)}</Field>
				<Field label="While">{typeof context === "string" && context !== "" ? context : "not said"}</Field>
				<Field label="Topic">
					<Text size="sm" ff="monospace">
						{entry.topic}
					</Text>
				</Field>
				<Field label="Scope">
					<ScopeBadges scope={entry.scope} />
				</Field>
				<Field label="Id">
					<Text size="sm" ff="monospace">
						{entry.id}
					</Text>
				</Field>
			</Group>
			{!entry.retired && (
				<>
					<ScopeChange id={entry.id} scope={entry.scope} />
					<ResolveForm id={entry.id} />
				</>
			)}
		</Stack>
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
		mutationFn: () => connection.request({ op: "note.resolve", id, outcome, entries: named.map(entry => entry.id), reason: reason.trim() }),
		onSuccess: () => changed(id),
	});
	return (
		<form
			noValidate
			onSubmit={event => {
				event.preventDefault();
				if (problem === null) resolve.mutate();
			}}
		>
			<Stack gap="sm">
				<Text fw={600}>Resolve this note</Text>
				<Text size="xs" c="dimmed">
					Reviewing a note ends it: it is retired, with what became of it. That cannot be changed afterwards. The web UI does not
					record entries, so to promote a note, record the entry first (an agent, or{" "}
					<Text span ff="monospace" inherit>
						know put
					</Text>
					) and name it here.
				</Text>
				<Radio.Group value={outcome} onChange={value => setOutcome(value as Outcome)} label="What became of it">
					<Stack gap={6} mt={8}>
						{OUTCOMES.map(option => (
							<Radio key={option.outcome} value={option.outcome} label={option.label} description={option.means} size="sm" />
						))}
					</Stack>
				</Radio.Group>
				{outcome !== "discarded" && (
					<Stack gap={6}>
						{entries.map(entry => (
							<Group key={entry.id} gap="xs">
								<Text size="sm">{entry.label}</Text>
								<Button
									size="compact-xs"
									variant="subtle"
									onClick={() => setEntries(entries.filter(other => other.id !== entry.id))}
								>
									Remove
								</Button>
							</Group>
						))}
						{picking ? (
							<EntryPicker
								onPick={entry => {
									setEntries(current => (current.some(other => other.id === entry.id) ? current : [...current, entry]));
									setPicking(false);
								}}
								onCancel={() => setPicking(false)}
							/>
						) : (
							<Button variant="default" size="xs" w="fit-content" disabled={entries.length >= ENTRIES_MAX} onClick={() => setPicking(true)}>
								{entries.length === 0 ? "Name an entry" : "Name another entry"}
							</Button>
						)}
					</Stack>
				)}
				<Textarea
					label="Reason"
					rows={2}
					maxLength={REASON_MAX}
					value={reason}
					onChange={event => setReason(event.currentTarget.value)}
					placeholder={outcome === "discarded" ? "Why it is not worth keeping." : "What of it went where."}
				/>
				<Group gap="sm">
					<Button type="submit" disabled={problem !== null || resolve.isPending}>
						{outcome === "discarded" ? "Discard note" : "Resolve note"}
					</Button>
					{problem !== null && (
						<Text size="xs" c="dimmed">
							{problem}
						</Text>
					)}
				</Group>
				<Fault error={resolve.error} />
			</Stack>
		</form>
	);
}
