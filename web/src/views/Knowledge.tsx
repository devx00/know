/** The knowledge base, four ways: a result list, the topic tree, wiki pages and the reference graph, all under the same filters. */
import "./knowledge/knowledge.css";
import { type InputHTMLAttributes, useEffect, useMemo, useRef, useState } from "react";
import { useTypes } from "../data.ts";
import { FilterBar } from "../filters.tsx";
import { splitTags } from "../format.ts";
import { go, usePlace } from "../route.ts";
import { Problem } from "../ui.tsx";
import { GraphMode } from "./knowledge/graph.tsx";
import { ListMode, TreeMode } from "./knowledge/lists.tsx";
import { MeaningStatus } from "./knowledge/meaning.tsx";
import {
	CLOSENESS,
	CLOSENESS_LABELS,
	CLOSENESS_LEVELS,
	type Find,
	GRAPH_LIMITS,
	LIMITS,
	MODE_LABELS,
	MODES,
	NavContext,
	navFrom,
	ORDERS,
	readSpot,
	useNav,
} from "./knowledge/place.ts";
import { meaningText } from "./knowledge/queries.ts";
import { WikiMode } from "./knowledge/wiki.tsx";

/** How long after the last keystroke what is typed in a filter is applied. */
const COMMIT_AFTER_MS = 350;
// `Topic` and `Tag` from @know/protocol, restated: importing the schemas themselves would pull zod into the bundle.
const TOPIC = /^[a-z][a-z0-9_-]*(\.[a-z0-9][a-z0-9_-]*)*$/;
const TOPIC_MAX = 120;
const TAG = /^[a-z0-9][a-z0-9_-]*$/;
const TAG_MAX = 60;
const TAGS_MAX = 20;

function topicProblem(topic: string): string | null {
	return topic.length <= TOPIC_MAX && TOPIC.test(topic) ? null : "A topic is dot-separated lowercase segments, e.g. project.area.";
}

function tagsProblem(typed: string): string | null {
	const tags = splitTags(typed);
	if (tags.length > TAGS_MAX) return `At most ${TAGS_MAX} tags.`;
	const bad = tags.find(tag => tag.length > TAG_MAX || !TAG.test(tag));
	return bad === undefined ? null : `\`${bad}\` is not a tag. Tags are lowercase, e.g. perf or api-v2.`;
}

function confidenceProblem(typed: string): string | null {
	const confidence = Number(typed);
	return confidence >= 0 && confidence <= 1 ? null : "A confidence is between 0 and 1.";
}

export function Knowledge() {
	const place = usePlace();
	const nav = useMemo(() => navFrom(readSpot(place)), [place]);
	return (
		<NavContext.Provider value={nav}>
			<div className="knowledge">
				<Toolbar />
				{nav.spot.mode === "list" && <ListMode />}
				{nav.spot.mode === "tree" && <TreeMode />}
				{nav.spot.mode === "wiki" && <WikiMode />}
				{nav.spot.mode === "graph" && <GraphMode />}
			</div>
		</NavContext.Provider>
	);
}

function Toolbar() {
	const { spot, to, narrowed } = useNav();
	const { find, mode } = spot;
	const types = useTypes();
	const names = types.data?.map(type => type.name) ?? [];
	// A type named by the link stays selectable before the list has loaded, or if it no longer exists.
	if (find.type !== "" && !names.includes(find.type)) names.unshift(find.type);
	// Applying a filter replaces the address instead of adding to the history: back leaves the page, not one keystroke.
	const narrow = (change: Partial<Find>) => go(narrowed(change), { replace: true });
	const own = find.topic !== "" || find.type !== "" || find.tags !== "" || find.min !== "" || find.retired || find.meaning;
	return (
		<header className="knowledge-bar">
			<div className="toolbar">
				<nav className="segmented" aria-label="View of the knowledge base">
					{MODES.map(option => (
						<a key={option} href={to({ mode: option })} aria-current={option === mode ? "true" : undefined}>
							{MODE_LABELS[option]}
						</a>
					))}
				</nav>
				<FilterBar value={find.who} onChange={who => narrow({ who })} searchLabel={find.meaning ? "Search by meaning" : "Search"}>
					<label
						className="choice"
						title="Find the entries close in meaning to the search text, whatever words they use, closest first. Topic counts and the graph cannot be narrowed this way."
					>
						<input type="checkbox" checked={find.meaning} onChange={event => narrow({ meaning: event.target.checked })} />
						{mode === "graph" ? "By meaning (lists only)" : "By meaning"}
					</label>
					{find.meaning && (
						<label title="How close in meaning an entry must be to the search text to be listed. Unrelated text still scores about 0.45.">
							Closeness
							<select
								value={find.closeness}
								onChange={event => narrow({ closeness: CLOSENESS_LEVELS.find(level => level === event.target.value) ?? "normal" })}
							>
								{CLOSENESS_LEVELS.map(level => (
									<option key={level} value={level} title={`At least ${CLOSENESS[level].toFixed(2)}`}>
										{CLOSENESS_LABELS[level]}
									</option>
								))}
							</select>
						</label>
					)}
				</FilterBar>
			</div>
			{find.meaning && <MeaningStatus />}
			<div className="knowledge-own" role="group" aria-label="More filters">
				<TextFilter
					label="Topic"
					value={find.topic}
					problem={topicProblem}
					onCommit={topic => narrow({ topic })}
					placeholder="project.area and below"
					title="A topic, with everything below it"
				/>
				<label>
					Type
					<select value={find.type} onChange={event => narrow({ type: event.target.value })}>
						<option value="">Any type</option>
						{names.map(name => (
							<option key={name}>{name}</option>
						))}
					</select>
				</label>
				<TextFilter
					label="Tags"
					value={find.tags}
					problem={tagsProblem}
					onCommit={tags => narrow({ tags })}
					placeholder="All of: perf, api-v2"
					title="Tags an entry must all have, separated by commas or spaces"
				/>
				<TextFilter
					label="Min. confidence"
					value={find.min}
					problem={confidenceProblem}
					onCommit={min => narrow({ min })}
					type="number"
					min={0}
					max={1}
					step={0.05}
					placeholder="0 to 1"
					title="Only entries whose confidence is at least this. An unchecked entry counts by what its writer stated."
				/>
				{/* A search by meaning lists the closest first, whatever order was picked before. */}
				{mode !== "graph" && meaningText(find) === null && (
					<label>
						Order
						<select
							value={find.order}
							onChange={event => narrow({ order: event.target.value === "newest" || event.target.value === "top" ? event.target.value : "default" })}
						>
							{Object.entries(ORDERS).map(([order, label]) => (
								<option key={order} value={order}>
									{label}
								</option>
							))}
						</select>
					</label>
				)}
				{(mode === "list" || mode === "tree") && (
					<label>
						Limit
						<select value={find.limit} onChange={event => narrow({ limit: Number(event.target.value) })}>
							{LIMITS.map(limit => (
								<option key={limit}>{limit}</option>
							))}
						</select>
					</label>
				)}
				{mode === "graph" && (
					<>
						<label>
							Group by
							<select
								value={spot.group}
								onChange={event => go(to({ group: event.target.value === "topic" ? "topic" : "type" }), { replace: true })}
							>
								<option value="type">Type</option>
								<option value="topic">Topic</option>
							</select>
						</label>
						<label title="The graph shows the newest matching entries, up to this many">
							Nodes
							<select value={spot.nodes} onChange={event => go(to({ nodes: Number(event.target.value) }), { replace: true })}>
								{GRAPH_LIMITS.map(limit => (
									<option key={limit}>{limit}</option>
								))}
							</select>
						</label>
					</>
				)}
				<label className="choice">
					<input type="checkbox" checked={find.retired} onChange={event => narrow({ retired: event.target.checked })} />
					Retired too
				</label>
				{own && (
					<a href={narrowed({ topic: "", type: "", tags: "", min: "", retired: false, meaning: false, closeness: "normal" })}>Clear these</a>
				)}
				<Problem error={types.error} />
			</div>
		</header>
	);
}

/**
 * A filter that is typed: applied after a short pause and on Enter, like the shared ones beside it.
 * `problem` says why what is typed cannot be sent yet, which holds it back.
 */
function TextFilter({
	label,
	value,
	problem,
	onCommit,
	title,
	...input
}: {
	label: string;
	/** What is applied now. */
	value: string;
	problem(typed: string): string | null;
	onCommit(value: string): void;
	title: string;
} & Pick<InputHTMLAttributes<HTMLInputElement>, "type" | "placeholder" | "min" | "max" | "step">) {
	const [draft, setDraft] = useState(value);
	// The value the draft was last reconciled with, and the last one this field asked for.
	const [seen, setSeen] = useState(value);
	const [sent, setSent] = useState<string | null>(null);
	if (seen !== value) {
		setSeen(value);
		// A value this field did not ask for (back/forward, a link) replaces what is typed; its own
		// arriving late must not undo what was typed since.
		if (sent !== value) setDraft(value);
		setSent(null);
	}
	const typed = draft.trim();
	const wrong = typed === "" ? null : problem(typed);
	const latest = useRef({ value, onCommit });
	useEffect(() => {
		latest.current = { value, onCommit };
	});
	const commit = () => {
		if (wrong !== null || typed === latest.current.value.trim()) return;
		setSent(typed);
		latest.current.onCommit(typed);
	};
	useEffect(() => {
		const timer = window.setTimeout(commit, COMMIT_AFTER_MS);
		return () => window.clearTimeout(timer);
		// Only typing restarts the pause: `commit` reads the rest when it runs.
	}, [draft]);
	return (
		<label>
			{label}
			<input
				{...input}
				value={draft}
				onChange={event => setDraft(event.target.value)}
				onKeyDown={event => {
					if (event.key === "Enter" && !event.nativeEvent.isComposing) commit();
				}}
				title={wrong ?? title}
				aria-invalid={wrong !== null || undefined}
				spellCheck={false}
				autoCapitalize="off"
				autoComplete="off"
			/>
		</label>
	);
}
