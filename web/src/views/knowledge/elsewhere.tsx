/** Entries of linked instances in the Knowledge view: what each instance answered to a search, where an entry is kept, and copying one here. */
import type { EntryDetail, InstanceAnswer } from "@know/protocol";
import { Alert, Anchor, Badge, Button, Group, Stack, Text } from "@mantine/core";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { useEntry, useEntryChanged, useGroups } from "../../data.ts";
import { count, fullTime } from "../../format.ts";
import { useKnowd } from "../../knowd.tsx";
import { placeHref } from "../../route.ts";
import { scopeProblem, splitLines } from "../../scope.tsx";
import { instanceLabel, usePeerNames } from "../instances/queries.ts";
import { Fault, ScopeInput } from "../tasks/parts.tsx";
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
		<Group gap="sm" wrap="wrap" align="baseline" role="status">
			<Text size="xs" c="dimmed">
				{local ? "This instance and" : "Not this instance, only"}
			</Text>
			{answers.length === 0 && (
				<Text size="xs" c="dimmed">
					no other: none of the instances asked for is linked.
				</Text>
			)}
			{answers.map(answer =>
				answer.status === "answered" ? (
					<Group key={answer.instance} gap={4} align="baseline" title={`Answered in ${answer.ms} ms`}>
						<Badge size="xs" variant="light" color="grape">
							{answer.name}
						</Badge>
						<Text size="xs" c="dimmed">
							{count(answer.entries, "entry", "entries")}
						</Text>
					</Group>
				) : (
					<Group key={answer.instance} gap={4} align="baseline" title={answer.error ?? undefined}>
						<Badge size="xs" variant="light" color="grape">
							{answer.name}
						</Badge>
						<Text size="xs" c="orange">
							{ANSWER_WORDS[answer.status]}
							{answer.status === "refused" && answer.error !== null && `: ${answer.error}`}
						</Text>
					</Group>
				),
			)}
			<Anchor size="xs" href={placeHref("config", ["instances"])}>
				Linked instances
			</Anchor>
		</Group>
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
		<Stack gap="xs">
			{!update && <ScopeInput text={scopeText} onChange={setScopeText} groups={groups.data} label="Who may read the copy here" />}
			<Group gap="sm" wrap="wrap">
				<Button size="xs" variant="default" disabled={problem !== null || copy.isPending} onClick={() => copy.mutate()}>
					{update ? "Update the copy from the original" : "Import a copy here"}
				</Button>
				{problem !== null && (
					<Text size="xs" c="red">
						{problem}
					</Text>
				)}
				{copy.data && (
					<Text size="xs" c="dimmed">
						{copy.data.outcome === "unchanged"
							? "The original has not changed since the copy was taken."
							: copy.data.outcome === "created"
								? "Copied."
								: `Brought up to date as revision ${copy.data.revision}.`}{" "}
						{/* On the copy itself there is nowhere to go. */}
						{nav.home !== null && (
							<Anchor size="xs" href={nav.entry(id, null)}>
								Open the copy
							</Anchor>
						)}
					</Text>
				)}
			</Group>
			<Fault error={copy.error} />
		</Stack>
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
		<Alert variant="light" color="grape" role="status" py="xs">
			<Stack gap="xs">
				<Text size="sm">
					<Text span fw={600} inherit>
						On {name}.
					</Text>{" "}
					This entry is kept on the linked instance {name} and is read there each time it is shown. An upvote or an assessment
					made here is recorded there, under your name. Its scope and its history are that instance's.
				</Text>
				{copy !== undefined && (
					<Text size="sm">
						{imported !== null
							? `A copy is here, taken from revision ${imported.revision} on ${fullTime(imported.at)}`
							: "An entry with the same id is here"}
						{entry.revision === entry.latest_revision && imported !== null && imported.revision !== entry.latest_revision
							? `; the original is at revision ${entry.latest_revision} now. `
							: ". "}
						<Anchor size="sm" href={nav.entry(entry.id, null)}>
							Open it
						</Anchor>
					</Text>
				)}
				<ImportForm id={entry.id} instance={home} update={imported !== null} />
			</Stack>
		</Alert>
	);
}

/**
 * A handle the source of a copy gave one of its principals, written the way a principal of a
 * linked instance is (`user/sam@acme`) so that nobody takes it for `user/sam` here. One already
 * ending in `@<instance>` is the source's handle for a third instance's principal, named by the
 * source's name for it, and is shown as the source gave it.
 */
function sourceHandle(handle: string, from: string): string {
	return handle.includes("@") ? handle : `${handle}@${from}`;
}

/**
 * Who wrote the original and who made the revision copied, at the source; null when neither is
 * known. The copy's own author and reviser are whoever here imported it, so these are the only
 * names of the people behind its content.
 */
function sourceWriters(imported: NonNullable<EntryDetail["imported"]>, from: string): string | null {
	// `?? null`: a knowd from before these were sent leaves them out, and a copy from before they were recorded has neither.
	const author = imported.author ?? null;
	const reviser = imported.reviser ?? null;
	const parts: string[] = [];
	if (author !== null) parts.push(`written by ${sourceHandle(author, from)}`);
	if (reviser !== null) parts.push(`revision ${imported.revision} by ${sourceHandle(reviser, from)}`);
	return parts.length === 0 ? null : parts.join(", ");
}

/** On an entry of this instance that was copied from a linked one: where from, and the way to bring it up to date. */
export function ImportedBanner({ entry }: { entry: EntryDetail }) {
	const names = usePeerNames();
	const nav = useNav();
	const { imported } = entry;
	if (imported === null) return null;
	const linked = names.has(imported.instance);
	const from = instanceLabel(imported.instance, names);
	const writers = sourceWriters(imported, from);
	return (
		<Alert variant="light" color="gray" role="status" py="xs">
			<Stack gap="xs">
				<Text size="sm">
					<Text span fw={600} inherit>
						A local copy.
					</Text>{" "}
					{/* Neutral on purpose: a copy may be kept in step by a subscription or be one imported once, and
					    the banner cannot tell which, so it says only where it came from and when it was last copied. */}
					Its source is the linked instance {from}; it was last copied at revision {imported.revision} of the original, on{" "}
					{fullTime(imported.at)}.{" "}
					{linked ? (
						<Anchor size="sm" href={nav.entry(entry.id, names.get(imported.instance))}>
							Open the original
						</Anchor>
					) : (
						"That instance is no longer linked."
					)}
				</Text>
				{writers !== null && (
					<Text size="sm" c="dimmed">
						On {from}: {writers}.
					</Text>
				)}
				{linked && <ImportForm id={entry.id} instance={imported.instance} update />}
			</Stack>
		</Alert>
	);
}
