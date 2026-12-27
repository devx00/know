/**
 * The entries the filters match as a node-link diagram: nodes are entries, edges the references
 * between them. The drawing itself is the canvas of `scene.ts`, which is kept as it is: only the
 * frame around it, the legend and the panel beside it are Mantine.
 */
import type { EntryGraph, EntryResult } from "@know/protocol";
import { ActionIcon, Anchor, Box, Group, Paper, Stack, Text, Title, UnstyledButton } from "@mantine/core";
import { IconMinus, IconPlus } from "@tabler/icons-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { count } from "../../format.ts";
import { go } from "../../route.ts";
import { QueryState } from "../tasks/parts.tsx";
import { EntryDrawer } from "./parts.tsx";
import { type Grouping, useNav } from "./place.ts";
import { entryLabel, useGraph, weight } from "./queries.ts";
import { Scene, type SceneData } from "./scene.ts";

/** How wide the panel beside the graph is. */
const PANEL = 320;
/** How tall the canvas is at the least: below that a graph says nothing. */
const GRAPH_MIN = 420;
/** How many of the most connected entries the overview lists. */
const HUBS = 8;
const ZOOM_STEP = 1.4;
/** The radius of an entry that nothing shown refers to: still easy to hit. */
const RADIUS_MIN = 5;
/** Added per square root of the references to an entry, so a hub stands out without dwarfing the rest. */
const RADIUS_STEP = 3.2;
const RADIUS_MAX = 22;
/** How solid the least weighty entry is drawn: pale, but plainly there. */
const OPACITY_MIN = 0.35;
/** The least an entry can weigh (no upvotes, confidence near 0), and the weight from which it is drawn solid. */
const WEIGHT_MIN = 0.5;
const WEIGHT_SOLID = 3;

interface Group {
	key: string;
	label: string;
	color: string;
	entries: number;
}

interface Model {
	scene: SceneData;
	groups: Group[];
	entries: ReadonlyMap<string, EntryResult>;
	/** How many references each entry takes part in, among those shown. */
	degree: ReadonlyMap<string, number>;
}

/**
 * What groups the nodes. By topic it is one level below what all of them share: under `know` the
 * groups are `know.daemon`, `know.web` and so on, whatever depth the entries themselves sit at.
 */
function groupKeys(nodes: readonly EntryResult[], grouping: Grouping): string[] {
	if (grouping === "type") return nodes.map(node => node.type);
	const paths = nodes.map(node => node.topic.split("."));
	const first = paths[0] ?? [];
	let shared = 0;
	while (shared < first.length && paths.every(path => path[shared] === first[shared])) shared += 1;
	return paths.map(path => path.slice(0, shared + 1).join("."));
}

function modelOf(graph: EntryGraph, grouping: Grouping): Model {
	const keys = groupKeys(graph.nodes, grouping);
	const sizes = new Map<string, number>();
	for (const key of keys) sizes.set(key, (sizes.get(key) ?? 0) + 1);
	// Biggest first: it gets the middle of the layout and the first colour.
	const groups = [...sizes]
		.sort(([a, sizeA], [b, sizeB]) => sizeB - sizeA || a.localeCompare(b))
		.map(([key, entries], index): Group => ({
			key,
			label: key,
			// Hues a golden angle apart stay distinct however many groups there are, and read on light and dark alike.
			color: `hsl(${Math.round((index * 137.508 + 215) % 360)} 58% 52%)`,
			entries,
		}));
	const indexOf = new Map<string, number>(groups.map((group, index) => [group.key, index]));
	const degree = new Map<string, number>();
	// References to an entry from the others shown: what its node is sized by.
	const referrers = new Map<string, number>();
	for (const edge of graph.edges) {
		degree.set(edge.from, (degree.get(edge.from) ?? 0) + 1);
		degree.set(edge.to, (degree.get(edge.to) ?? 0) + 1);
		if (edge.from !== edge.to) referrers.set(edge.to, (referrers.get(edge.to) ?? 0) + 1);
	}
	return {
		scene: {
			nodes: graph.nodes.map((node, index) => ({
				id: node.id,
				label: entryLabel(node),
				group: indexOf.get(keys[index] ?? "") ?? 0,
				r: Math.min(RADIUS_MAX, RADIUS_MIN + RADIUS_STEP * Math.sqrt(referrers.get(node.id) ?? 0)),
				// An entry nobody upvoted that only its writer vouches for stays pale; upvotes and confidence together make it solid.
				opacity:
					OPACITY_MIN +
					(1 - OPACITY_MIN) * Math.min(1, Math.max(0, (weight(node) - WEIGHT_MIN) / (WEIGHT_SOLID - WEIGHT_MIN))),
				stub: node.restricted,
				retired: node.retired,
			})),
			edges: graph.edges,
			groups,
		},
		groups,
		entries: new Map<string, EntryResult>(graph.nodes.map(node => [node.id, node])),
		degree,
	};
}

export function GraphMode({ embedded = false }: { embedded?: boolean }) {
	const nav = useNav();
	const { spot } = nav;
	const graph = useGraph(spot.find, spot.nodes);
	const model = useMemo(() => (graph.data ? modelOf(graph.data, spot.group) : null), [graph.data, spot.group]);
	// The group picked in the legend, by key: the others fade.
	const [focused, setFocused] = useState<string | null>(null);
	const [legend, setLegend] = useState(false);
	const focus = model && focused !== null ? model.groups.findIndex(group => group.key === focused) : -1;
	const nodes = graph.data?.nodes.length ?? 0;
	const edges = graph.data?.edges.length ?? 0;
	return (
		<>
			<Group align="stretch" gap="lg" wrap="nowrap" h={embedded ? "100dvh" : "100%"} style={{ minHeight: 0 }}>
				<Stack flex={1} miw={0} gap="xs" aria-label="Graph">
					<QueryState query={graph} />
					{graph.data && (
						<Group gap="md" wrap="wrap" align="baseline">
							<Text size="xs" c="dimmed">
								{count(nodes, "entry", "entries")}, {count(edges, "reference")}
							</Text>
							{graph.data.truncated && (
								<Text size="xs" c="dimmed">
									Only the newest {nodes} of the matching entries are shown. Narrow the filters
									{spot.nodes < 500 && " or raise the number of nodes"} to see the rest.
								</Text>
							)}
							{!embedded && nodes > 0 && edges === 0 && (
								<Text size="xs" c="dimmed">
									None of these entries refers to another one shown, so they are only gathered by {spot.group}.
								</Text>
							)}
							{embedded && nodes > 0 && (
								<Anchor component="button" type="button" size="xs" ml="auto" visibleFrom="md" aria-expanded={legend} onClick={() => setLegend(value => !value)}>
									{legend ? "Hide legend" : "Show legend"}
								</Anchor>
							)}
						</Group>
					)}
					{model && nodes === 0 && (
						<Text size="sm" c="dimmed">
							No entries match.
						</Text>
					)}
					{model && nodes > 0 && (
						<Paper withBorder flex={1} mih={embedded ? 0 : GRAPH_MIN} style={{ overflow: "hidden" }}>
							<GraphCanvas
								data={model.scene}
								selected={spot.entry}
								focus={focus < 0 ? null : focus}
								label={`Graph of ${count(nodes, "entry", "entries")} and ${count(edges, "reference")}. Scroll to zoom, drag to pan, or select a node to read it.`}
								refit={spot.group}
								onSelect={id => go(nav.to({ entry: id, revision: null }))}
							/>
						</Paper>
					)}
				</Stack>
				{(!embedded || legend) && (
					<Box w={PANEL} visibleFrom="md" style={{ flexShrink: 0, overflowY: "auto" }} aria-label="About the graph">
						{model && nodes > 0 && <Overview model={model} focused={focus < 0 ? null : focused} onFocus={setFocused} />}
					</Box>
				)}
			</Group>
			<EntryDrawer
				extra={graph.data && model && spot.at === null && spot.entry !== null ? <Connections graph={graph.data} model={model} id={spot.entry} /> : undefined}
			/>
		</>
	);
}

function GraphCanvas({
	data,
	selected,
	focus,
	label,
	refit,
	onSelect,
}: {
	data: SceneData;
	selected: string | null;
	focus: number | null;
	label: string;
	/** Whenever this changes the whole graph is brought back into view, as Fit does. */
	refit: string;
	onSelect(id: string | null): void;
}) {
	const canvas = useRef<HTMLCanvasElement>(null);
	const scene = useRef<Scene | null>(null);
	const select = useRef(onSelect);
	useEffect(() => {
		select.current = onSelect;
	});
	useEffect(() => {
		if (!canvas.current) return;
		const made = new Scene(canvas.current, id => select.current(id));
		scene.current = made;
		return () => {
			made.dispose();
			scene.current = null;
		};
	}, []);
	// After the scene exists: effects run in the order they are written.
	useEffect(() => scene.current?.setData(data), [data]);
	// Gathering the nodes afresh rearranges them, so what was in view no longer is: show all of it again.
	useEffect(() => scene.current?.fit(), [refit]);
	useEffect(() => scene.current?.setSelection(selected, focus), [selected, focus]);
	return (
		// `.knowledge-canvas` is what is left of the view's stylesheet: the canvas is taken out of
		// the flow so that it takes its size from the pane and never the other way round.
		<div className="knowledge-canvas">
			<canvas ref={canvas} tabIndex={0} role="img" aria-label={label} title="Click to focus. Scroll to zoom, drag to pan or move a node." />
			<Group gap={4} style={{ position: "absolute", right: 10, bottom: 10 }}>
				<ActionIcon variant="default" title="Zoom in (+)" aria-label="Zoom in" onClick={() => scene.current?.zoomBy(ZOOM_STEP)}>
					<IconPlus size={16} />
				</ActionIcon>
				<ActionIcon variant="default" title="Zoom out (-)" aria-label="Zoom out" onClick={() => scene.current?.zoomBy(1 / ZOOM_STEP)}>
					<IconMinus size={16} />
				</ActionIcon>
				<ActionIcon variant="default" w="auto" px="xs" title="Show the whole graph (0)" onClick={() => scene.current?.fit()}>
					<Text size="xs">Fit</Text>
				</ActionIcon>
			</Group>
		</div>
	);
}

/** What the graph shows when no entry is selected: the groups behind the colours, and where to start. */
function Overview({ model, focused, onFocus }: { model: Model; focused: string | null; onFocus(key: string | null): void }) {
	const nav = useNav();
	const hubs = [...model.degree]
		.sort(([, a], [, b]) => b - a)
		.slice(0, HUBS)
		.flatMap(([id, references]) => {
			const entry = model.entries.get(id);
			return entry ? [{ entry, references }] : [];
		});
	return (
		<Stack gap="md">
			<Title order={4}>Graph</Title>
			<Text size="xs" c="dimmed">
				Each node is an entry: larger the more of the entries shown refer to it, and more solid the more it weighs (upvotes and
				confidence together; an unchecked entry counts only by the confidence its writer stated). Each arrow points from an entry
				to one it refers to. A dashed outline is an entry outside your scope; a node struck through is retired. Drag the
				background to pan, scroll to zoom, drag a node to move it, and select a node to read its entry and see what it is
				connected to.
			</Text>
			<Stack gap={4}>
				<Text size="sm" fw={600}>
					Grouped by {nav.spot.group}
				</Text>
				{model.groups.map(group => (
					<UnstyledButton
						key={group.key}
						aria-pressed={group.key === focused}
						title={group.key === focused ? "Show every group again" : "Fade the other groups"}
						onClick={() => onFocus(group.key === focused ? null : group.key)}
						px={6}
						py={2}
						bg={group.key === focused ? "var(--mantine-color-default-hover)" : undefined}
						style={{ borderRadius: "var(--mantine-radius-sm)" }}
					>
						<Group gap={6} wrap="nowrap" justify="space-between">
							<Group gap={6} wrap="nowrap" miw={0}>
								<Box w={10} h={10} style={{ background: group.color, borderRadius: 2, flexShrink: 0 }} />
								<Text size="xs" ff="monospace" truncate>
									{group.label}
								</Text>
							</Group>
							<Text size="xs" c="dimmed">
								{group.entries}
							</Text>
						</Group>
					</UnstyledButton>
				))}
			</Stack>
			{hubs.length > 0 && (
				<Stack gap={4}>
					<Text size="sm" fw={600}>
						Most connected
					</Text>
					{hubs.map(({ entry, references }) => (
						<Group key={entry.id} gap={6} align="baseline" wrap="wrap">
							<Anchor size="sm" href={nav.entry(entry.id)}>
								{entryLabel(entry)}
							</Anchor>
							<Text size="xs" c="dimmed">
								{entry.type}
							</Text>
							<Text size="xs" c="dimmed">
								{count(references, "reference")}
							</Text>
						</Group>
					))}
				</Stack>
			)}
		</Stack>
	);
}

/** The selected entry's references among the entries shown, with the field each goes through. */
function Connections({ graph, model, id }: { graph: EntryGraph; model: Model; id: string }) {
	const nav = useNav();
	if (!model.entries.has(id)) {
		return (
			<Text size="xs" c="dimmed">
				This entry is not among the entries the graph shows.
			</Text>
		);
	}
	const out = graph.edges.filter(edge => edge.from === id);
	const into = graph.edges.filter(edge => edge.to === id);
	if (out.length + into.length === 0) {
		return (
			<Text size="xs" c="dimmed">
				No reference connects this entry to another one shown.
			</Text>
		);
	}
	const name = (other: string) => {
		const entry = model.entries.get(other);
		return (
			<Anchor size="sm" href={nav.entry(other)}>
				{entry ? entryLabel(entry) : other}
			</Anchor>
		);
	};
	return (
		<Stack gap={4}>
			{out.map(edge => (
				<Group key={`out ${edge.via} ${edge.to}`} gap={6} align="baseline" wrap="wrap">
					<Text size="xs" ff="monospace">
						{edge.via}
					</Text>
					<Text size="xs" c="dimmed">
						refers to
					</Text>
					{name(edge.to)}
				</Group>
			))}
			{into.map(edge => (
				<Group key={`in ${edge.via} ${edge.from}`} gap={6} align="baseline" wrap="wrap">
					{name(edge.from)}
					<Text size="xs" c="dimmed">
						refers here through
					</Text>
					<Text size="xs" ff="monospace">
						{edge.via}
					</Text>
				</Group>
			))}
		</Stack>
	);
}
