import type { Assessment, EntryDetail, EntryHead, EntryResult, EntryStub, Verdict } from "@know/protocol";
import { useMutation } from "@tanstack/react-query";
import { Fragment, useState } from "react";
import {
	REFERRERS_LIMIT,
	useEntries,
	useEntry,
	useEntryChanged,
	useEntryHistory,
	useEntryRelated,
	useEntryRescoped,
	useGroups,
	useReferrers,
	useScored,
	useTypes,
} from "../data.ts";
import { count, fullTime, splitTags } from "../format.ts";
import { useConnectionState, useKnowd } from "../knowd.tsx";
import { entryHref, href, type KnowledgeFilter, LIMITS, NO_FILTER, navigate, type Order, type Route } from "../route.ts";
import { isPublic, ScopeChips, ScopeEditor, ScopeField, selectorsProblem, splitLines } from "../scope.tsx";
import { BranchMark, Problem, QueryNote, Score, Time } from "../ui.tsx";

const EVIDENCE_MIN = 20;
const EVIDENCE_MAX = 4000;
const REASON_MIN = 3;
const REASON_MAX = 1000;
const VERDICTS: Verdict[] = ["verified", "refuted"];
const ORDERS: Record<Order, string> = {
	default: "Closest meaning or best text match, else newest",
	newest: "Newest first",
	top: "Highest weight first",
};

export function Knowledge({ route }: { route: Extract<Route, { view: "knowledge" }> }) {
	const { filter, entry, revision } = route;
	const results = useEntries(filter);
	const entries = results.data ?? [];
	const formKey = href({ view: "knowledge", filter, entry: null, revision: null });
	return (
		<div className={entry === null ? "split" : "split selected"}>
			<section className="master">
				{/* Keyed by the applied filter, so back/forward resets what is typed to what is shown. */}
				<FilterForm
					key={formKey}
					filter={filter}
					onSubmit={next => navigate({ view: "knowledge", filter: next, entry, revision })}
					reset={
						formKey === href({ view: "knowledge", filter: NO_FILTER, entry: null, revision: null })
							? null
							: href({ view: "knowledge", filter: NO_FILTER, entry, revision })
					}
				/>
				<QueryNote query={results} empty={entries.length === 0 && "No entries match."} />
				<ul className={results.isPlaceholderData ? "rows stale" : "rows"}>
					{entries.map(result => (
						<li key={result.id}>
							<EntryRow
								entry={result}
								selected={result.id === entry}
								to={href({ view: "knowledge", filter, entry: result.id, revision: null })}
							/>
						</li>
					))}
				</ul>
				{entries.length >= filter.limit && (
					<p className="note">Showing the first {filter.limit}. Narrow the query or raise the limit to see more.</p>
				)}
			</section>
			<section className="detail">
				{entry === null ? (
					<p className="note">Select an entry to see its data and what others made of it.</p>
				) : (
					<EntryPane key={entry} id={entry} revision={revision} filter={filter} />
				)}
			</section>
		</div>
	);
}

function FilterForm({
	filter,
	onSubmit,
	reset,
}: {
	filter: KnowledgeFilter;
	onSubmit(filter: KnowledgeFilter): void;
	/** Link that clears the filter; null when there is nothing to clear. */
	reset: string | null;
}) {
	const [draft, setDraft] = useState(filter);
	const types = useTypes();
	const names = types.data?.map(type => type.name) ?? [];
	// A type named by the link stays selectable before the list has loaded, or if it no longer exists.
	if (draft.type !== "" && !names.includes(draft.type)) names.unshift(draft.type);
	const set = (change: Partial<KnowledgeFilter>) => setDraft(current => ({ ...current, ...change }));
	// Whether a named group exists is left to the daemon: its answer is shown with the results.
	const scopesProblem = selectorsProblem(splitTags(draft.scopes), undefined);
	return (
		<form
			className="filter"
			onSubmit={event => {
				event.preventDefault();
				if (scopesProblem === null) onSubmit(draft);
			}}
		>
			<label className="wide">
				Text
				<input
					type="search"
					value={draft.text}
					onChange={event => set({ text: event.target.value })}
					placeholder="Words in the title or data"
					maxLength={500}
				/>
			</label>
			<label className="wide">
				Meaning
				<input
					type="search"
					value={draft.semantic}
					onChange={event => set({ semantic: event.target.value })}
					placeholder="An idea or question, in any words"
					maxLength={1000}
				/>
			</label>
			<label>
				Topic
				<input
					value={draft.topic}
					onChange={event => set({ topic: event.target.value })}
					placeholder="project.area, with everything below it"
					spellCheck={false}
					autoCapitalize="off"
				/>
			</label>
			<label>
				Type
				<select value={draft.type} onChange={event => set({ type: event.target.value })}>
					<option value="">Any type</option>
					{names.map(name => (
						<option key={name}>{name}</option>
					))}
				</select>
			</label>
			<label>
				Tags
				<input
					value={draft.tags}
					onChange={event => set({ tags: event.target.value })}
					placeholder="All of: perf, api-v2"
					spellCheck={false}
					autoCapitalize="off"
				/>
			</label>
			<label>
				Minimum confidence
				<input
					type="number"
					min={0}
					max={1}
					step={0.05}
					value={draft.min}
					onChange={event => set({ min: event.target.value })}
					placeholder="0 to 1"
				/>
			</label>
			<label>
				Order
				<select
					value={draft.order}
					onChange={event => set({ order: event.target.value === "newest" || event.target.value === "top" ? event.target.value : "default" })}
				>
					{Object.entries(ORDERS).map(([order, label]) => (
						<option key={order} value={order}>
							{label}
						</option>
					))}
				</select>
			</label>
			<label>
				Limit
				<select value={draft.limit} onChange={event => set({ limit: Number(event.target.value) })}>
					{LIMITS.map(limit => (
						<option key={limit}>{limit}</option>
					))}
				</select>
			</label>
			<label className="wide">
				Scopes
				<input
					value={draft.scopes}
					onChange={event => set({ scopes: event.target.value })}
					placeholder="Everything. Or only: billing/*, @reviewers, *"
					spellCheck={false}
					autoCapitalize="off"
				/>
			</label>
			{scopesProblem !== null && <p className="problem wide">{scopesProblem}</p>}
			<div className="actions wide">
				<button type="submit" disabled={scopesProblem !== null}>
					Search
				</button>
				<label className="choice">
					<input type="checkbox" checked={draft.retired} onChange={event => set({ retired: event.target.checked })} />
					Include retired entries
				</label>
				{reset !== null && <a href={reset}>Clear filter</a>}
			</div>
			<div className="wide">
				<Problem error={types.error} />
			</div>
		</form>
	);
}

function EntryRow({ entry, selected, to }: { entry: EntryResult; selected: boolean; to: string }) {
	return (
		<a className={selected ? "row current" : "row"} href={to} aria-current={selected || undefined}>
			<span className="row-head">
				<span className="row-title">{entry.restricted ? "Restricted entry" : entry.title}</span>
				<Time at={entry.revised_at} />
			</span>
			{entry.summary !== null && <span className="excerpt">{entry.summary}</span>}
			<span className="row-meta">
				<span className="topic">{entry.topic}</span>
				<span>{entry.type}</span>
				{entry.revision > 1 && <span title={`Last revised by ${entry.revised_by.id}`}>revision {entry.revision}</span>}
				{entry.retired && <span className="retired">retired</span>}
				{entry.tags.map(tag => (
					<span key={tag} className="tag">
						{tag}
					</span>
				))}
				{entry.branch !== null && <BranchMark branch={entry.branch} />}
			</span>
			<span className="row-meta">
				<span className="who">{entry.created_by.id}</span>
				{!isPublic(entry.scope) && <ScopeChips scope={entry.scope} />}
				{entry.similarity !== undefined && (
					<span title="How close the entry is in meaning to what was asked for: 1 is the same, 0 unrelated">
						similarity {entry.similarity.toFixed(2)}
					</span>
				)}
				<Score score={entry} terse />
			</span>
		</a>
	);
}

/** `revision` null: the current one. */
function EntryPane({ id, revision, filter }: { id: string; revision: number | null; filter: KnowledgeFilter }) {
	const detail = useEntry(id, revision);
	return (
		<article className="entry">
			<a className="back" href={href({ view: "knowledge", filter, entry: null, revision: null })}>
				Back to results
			</a>
			<QueryNote query={detail} />
			{detail.data &&
				(detail.data.restricted ? (
					<StubBody entry={detail.data} />
				) : (
					<EntryBody
						entry={detail.data}
						at={shown => href({ view: "knowledge", filter, entry: id, revision: shown })}
					/>
				))}
		</article>
	);
}

/** What every reader may know about an entry, and who may read the rest. */
function EntryFacts({ entry }: { entry: EntryHead }) {
	const { connection } = useKnowd();
	const rescoped = useEntryRescoped();
	const related = useEntryRelated();
	return (
		<>
			{entry.branch !== null && (
				<p className="banner" role="status">
					Written on branch <span className="mono">{entry.branch.branch}</span> of {entry.branch.project}, which has not
					been merged: it may describe code the main line does not have yet. The mark goes when the branch is merged; if the
					branch is abandoned, the entry is retired. <a href={href({ view: "branches", project: entry.branch.project })}>Branches of {entry.branch.project}</a>
				</p>
			)}
			{entry.summary !== null && <p className="prose summary">{entry.summary}</p>}
			<dl className="facts">
				<dt>Topic</dt>
				<dd>
					<a href={href({ view: "knowledge", filter: { ...NO_FILTER, topic: entry.topic }, entry: entry.id, revision: null })}>
						{entry.topic}
					</a>
				</dd>
				<dt>Type</dt>
				<dd>
					<a href={href({ view: "types", type: entry.type, version: entry.version })}>{entry.type}</a> v{entry.version}
				</dd>
				<dt>Tags</dt>
				<dd className="tags">
					{entry.tags.length === 0
						? "none"
						: entry.tags.map(tag => (
								<a
									key={tag}
									className="tag"
									href={href({ view: "knowledge", filter: { ...NO_FILTER, tags: tag }, entry: entry.id, revision: null })}
								>
									{tag}
								</a>
							))}
				</dd>
				<dt>First recorded by</dt>
				<dd>{entry.created_by.id}</dd>
				<dt>First recorded</dt>
				<dd>{fullTime(entry.created_at)}</dd>
				<dt>Revision</dt>
				<dd>
					{entry.revision}
					{entry.retired && (
						<>
							{" "}
							<span className="retired">retired</span>
						</>
					)}
				</dd>
				<dt>Revision by</dt>
				<dd>{entry.revised_by.id}</dd>
				<dt>Revision made</dt>
				<dd>{fullTime(entry.revised_at)}</dd>
				<dt>Scope</dt>
				<dd>
					<ScopeChips scope={entry.scope} />
				</dd>
				{entry.branch !== null && (
					<>
						<dt>Branch</dt>
						<dd>
							<BranchMark branch={entry.branch} />
						</dd>
					</>
				)}
				<dt>Related scopes</dt>
				<dd className="tags">
					{entry.related_scopes.length === 0
						? "none"
						: entry.related_scopes.map(selector => (
								<a
									key={selector}
									className="tag mono"
									title={`Search only ${selector}`}
									href={href({ view: "knowledge", filter: { ...NO_FILTER, scopes: selector }, entry: entry.id, revision: null })}
								>
									{selector}
								</a>
							))}
				</dd>
				<dt>Id</dt>
				<dd className="mono">{entry.id}</dd>
			</dl>
			<ScopeEditor
				scope={entry.scope}
				save={async scope => rescoped(await connection.request({ op: "entry.scope", id: entry.id, scope }))}
			/>
			<details className="scope-edit">
				<summary>Change related scopes</summary>
				{/* Keyed by the stored list, so the form starts from it again once a change is saved. */}
				<RelatedForm
					key={entry.related_scopes.join("\n")}
					scopes={entry.related_scopes}
					save={async scopes => related(await connection.request({ op: "entry.relate", id: entry.id, scopes }))}
				/>
			</details>
		</>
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
			className="scope-form"
			onSubmit={event => {
				event.preventDefault();
				if (problem === null && changed) change.mutate();
			}}
		>
			<ScopeField
				text={text}
				onChange={setText}
				groups={groups.data}
				label="Related scopes, one selector per line"
				hint={
					<>
						Other scopes that hold knowledge related to this entry, so a reader who finds it knows where else to look: e.g.
						the restricted scope with the details behind a public overview. Naming a scope here gives nobody access to it.
						Leave empty for none.
					</>
				}
			/>
			<div className="actions">
				<button type="submit" disabled={problem !== null || !changed || change.isPending}>
					Save related scopes
				</button>
				{problem !== null && <span className="problem">{problem}</span>}
			</div>
			<Problem error={groups.error} />
			<Problem error={change.error} />
		</form>
	);
}

/** People are in every scope, so this shows only if the page is somehow not acting as one. */
function StubBody({ entry }: { entry: EntryStub }) {
	return (
		<>
			<h2>Restricted entry</h2>
			<EntryFacts entry={entry} />
			<p className="note">The title and data of this entry are outside your scope.</p>
		</>
	);
}

/** `at`: the link to this entry at a revision, or (null) at its current one. */
function EntryBody({ entry, at }: { entry: EntryDetail; at(revision: number | null): string }) {
	const me = useConnectionState().principal?.id;
	const mine = entry.assessments.find(assessment => assessment.by.id === me);
	const current = entry.revision === entry.latest_revision;
	return (
		<>
			<h2>{entry.title}</h2>
			{!current && (
				<p className="banner" role="status">
					This is revision {entry.revision}, as it was before it was replaced. The current one is revision{" "}
					{entry.latest_revision}. <a href={at(null)}>Show the current revision</a>
				</p>
			)}
			{current && entry.retired && (
				<p className="banner" role="status">
					This entry is retired: what it describes no longer exists or holds. It is left out of queries unless they include
					retired entries; an agent updating it brings it back.
				</p>
			)}
			<EntryFacts entry={entry} />
			<div className="standing">
				<Score score={entry} />
				<Vote id={entry.id} />
			</div>

			<h3>Data</h3>
			<pre className="json">{JSON.stringify(entry.data, null, 2)}</pre>

			<References entry={entry} />

			<h3>{current ? "Assessments" : `Assessments of revision ${entry.revision}`}</h3>
			{entry.assessments.length === 0 ? (
				<p className="note">{current ? "Nobody has checked this revision yet." : "Nobody checked this revision."}</p>
			) : (
				<ul className="assessments">
					{entry.assessments.map(assessment => (
						<li key={assessment.by.id}>
							<div className="byline">
								<span className={assessment.verdict}>{assessment.verdict}</span>
								<span>confidence {assessment.confidence.toFixed(2)}</span>
								<span className="who">
									{assessment.by.id}
									{assessment === mine && " (you)"}
								</span>
								<Time at={assessment.at} />
							</div>
							<p className="prose">{assessment.evidence}</p>
						</li>
					))}
				</ul>
			)}
			{!current && <p className="hint">Assessments of an earlier revision do not count towards the entry's confidence.</p>}

			{/* Only the current revision can be assessed. Keyed by the user's assessment of it, so the form starts from that once it is recorded. */}
			{current && <AssessForm key={`${entry.revision} ${mine?.at ?? ""}`} id={entry.id} mine={mine} />}

			<History id={entry.id} shown={entry.revision} latest={entry.latest_revision} title={entry.title} at={at} />

			{current && !entry.retired && <Retire id={entry.id} />}
		</>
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

/** What the shown revision refers to, and the entries that refer to this one. */
function References({ entry }: { entry: EntryDetail }) {
	const referrers = useReferrers(entry.id);
	const incoming = referrers.data ?? [];
	return (
		<>
			<h3>Refers to</h3>
			{entry.links.length === 0 ? (
				<p className="note">This revision refers to no other entry.</p>
			) : (
				<dl className="facts">
					{byField(entry.links).map(([field, links]) => (
						<Fragment key={field}>
							<dt className="mono">{field}</dt>
							<dd className="refs">
								{links.map(link => (
									<a key={link.id} href={entryHref(link.id)}>
										{link.type} <span className="mono">{link.id}</span>
									</a>
								))}
							</dd>
						</Fragment>
					))}
				</dl>
			)}

			<h3>Referred to by</h3>
			<QueryNote query={referrers} empty={incoming.length === 0 && "No entry refers to this one."} />
			{incoming.length > 0 && (
				<dl className="facts">
					{byField(incoming).map(([field, links]) => (
						<Fragment key={field}>
							<dt>
								through <span className="mono">{field}</span>
							</dt>
							<dd className="refs">
								{links.map(({ entry: source }) => (
									<span key={source.id}>
										<a href={entryHref(source.id)}>
											{source.restricted ? (source.summary ?? "Restricted entry") : source.title}
										</a>{" "}
										<span className="hint">{source.type}</span>
										{source.retired && (
											<>
												{" "}
												<span className="retired">retired</span>
											</>
										)}
									</span>
								))}
							</dd>
						</Fragment>
					))}
				</dl>
			)}
			{incoming.length >= REFERRERS_LIMIT && <p className="hint">Showing the first {REFERRERS_LIMIT} references.</p>}
		</>
	);
}

/**
 * Every revision, newest first. `shown` is the one the pane displays, `latest` the current one and
 * `title` the displayed title, so that only revisions titled differently say so.
 */
function History({
	id,
	shown,
	latest,
	title,
	at,
}: {
	id: string;
	shown: number;
	latest: number;
	title: string;
	at(revision: number | null): string;
}) {
	const history = useEntryHistory(id);
	return (
		<>
			<h3>History</h3>
			<QueryNote query={history} />
			<ol className="history">
				{history.data?.map(revision => (
					<li key={revision.revision}>
						<div className="byline">
							{revision.revision === shown ? (
								<strong>Revision {revision.revision} (shown)</strong>
							) : (
								<a href={at(revision.revision === latest ? null : revision.revision)}>Revision {revision.revision}</a>
							)}
							{revision.revision === latest && <span>current</span>}
							{revision.retired && <span className="retired">retired</span>}
							<span className="who">{revision.revised_by.id}</span>
							<Time at={revision.revised_at} />
							<span className="verified">{revision.verified} verified</span>
							<span className="refuted">{revision.refuted} refuted</span>
							<span>confidence {revision.confidence.toFixed(2)}</span>
						</div>
						<p className="prose">{revision.change ?? "First recorded."}</p>
						{revision.title !== null && revision.title !== title && <p className="hint">Titled: {revision.title}</p>}
					</li>
				))}
			</ol>
		</>
	);
}

function Retire({ id }: { id: string }) {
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
			className="danger"
			noValidate
			onSubmit={event => {
				event.preventDefault();
				if (missing <= 0) retire.mutate();
			}}
		>
			<h3>Retire this entry</h3>
			<p className="hint">
				For an entry whose subject no longer exists or holds. Retiring adds a revision: the entry leaves default query results,
				its history stays, and updating it later brings it back.
			</p>
			<label>
				Reason
				<textarea
					rows={2}
					maxLength={REASON_MAX}
					value={reason}
					onChange={event => setReason(event.target.value)}
					placeholder="Why it no longer holds. Kept in the entry's history."
				/>
			</label>
			<div className="actions">
				<button type="submit" className="destructive" disabled={missing > 0 || retire.isPending}>
					Retire entry
				</button>
				{missing > 0 && <span className="hint">A reason is required.</span>}
			</div>
			<Problem error={retire.error} />
		</form>
	);
}

function Vote({ id }: { id: string }) {
	const { connection } = useKnowd();
	const scored = useScored();
	const vote = useMutation({
		mutationFn: (retract: boolean) => connection.request({ op: "entry.upvote", id, retract }),
		onSuccess: score => scored(id, score),
	});
	return (
		<div className="vote">
			<div className="actions">
				<button type="button" disabled={vote.isPending} onClick={() => vote.mutate(false)}>
					Upvote
				</button>
				<button type="button" disabled={vote.isPending} onClick={() => vote.mutate(true)}>
					Retract upvote
				</button>
				{vote.isSuccess && <span className="hint">{vote.variables ? "Your upvote is retracted." : "Your upvote is recorded."}</span>}
			</div>
			<Problem error={vote.error} />
		</div>
	);
}

function AssessForm({ id, mine }: { id: string; mine: Assessment | undefined }) {
	const { connection } = useKnowd();
	const scored = useScored();
	const [verdict, setVerdict] = useState<Verdict>(mine?.verdict ?? "verified");
	const [confidence, setConfidence] = useState(String(mine?.confidence ?? 0.8));
	const [evidence, setEvidence] = useState(mine?.evidence ?? "");
	const assess = useMutation({
		mutationFn: () =>
			connection.request({ op: "entry.assess", id, verdict, confidence: Number(confidence), evidence: evidence.trim() }),
		onSuccess: score => scored(id, score),
	});
	const sure = confidence.trim() === "" ? Number.NaN : Number(confidence);
	const missing = EVIDENCE_MIN - evidence.trim().length;
	const ready = sure > 0 && sure <= 1 && missing <= 0;
	return (
		// The button states what is missing, which says more than the browser's own validation bubbles.
		<form
			className="assess"
			noValidate
			onSubmit={event => {
				event.preventDefault();
				if (ready) assess.mutate();
			}}
		>
			<h3>{mine ? "Replace your assessment" : "Assess this revision"}</h3>
			<p className="hint">
				Record that you checked the claim yourself. Each principal has one assessment per revision; a later one replaces it, and
				a new revision of the entry starts unassessed.
			</p>
			<div className="assess-fields">
				<fieldset>
					<legend>Verdict</legend>
					{VERDICTS.map(option => (
						<label key={option} className="choice">
							<input type="radio" name="verdict" checked={verdict === option} onChange={() => setVerdict(option)} />
							{option}
						</label>
					))}
				</fieldset>
				<label>
					Confidence in the verdict
					<input
						type="number"
						min={0.05}
						max={1}
						step={0.05}
						value={confidence}
						onChange={event => setConfidence(event.target.value)}
					/>
				</label>
			</div>
			<label>
				Evidence
				<textarea
					rows={4}
					maxLength={EVIDENCE_MAX}
					value={evidence}
					onChange={event => setEvidence(event.target.value)}
					placeholder="What you checked and what you observed."
				/>
			</label>
			<div className="actions">
				<button type="submit" disabled={!ready || assess.isPending}>
					{mine ? "Replace assessment" : "Record assessment"}
				</button>
				{!(sure > 0 && sure <= 1) && <span className="hint">Confidence must be above 0 and at most 1.</span>}
				{missing > 0 && <span className="hint">Evidence needs {count(missing, "more character")}.</span>}
			</div>
			<Problem error={assess.error} />
		</form>
	);
}
