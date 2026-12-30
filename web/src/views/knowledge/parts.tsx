/**
 * What the modes share: a result list, the entry beside it, and the topic tree. Mantine
 * throughout; the Tasks page's small pieces (errors, query state, scopes) are used as they are
 * rather than built a second time.
 */
import type { EntryResult } from "@know/protocol";
import { ActionIcon, Anchor, Badge, Box, Button, Card, Drawer, Group, ScrollArea, Stack, Text } from "@mantine/core";
import { IconChevronRight } from "@tabler/icons-react";
import { type ReactNode, useState } from "react";
import { preview } from "../../boundary.tsx";
import { useEntry } from "../../data.ts";
import { go } from "../../route.ts";
import { isPublic } from "../../scope.tsx";
import { BranchMark, isNote, NoteMark, Score, Time } from "../../ui.tsx";
import { instanceLabel, usePeers } from "../instances/queries.ts";
import { QueryState, ScopeBadges } from "../tasks/parts.tsx";
import { Answers } from "./elsewhere.tsx";
import { EntryPane } from "./entry.tsx";
import { MeaningFound, Similarity } from "./meaning.tsx";
import { type Find, useNav } from "./place.ts";
import { meaningText, searchWhere, useEntryList, useEntrySearch } from "./queries.ts";
import { isWithin, type TopicNode } from "./topics.ts";

/** With this many top-level topics or fewer, they start out open. */
const OPEN_ROOTS = 8;
/** How much of its colour a list keeps while the answer on screen is the one before the filters changed. */
const STALE = 0.55;

/** `where`: the name of the linked instance the entry is kept on; null for an entry of this instance. */
function EntryRow({ entry, selected, to, where }: { entry: EntryResult; selected: boolean; to: string; where: string | null }) {
	return (
		<Card
			component="a"
			href={to}
			withBorder
			padding="sm"
			aria-current={selected || undefined}
			bg={selected ? "var(--mantine-primary-color-light)" : undefined}
		>
			<Stack gap={6}>
				<Group justify="space-between" align="flex-start" wrap="nowrap" gap="sm">
					<Text fw={600} lh={1.35} style={{ overflowWrap: "anywhere" }}>
						{entry.restricted ? "Restricted entry" : entry.title}
					</Text>
					<Group gap="xs" wrap="nowrap" style={{ flexShrink: 0 }} fz="xs" c="dimmed">
						{entry.similarity !== undefined && <Similarity value={entry.similarity} />}
						<Time at={entry.revised_at} />
					</Group>
				</Group>
				{entry.summary !== null && (
					<Text size="sm" c="dimmed" lineClamp={2}>
						{preview(entry.summary)}
					</Text>
				)}
				<Group gap={6} wrap="wrap" align="baseline">
					{where !== null && (
						<Badge size="xs" variant="light" color="grape" title={`Kept on the linked instance ${where} and read there`}>
							on {where}
						</Badge>
					)}
					{entry.imported !== null && (
						<Badge size="xs" variant="light" color="gray" title="A copy of an entry of a linked instance, imported here">
							imported
						</Badge>
					)}
					<Text size="xs" c="dimmed" ff="monospace">
						{entry.topic}
					</Text>
					{isNote(entry) ? (
						<NoteMark resolved={entry.retired} />
					) : (
						<Text size="xs" c="dimmed">
							{entry.type}
						</Text>
					)}
					{entry.revision > 1 && !isNote(entry) && (
						<Text size="xs" c="dimmed" title={`Last revised by ${entry.revised_by.handle}`}>
							revision {entry.revision}
						</Text>
					)}
					{entry.retired && !isNote(entry) && (
						<Badge size="xs" variant="light" color="orange">
							retired
						</Badge>
					)}
					{entry.tags.map(tag => (
						<Badge key={tag} size="xs" variant="light" color="gray" tt="none">
							{tag}
						</Badge>
					))}
					{entry.branch !== null && <BranchMark branch={entry.branch} />}
				</Group>
				<Group gap="xs" wrap="wrap" align="baseline" fz="xs" c="dimmed">
					<Text size="xs" c="dimmed">
						{entry.created_by.handle}
					</Text>
					{!isPublic(entry.scope) && <ScopeBadges scope={entry.scope} size="xs" />}
					{/* A note's confidence is nobody's judgement yet. */}
					{!isNote(entry) && <Score score={entry} terse />}
				</Group>
			</Stack>
		</Card>
	);
}

/**
 * The entries the filters match, each a link that selects it. `federated`: the search also goes
 * to the linked instances the filters name, and says what each of them did.
 */
export function Results({ find, federated = false }: { find: Find; federated?: boolean }) {
	const nav = useNav();
	const peers = usePeers().data ?? [];
	const where = federated ? searchWhere(find, peers) : null;
	const here = useEntryList(find, find.limit, where === null);
	const far = useEntrySearch(find, where);
	const results = where === null ? here : far;
	const entries = where === null ? (here.data ?? []) : (far.data?.entries ?? []);
	const names = new Map(peers.map(peer => [peer.id, peer.name]));
	const { spot } = nav;
	return (
		<Stack gap="sm">
			{where !== null && far.data && <Answers answers={far.data.instances} local={where.local} />}
			{/* A search by meaning that finds nothing says so itself, with the ways out. */}
			<QueryState query={results} empty={entries.length === 0 && meaningText(find) === null && "No entries match."} />
			<MeaningFound query={results} found={entries.length} />
			<Stack gap="xs" opacity={results.isPlaceholderData ? STALE : 1}>
				{entries.map(entry => {
					const home = entry.home === null ? null : instanceLabel(entry.home, names);
					// An imported copy has the id of its original, so the two can be in one list.
					const at = entry.home === null ? null : (names.get(entry.home) ?? entry.home);
					return (
						<EntryRow
							key={`${entry.home ?? ""} ${entry.id}`}
							entry={entry}
							selected={entry.id === spot.entry && at === spot.at}
							to={nav.entry(entry.id, at)}
							where={home}
						/>
					);
				})}
			</Stack>
			{entries.length >= find.limit && (
				<Text size="xs" c="dimmed">
					Showing the first {find.limit}. Narrow the filters or raise the limit to see more.
				</Text>
			)}
		</Stack>
	);
}

/** The selected entry, in a drawer beside a list or the graph. `extra` goes above it, which the graph uses for what it is connected to. */
export function EntryDrawer({ extra }: { extra?: ReactNode }) {
	const { spot, to } = useNav();
	const closed = to({ entry: null, revision: null });
	const [reading, setReading] = useState(false);
	return (
		<Drawer
			opened={spot.entry !== null}
			onClose={() => {
				setReading(false);
				go(closed);
			}}
			position="right"
			size={reading ? "100%" : "xl"}
			padding="lg"
			title={
				<Group gap="md">
					{spot.entry === null ? <Text fw={700}>Entry</Text> : <PanelTitle id={spot.entry} revision={spot.revision} at={spot.at} />}
					<Button size="compact-xs" variant="subtle" onClick={() => setReading(value => !value)}>
						{reading ? "Exit reading mode" : "Reading mode"}
					</Button>
				</Group>
			}
			scrollAreaComponent={ScrollArea.Autosize}
			// A value with no break in it (an id, a hash, a URL) would otherwise widen the panel far
			// past the drawer: one 258-character token made it 2,412px inside 780.
			classNames={{ body: "knowledge-panel" }}
		>
			{spot.entry !== null && (
				<Stack gap="md" maw={reading ? "108ch" : undefined} mx="auto">
					{extra}
					<EntryPane key={`${spot.at ?? ""} ${spot.entry}`} id={spot.entry} revision={spot.revision} at={spot.at} />
				</Stack>
			)}
		</Drawer>
	);
}

/** What the drawer is called: a note is a note, not an entry. The entry is already being loaded for the pane. */
function PanelTitle({ id, revision, at }: { id: string; revision: number | null; at: string | null }) {
	const detail = useEntry(id, revision, at);
	return <Text fw={700}>{detail.data !== undefined && isNote(detail.data) ? "Note" : "Entry"}</Text>;
}

/** The topics the user opened (true) or closed (false) by hand. */
export type TopicToggles = ReadonlyMap<string, boolean>;

/**
 * The topic hierarchy, each topic with the number of entries at and below it. `href` links to a
 * topic, or with "" to all of them. Topics on the way to the selected one are open; the rest is as
 * the user left it, which the mode keeps in `toggled` so the tree survives whatever is beside it.
 */
export function TopicTree({
	roots,
	selected,
	href,
	toggled,
	onToggle,
}: {
	roots: readonly TopicNode[];
	selected: string;
	href(topic: string): string;
	toggled: TopicToggles;
	onToggle(next: TopicToggles): void;
}) {
	const total = roots.reduce((sum, node) => sum + node.total, 0);
	const level = (nodes: readonly TopicNode[], depth: number): ReactNode =>
		nodes.map(node => {
			const open =
				toggled.get(node.topic) ?? ((selected !== "" && isWithin(selected, node.topic)) || (depth === 0 && roots.length <= OPEN_ROOTS));
			return (
				<Box key={node.topic}>
					<Group gap={4} wrap="nowrap" pl={depth * 12}>
						{node.children.length > 0 ? (
							<ActionIcon
								size="xs"
								variant="subtle"
								color="gray"
								aria-expanded={open}
								aria-label={`${open ? "Close" : "Open"} ${node.topic}`}
								onClick={() => onToggle(new Map(toggled).set(node.topic, !open))}
							>
								<IconChevronRight size={14} style={{ transform: open ? "rotate(90deg)" : undefined }} />
							</ActionIcon>
						) : (
							<Box w={22} />
						)}
						<Anchor
							href={href(node.topic)}
							aria-current={node.topic === selected ? "true" : undefined}
							underline="never"
							c={node.topic === selected ? undefined : "var(--mantine-color-text)"}
							fw={node.topic === selected ? 600 : 400}
							flex={1}
							title={`${node.topic}: ${node.own} here, ${node.total - node.own} below`}
						>
							<Group gap={6} justify="space-between" wrap="nowrap">
								<Text size="sm" truncate>
									{node.name}
								</Text>
								<Text size="xs" c="dimmed">
									{node.total}
								</Text>
							</Group>
						</Anchor>
					</Group>
					{open && node.children.length > 0 && level(node.children, depth + 1)}
				</Box>
			);
		});
	return (
		<Stack gap={2}>
			<Group gap={4} wrap="nowrap">
				<Box w={22} />
				<Anchor
					href={href("")}
					aria-current={selected === "" ? "true" : undefined}
					underline="never"
					c={selected === "" ? undefined : "var(--mantine-color-text)"}
					fw={selected === "" ? 600 : 400}
					flex={1}
				>
					<Group gap={6} justify="space-between" wrap="nowrap">
						<Text size="sm">All topics</Text>
						<Text size="xs" c="dimmed">
							{total}
						</Text>
					</Group>
				</Anchor>
			</Group>
			{level(roots, 0)}
		</Stack>
	);
}
