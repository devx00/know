/** The entries the filters match as a node-link diagram: nodes are entries, edges the references between them. */
import type { EntryGraph, EntryResult } from "@know/protocol";
import { useEffect, useMemo, useRef, useState } from "react";
import { count } from "../../format.ts";
import { go } from "../../route.ts";
import { QueryNote } from "../../ui.tsx";
import { EntryPane } from "./entry.tsx";
import { type Grouping, useNav } from "./place.ts";
import { entryLabel, useGraph, weight } from "./queries.ts";
import { Scene, type SceneData } from "./scene.ts";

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

export function GraphMode() {
	const nav = useNav();
	const { spot } = nav;
	const graph = useGraph(spot.find, spot.nodes);
	const model = useMemo(() => (graph.data ? modelOf(graph.data, spot.group) : null), [graph.data, spot.group]);
	// The group picked in the legend, by key: the others fade.
	const [focused, setFocused] = useState<string | null>(null);
	const focus = model && focused !== null ? model.groups.findIndex(group => group.key === focused) : -1;
	const nodes = graph.data?.nodes.length ?? 0;
	const edges = graph.data?.edges.length ?? 0;
	return (
		<div className={spot.entry === null ? "knowledge-body knowledge-graph" : "knowledge-body knowledge-graph knowledge-selected"}>
			<section className="knowledge-pane knowledge-stage" aria-label="Graph">
				<QueryNote query={graph} />
				{graph.data && (
					<p className="knowledge-graph-note">
						<span>
							{count(nodes, "entry", "entries")}, {count(edges, "reference")}
						</span>
						{graph.data.truncated && (
							<span>
								Only the newest {nodes} of the matching entries are shown. Narrow the filters
								{spot.nodes < 500 && " or raise the number of nodes"} to see the rest.
							</span>
						)}
						{nodes > 0 && edges === 0 && (
							<span>None of these entries refers to another one shown, so they are only gathered by {spot.group}.</span>
						)}
					</p>
				)}
				{model && nodes === 0 && <p className="empty">No entries match.</p>}
				{model && nodes > 0 && (
					<GraphCanvas
						data={model.scene}
						selected={spot.entry}
						focus={focus < 0 ? null : focus}
						label={`Graph of ${count(nodes, "entry", "entries")} and ${count(edges, "reference")}. The panel beside it lists the groups and the most connected entries.`}
						onSelect={id => go(nav.to({ entry: id, revision: null }))}
					/>
				)}
			</section>
			<aside className="knowledge-pane knowledge-detail knowledge-graph-panel" aria-label={spot.entry === null ? "About the graph" : "Entry"}>
				{spot.entry === null ? (
					model && nodes > 0 && <Overview model={model} focused={focus < 0 ? null : focused} onFocus={setFocused} />
				) : (
					<>
						<a className="knowledge-close" href={nav.to({ entry: null, revision: null })}>
							Close
						</a>
						{graph.data && model && spot.at === null && <Connections graph={graph.data} model={model} id={spot.entry} />}
						<EntryPane key={`${spot.at ?? ""} ${spot.entry}`} id={spot.entry} revision={spot.revision} at={spot.at} />
					</>
				)}
			</aside>
		</div>
	);
}

function GraphCanvas({
	data,
	selected,
	focus,
	label,
	onSelect,
}: {
	data: SceneData;
	selected: string | null;
	focus: number | null;
	label: string;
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
	useEffect(() => scene.current?.setSelection(selected, focus), [selected, focus]);
	return (
		<div className="knowledge-canvas">
			<canvas ref={canvas} tabIndex={0} role="img" aria-label={label} />
			<div className="knowledge-zoom">
				<button type="button" title="Zoom in (+)" aria-label="Zoom in" onClick={() => scene.current?.zoomBy(ZOOM_STEP)}>
					+
				</button>
				<button type="button" title="Zoom out (-)" aria-label="Zoom out" onClick={() => scene.current?.zoomBy(1 / ZOOM_STEP)}>
					−
				</button>
				<button type="button" title="Show the whole graph (0)" onClick={() => scene.current?.fit()}>
					Fit
				</button>
			</div>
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
		<div className="knowledge-entry">
			<h2>Graph</h2>
			<p className="hint">
				Each node is an entry: larger the more of the entries shown refer to it, and more solid the more it weighs (upvotes
				and confidence together; an unchecked entry counts only by the confidence its writer stated). Each arrow points from
				an entry to one it
				refers to. A dashed outline is an entry outside your scope; a node struck through is retired. Drag the background to
				pan, scroll to zoom, drag a node to move it, and select a node to read its entry and see what it is connected to.
			</p>
			<h3>Grouped by {nav.spot.group}</h3>
			<ul className="knowledge-legend">
				{model.groups.map(group => (
					<li key={group.key}>
						<button
							type="button"
							className="quiet"
							aria-pressed={group.key === focused}
							title={group.key === focused ? "Show every group again" : "Fade the other groups"}
							onClick={() => onFocus(group.key === focused ? null : group.key)}
						>
							<span className="knowledge-swatch" style={{ background: group.color }} />
							<span className="mono">{group.label}</span>
							<span className="knowledge-count">{group.entries}</span>
						</button>
					</li>
				))}
			</ul>
			{hubs.length > 0 && (
				<>
					<h3>Most connected</h3>
					<ul className="knowledge-pages">
						{hubs.map(({ entry, references }) => (
							<li key={entry.id}>
								<span className="knowledge-page-link">
									<a href={nav.entry(entry.id)}>{entryLabel(entry)}</a>
									<span className="hint">{entry.type}</span>
									<span className="hint">{count(references, "reference")}</span>
								</span>
							</li>
						))}
					</ul>
				</>
			)}
		</div>
	);
}

/** The selected entry's references among the entries shown, with the field each goes through. */
function Connections({ graph, model, id }: { graph: EntryGraph; model: Model; id: string }) {
	const nav = useNav();
	if (!model.entries.has(id)) {
		return <p className="hint knowledge-connections">This entry is not among the entries the graph shows.</p>;
	}
	const out = graph.edges.filter(edge => edge.from === id);
	const into = graph.edges.filter(edge => edge.to === id);
	if (out.length + into.length === 0) {
		return <p className="hint knowledge-connections">No reference connects this entry to another one shown.</p>;
	}
	const name = (other: string) => {
		const entry = model.entries.get(other);
		return <a href={nav.entry(other)}>{entry ? entryLabel(entry) : other}</a>;
	};
	return (
		<ul className="knowledge-connections">
			{out.map(edge => (
				<li key={`out ${edge.via} ${edge.to}`}>
					<span className="mono">{edge.via}</span> <span className="hint">refers to</span> {name(edge.to)}
				</li>
			))}
			{into.map(edge => (
				<li key={`in ${edge.via} ${edge.from}`}>
					{name(edge.from)} <span className="hint">refers here through</span> <span className="mono">{edge.via}</span>
				</li>
			))}
		</ul>
	);
}
