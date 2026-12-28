/** One entry: what it says, who may read it, what others made of it, and what the user can do about it. */
import type { Assessment, EntryDetail, EntryHead, EntryResult, EntryStub, Verdict } from "@know/protocol";
import { Alert, Anchor, Badge, Button, Card, Divider, Group, NumberInput, Radio, Stack, Tabs, Text, Textarea, Title } from "@mantine/core";
import { IconAlertTriangle } from "@tabler/icons-react";
import { useMutation } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Prose } from "../../boundary.tsx";
import {
	useEntry,
	useEntryChanged,
	useEntryHistory,
	useEntryRelated,
	useGroups,
	useReferrers,
	useScored,
} from "../../data.ts";
import { count, fullTime } from "../../format.ts";
import { useConnectionState, useKnowd } from "../../knowd.tsx";
import { accessHref, branchesHref, typeHref } from "../../route.ts";
import { selectorsProblem, splitLines } from "../../scope.tsx";
import { BranchMark, Confidence, isNote, Score, Time } from "../../ui.tsx";
import { SendToChannel, SharedCount, SharedIn } from "../channels/share.tsx";
import { instanceLabel, usePeerNames } from "../instances/queries.ts";
import { Fault, Field, QueryState, ScopeBadges, ScopeInput } from "../tasks/parts.tsx";
import { RawData, useEntryText } from "./data.tsx";
import { ScopeChange } from "./rescope.tsx";
import { HomeBanner, ImportedBanner } from "./elsewhere.tsx";
import { EntryNotes, NoteBody } from "./notes.tsx";
import { NavContext, navFrom, useNav } from "./place.ts";
import { entryLabel, LINKS_MAX, useOutLinks } from "./queries.ts";

const EVIDENCE_MIN = 20;
const EVIDENCE_MAX = 4000;
const REASON_MIN = 3;
const REASON_MAX = 1000;
const ACCESS_REASON_MIN = 10;
const VERDICTS: Verdict[] = ["verified", "refuted"];

/**
 * An entry beside a list or a graph. `revision` null: the current one. `at`: the linked instance
 * that holds it, by the name this instance has for it; it is then read there.
 */
export function EntryPane({ id, revision, at = null }: { id: string; revision: number | null; at?: string | null }) {
	const nav = useNav();
	const detail = useEntry(id, revision, at);
	// What an entry of another instance refers to is on that instance too, so its links stay there.
	const within = useMemo(() => (at === null ? nav : navFrom(nav.spot, at, nav.embedded)), [nav, at]);
	return (
		<NavContext.Provider value={within}>
			<Stack gap="md" component="article">
				<QueryState query={detail} />
				{detail.data &&
					(detail.data.restricted ? (
						<StubBody entry={detail.data} />
					) : isNote(detail.data) && detail.data.home === null ? (
						<NoteBody entry={detail.data} heading={title => <Title order={3}>{title}</Title>} />
					) : (
						<EntryBody entry={detail.data} />
					))}
			</Stack>
		</NavContext.Provider>
	);
}

function StubBody({ entry }: { entry: EntryStub }) {
	return (
		<Stack gap="md">
			<Title order={3}>Restricted entry</Title>
			<BranchBanner entry={entry} />
			{entry.summary !== null && <Prose text={entry.summary} />}
			<EntryFacts entry={entry} />
			{entry.home === null ? (
				<AccessRequest id={entry.id} />
			) : (
				<Text size="sm" c="dimmed">
					It is outside your scope on the instance that holds it. Access to it is asked for there, not from here.
				</Text>
			)}
		</Stack>
	);
}

function EntryBody({ entry }: { entry: EntryDetail }) {
	const current = entry.revision === entry.latest_revision;
	const { home } = entry;
	const text = useEntryText(entry, "facts");
	return (
		<Stack gap="md">
			<Title order={3} lh={1.25}>
				{entry.title}
			</Title>
			{home !== null && <HomeBanner entry={entry} home={home} />}
			<ImportedBanner entry={entry} />
			<RevisionBanner entry={entry} />
			<BranchBanner entry={entry} />
			{text.summary}
			<Group gap="md" wrap="wrap" align="center">
				<Score score={entry} />
				<Vote id={entry.id} home={home} />
				{/* A message shares an entry by id, which names an entry of this instance. */}
				{home === null && <SendToChannel key={entry.id} entry={entry.id} />}
				{text.toggle}
			</Group>

			<Tabs defaultValue="fields" keepMounted={false}>
				<Tabs.List>
					<Tabs.Tab value="fields">Fields</Tabs.Tab>
					<Tabs.Tab value="references">References</Tabs.Tab>
					{home === null && <Tabs.Tab value="notes">Notes</Tabs.Tab>}
					<Tabs.Tab value="assessments">Assessments</Tabs.Tab>
					{home === null && <Tabs.Tab value="history">History</Tabs.Tab>}
				</Tabs.List>

				<Tabs.Panel value="fields" pt="md">
					<Stack gap="md">
						{text.fields}
						<RawData entry={entry} />
						<Divider />
						<EntryFacts entry={entry} />
					</Stack>
				</Tabs.Panel>

				<Tabs.Panel value="references" pt="md">
					<Stack gap="md">
						<Text fw={600}>Refers to</Text>
						<Outgoing entry={entry} />
						<Text fw={600}>Referred to by</Text>
						<Referrers id={entry.id} home={home} />
					</Stack>
				</Tabs.Panel>

				{home === null && (
					<Tabs.Panel value="notes" pt="md">
						<Stack gap="md">
							<EntryNotes entry={entry} />
							<Divider />
							<Group gap={6} align="baseline">
								<Text fw={600}>Shared in channels</Text>
								<SharedCount id={entry.id} />
							</Group>
							<SharedIn id={entry.id} />
						</Stack>
					</Tabs.Panel>
				)}

				<Tabs.Panel value="assessments" pt="md">
					<Stack gap="md">
						{!current && <Text fw={600}>Assessments of revision {entry.revision}</Text>}
						<Assessments entry={entry} />
					</Stack>
				</Tabs.Panel>

				{home === null && (
					<Tabs.Panel value="history" pt="md">
						<Stack gap="md">
							<RevisionHistory entry={entry} />
							{current && !entry.retired && <Retire id={entry.id} />}
						</Stack>
					</Tabs.Panel>
				)}
			</Tabs>

			{home !== null && (
				<Text size="xs" c="dimmed">
					Its history, the notes about it and where it was shared are that instance's and are not shown here. This is revision{" "}
					{entry.revision}
					{!current && ` of ${entry.latest_revision}`}.
				</Text>
			)}
		</Stack>
	);
}

/** Says when the shown revision is not what the entry now says, or when the entry is retired. */
export function RevisionBanner({ entry }: { entry: EntryDetail }) {
	const nav = useNav();
	if (entry.revision !== entry.latest_revision) {
		return (
			<Alert variant="light" color="yellow" role="status" py="xs">
				<Text size="sm">
					This is revision {entry.revision}, as it was before it was replaced. The current one is revision {entry.latest_revision}.{" "}
					<Anchor size="sm" href={nav.entry(entry.id)}>
						Show the current revision
					</Anchor>
				</Text>
			</Alert>
		);
	}
	if (!entry.retired) return null;
	return (
		<Alert variant="light" color="orange" role="status" py="xs">
			<Text size="sm">
				This entry is retired: what it describes no longer exists or holds. It is left out of queries unless they include retired
				entries; an agent updating it brings it back.
			</Text>
		</Alert>
	);
}

export function BranchBanner({ entry }: { entry: EntryHead }) {
	if (entry.branch === null) return null;
	return (
		<Alert variant="light" color="grape" role="status" py="xs">
			<Text size="sm">
				Written on branch{" "}
				<Text span ff="monospace" inherit>
					{entry.branch.branch}
				</Text>{" "}
				of {entry.branch.project}, which has not been merged: it may describe code the main line does not have yet. The mark goes
				when the branch is merged; if the branch is abandoned, the entry is retired.{" "}
				<Anchor size="sm" href={branchesHref(entry.branch.project)}>
					Branches of {entry.branch.project}
				</Anchor>
			</Text>
		</Alert>
	);
}

/** What every reader may know about an entry, and who may read the rest. */
export function EntryFacts({ entry }: { entry: EntryHead }) {
	const nav = useNav();
	const { connection } = useKnowd();
	const related = useEntryRelated();
	const names = usePeerNames();
	// On another instance its topic, type and tags are that instance's: the links here would narrow this one.
	const remote = entry.home !== null;
	return (
		<Stack gap="md">
			<Group gap="xl" wrap="wrap" align="flex-start">
				{entry.home !== null && (
					<Field label="Instance">
						<Badge size="sm" variant="light" color="grape">
							{instanceLabel(entry.home, names)}
						</Badge>
					</Field>
				)}
				<Field label="Topic">
					{remote || nav.embedded ? (
						<Text size="sm" ff="monospace">
							{entry.topic}
						</Text>
					) : (
						<Anchor size="sm" ff="monospace" href={nav.narrowed({ topic: entry.topic })}>
							{entry.topic}
						</Anchor>
					)}
				</Field>
				<Field label="Type">
					{remote ? (
						<Text size="sm">
							{entry.type} v{entry.version}
						</Text>
					) : (
						<Text size="sm">
							<Anchor size="sm" href={typeHref(entry.type, entry.version)}>
								{entry.type}
							</Anchor>{" "}
							v{entry.version}
						</Text>
					)}
				</Field>
				<Field label="Tags">
					{entry.tags.length === 0 ? (
						<Text size="sm" c="dimmed">
							none
						</Text>
					) : (
						<Group gap={4} wrap="wrap">
							{entry.tags.map(tag => <FilterBadge key={tag} kind="tag" value={tag} />)}
						</Group>
					)}
				</Field>
				<Field label="First recorded by">{entry.created_by.handle}</Field>
				<Field label="First recorded">{fullTime(entry.created_at)}</Field>
				<Field label="Revision">
					<Group gap={6} align="baseline">
						<Text size="sm">{entry.revision}</Text>
						{entry.retired && (
							<Badge size="xs" variant="light" color="orange">
								retired
							</Badge>
						)}
					</Group>
				</Field>
				<Field label="Revision by">{entry.revised_by.handle}</Field>
				<Field label="Revision made">{fullTime(entry.revised_at)}</Field>
				{entry.curated_by !== undefined && entry.note !== undefined && (
					<Field label="Curated by">
						<Group gap={6} align="baseline">
							<Text size="sm">{entry.curated_by.handle}</Text>
							<Anchor size="xs" href={nav.entry(entry.note)}>
								from a note
							</Anchor>
						</Group>
					</Field>
				)}
				<Field label={remote ? "Scope there" : "Scope"}>
					<ScopeBadges scope={entry.scope} />
				</Field>
				{entry.branch !== null && (
					<Field label="Branch">
						<BranchMark branch={entry.branch} />
					</Field>
				)}
				{!remote && (
					<Field label="Related scopes">
						<RelatedScopes scopes={entry.related_scopes} />
					</Field>
				)}
				<Field label="Id">
					<Text size="sm" ff="monospace">
						{entry.id}
					</Text>
				</Field>
			</Group>
			{!remote && (
				<>
					<ScopeChange id={entry.id} scope={entry.scope} />
					{/* Keyed by the stored list, so the form starts from it again once a change is saved. */}
					<RelatedForm
						key={entry.related_scopes.join("\n")}
						scopes={entry.related_scopes}
						save={async scopes => related(await connection.request({ op: "entry.relate", id: entry.id, scopes }))}
					/>
				</>
			)}
		</Stack>
	);
}

function FilterBadge({ kind, value }: { kind: "tag" | "scope"; value: string }) {
	const nav = useNav();
	const scope = kind === "scope";
	const badge = <Badge size="xs" variant="light" color="gray" tt="none" ff={scope ? "monospace" : undefined}>{value}</Badge>;
	if (nav.embedded) return badge;
	const href = nav.narrowed(scope ? { who: { ...nav.spot.find.who, scope: [value] } } : { tags: [value] });
	return <Anchor size="xs" title={scope ? `Look only in ${value}` : undefined} href={href}>{badge}</Anchor>;
}

/** The scopes an entry points to. */
export function RelatedScopes({ scopes }: { scopes: readonly string[] }) {
	if (scopes.length === 0) return <Text size="sm">none</Text>;
	return (
		<Group gap={4} wrap="wrap">
			{scopes.map(selector => <FilterBadge key={selector} kind="scope" value={selector} />)}
		</Group>
	);
}

/** Replaces an entry's pointers to other scopes. `save` sends them and resolves once the daemon has accepted them. */
function RelatedForm({ scopes, save }: { scopes: readonly string[]; save(scopes: string[]): Promise<unknown> }) {
	const groups = useGroups();
	const [text, setText] = useState(scopes.join("\n"));
	const selectors = splitLines(text);
	const problem = selectorsProblem(selectors, groups.data);
	const changed = selectors.join("\n") !== scopes.join("\n");
	const change = useMutation({ mutationFn: () => save(selectors) });
	return (
		<form
			noValidate
			onSubmit={event => {
				event.preventDefault();
				if (problem === null && changed) change.mutate();
			}}
		>
			<Stack gap={6}>
				<ScopeInput
					text={text}
					onChange={setText}
					groups={groups.data}
					label="Related scopes, one selector per line"
					hint="Other scopes that hold knowledge related to this entry, so a reader who finds it knows where else to look: e.g. the restricted scope with the details behind a public overview. Naming a scope here gives nobody access to it. Leave empty for none."
				/>
				<Group gap="sm">
					<Button type="submit" size="xs" variant="default" disabled={problem !== null || !changed || change.isPending}>
						Save related scopes
					</Button>
					{problem !== null && (
						<Text size="xs" c="red">
							{problem}
						</Text>
					)}
				</Group>
				<Fault error={groups.error} />
				<Fault error={change.error} />
			</Stack>
		</form>
	);
}

/** Asks for an entry the reader cannot read; its creator or a person answers. */
export function AccessRequest({ id }: { id: string }) {
	const { connection } = useKnowd();
	const [reason, setReason] = useState("");
	const ask = useMutation({ mutationFn: () => connection.request({ op: "access.request", entry: id, reason: reason.trim() }) });
	const missing = ACCESS_REASON_MIN - reason.trim().length;
	if (ask.data) {
		return (
			<Alert variant="light" color="blue" role="status" py="xs">
				<Text size="sm">
					Access is requested ({ask.data.status}). The entry's creator or a person answers, and the answer arrives as a direct
					message.{" "}
					<Anchor size="sm" href={accessHref(ask.data.id)}>
						Show the request
					</Anchor>
				</Text>
			</Alert>
		);
	}
	return (
		<form
			noValidate
			onSubmit={event => {
				event.preventDefault();
				if (missing <= 0) ask.mutate();
			}}
		>
			<Stack gap="sm">
				<Text fw={600}>Request access</Text>
				<Text size="xs" c="dimmed">
					The title and data of this entry are outside your scope. Its creator is told of the request by direct message; they or a
					person can grant it, which adds you to the entry's scope.{" "}
					<Anchor size="xs" href={accessHref()}>
						Access requests
					</Anchor>
				</Text>
				<Textarea
					label="Reason"
					rows={2}
					maxLength={REASON_MAX}
					value={reason}
					onChange={event => setReason(event.currentTarget.value)}
					placeholder="What you need it for."
				/>
				<Group gap="sm">
					<Button type="submit" disabled={missing > 0 || ask.isPending}>
						Request access
					</Button>
					{missing > 0 && (
						<Text size="xs" c="dimmed">
							The reason needs {count(missing, "more character")}.
						</Text>
					)}
				</Group>
				<Fault error={ask.error} />
			</Stack>
		</form>
	);
}

/** Items in their first-seen order of reference field. */
function byField<T extends { via: string }>(items: readonly T[]): [string, T[]][] {
	const fields = new Map<string, T[]>();
	for (const item of items) {
		const group = fields.get(item.via);
		if (group) group.push(item);
		else fields.set(item.via, [item]);
	}
	return [...fields];
}

/** What the shown revision refers to, by reference field; named once the referenced entries are known. */
function Outgoing({ entry }: { entry: EntryDetail }) {
	const nav = useNav();
	const linked = useOutLinks(entry.id, entry.home);
	if (entry.links.length === 0) {
		return (
			<Text size="sm" c="dimmed">
				This revision refers to no other entry.
			</Text>
		);
	}
	const known = new Map<string, EntryResult>(linked.data?.map(({ entry: target }) => [target.id, target]));
	return (
		<Stack gap="sm">
			{byField(entry.links).map(([field, links]) => (
				<Field key={field} label={field}>
					<Stack gap={4}>
						{links.map(link => {
							const target = known.get(link.id);
							return (
								<Group key={link.id} gap={6} align="baseline" wrap="wrap">
									<Anchor size="sm" href={nav.entry(link.id)}>
										{target ? (
											entryLabel(target)
										) : (
											<Text span ff="monospace" inherit>
												{link.id}
											</Text>
										)}
									</Anchor>
									<Text size="xs" c="dimmed">
										{link.type}
									</Text>
									{target?.retired && (
										<Badge size="xs" variant="light" color="orange">
											retired
										</Badge>
									)}
								</Group>
							);
						})}
					</Stack>
				</Field>
			))}
		</Stack>
	);
}

/** The entries that refer to this one, by the field they do it through. `home`: the linked instance that holds it, which is then asked. */
export function Referrers({ id, home = null }: { id: string; home?: string | null }) {
	const nav = useNav();
	const referrers = useReferrers(id, home);
	const incoming = referrers.data ?? [];
	return (
		<Stack gap="sm">
			<QueryState query={referrers} empty={incoming.length === 0 && "No entry refers to this one."} />
			{byField(incoming).map(([field, links]) => (
				<Field key={field} label={`through ${field}`}>
					<Stack gap={4}>
						{links.map(({ entry: source }) => (
							<Group key={source.id} gap={6} align="baseline" wrap="wrap">
								<Anchor size="sm" href={nav.entry(source.id)}>
									{entryLabel(source)}
								</Anchor>
								<Text size="xs" c="dimmed">
									{source.type}
								</Text>
								{source.retired && (
									<Badge size="xs" variant="light" color="orange">
										retired
									</Badge>
								)}
							</Group>
						))}
					</Stack>
				</Field>
			))}
			{incoming.length >= LINKS_MAX && (
				<Text size="xs" c="dimmed">
					Showing the first {LINKS_MAX} references.
				</Text>
			)}
		</Stack>
	);
}

/** What others made of the shown revision, and the form for the user's own assessment of the current one. */
export function Assessments({ entry }: { entry: EntryDetail }) {
	const me = useConnectionState().principal?.id;
	const mine = entry.assessments.find(assessment => assessment.by.id === me);
	const current = entry.revision === entry.latest_revision;
	return (
		<Stack gap="sm">
			{entry.assessments.length === 0 ? (
				<Text size="sm" c="dimmed">
					{current ? "Nobody has checked this revision yet." : "Nobody checked this revision."}
				</Text>
			) : (
				entry.assessments.map(assessment => (
					<Card key={assessment.by.id} withBorder padding="sm">
						<Stack gap={6}>
							<Group gap="xs" wrap="wrap" align="baseline">
								<Badge size="sm" variant="light" color={assessment.verdict === "verified" ? "teal" : "red"}>
									{assessment.verdict}
								</Badge>
								<Text size="xs" c="dimmed">
									confidence {assessment.confidence.toFixed(2)}
								</Text>
								<Text size="xs" c="dimmed">
									{assessment.by.handle}
									{assessment === mine && " (you)"}
								</Text>
								<Time at={assessment.at} />
							</Group>
							<Prose text={assessment.evidence} />
						</Stack>
					</Card>
				))
			)}
			<Text size="xs" c="dimmed">
				{current ? (
					<>
						Confidence starts from the {entry.stated.toFixed(2)} the writer stated and is moved by each independent assessment of
						this revision{entry.verified + entry.refuted === 0 && "; until there is one it is only the writer's word"}.
					</>
				) : (
					"Assessments of an earlier revision do not count towards the entry's confidence."
				)}
			</Text>
			{/* Only the current revision can be assessed. Keyed by the user's assessment of it, so the form starts from that once it is recorded. */}
			{current && <AssessForm key={`${entry.revision} ${mine?.at ?? ""}`} id={entry.id} home={entry.home} mine={mine} />}
		</Stack>
	);
}

/** Every revision, newest first; only revisions titled differently from the shown one say so. */
export function RevisionHistory({ entry }: { entry: EntryDetail }) {
	const nav = useNav();
	const history = useEntryHistory(entry.id, entry.home);
	return (
		<Stack gap="sm">
			<QueryState query={history} />
			{history.data?.map(revision => (
				<Card key={revision.revision} withBorder padding="sm">
					<Stack gap={6}>
						<Group gap="xs" wrap="wrap" align="baseline">
							{revision.revision === entry.revision ? (
								<Text size="sm" fw={700}>
									Revision {revision.revision} (shown)
								</Text>
							) : (
								<Anchor
									size="sm"
									href={nav.to({
										entry: entry.id,
										revision: revision.revision === entry.latest_revision ? null : revision.revision,
									})}
								>
									Revision {revision.revision}
								</Anchor>
							)}
							{revision.revision === entry.latest_revision && (
								<Badge size="xs" variant="light">
									current
								</Badge>
							)}
							{revision.retired && (
								<Badge size="xs" variant="light" color="orange">
									retired
								</Badge>
							)}
							<Text size="xs" c="dimmed">
								{revision.revised_by.handle}
							</Text>
							{revision.curated_by !== undefined && revision.note !== undefined && (
								<Text size="xs" c="dimmed">
									curated by {revision.curated_by.handle} from{" "}
									<Anchor size="xs" href={nav.entry(revision.note)}>
										a note
									</Anchor>
								</Text>
							)}
							<Time at={revision.revised_at} />
							<Confidence score={revision} />
						</Group>
						{revision.change === null ? <Text size="sm">First recorded.</Text> : <Prose text={revision.change} />}
						{revision.title !== null && revision.title !== entry.title && (
							<Text size="xs" c="dimmed">
								Titled: {revision.title}
							</Text>
						)}
					</Stack>
				</Card>
			))}
		</Stack>
	);
}

export function Retire({ id }: { id: string }) {
	const { connection } = useKnowd();
	const changed = useEntryChanged();
	const [reason, setReason] = useState("");
	const retire = useMutation({
		mutationFn: () => connection.request({ op: "entry.retire", id, reason: reason.trim() }),
		onSuccess: () => changed(id),
	});
	const missing = REASON_MIN - reason.trim().length;
	return (
		<form
			noValidate
			onSubmit={event => {
				event.preventDefault();
				if (missing <= 0) retire.mutate();
			}}
		>
			{/* Red, but a tint of it rather than a block: a control met while reading, not a warning raised. */}
			<Alert variant="light" color="red" className="knowledge-retire" icon={<IconAlertTriangle size={18} />} title="Retire this entry">
				<Stack gap="sm">
					<Text size="xs">
						For an entry whose subject no longer exists or holds. Retiring adds a revision: the entry leaves default query
						results, its history stays, and updating it later brings it back.
					</Text>
					<Textarea
						label="Reason"
						rows={2}
						maxLength={REASON_MAX}
						value={reason}
						onChange={event => setReason(event.currentTarget.value)}
						placeholder="Why it no longer holds. Kept in the entry's history."
					/>
					<Group gap="sm">
						<Button type="submit" color="red" disabled={missing > 0 || retire.isPending}>
							Retire entry
						</Button>
						{missing > 0 && <Text size="xs">A reason is required.</Text>}
					</Group>
					<Fault error={retire.error} />
				</Stack>
			</Alert>
		</form>
	);
}

/** `home`: the linked instance that holds the entry, where the upvote is then recorded; null for an entry of this instance. */
export function Vote({ id, home = null }: { id: string; home?: string | null }) {
	const { connection } = useKnowd();
	const scored = useScored();
	const vote = useMutation({
		mutationFn: (retract: boolean) => connection.request({ op: "entry.upvote", id, retract, ...(home === null ? {} : { instance: home }) }),
		onSuccess: score => scored(id, score, home),
	});
	return (
		<Group gap="xs" wrap="wrap" align="center">
			<Button size="compact-sm" variant="light" disabled={vote.isPending} onClick={() => vote.mutate(false)}>
				Upvote
			</Button>
			<Button size="compact-sm" variant="subtle" disabled={vote.isPending} onClick={() => vote.mutate(true)}>
				Retract upvote
			</Button>
			{vote.isSuccess && (
				<Text size="xs" c="dimmed">
					{vote.variables ? "Your upvote is retracted." : "Your upvote is recorded."}
				</Text>
			)}
			<Fault error={vote.error} />
		</Group>
	);
}

function AssessForm({ id, home, mine }: { id: string; home: string | null; mine: Assessment | undefined }) {
	const { connection } = useKnowd();
	const scored = useScored();
	const [verdict, setVerdict] = useState<Verdict>(mine?.verdict ?? "verified");
	const [confidence, setConfidence] = useState(String(mine?.confidence ?? 0.8));
	const [evidence, setEvidence] = useState(mine?.evidence ?? "");
	const assess = useMutation({
		mutationFn: () =>
			connection.request({
				op: "entry.assess",
				id,
				verdict,
				confidence: Number(confidence),
				evidence: evidence.trim(),
				...(home === null ? {} : { instance: home }),
			}),
		onSuccess: score => scored(id, score, home),
	});
	const sure = confidence.trim() === "" ? Number.NaN : Number(confidence);
	const missing = EVIDENCE_MIN - evidence.trim().length;
	const ready = sure > 0 && sure <= 1 && missing <= 0;
	return (
		// The button states what is missing, which says more than the browser's own validation bubbles.
		<form
			noValidate
			onSubmit={event => {
				event.preventDefault();
				if (ready) assess.mutate();
			}}
		>
			<Stack gap="sm">
				<Text fw={600}>{mine ? "Replace your assessment" : "Assess this revision"}</Text>
				<Text size="xs" c="dimmed">
					Record that you checked the claim yourself. Each principal has one assessment per revision; a later one replaces it, and
					a new revision of the entry starts unassessed.
				</Text>
				<Group gap="xl" align="flex-start" wrap="wrap">
					<Radio.Group value={verdict} onChange={value => setVerdict(value as Verdict)} label="Verdict">
						<Group gap="md" mt={8}>
							{VERDICTS.map(option => (
								<Radio key={option} value={option} label={option} size="sm" />
							))}
						</Group>
					</Radio.Group>
					<NumberInput
						label="Confidence in the verdict"
						min={0.05}
						max={1}
						step={0.05}
						w={200}
						value={confidence}
						onChange={value => setConfidence(String(value))}
					/>
				</Group>
				<Textarea
					label="Evidence"
					rows={4}
					maxLength={EVIDENCE_MAX}
					value={evidence}
					onChange={event => setEvidence(event.currentTarget.value)}
					placeholder="What you checked and what you observed."
				/>
				<Group gap="sm">
					<Button type="submit" disabled={!ready || assess.isPending}>
						{mine ? "Replace assessment" : "Record assessment"}
					</Button>
					{!(sure > 0 && sure <= 1) && (
						<Text size="xs" c="dimmed">
							Confidence must be above 0 and at most 1.
						</Text>
					)}
					{missing > 0 && (
						<Text size="xs" c="dimmed">
							Evidence needs {count(missing, "more character")}.
						</Text>
					)}
				</Group>
				<Fault error={assess.error} />
			</Stack>
		</form>
	);
}
