/** One entry: what it says, who may read it, what others made of it, and what the user can do about it. */
import type { Assessment, EntryDetail, EntryHead, EntryResult, EntryStub, Verdict } from "@know/protocol";
import { useMutation } from "@tanstack/react-query";
import { Fragment, useMemo, useState } from "react";
import { Prose } from "../../boundary.tsx";
import {
	useEntry,
	useEntryChanged,
	useEntryHistory,
	useEntryRelated,
	useEntryRescoped,
	useGroups,
	useReferrers,
	useScored,
} from "../../data.ts";
import { count, fullTime } from "../../format.ts";
import { useConnectionState, useKnowd } from "../../knowd.tsx";
import { accessHref, branchesHref, typeHref } from "../../route.ts";
import { ScopeChips, ScopeEditor, ScopeField, selectorsProblem, splitLines } from "../../scope.tsx";
import { BranchMark, Confidence, isNote, Problem, QueryNote, Score, Time } from "../../ui.tsx";
import { EntryData, RawData } from "./data.tsx";
import { SendToChannel, SharedCount, SharedIn } from "../channels/share.tsx";
import { instanceLabel, usePeerNames } from "../instances/queries.ts";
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
	const within = useMemo(() => (at === null ? nav : navFrom(nav.spot, at)), [nav, at]);
	return (
		<NavContext.Provider value={within}>
			<article className="knowledge-entry">
				<QueryNote query={detail} />
				{detail.data &&
					(detail.data.restricted ? (
						<StubBody entry={detail.data} />
					) : isNote(detail.data) && detail.data.home === null ? (
						<NoteBody entry={detail.data} heading={title => <h2>{title}</h2>} />
					) : (
						<EntryBody entry={detail.data} />
					))}
			</article>
		</NavContext.Provider>
	);
}

function StubBody({ entry }: { entry: EntryStub }) {
	return (
		<>
			<h2>Restricted entry</h2>
			<BranchBanner entry={entry} />
			{entry.summary !== null && <Prose text={entry.summary} className="knowledge-summary" />}
			<EntryFacts entry={entry} />
			{entry.home === null ? (
				<AccessRequest id={entry.id} />
			) : (
				<p className="note">
					It is outside your scope on the instance that holds it. Access to it is asked for there, not from here.
				</p>
			)}
		</>
	);
}

function EntryBody({ entry }: { entry: EntryDetail }) {
	const current = entry.revision === entry.latest_revision;
	const { home } = entry;
	return (
		<>
			<h2>{entry.title}</h2>
			{home !== null && <HomeBanner entry={entry} home={home} />}
			<ImportedBanner entry={entry} />
			<RevisionBanner entry={entry} />
			<BranchBanner entry={entry} />
			{entry.summary !== null && <Prose text={entry.summary} className="knowledge-summary" />}
			<EntryFacts entry={entry} />
			<div className="knowledge-standing">
				<Score score={entry} />
				<Vote id={entry.id} home={home} />
				{/* A message shares an entry by id, which names an entry of this instance. */}
				{home === null && <SendToChannel key={entry.id} entry={entry.id} />}
			</div>

			<h3>Data</h3>
			<EntryData entry={entry} layout="facts" />
			<RawData entry={entry} />

			<h3>Refers to</h3>
			<Outgoing entry={entry} />
			<h3>Referred to by</h3>
			<Referrers id={entry.id} home={home} />
			{home === null && (
				<>
					<h3>Notes</h3>
					<EntryNotes entry={entry} />
					<h3>
						Shared in channels <SharedCount id={entry.id} />
					</h3>
					<SharedIn id={entry.id} />
				</>
			)}

			<h3>{current ? "Assessments" : `Assessments of revision ${entry.revision}`}</h3>
			<Assessments entry={entry} />

			{home === null ? (
				<>
					<h3>History</h3>
					<RevisionHistory entry={entry} />
					{current && !entry.retired && <Retire id={entry.id} />}
				</>
			) : (
				<p className="hint">
					Its history, the notes about it and where it was shared are that instance's and are not shown here. This is
					revision {entry.revision}
					{!current && ` of ${entry.latest_revision}`}.
				</p>
			)}
		</>
	);
}

/** Says when the shown revision is not what the entry now says, or when the entry is retired. */
export function RevisionBanner({ entry }: { entry: EntryDetail }) {
	const nav = useNav();
	if (entry.revision !== entry.latest_revision) {
		return (
			<p className="knowledge-banner" role="status">
				This is revision {entry.revision}, as it was before it was replaced. The current one is revision {entry.latest_revision}.{" "}
				<a href={nav.entry(entry.id)}>Show the current revision</a>
			</p>
		);
	}
	if (!entry.retired) return null;
	return (
		<p className="knowledge-banner" role="status">
			This entry is retired: what it describes no longer exists or holds. It is left out of queries unless they include retired
			entries; an agent updating it brings it back.
		</p>
	);
}

export function BranchBanner({ entry }: { entry: EntryHead }) {
	if (entry.branch === null) return null;
	return (
		<p className="knowledge-banner" role="status">
			Written on branch <span className="mono">{entry.branch.branch}</span> of {entry.branch.project}, which has not been merged:
			it may describe code the main line does not have yet. The mark goes when the branch is merged; if the branch is abandoned,
			the entry is retired. <a href={branchesHref(entry.branch.project)}>Branches of {entry.branch.project}</a>
		</p>
	);
}

/** What every reader may know about an entry, and who may read the rest. */
export function EntryFacts({ entry }: { entry: EntryHead }) {
	const nav = useNav();
	const { connection } = useKnowd();
	const rescoped = useEntryRescoped();
	const related = useEntryRelated();
	const names = usePeerNames();
	// On another instance its topic, type and tags are that instance's: the links here would narrow this one.
	const remote = entry.home !== null;
	return (
		<>
			<dl className="knowledge-facts">
				{entry.home !== null && (
					<>
						<dt>Instance</dt>
						<dd>
							<span className="pill remote">{instanceLabel(entry.home, names)}</span>
						</dd>
					</>
				)}
				<dt>Topic</dt>
				<dd>
					{remote ? (
						<span className="mono">{entry.topic}</span>
					) : (
						<a className="mono" href={nav.narrowed({ topic: entry.topic })}>
							{entry.topic}
						</a>
					)}
				</dd>
				<dt>Type</dt>
				<dd>
					{remote ? entry.type : <a href={typeHref(entry.type, entry.version)}>{entry.type}</a>} v{entry.version}
				</dd>
				<dt>Tags</dt>
				<dd className="tags">
					{entry.tags.length === 0
						? "none"
						: entry.tags.map(tag => (
								<a key={tag} className="tag" href={nav.narrowed({ tags: [tag] })}>
									{tag}
								</a>
							))}
				</dd>
				<dt>First recorded by</dt>
				<dd>{entry.created_by.handle}</dd>
				<dt>First recorded</dt>
				<dd>{fullTime(entry.created_at)}</dd>
				<dt>Revision</dt>
				<dd>
					{entry.revision}
					{entry.retired && (
						<>
							{" "}
							<span className="knowledge-retired">retired</span>
						</>
					)}
				</dd>
				<dt>Revision by</dt>
				<dd>{entry.revised_by.handle}</dd>
				<dt>Revision made</dt>
				<dd>{fullTime(entry.revised_at)}</dd>
				<dt>{remote ? "Scope there" : "Scope"}</dt>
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
				{!remote && (
					<>
						<dt>Related scopes</dt>
						<dd>
							<RelatedScopes scopes={entry.related_scopes} />
						</dd>
					</>
				)}
				<dt>Id</dt>
				<dd className="mono">{entry.id}</dd>
			</dl>
			{!remote && (
				<>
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
			)}
		</>
	);
}

/** The scopes an entry points to, each a link that narrows the view to it. */
export function RelatedScopes({ scopes }: { scopes: readonly string[] }) {
	const nav = useNav();
	if (scopes.length === 0) return <>none</>;
	return (
		<span className="tags">
			{scopes.map(selector => (
				<a
					key={selector}
					className="tag mono"
					title={`Look only in ${selector}`}
					href={nav.narrowed({ who: { ...nav.spot.find.who, scope: [selector] } })}
				>
					{selector}
				</a>
			))}
		</span>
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

/** Asks for an entry the reader cannot read; its creator or a person answers. */
export function AccessRequest({ id }: { id: string }) {
	const { connection } = useKnowd();
	const [reason, setReason] = useState("");
	const ask = useMutation({ mutationFn: () => connection.request({ op: "access.request", entry: id, reason: reason.trim() }) });
	const missing = ACCESS_REASON_MIN - reason.trim().length;
	if (ask.data) {
		return (
			<p className="knowledge-banner" role="status">
				Access is requested ({ask.data.status}). The entry's creator or a person answers, and the answer arrives as a direct
				message. <a href={accessHref(ask.data.id)}>Show the request</a>
			</p>
		);
	}
	return (
		<form
			className="knowledge-form"
			noValidate
			onSubmit={event => {
				event.preventDefault();
				if (missing <= 0) ask.mutate();
			}}
		>
			<h3>Request access</h3>
			<p className="hint">
				The title and data of this entry are outside your scope. Its creator is told of the request by direct message; they or a
				person can grant it, which adds you to the entry's scope. <a href={accessHref()}>Access requests</a>
			</p>
			<label>
				Reason
				<textarea
					rows={2}
					maxLength={REASON_MAX}
					value={reason}
					onChange={event => setReason(event.target.value)}
					placeholder="What you need it for."
				/>
			</label>
			<div className="actions">
				<button type="submit" disabled={missing > 0 || ask.isPending}>
					Request access
				</button>
				{missing > 0 && <span className="hint">The reason needs {count(missing, "more character")}.</span>}
			</div>
			<Problem error={ask.error} />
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
	if (entry.links.length === 0) return <p className="note">This revision refers to no other entry.</p>;
	const known = new Map<string, EntryResult>(linked.data?.map(({ entry: target }) => [target.id, target]));
	return (
		<dl className="knowledge-facts">
			{byField(entry.links).map(([field, links]) => (
				<Fragment key={field}>
					<dt className="mono">{field}</dt>
					<dd className="knowledge-refs">
						{links.map(link => {
							const target = known.get(link.id);
							return (
								<span key={link.id}>
									<a href={nav.entry(link.id)}>{target ? entryLabel(target) : <span className="mono">{link.id}</span>}</a>{" "}
									<span className="hint">{link.type}</span>
									{target?.retired && (
										<>
											{" "}
											<span className="knowledge-retired">retired</span>
										</>
									)}
								</span>
							);
						})}
					</dd>
				</Fragment>
			))}
		</dl>
	);
}

/** The entries that refer to this one, by the field they do it through. `home`: the linked instance that holds it, which is then asked. */
export function Referrers({ id, home = null }: { id: string; home?: string | null }) {
	const nav = useNav();
	const referrers = useReferrers(id, home);
	const incoming = referrers.data ?? [];
	return (
		<>
			<QueryNote query={referrers} empty={incoming.length === 0 && "No entry refers to this one."} />
			{incoming.length > 0 && (
				<dl className="knowledge-facts">
					{byField(incoming).map(([field, links]) => (
						<Fragment key={field}>
							<dt>
								through <span className="mono">{field}</span>
							</dt>
							<dd className="knowledge-refs">
								{links.map(({ entry: source }) => (
									<span key={source.id}>
										<a href={nav.entry(source.id)}>{entryLabel(source)}</a> <span className="hint">{source.type}</span>
										{source.retired && (
											<>
												{" "}
												<span className="knowledge-retired">retired</span>
											</>
										)}
									</span>
								))}
							</dd>
						</Fragment>
					))}
				</dl>
			)}
			{incoming.length >= LINKS_MAX && <p className="hint">Showing the first {LINKS_MAX} references.</p>}
		</>
	);
}

/** What others made of the shown revision, and the form for the user's own assessment of the current one. */
export function Assessments({ entry }: { entry: EntryDetail }) {
	const me = useConnectionState().principal?.id;
	const mine = entry.assessments.find(assessment => assessment.by.id === me);
	const current = entry.revision === entry.latest_revision;
	return (
		<>
			{entry.assessments.length === 0 ? (
				<p className="note">{current ? "Nobody has checked this revision yet." : "Nobody checked this revision."}</p>
			) : (
				<ul className="knowledge-cards">
					{entry.assessments.map(assessment => (
						<li key={assessment.by.id}>
							<div className="knowledge-byline">
								<span className={assessment.verdict}>{assessment.verdict}</span>
								<span>confidence {assessment.confidence.toFixed(2)}</span>
								<span className="who">
									{assessment.by.handle}
									{assessment === mine && " (you)"}
								</span>
								<Time at={assessment.at} />
							</div>
							<Prose text={assessment.evidence} className="knowledge-prose" />
						</li>
					))}
				</ul>
			)}
			{current ? (
				<p className="hint">
					Confidence starts from the {entry.stated.toFixed(2)} the writer stated and is moved by each independent assessment
					of this revision{entry.verified + entry.refuted === 0 && "; until there is one it is only the writer's word"}.
				</p>
			) : (
				<p className="hint">Assessments of an earlier revision do not count towards the entry's confidence.</p>
			)}
			{/* Only the current revision can be assessed. Keyed by the user's assessment of it, so the form starts from that once it is recorded. */}
			{current && <AssessForm key={`${entry.revision} ${mine?.at ?? ""}`} id={entry.id} home={entry.home} mine={mine} />}
		</>
	);
}

/** Every revision, newest first; only revisions titled differently from the shown one say so. */
export function RevisionHistory({ entry }: { entry: EntryDetail }) {
	const nav = useNav();
	const history = useEntryHistory(entry.id);
	return (
		<>
			<QueryNote query={history} />
			<ol className="knowledge-cards">
				{history.data?.map(revision => (
					<li key={revision.revision}>
						<div className="knowledge-byline">
							{revision.revision === entry.revision ? (
								<strong>Revision {revision.revision} (shown)</strong>
							) : (
								<a
									href={nav.to({
										entry: entry.id,
										revision: revision.revision === entry.latest_revision ? null : revision.revision,
									})}
								>
									Revision {revision.revision}
								</a>
							)}
							{revision.revision === entry.latest_revision && <span>current</span>}
							{revision.retired && <span className="knowledge-retired">retired</span>}
							<span className="who">{revision.revised_by.handle}</span>
							<Time at={revision.revised_at} />
							<Confidence score={revision} />
						</div>
						{revision.change === null ? (
							<p className="prose">First recorded.</p>
						) : (
							<Prose text={revision.change} className="knowledge-prose" />
						)}
						{revision.title !== null && revision.title !== entry.title && <p className="hint">Titled: {revision.title}</p>}
					</li>
				))}
			</ol>
		</>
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
			className="knowledge-form knowledge-danger"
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
				<button type="submit" className="knowledge-destructive" disabled={missing > 0 || retire.isPending}>
					Retire entry
				</button>
				{missing > 0 && <span className="hint">A reason is required.</span>}
			</div>
			<Problem error={retire.error} />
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
		<div className="knowledge-vote">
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
			className="knowledge-form"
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
			<div className="knowledge-assess-fields">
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
