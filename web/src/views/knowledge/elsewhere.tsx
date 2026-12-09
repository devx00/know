/** Entries of linked instances in the Knowledge view: what each instance answered to a search, where an entry is kept, and copying one here. */
import type { EntryDetail, InstanceAnswer } from "@know/protocol";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { useEntry, useEntryChanged, useGroups } from "../../data.ts";
import { count, fullTime } from "../../format.ts";
import { useKnowd } from "../../knowd.tsx";
import { placeHref } from "../../route.ts";
import { ScopeField, scopeProblem, splitLines } from "../../scope.tsx";
import { Problem } from "../../ui.tsx";
import { instanceLabel, usePeerNames } from "../instances/queries.ts";
import { useNav } from "./place.ts";

const ANSWER_WORDS: Record<Exclude<InstanceAnswer["status"], "answered">, string> = {
	refused: "refused",
	unreachable: "could not be reached",
	timeout: "did not answer in time",
	skipped: "was not asked, because it could not be reached a moment ago",
};

/**
 * Above the results of a search that went to other instances: what each of them did. One that
 * did not answer is said as plainly as one that did: its entries are missing from the list.
 */
export function Answers({ answers, local }: { answers: readonly InstanceAnswer[]; local: boolean }) {
	return (
		<p className="knowledge-answers" role="status">
			<span>{local ? "This instance and" : "Not this instance, only"}</span>
			{answers.length === 0 && <span>no other: none of the instances asked for is linked.</span>}
			{answers.map(answer =>
				answer.status === "answered" ? (
					<span key={answer.instance} title={`Answered in ${answer.ms} ms`}>
						<span className="pill remote">{answer.name}</span> {count(answer.entries, "entry", "entries")}
					</span>
				) : (
					<span key={answer.instance} className="knowledge-unanswered" title={answer.error ?? undefined}>
						<span className="pill remote">{answer.name}</span> {ANSWER_WORDS[answer.status]}
						{answer.status === "refused" && answer.error !== null && `: ${answer.error}`}
					</span>
				),
			)}
			<a href={placeHref("config", ["instances"])}>Linked instances</a>
		</p>
	);
}

/**
 * Copies an entry of a linked instance here, or brings the copy up to date. `instance`: where the
 * original is. `update`: a copy exists, so this is a re-import.
 */
function ImportForm({ id, instance, update }: { id: string; instance: string; update: boolean }) {
	const { connection } = useKnowd();
	const nav = useNav();
	const changed = useEntryChanged();
	const groups = useGroups();
	// What the daemon would default to for a person, shown so that it is a choice rather than a surprise.
	const [scopeText, setScopeText] = useState("*");
	const scope = splitLines(scopeText);
	const problem = update ? null : scopeProblem(scope, groups.data);
	const copy = useMutation({
		// A copy keeps the scope it has: only a first import chooses one.
		mutationFn: () => connection.request(update ? { op: "entry.import", id, instance } : { op: "entry.import", id, instance, scope }),
		onSuccess: () => changed(id),
	});
	return (
		<div className="knowledge-import">
			{!update && (
				<details className="scope-edit">
					<summary>Who may read the copy here: {scope.join(", ") || "nobody"}</summary>
					<ScopeField text={scopeText} onChange={setScopeText} groups={groups.data} />
				</details>
			)}
			<div className="actions">
				<button type="button" disabled={problem !== null || copy.isPending} onClick={() => copy.mutate()}>
					{update ? "Update the copy from the original" : "Import a copy here"}
				</button>
				{problem !== null && <span className="problem">{problem}</span>}
				{copy.data && (
					<span className="hint">
						{copy.data.outcome === "unchanged"
							? "The original has not changed since the copy was taken."
							: copy.data.outcome === "created"
								? "Copied."
								: `Brought up to date as revision ${copy.data.revision}.`}{" "}
						{/* On the copy itself there is nowhere to go. */}
						{nav.home !== null && <a href={nav.entry(id, null)}>Open the copy</a>}
					</span>
				)}
			</div>
			<Problem error={copy.error} />
		</div>
	);
}

/** On an entry that is kept on a linked instance: that it is, what that means for what is done to it here, and the way to copy it. */
export function HomeBanner({ entry, home }: { entry: EntryDetail; home: string }) {
	const names = usePeerNames();
	const nav = useNav();
	const name = instanceLabel(home, names);
	// The copy here, if there is one, has the same id. That there is none is no error worth showing.
	const copy = useEntry(entry.id, null).data;
	const imported = copy?.imported ?? null;
	return (
		<div className="knowledge-banner" role="status">
			<p>
				<strong>On {name}.</strong> This entry is kept on the linked instance {name} and is read there each time it is shown.
				An upvote or an assessment made here is recorded there, under your name. Its scope and its history are that
				instance's.
			</p>
			{copy !== undefined && (
				<p>
					{imported !== null
						? `A copy is here, taken from revision ${imported.revision} on ${fullTime(imported.at)}`
						: "An entry with the same id is here"}
					{entry.revision === entry.latest_revision && imported !== null && imported.revision !== entry.latest_revision
						? `; the original is at revision ${entry.latest_revision} now. `
						: ". "}
					<a href={nav.entry(entry.id, null)}>Open it</a>
				</p>
			)}
			<ImportForm id={entry.id} instance={home} update={imported !== null} />
		</div>
	);
}

/** On an entry of this instance that was copied from a linked one: where from, and the way to bring it up to date. */
export function ImportedBanner({ entry }: { entry: EntryDetail }) {
	const names = usePeerNames();
	const nav = useNav();
	const { imported } = entry;
	if (imported === null) return null;
	const linked = names.has(imported.instance);
	return (
		<div className="knowledge-banner" role="status">
			<p>
				<strong>A copy.</strong> Imported from the linked instance {instanceLabel(imported.instance, names)}, from revision{" "}
				{imported.revision} of the original, on {fullTime(imported.at)}. Since then it is this instance's own: it has its own
				scope, revisions and feedback, and does not follow the original.{" "}
				{linked ? (
					<a href={nav.entry(entry.id, names.get(imported.instance))}>Open the original</a>
				) : (
					"That instance is no longer linked."
				)}
			</p>
			{linked && <ImportForm id={entry.id} instance={imported.instance} update />}
		</div>
	);
}
