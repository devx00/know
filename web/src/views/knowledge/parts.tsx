/** What the modes share: a result list, the entry beside it, and the topic tree. */
import type { EntryResult } from "@know/protocol";
import type { ReactNode } from "react";
import { isPublic, ScopeChips } from "../../scope.tsx";
import { BranchMark, QueryNote, Score, Time } from "../../ui.tsx";
import { EntryPane } from "./entry.tsx";
import { MeaningFound, Similarity } from "./meaning.tsx";
import { type Find, useNav } from "./place.ts";
import { meaningText, useEntryList } from "./queries.ts";
import { isWithin, type TopicNode } from "./topics.ts";

/** With this many top-level topics or fewer, they start out open. */
const OPEN_ROOTS = 8;

function EntryRow({ entry, selected, to }: { entry: EntryResult; selected: boolean; to: string }) {
	return (
		<a className={selected ? "row current" : "row"} href={to} aria-current={selected || undefined}>
			<span className="row-head">
				<span className="row-title">{entry.restricted ? "Restricted entry" : entry.title}</span>
				<span className="knowledge-row-end">
					{entry.similarity !== undefined && <Similarity value={entry.similarity} />}
					<Time at={entry.revised_at} />
				</span>
			</span>
			{entry.summary !== null && <span className="knowledge-excerpt">{entry.summary}</span>}
			<span className="row-meta">
				<span className="mono">{entry.topic}</span>
				<span>{entry.type}</span>
				{entry.revision > 1 && <span title={`Last revised by ${entry.revised_by.handle}`}>revision {entry.revision}</span>}
				{entry.retired && <span className="knowledge-retired">retired</span>}
				{entry.tags.map(tag => (
					<span key={tag} className="tag">
						{tag}
					</span>
				))}
				{entry.branch !== null && <BranchMark branch={entry.branch} />}
			</span>
			<span className="row-meta">
				<span className="who">{entry.created_by.handle}</span>
				{!isPublic(entry.scope) && <ScopeChips scope={entry.scope} />}
				<Score score={entry} terse />
			</span>
		</a>
	);
}

/** The entries the filters match, each a link that selects it. */
export function Results({ find }: { find: Find }) {
	const nav = useNav();
	const results = useEntryList(find);
	const entries = results.data ?? [];
	return (
		<>
			{/* A search by meaning that finds nothing says so itself, with the ways out. */}
			<QueryNote query={results} empty={entries.length === 0 && meaningText(find) === null && "No entries match."} />
			<MeaningFound query={results} found={entries.length} />
			<ul className={results.isPlaceholderData ? "rows knowledge-stale" : "rows"}>
				{entries.map(entry => (
					<li key={entry.id}>
						<EntryRow entry={entry} selected={entry.id === nav.spot.entry} to={nav.entry(entry.id)} />
					</li>
				))}
			</ul>
			{entries.length >= find.limit && (
				<p className="note">Showing the first {find.limit}. Narrow the filters or raise the limit to see more.</p>
			)}
		</>
	);
}

/** The selected entry, in the pane beside a list. */
export function EntrySide() {
	const { spot, to } = useNav();
	return (
		<section className="knowledge-pane knowledge-detail" aria-label="Entry">
			{spot.entry === null ? (
				<p className="empty">Select an entry to see its data and what others made of it.</p>
			) : (
				<>
					<a className="knowledge-back" href={to({ entry: null, revision: null })}>
						Back to the entries
					</a>
					<EntryPane key={spot.entry} id={spot.entry} revision={spot.revision} />
				</>
			)}
		</section>
	);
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
	const level = (nodes: readonly TopicNode[], depth: number): ReactNode => (
		<ul>
			{nodes.map(node => {
				const open =
					toggled.get(node.topic) ??
					((selected !== "" && isWithin(selected, node.topic)) || (depth === 0 && roots.length <= OPEN_ROOTS));
				return (
					<li key={node.topic}>
						<div className="knowledge-topic">
							{node.children.length > 0 ? (
								<button
									type="button"
									className="knowledge-twist"
									aria-expanded={open}
									aria-label={`${open ? "Close" : "Open"} ${node.topic}`}
									onClick={() => onToggle(new Map(toggled).set(node.topic, !open))}
								/>
							) : (
								<span className="knowledge-twist" aria-hidden="true" />
							)}
							<a
								href={href(node.topic)}
								aria-current={node.topic === selected ? "true" : undefined}
								title={`${node.topic}: ${node.own} here, ${node.total - node.own} below`}
							>
								<span className="knowledge-topic-name">{node.name}</span>
								<span className="knowledge-count">{node.total}</span>
							</a>
						</div>
						{open && node.children.length > 0 && level(node.children, depth + 1)}
					</li>
				);
			})}
		</ul>
	);
	return (
		<div className="knowledge-tree">
			<div className="knowledge-topic">
				<span className="knowledge-twist" aria-hidden="true" />
				<a href={href("")} aria-current={selected === "" ? "true" : undefined}>
					<span className="knowledge-topic-name">All topics</span>
					<span className="knowledge-count">{total}</span>
				</a>
			</div>
			{level(roots, 0)}
		</div>
	);
}
