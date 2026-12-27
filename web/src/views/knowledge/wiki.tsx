/**
 * Reading mode: an entry is a page, a topic is an index of the topics and pages below it, and the
 * topic tree is the way around. Every link between pages stays in this mode.
 */
import type { EntryDetail, EntryResult, EntryStub } from "@know/protocol";
import { Accordion, Anchor, Badge, Box, Breadcrumbs, Card, Flex, Group, ScrollArea, SimpleGrid, Stack, Text, Title } from "@mantine/core";
import { useMemo, useState } from "react";
import { preview, Prose } from "../../boundary.tsx";
import { useEntry, useEntryHistory } from "../../data.ts";
import { count, fullTime } from "../../format.ts";
import { typeHref } from "../../route.ts";
import { isPublic } from "../../scope.tsx";
import { BranchMark, isNote, NoteMark, Score, Time } from "../../ui.tsx";
import { SendToChannel, SharedCount, SharedIn } from "../channels/share.tsx";
import { instanceLabel, usePeerNames, usePeers } from "../instances/queries.ts";
import { QueryState, ScopeBadges } from "../tasks/parts.tsx";
import { RawData, useEntryText } from "./data.tsx";
import { Answers, HomeBanner, ImportedBanner } from "./elsewhere.tsx";
import {
	AccessRequest,
	Assessments,
	BranchBanner,
	EntryFacts,
	Referrers,
	RelatedScopes,
	Retire,
	RevisionBanner,
	RevisionHistory,
	Vote,
} from "./entry.tsx";
import { MeaningFound, Similarity } from "./meaning.tsx";
import { EntryNotes, NoteBody } from "./notes.tsx";
import { type TopicToggles, TopicTree } from "./parts.tsx";
import { NavContext, navFrom, useNav } from "./place.ts";
import { meaningText, QUERY_MAX } from "./queries.ts";
import { findTopic, isWithin, type TopicNode, topicPath, topicTree } from "./topics.ts";
import { useWiki, wikiEntryKey, wikiIndexHref, type WikiQuery } from "./wiki-queries.ts";

/** How many pages an index shows under each topic. */
const SECTION_PAGES = 6;
/** How wide the topic rail is. */
const RAIL = 240;
/** How much of its colour a list keeps while the answer on screen is the one before the filters changed. */
const STALE = 0.55;

/** The link to a topic's index, or with "" to the index of everything. */
type TopicLink = (topic: string) => string;

export function WikiMode({ reading }: { reading: boolean }) {
	const { spot } = useNav();
	const { find } = spot;
	const [toggled, setToggled] = useState<TopicToggles>(new Map());
	const wiki = useWiki(find);
	const roots = topicTree(wiki.counts);
	const topicLink: TopicLink = topic => wikiIndexHref(spot, { topic }, spot.at, wiki.peers.data ?? []);
	const tree = { roots, href: topicLink, toggled, onToggle: setToggled };
	return (
		<Flex direction={{ base: "column", sm: "row" }} align={{ base: "stretch", sm: "flex-start" }} gap="lg" style={{ minHeight: 0 }}>
			<Box component="nav" display={reading ? "none" : undefined} w={{ base: "100%", sm: RAIL }} style={{ flexShrink: 0 }} aria-label="Topics">
				<ScrollArea.Autosize mah={{ base: "30vh", sm: "70vh" }} type="auto" offsetScrollbars="y">
					<TopicStatus wiki={wiki} empty={roots.length === 0} />
					{roots.length > 0 && (
						spot.entry === null ? <TopicTree {...tree} selected={find.topic.trim()} /> : (
							<PageTopicTree id={spot.entry} revision={spot.revision} at={spot.at} tree={tree} />
						)
					)}
				</ScrollArea.Autosize>
			</Box>
			<Box flex={1} miw={0} maw={reading ? "108ch" : "80ch"} mx={reading ? "auto" : undefined}>
				{spot.entry === null ? (
					<WikiIndex roots={roots} wiki={wiki} topicLink={topicLink} />
				) : (
					<WikiPage key={`${spot.at ?? ""} ${spot.entry}`} id={spot.entry} revision={spot.revision} at={spot.at} topicLink={topicLink} />
				)}
			</Box>
		</Flex>
	);
}

function TopicStatus({ wiki, empty }: { wiki: WikiQuery; empty: boolean }) {
	return (
		<Stack gap="xs" role="status">
			{wiki.needsPeers && <QueryState query={wiki.peers} />}
			{wiki.ready && wiki.origins.length === 0 && (
				<Text size="sm" c="dimmed">No selected instance is linked. This instance is excluded.</Text>
			)}
			{wiki.topics.map((query, index) => (
				<Stack key={wiki.origins[index] ?? "here"} gap={2}>
					{(query.isPending || query.isFetching || query.error) && (
						<Text size="xs" c="dimmed">Topics on {wiki.origins[index] ?? "this instance"}</Text>
					)}
					<QueryState query={query} />
					{query.isFetching && !query.isPending && <Text size="xs" c="dimmed">Updating topic counts.</Text>}
				</Stack>
			))}
			{wiki.counted && !wiki.complete && <Text size="xs" c="orange">Topic counts are partial or out of date.</Text>}
			{wiki.complete && wiki.origins.length > 0 && empty && <Text size="sm" c="dimmed">No matching topics.</Text>}
		</Stack>
	);
}

function SearchStatus({ wiki }: { wiki: WikiQuery }) {
	return (
		<Stack gap="xs">
			<QueryState query={wiki.ready ? wiki.pages : wiki.peers} />
			{wiki.pages.isPlaceholderData && <Text size="sm" c="dimmed">Updating pages for the selected filters and instances.</Text>}
			{wiki.pages.isFetching && !wiki.pages.isPending && !wiki.pages.isPlaceholderData && (
				<Text size="sm" c="dimmed">Refreshing pages; showing the last answer.</Text>
			)}
			{wiki.answer && <Answers answers={wiki.answer.instances} local={wiki.sources.local} />}
			{wiki.answer && !wiki.searchComplete && <Text size="sm" c="orange">Search results are partial, out of date or unavailable.</Text>}
		</Stack>
	);
}

/** The tree while a page is open: the page's own topic is the one marked, wherever the reader came from. */
function PageTopicTree({
	id,
	revision,
	at,
	tree,
}: {
	id: string;
	revision: number | null;
	at: string | null;
	tree: { roots: readonly TopicNode[]; href: TopicLink; toggled: TopicToggles; onToggle(next: TopicToggles): void };
}) {
	const detail = useEntry(id, revision, at);
	return <TopicTree {...tree} selected={detail.data?.topic ?? ""} />;
}

function Crumbs({ topic, topicLink }: { topic: string; topicLink: TopicLink }) {
	return (
		<Breadcrumbs separator="/" aria-label="Topic">
			<Anchor size="sm" href={topicLink("")}>
				Index
			</Anchor>
			{topic === ""
				? []
				: topicPath(topic).map(step => (
						<Anchor key={step} size="sm" href={topicLink(step)}>
							{step.slice(step.lastIndexOf(".") + 1)}
						</Anchor>
					))}
		</Breadcrumbs>
	);
}

function PageItem({ entry }: { entry: EntryResult }) {
	const nav = useNav();
	const names = usePeerNames();
	const at = entry.home === null ? null : (names.get(entry.home) ?? entry.home);
	return (
		<Stack gap={2}>
			<Group gap={6} align="baseline" wrap="wrap">
				<Anchor size="sm" fw={500} href={nav.entry(entry.id, at)}>
					{entry.restricted ? "Restricted entry" : entry.title}
				</Anchor>
				{entry.home !== null && <Badge size="xs" variant="light" color="grape">on {instanceLabel(entry.home, names)}</Badge>}
				{isNote(entry) ? (
					<NoteMark resolved={entry.retired} />
				) : (
					<Text size="xs" c="dimmed">
						{entry.type}
					</Text>
				)}
				{entry.retired && !isNote(entry) && (
					<Badge size="xs" variant="light" color="orange">
						retired
					</Badge>
				)}
				{entry.similarity !== undefined && <Similarity value={entry.similarity} />}
				<Time at={entry.revised_at} />
			</Group>
			{entry.summary !== null && (
				<Text size="xs" c="dimmed" lineClamp={2}>
					{preview(entry.summary)}
				</Text>
			)}
		</Stack>
	);
}

/**
 * The index of the open topic, or of everything: the topics directly below it, each with its first
 * pages in the order asked for, then the pages filed under the topic itself. A search by meaning
 * gets its pages in one list instead, closest first: the topic counts know nothing of closeness.
 */
function WikiIndex({ roots, wiki, topicLink }: { roots: readonly TopicNode[]; wiki: WikiQuery; topicLink: TopicLink }) {
	const { find } = useNav().spot;
	const topic = find.topic.trim();
	const { pages, entries, counted } = wiki;
	const node = topic === "" ? null : findTopic(roots, topic);
	const below = topic === "" ? roots : (node?.children ?? []);
	const total = topic === "" ? roots.reduce((sum, root) => sum + root.total, 0) : (node?.total ?? 0);
	const here = entries.filter(entry => entry.topic === topic);
	const uncounted = entries.filter(entry => entry.topic !== topic && !below.some(child => isWithin(entry.topic, child.topic)));
	const searched = meaningText(find) !== null;
	const ranked =
		find.order === "top"
			? "highest weight first"
			: find.order === "default" && find.who.q.trim() !== ""
				? "best match first"
				: "most recent first";
	const heading = (
		<>
			<Crumbs topic={topic} topicLink={topicLink} />
			<Title order={2} ff={topic === "" ? undefined : "monospace"}>
				{topic === "" ? "Knowledge" : topic}
			</Title>
		</>
	);
	if (searched) {
		return (
			<Stack gap="md" component="article">
				{heading}
				<SearchStatus wiki={wiki} />
				{wiki.searchComplete && <MeaningFound query={pages} found={entries.length} />}
				<Stack gap="sm" opacity={pages.isPlaceholderData ? STALE : 1}>
					{entries.map(entry => (
						<PageItem key={wikiEntryKey(entry)} entry={entry} />
					))}
				</Stack>
				{entries.length >= QUERY_MAX && (
					<Text size="xs" c="dimmed">
						These are the {QUERY_MAX} closest. Tighten the closeness or the filters to see fewer.
					</Text>
				)}
			</Stack>
		);
	}
	return (
		<Stack gap="md" component="article">
			{heading}
			{counted && (
				<Group gap="md" align="baseline">
					<Text size="xs" c="dimmed">
						{count(total, "page")}{!wiki.complete && " (partial or out of date)"}
					</Text>
					{below.length > 0 && (
						<Text size="xs" c="dimmed">
							{count(below.length, "topic")} below
						</Text>
					)}
					<Text size="xs" c="dimmed">
						{ranked}
					</Text>
				</Group>
			)}
			<SearchStatus wiki={wiki} />
			{wiki.complete && wiki.searchComplete && total === 0 && entries.length === 0 && (
				<Text size="sm" c="dimmed">
					{topic === "" ? "No pages match." : "No pages match at or below this topic."}
				</Text>
			)}
			{below.length > 0 && (
				<SimpleGrid cols={{ base: 1, md: 2 }} spacing="md" style={{ opacity: pages.isPlaceholderData ? STALE : 1 }}>
					{below.map(child => {
						const first = entries.filter(entry => isWithin(entry.topic, child.topic)).slice(0, SECTION_PAGES);
						return (
							<Card key={child.topic} withBorder padding="md">
								<Stack gap="xs">
									<Group gap={6} align="baseline">
										<Anchor fw={600} href={topicLink(child.topic)}>
											{child.name}
										</Anchor>
										<Text size="xs" c="dimmed">
											{child.total}
										</Text>
									</Group>
									{child.children.length > 0 && (
										<Group gap={6} wrap="wrap">
											{child.children.map(grandchild => (
												<Anchor key={grandchild.topic} size="xs" href={topicLink(grandchild.topic)}>
													{grandchild.name}
												</Anchor>
											))}
										</Group>
									)}
									<Stack gap="xs">
										{first.map(entry => (
											<PageItem key={wikiEntryKey(entry)} entry={entry} />
										))}
									</Stack>
									{child.total > first.length && (
										<Anchor size="xs" href={topicLink(child.topic)}>
											All {count(child.total, "page")}
										</Anchor>
									)}
								</Stack>
							</Card>
						);
					})}
				</SimpleGrid>
			)}
			{here.length > 0 && (
				<Stack gap="xs">
					<Title order={3}>{below.length > 0 ? "Pages filed under this topic itself" : "Pages"}</Title>
					<Stack gap="sm" opacity={pages.isPlaceholderData ? STALE : 1}>
						{here.map(entry => (
							<PageItem key={wikiEntryKey(entry)} entry={entry} />
						))}
					</Stack>
				</Stack>
			)}
			{uncounted.length > 0 && (
				<Stack gap="sm">
					<Title order={3}>Pages with unavailable topic counts</Title>
					{uncounted.map(entry => <PageItem key={wikiEntryKey(entry)} entry={entry} />)}
				</Stack>
			)}
			{entries.length >= QUERY_MAX && (
				<Text size="xs" c="dimmed">
					Only the first {QUERY_MAX} matching pages are shared out here. Open a topic to see more of its own.
				</Text>
			)}
		</Stack>
	);
}

function WikiPage({ id, revision, at, topicLink }: { id: string; revision: number | null; at: string | null; topicLink: TopicLink }) {
	const nav = useNav();
	const detail = useEntry(id, revision, at);
	const peers = usePeers().data ?? [];
	const within = useMemo(() => ({
		...navFrom(nav.spot, at),
		narrowed: (change: Partial<typeof nav.spot.find>) => wikiIndexHref(nav.spot, change, at, peers),
	}), [nav.spot, at, peers]);
	return (
		<NavContext.Provider value={within}>
			<Stack gap="md" component="article">
				<QueryState query={detail} />
				{detail.data &&
					(detail.data.restricted ? (
						<StubPage entry={detail.data} topicLink={topicLink} />
					) : isNote(detail.data) && detail.data.home === null ? (
						<>
							<Crumbs topic={detail.data.topic} topicLink={topicLink} />
							<NoteBody entry={detail.data} heading={title => <Title order={2}>{title}</Title>} />
						</>
					) : (
						<Page entry={detail.data} topicLink={topicLink} />
					))}
			</Stack>
		</NavContext.Provider>
	);
}

function StubPage({ entry, topicLink }: { entry: EntryStub; topicLink: TopicLink }) {
	return (
		<Stack gap="md">
			<Crumbs topic={entry.topic} topicLink={topicLink} />
			<Title order={2}>Restricted entry</Title>
			<BranchBanner entry={entry} />
			{entry.summary !== null && <Prose text={entry.summary} />}
			<EntryFacts entry={entry} />
			{entry.home === null ? <AccessRequest id={entry.id} /> : (
				<Text size="sm" c="dimmed">Access must be requested on the instance that holds this page.</Text>
			)}
		</Stack>
	);
}

function Page({ entry, topicLink }: { entry: EntryDetail; topicLink: TopicLink }) {
	const nav = useNav();
	const text = useEntryText(entry, "document");
	const history = useEntryHistory(entry.id, entry.home);
	const peers = usePeers().data ?? [];
	const current = entry.revision === entry.latest_revision;
	const change = history.data?.find(revision => revision.revision === entry.revision)?.change ?? null;
	// Which fold at the foot of the page is open; "history" is what the line above it opens.
	const [open, setOpen] = useState<string | null>(null);
	return (
		<Stack gap="md">
			<Crumbs topic={entry.topic} topicLink={topicLink} />
			<Title order={2} lh={1.25}>
				{entry.title}
			</Title>
			<Group gap="sm" wrap="wrap" align="baseline">
				{entry.home === null ? (
					<Anchor size="sm" href={typeHref(entry.type, entry.version)}>{entry.type}</Anchor>
				) : <Text size="sm">{entry.type}</Text>}
				{isNote(entry) && <NoteMark resolved={entry.retired} />}
				<Text size="xs" c="dimmed">
					revised by {entry.revised_by.handle}
				</Text>
				<Time at={entry.revised_at} />
				{entry.retired && (
					<Badge size="xs" variant="light" color="orange">
						retired
					</Badge>
				)}
				{entry.tags.map(tag => (
					<Anchor key={tag} size="xs" href={wikiIndexHref(nav.spot, { tags: [tag] }, nav.home, peers)}>
						<Badge size="xs" variant="light" color="gray" tt="none">
							{tag}
						</Badge>
					</Anchor>
				))}
				{!isPublic(entry.scope) && <ScopeBadges scope={entry.scope} size="xs" />}
				{entry.branch !== null && <BranchMark branch={entry.branch} />}
				{text.toggle}
			</Group>
			{entry.home === null && <SendToChannel entry={entry.id} />}
			{entry.home !== null && <HomeBanner entry={entry} home={entry.home} />}
			<ImportedBanner entry={entry} />
			<RevisionBanner entry={entry} />
			<BranchBanner entry={entry} />
			{text.summary}

			{text.fields}

			<Stack gap="xs">
				<Title order={3}>Referenced by</Title>
				<Referrers id={entry.id} home={entry.home} />
			</Stack>
			{entry.home === null && <>
			<Stack gap="xs">
				<Title order={3}>Notes</Title>
				<EntryNotes entry={entry} />
			</Stack>
			<Stack gap="xs">
				<Group gap={6} align="baseline">
					<Title order={3}>Shared in channels</Title>
					<SharedCount id={entry.id} />
				</Group>
				<SharedIn id={entry.id} />
			</Stack>
			</>}
			<Stack gap="xs">
				<Title order={3}>Related scopes</Title>
				{entry.related_scopes.length === 0 ? (
					<Text size="sm" c="dimmed">
						This page points to no other scope.
					</Text>
				) : (
					<Group gap={6} align="baseline">
						<Text size="sm">Related knowledge is kept in</Text>
						<RelatedScopes scopes={entry.related_scopes} />
					</Group>
				)}
			</Stack>

			<Stack gap="xs" component="footer">
				<QueryState query={history} />
				<Text size="xs" c="dimmed">
					Revision {entry.revision}
					{!current && ` of ${entry.latest_revision}`}, made by {entry.revised_by.handle} on {fullTime(entry.revised_at)}
					{change !== null ? `: ${change}` : entry.revision === 1 && history.data ? ". First recorded." : "."}{" "}
					<Anchor size="xs" component="button" type="button" onClick={() => setOpen("history")}>
						History
					</Anchor>
				</Text>
				<Accordion value={open} onChange={setOpen} variant="separated">
					<Accordion.Item value="feedback">
						<Accordion.Control>
							<Group gap="sm" align="baseline">
								<Text size="sm">Feedback</Text>
								<Score score={entry} />
							</Group>
						</Accordion.Control>
						<Accordion.Panel>
							<Stack gap="md">
								<Vote id={entry.id} home={entry.home} />
								<Text fw={600}>{current ? "Assessments" : `Assessments of revision ${entry.revision}`}</Text>
								<Assessments entry={entry} />
							</Stack>
						</Accordion.Panel>
					</Accordion.Item>
					<Accordion.Item value="history">
						<Accordion.Control>History{history.data && `, ${count(history.data.length, "revision")}`}</Accordion.Control>
						<Accordion.Panel>
							<RevisionHistory entry={entry} />
						</Accordion.Panel>
					</Accordion.Item>
					<Accordion.Item value="details">
						<Accordion.Control>Details, scope and raw data</Accordion.Control>
						<Accordion.Panel>
							<Stack gap="md">
								<EntryFacts entry={entry} />
								<RawData entry={entry} />
							</Stack>
						</Accordion.Panel>
					</Accordion.Item>
					{entry.home === null && current && !entry.retired && (
						<Accordion.Item value="retire">
							<Accordion.Control>Retire</Accordion.Control>
							<Accordion.Panel>
								<Retire id={entry.id} />
							</Accordion.Panel>
						</Accordion.Item>
					)}
				</Accordion>
			</Stack>
		</Stack>
	);
}
