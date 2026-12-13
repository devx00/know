/**
 * Reading mode: an entry is a page, a topic is an index of the topics and pages below it, and the
 * topic tree is the way around. Every link between pages stays in this mode.
 */
import type { EntryDetail, EntryResult, EntryStub } from "@know/protocol";
import { Fragment, useMemo, useRef, useState } from "react";
import { preview, Prose } from "../../boundary.tsx";
import { useEntry, useEntryHistory } from "../../data.ts";
import { count, fullTime } from "../../format.ts";
import { typeHref } from "../../route.ts";
import { isPublic, ScopeChips } from "../../scope.tsx";
import { BranchMark, isNote, NoteMark, QueryNote, Score, Time } from "../../ui.tsx";
import { EntryData, RawData } from "./data.tsx";
import { ImportedBanner } from "./elsewhere.tsx";
import {
	AccessRequest,
	Assessments,
	BranchBanner,
	EntryFacts,
	EntryPane,
	Referrers,
	RelatedScopes,
	Retire,
	RevisionBanner,
	RevisionHistory,
	Vote,
} from "./entry.tsx";
import { SendToChannel, SharedCount, SharedIn } from "../channels/share.tsx";
import { MeaningFound, Similarity } from "./meaning.tsx";
import { EntryNotes, NoteBody } from "./notes.tsx";
import { type TopicToggles, TopicTree } from "./parts.tsx";
import { useNav } from "./place.ts";
import { meaningText, QUERY_MAX, useEntryList, useTopics } from "./queries.ts";
import { findTopic, isWithin, type TopicNode, topicPath, topicTree } from "./topics.ts";

/** How many pages an index shows under each topic. */
const SECTION_PAGES = 6;

/** The link to a topic's index, or with "" to the index of everything. */
type TopicLink = (topic: string) => string;

export function WikiMode() {
	const { spot, to } = useNav();
	const { find } = spot;
	const [toggled, setToggled] = useState<TopicToggles>(new Map());
	const topics = useTopics(find);
	const roots = useMemo(() => topicTree(topics.data ?? []), [topics.data]);
	const topicLink: TopicLink = topic => to({ find: { ...find, topic }, entry: null, revision: null });
	const tree = { roots, href: topicLink, toggled, onToggle: setToggled };
	return (
		<div className={spot.entry === null ? "knowledge-body knowledge-wiki" : "knowledge-body knowledge-wiki knowledge-selected"}>
			<nav className="knowledge-pane knowledge-side knowledge-topics" aria-label="Topics">
				<QueryNote query={topics} empty={roots.length === 0 && "No entries match, so there are no topics."} />
				{roots.length > 0 &&
					// The tree is this instance's: an entry of a linked instance has no place in it.
					(spot.entry === null || spot.at !== null ? (
						<TopicTree {...tree} selected={find.topic.trim()} />
					) : (
						<PageTopicTree id={spot.entry} revision={spot.revision} tree={tree} />
					))}
			</nav>
			<section className="knowledge-pane knowledge-reading">
				{spot.entry === null ? (
					<WikiIndex roots={roots} counted={topics.data !== undefined} topicLink={topicLink} />
				) : spot.at !== null ? (
					// Read where it is kept, with what can be done to it from here: the same as beside a list.
					<div className="knowledge-page">
						<EntryPane key={`${spot.at} ${spot.entry}`} id={spot.entry} revision={spot.revision} at={spot.at} />
					</div>
				) : (
					<WikiPage key={spot.entry} id={spot.entry} revision={spot.revision} topicLink={topicLink} />
				)}
			</section>
		</div>
	);
}

/** The tree while a page is open: the page's own topic is the one marked, wherever the reader came from. */
function PageTopicTree({
	id,
	revision,
	tree,
}: {
	id: string;
	revision: number | null;
	tree: { roots: readonly TopicNode[]; href: TopicLink; toggled: TopicToggles; onToggle(next: TopicToggles): void };
}) {
	const detail = useEntry(id, revision);
	return <TopicTree {...tree} selected={detail.data?.topic ?? ""} />;
}

function Crumbs({ topic, topicLink }: { topic: string; topicLink: TopicLink }) {
	return (
		<nav className="knowledge-crumbs" aria-label="Topic">
			<a href={topicLink("")}>Index</a>
			{topic !== "" &&
				topicPath(topic).map(step => (
					<Fragment key={step}>
						<span aria-hidden="true">/</span>
						<a href={topicLink(step)}>{step.slice(step.lastIndexOf(".") + 1)}</a>
					</Fragment>
				))}
		</nav>
	);
}

function PageItem({ entry }: { entry: EntryResult }) {
	const nav = useNav();
	return (
		<li>
			<span className="knowledge-page-link">
				<a href={nav.entry(entry.id)}>{entry.restricted ? "Restricted entry" : entry.title}</a>
				{isNote(entry) ? <NoteMark resolved={entry.retired} /> : <span className="hint">{entry.type}</span>}
				{entry.retired && !isNote(entry) && <span className="knowledge-retired">retired</span>}
				{entry.similarity !== undefined && <Similarity value={entry.similarity} />}
				<Time at={entry.revised_at} />
			</span>
			{entry.summary !== null && <span className="knowledge-excerpt">{preview(entry.summary)}</span>}
		</li>
	);
}

/**
 * The index of the open topic, or of everything: the topics directly below it, each with its first
 * pages in the order asked for, then the pages filed under the topic itself. A search by meaning
 * gets its pages in one list instead, closest first: the topic counts know nothing of closeness.
 */
function WikiIndex({ roots, counted, topicLink }: { roots: readonly TopicNode[]; counted: boolean; topicLink: TopicLink }) {
	const { find } = useNav().spot;
	const topic = find.topic.trim();
	// As many as one answer holds: the pages are shared out over the topics below.
	const pages = useEntryList(find, QUERY_MAX);
	const entries = pages.data ?? [];
	const node = topic === "" ? null : findTopic(roots, topic);
	const below = topic === "" ? roots : (node?.children ?? []);
	const total = topic === "" ? roots.reduce((sum, root) => sum + root.total, 0) : (node?.total ?? 0);
	const here = entries.filter(entry => entry.topic === topic);
	const searched = meaningText(find) !== null;
	const ranked =
		find.order === "top" ? "highest weight first" : find.order === "default" && find.who.q.trim() !== "" ? "best match first" : "most recent first";
	if (searched) {
		return (
			<article className="knowledge-page">
				<Crumbs topic={topic} topicLink={topicLink} />
				<h1 className={topic === "" ? undefined : "mono"}>{topic === "" ? "Knowledge" : topic}</h1>
				<QueryNote query={pages} />
				<MeaningFound query={pages} found={entries.length} />
				<ul className={pages.isPlaceholderData ? "knowledge-pages knowledge-stale" : "knowledge-pages"}>
					{entries.map(entry => (
						<PageItem key={entry.id} entry={entry} />
					))}
				</ul>
				{entries.length >= QUERY_MAX && <p className="hint">These are the {QUERY_MAX} closest. Tighten the closeness or the filters to see fewer.</p>}
			</article>
		);
	}
	return (
		<article className="knowledge-page">
			<Crumbs topic={topic} topicLink={topicLink} />
			<h1 className={topic === "" ? undefined : "mono"}>{topic === "" ? "Knowledge" : topic}</h1>
			{counted && (
				<p className="knowledge-page-meta">
					<span>{count(total, "page")}</span>
					{below.length > 0 && <span>{count(below.length, "topic")} below</span>}
					<span>{ranked}</span>
				</p>
			)}
			<QueryNote query={pages} />
			{counted && pages.data && total === 0 && entries.length === 0 && (
				<p className="empty">{topic === "" ? "No pages match." : "No pages match at or below this topic."}</p>
			)}
			{below.length > 0 && (
				<div className={pages.isPlaceholderData ? "knowledge-index knowledge-stale" : "knowledge-index"}>
					{below.map(child => {
						const first = entries.filter(entry => isWithin(entry.topic, child.topic)).slice(0, SECTION_PAGES);
						return (
							<section key={child.topic} className="card">
								<h2>
									<a href={topicLink(child.topic)}>{child.name}</a> <span className="knowledge-count">{child.total}</span>
								</h2>
								{child.children.length > 0 && (
									<p className="knowledge-subtopics">
										{child.children.map(grandchild => (
											<a key={grandchild.topic} href={topicLink(grandchild.topic)}>
												{grandchild.name}
											</a>
										))}
									</p>
								)}
								<ul className="knowledge-pages">
									{first.map(entry => (
										<PageItem key={entry.id} entry={entry} />
									))}
								</ul>
								{child.total > first.length && <a href={topicLink(child.topic)}>All {count(child.total, "page")}</a>}
							</section>
						);
					})}
				</div>
			)}
			{here.length > 0 && (
				<section className="knowledge-section">
					<h2>{below.length > 0 ? "Pages filed under this topic itself" : "Pages"}</h2>
					<ul className={pages.isPlaceholderData ? "knowledge-pages knowledge-stale" : "knowledge-pages"}>
						{here.map(entry => (
							<PageItem key={entry.id} entry={entry} />
						))}
					</ul>
				</section>
			)}
			{entries.length >= QUERY_MAX && (
				<p className="hint">Only the first {QUERY_MAX} matching pages are shared out here. Open a topic to see more of its own.</p>
			)}
		</article>
	);
}

function WikiPage({ id, revision, topicLink }: { id: string; revision: number | null; topicLink: TopicLink }) {
	const detail = useEntry(id, revision);
	return (
		<article className="knowledge-page">
			<QueryNote query={detail} />
			{detail.data &&
				(detail.data.restricted ? (
					<StubPage entry={detail.data} topicLink={topicLink} />
				) : isNote(detail.data) ? (
					<>
						<Crumbs topic={detail.data.topic} topicLink={topicLink} />
						<NoteBody entry={detail.data} heading={title => <h1>{title}</h1>} />
					</>
				) : (
					<Page entry={detail.data} topicLink={topicLink} />
				))}
		</article>
	);
}

function StubPage({ entry, topicLink }: { entry: EntryStub; topicLink: TopicLink }) {
	return (
		<>
			<Crumbs topic={entry.topic} topicLink={topicLink} />
			<h1>Restricted entry</h1>
			<BranchBanner entry={entry} />
			{entry.summary !== null && <Prose text={entry.summary} className="knowledge-lead" />}
			<EntryFacts entry={entry} />
			<AccessRequest id={entry.id} />
		</>
	);
}

function Page({ entry, topicLink }: { entry: EntryDetail; topicLink: TopicLink }) {
	const nav = useNav();
	const history = useEntryHistory(entry.id);
	const revisions = useRef<HTMLDetailsElement>(null);
	const current = entry.revision === entry.latest_revision;
	const change = history.data?.find(revision => revision.revision === entry.revision)?.change ?? null;
	return (
		<>
			<Crumbs topic={entry.topic} topicLink={topicLink} />
			<h1>{entry.title}</h1>
			<p className="knowledge-page-meta">
				<a href={typeHref(entry.type, entry.version)}>{entry.type}</a>
				<span>
					revised by <span className="who">{entry.revised_by.handle}</span> <Time at={entry.revised_at} />
				</span>
				{entry.retired && <span className="knowledge-retired">retired</span>}
				{entry.tags.map(tag => (
					<a key={tag} className="tag" href={nav.to({ find: { ...nav.spot.find, tags: [tag] }, entry: null, revision: null })}>
						{tag}
					</a>
				))}
				{!isPublic(entry.scope) && <ScopeChips scope={entry.scope} />}
				{entry.branch !== null && <BranchMark branch={entry.branch} />}
			</p>
			<SendToChannel entry={entry.id} />
			<ImportedBanner entry={entry} />
			<RevisionBanner entry={entry} />
			<BranchBanner entry={entry} />
			{entry.summary !== null && <Prose text={entry.summary} className="knowledge-lead" />}

			<EntryData entry={entry} layout="document" />

			<section className="knowledge-section">
				<h2>Referenced by</h2>
				<Referrers id={entry.id} />
			</section>
			<section className="knowledge-section">
				<h2>Notes</h2>
				<EntryNotes entry={entry} />
			</section>
			<section className="knowledge-section">
				<h2>
					Shared in channels <SharedCount id={entry.id} />
				</h2>
				<SharedIn id={entry.id} />
			</section>
			<section className="knowledge-section">
				<h2>Related scopes</h2>
				{entry.related_scopes.length === 0 ? (
					<p className="note">This page points to no other scope.</p>
				) : (
					<p>
						Related knowledge is kept in <RelatedScopes scopes={entry.related_scopes} />
					</p>
				)}
			</section>

			<footer className="knowledge-page-foot">
				<p className="knowledge-revision">
					Revision {entry.revision}
					{!current && ` of ${entry.latest_revision}`}, made by <span className="who">{entry.revised_by.handle}</span> on{" "}
					{fullTime(entry.revised_at)}
					{change !== null ? <>: {change}</> : entry.revision === 1 ? ". First recorded." : "."}{" "}
					<button
						type="button"
						className="knowledge-link"
						onClick={() => {
							if (!revisions.current) return;
							revisions.current.open = true;
							revisions.current.scrollIntoView({ block: "start", behavior: "smooth" });
						}}
					>
						History
					</button>
				</p>
				<details className="knowledge-fold">
					<summary>
						Feedback <Score score={entry} />
					</summary>
					<Vote id={entry.id} />
					<h3>{current ? "Assessments" : `Assessments of revision ${entry.revision}`}</h3>
					<Assessments entry={entry} />
				</details>
				<details className="knowledge-fold" ref={revisions}>
					<summary>History{history.data && `, ${count(history.data.length, "revision")}`}</summary>
					<RevisionHistory entry={entry} />
				</details>
				<details className="knowledge-fold">
					<summary>Details, scope and raw data</summary>
					<EntryFacts entry={entry} />
					<RawData entry={entry} />
				</details>
				{current && !entry.retired && (
					<details className="knowledge-fold">
						<summary>Retire</summary>
						<Retire id={entry.id} />
					</details>
				)}
			</footer>
		</>
	);
}
