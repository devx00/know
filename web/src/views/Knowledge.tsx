import type { Assessment, EntryDetail, EntryHead, EntryResult, EntryStub, Verdict } from "@know/protocol";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { useEntries, useEntry, useEntryRescoped, useScored, useTypes } from "../data.ts";
import { count, fullTime } from "../format.ts";
import { useConnectionState, useKnowd } from "../knowd.tsx";
import { href, type KnowledgeFilter, LIMITS, NO_FILTER, navigate, type Order, type Route } from "../route.ts";
import { isPublic, ScopeChips, ScopeEditor } from "../scope.tsx";
import { Problem, QueryNote, Score, Time } from "../ui.tsx";

const EVIDENCE_MIN = 20;
const EVIDENCE_MAX = 4000;
const VERDICTS: Verdict[] = ["verified", "refuted"];
const ORDERS: Record<Order, string> = {
	default: "Closest meaning or best text match, else newest",
	newest: "Newest first",
	top: "Highest weight first",
};

export function Knowledge({ route }: { route: Extract<Route, { view: "knowledge" }> }) {
	const { filter, entry } = route;
	const results = useEntries(filter);
	const entries = results.data ?? [];
	const formKey = href({ view: "knowledge", filter, entry: null });
	return (
		<div className={entry === null ? "split" : "split selected"}>
			<section className="master">
				{/* Keyed by the applied filter, so back/forward resets what is typed to what is shown. */}
				<FilterForm
					key={formKey}
					filter={filter}
					onSubmit={next => navigate({ view: "knowledge", filter: next, entry })}
					reset={formKey === href({ view: "knowledge", filter: NO_FILTER, entry: null }) ? null : href({ view: "knowledge", filter: NO_FILTER, entry })}
				/>
				<QueryNote query={results} empty={entries.length === 0 && "No entries match."} />
				<ul className={results.isPlaceholderData ? "rows stale" : "rows"}>
					{entries.map(result => (
						<li key={result.id}>
							<EntryRow
								entry={result}
								selected={result.id === entry}
								to={href({ view: "knowledge", filter, entry: result.id })}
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
					<EntryPane key={entry} id={entry} filter={filter} />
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
	return (
		<form
			className="filter"
			onSubmit={event => {
				event.preventDefault();
				onSubmit(draft);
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
			<div className="actions wide">
				<button type="submit">Search</button>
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
				<Time at={entry.created_at} />
			</span>
			{entry.summary !== null && <span className="excerpt">{entry.summary}</span>}
			<span className="row-meta">
				<span className="topic">{entry.topic}</span>
				<span>{entry.type}</span>
				{entry.tags.map(tag => (
					<span key={tag} className="tag">
						{tag}
					</span>
				))}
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

function EntryPane({ id, filter }: { id: string; filter: KnowledgeFilter }) {
	const detail = useEntry(id);
	return (
		<article className="entry">
			<a className="back" href={href({ view: "knowledge", filter, entry: null })}>
				Back to results
			</a>
			<QueryNote query={detail} />
			{detail.data && (detail.data.restricted ? <StubBody entry={detail.data} /> : <EntryBody entry={detail.data} />)}
		</article>
	);
}

/** What every reader may know about an entry, and who may read the rest. */
function EntryFacts({ entry }: { entry: EntryHead }) {
	const { connection } = useKnowd();
	const rescoped = useEntryRescoped();
	return (
		<>
			{entry.summary !== null && <p className="prose summary">{entry.summary}</p>}
			<dl className="facts">
				<dt>Topic</dt>
				<dd>
					<a href={href({ view: "knowledge", filter: { ...NO_FILTER, topic: entry.topic }, entry: entry.id })}>{entry.topic}</a>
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
									href={href({ view: "knowledge", filter: { ...NO_FILTER, tags: tag }, entry: entry.id })}
								>
									{tag}
								</a>
							))}
				</dd>
				<dt>Recorded by</dt>
				<dd>{entry.created_by.id}</dd>
				<dt>Recorded</dt>
				<dd>{fullTime(entry.created_at)}</dd>
				<dt>Scope</dt>
				<dd>
					<ScopeChips scope={entry.scope} />
				</dd>
				<dt>Id</dt>
				<dd className="mono">{entry.id}</dd>
			</dl>
			<ScopeEditor
				scope={entry.scope}
				save={async scope => rescoped(await connection.request({ op: "entry.scope", id: entry.id, scope }))}
			/>
		</>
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

function EntryBody({ entry }: { entry: EntryDetail }) {
	const me = useConnectionState().principal?.id;
	const mine = entry.assessments.find(assessment => assessment.by.id === me);
	return (
		<>
			<h2>{entry.title}</h2>
			<EntryFacts entry={entry} />
			<div className="standing">
				<Score score={entry} />
				<Vote id={entry.id} />
			</div>

			<h3>Data</h3>
			<pre className="json">{JSON.stringify(entry.data, null, 2)}</pre>

			<h3>Assessments</h3>
			{entry.assessments.length === 0 ? (
				<p className="note">Nobody has checked this entry yet.</p>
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

			{/* Keyed by the user's current assessment, so the form starts from it once it is recorded. */}
			<AssessForm key={mine?.at ?? ""} id={entry.id} mine={mine} />
		</>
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
			<h3>{mine ? "Replace your assessment" : "Assess this entry"}</h3>
			<p className="hint">
				Record that you checked the claim yourself. Each principal has one assessment per entry; a later one replaces it.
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
