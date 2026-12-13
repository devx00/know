import type { Proposal } from "@know/protocol";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { useEntry } from "../data.ts";
import { count } from "../format.ts";
import { useKnowd } from "../knowd.tsx";
import { Markdown } from "../markdown.tsx";
import { entryHref, placeHref, usePlace } from "../route.ts";
import { ScopeChips } from "../scope.tsx";
import { Problem, QueryNote, Time } from "../ui.tsx";
import { type Comparison, type Field, compare, proposedFields } from "./proposals/compare.ts";
import { useProposalResolved, useProposals } from "./proposals/queries.ts";
import "./proposals/proposals.css";

/** `proposal.resolve` takes a reason of at least this many characters. */
const REASON_MIN = 3;
const REASON_MAX = 1000;

/** The config section for proposals: those made here, to answer, and those made from here elsewhere. */
export function Proposals() {
	const { path, params } = usePlace();
	const sent = path[1] === "sent";
	const all = params.get("status") === "all";
	return (
		<section className="stream">
			<div className="toolbar">
				<nav className="segmented" aria-label="Which proposals">
					<a href={placeHref("config", ["proposals"])} aria-current={!sent ? "true" : undefined}>
						Received
					</a>
					<a href={placeHref("config", ["proposals", "sent"])} aria-current={sent ? "true" : undefined}>
						Sent
					</a>
				</nav>
				{!sent && (
					<nav className="segmented" aria-label="Which received proposals">
						<a href={placeHref("config", ["proposals"])} aria-current={!all ? "true" : undefined}>
							Pending
						</a>
						<a href={placeHref("config", ["proposals"], { status: "all" })} aria-current={all ? "true" : undefined}>
							All proposals
						</a>
					</nav>
				)}
			</div>
			<p className="hint">
				A proposal is a write by a principal of a linked instance whose grant holds its writes for acceptance. Nothing
				is recorded until someone here accepts it. A person may answer any proposal, and the proposer is told by direct
				message either way.
			</p>
			{sent ? <Sent /> : <Received all={all} />}
		</section>
	);
}

function Received({ all }: { all: boolean }) {
	const proposals = useProposals("received", all ? "all" : "pending");
	const list = proposals.data ?? [];
	return (
		<>
			<QueryNote
				query={proposals}
				empty={list.length === 0 && (all ? "No proposal has been made here yet." : "No proposal waits for an answer.")}
			/>
			<ul className={proposals.isPlaceholderData ? "cards stale" : "cards"}>
				{list.map(proposal => (
					<li key={proposal.id}>
						{proposal.base_revision === null ? (
							<NewEntryCard proposal={proposal} />
						) : (
							<RevisionCard proposal={proposal} base={proposal.base_revision} />
						)}
					</li>
				))}
			</ul>
		</>
	);
}

function Sent() {
	const proposals = useProposals("sent", "all");
	const list = proposals.data ?? [];
	return (
		<>
			<QueryNote query={proposals} empty={list.length === 0 && "Nobody here has proposed anything on another instance."} />
			<ul className={proposals.isPlaceholderData ? "cards stale" : "cards"}>
				{list.map(proposal => (
					<li key={proposal.id}>
						<SentCard proposal={proposal} />
					</li>
				))}
			</ul>
		</>
	);
}

function StatusPill({ status }: { status: Proposal["status"] }) {
	return <span className={`status proposals-status ${status}`}>{status}</span>;
}

/** A received proposal to revise an entry, against the entry as it is. */
function RevisionCard({ proposal, base }: { proposal: Proposal; base: number }) {
	const pending = proposal.status === "pending";
	const current = useEntry(proposal.entry, null);
	// An answered proposal is compared with the revision it was written against: the current one
	// already has what an accepted proposal changed, and may be many revisions further.
	const against = useEntry(proposal.entry, pending ? null : base);
	const entry = current.data;
	const latest = entry === undefined ? null : entry.restricted ? entry.revision : entry.latest_revision;
	const revised = pending && latest !== null && latest !== base;
	return (
		<article className="card">
			<div className="byline">
				<span className="who">{proposal.proposer.handle}</span>
				<span>of {proposal.peer.name}</span>
				<span>
					{pending ? "proposes" : "proposed"} a revision of{" "}
					<a className="proposals-title" href={entryHref(proposal.entry)}>
						{entry !== undefined && !entry.restricted ? entry.title : "an entry"}
					</a>
				</span>
				<Time at={proposal.created_at} />
				<StatusPill status={proposal.status} />
			</div>
			{proposal.put.change !== null && <Markdown text={proposal.put.change} />}
			{revised && (
				<p className="proposals-stale">
					The entry was revised since this proposal was written: it was written against revision {base}, and the entry
					is now at revision {latest}. It can therefore no longer be accepted, only rejected.
				</p>
			)}
			{pending && entry?.retired && <p className="proposals-stale">The entry has been retired since.</p>}
			{against.data === undefined ? (
				<>
					<QueryNote query={against} />
					<FieldList fields={proposedFields(proposal.put)} />
				</>
			) : against.data.restricted ? (
				<>
					<p className="hint">You cannot read the entry, so this is what the proposal would record, without a comparison.</p>
					<FieldList fields={proposedFields(proposal.put)} />
				</>
			) : (
				<Differences
					comparison={compare(against.data, proposal.put)}
					against={pending ? `the entry as it is now (revision ${against.data.revision})` : `revision ${base}, which it was written against`}
					old={pending ? "current" : `revision ${base}`}
				/>
			)}
			{pending ? <AnswerForm proposal={proposal} revised={revised} /> : <Resolution proposal={proposal} />}
		</article>
	);
}

/** A received proposal to record an entry that does not exist yet. */
function NewEntryCard({ proposal }: { proposal: Proposal }) {
	const pending = proposal.status === "pending";
	const { put } = proposal;
	return (
		<article className="card">
			<div className="byline">
				<span className="who">{proposal.proposer.handle}</span>
				<span>of {proposal.peer.name}</span>
				<span>{pending ? "proposes" : "proposed"} a new entry</span>
				<Time at={proposal.created_at} />
				<StatusPill status={proposal.status} />
			</div>
			{put.change !== null && <Markdown text={put.change} />}
			<div className="byline">
				<span>type {put.type}</span>
				{put.scope !== null && <ScopeChips scope={put.scope} />}
			</div>
			<FieldList fields={proposedFields(put)} />
			{pending ? <AnswerForm proposal={proposal} revised={false} /> : <Resolution proposal={proposal} />}
		</article>
	);
}

/** Accept or reject, with what the answerer has to say. */
function AnswerForm({ proposal, revised }: { proposal: Proposal; revised: boolean }) {
	const { connection } = useKnowd();
	const resolved = useProposalResolved();
	const [text, setText] = useState("");
	const reason = text.trim();
	const resolve = useMutation({
		mutationFn: (accept: boolean) =>
			connection.request({ op: "proposal.resolve", id: proposal.id, accept, ...(reason !== "" && { reason }) }),
		onSuccess: resolved,
	});
	const short = reason.length < REASON_MIN;
	const missing = REASON_MIN - reason.length;
	return (
		<div className="proposals-answer">
			<label>
				A note for the proposer: optional to accept, required to reject
				<textarea
					rows={2}
					maxLength={REASON_MAX}
					value={text}
					disabled={resolve.isPending}
					onChange={event => setText(event.target.value)}
				/>
			</label>
			<div className="actions">
				<button
					type="button"
					className={revised ? undefined : "primary"}
					// A note is optional, but the daemon refuses one shorter than a reason.
					disabled={revised || resolve.isPending || (reason !== "" && short)}
					onClick={() => resolve.mutate(true)}
				>
					{revised
						? "Accept (the entry was revised since)"
						: reason !== "" && short
							? `Accept (the note needs ${count(missing, "more character")}, or none)`
							: "Accept"}
				</button>
				<button type="button" disabled={short || resolve.isPending} onClick={() => resolve.mutate(false)}>
					{reason === ""
						? "Reject (write a reason first)"
						: short
							? `Reject (the reason needs ${count(missing, "more character")})`
							: "Reject"}
				</button>
			</div>
			<p className="hint">
				{revised
					? "It can no longer be accepted."
					: proposal.base_revision === null
						? `Accepting records it as a new entry attributed to ${proposal.proposer.handle}.`
						: `Accepting records it as revision ${proposal.base_revision + 1} of the entry, attributed to ${proposal.proposer.handle}.`}{" "}
				Rejecting records nothing.
			</p>
			<Problem error={resolve.error} />
		</div>
	);
}

/** Who answered a proposal, when, with what words, and for an accepted one what it became. */
function Resolution({ proposal, at = null }: { proposal: Proposal; at?: string | null }) {
	return (
		<>
			<p className="hint">
				{proposal.status === "accepted" ? "Accepted" : "Rejected"}
				{proposal.resolved_by !== null && (
					<>
						{" "}
						by <span className="who">{proposal.resolved_by.handle}</span>
					</>
				)}
				{proposal.resolved_at !== null && (
					<>
						{" "}
						<Time at={proposal.resolved_at} />
					</>
				)}
				{proposal.status === "accepted" && proposal.revision !== null && (
					<>
						. It became <a href={entryHref(proposal.entry, proposal.revision, at)}>revision {proposal.revision} of the entry</a>.
					</>
				)}
			</p>
			{proposal.reason !== null && <Markdown text={proposal.reason} />}
		</>
	);
}

/** A proposal a principal of this instance made on another one. */
function SentCard({ proposal }: { proposal: Proposal }) {
	const { put } = proposal;
	// An entry that was proposed exists there only once the proposal is accepted.
	const exists = proposal.base_revision !== null || proposal.status === "accepted";
	return (
		<article className="card">
			<div className="byline">
				<span className="who">{proposal.proposer.handle}</span>
				<span>
					{proposal.base_revision === null ? "proposed a new entry on" : "proposed a revision on"} {proposal.peer.name}
				</span>
				<Time at={proposal.created_at} />
				<StatusPill status={proposal.status} />
			</div>
			<div className="card-entry">
				{exists ? (
					<a href={entryHref(proposal.entry, null, proposal.peer.name)}>{put.title}</a>
				) : (
					<span>{put.title}</span>
				)}
				<span className="byline">
					<span className="topic">{put.topic}</span>
					<span>{put.type}</span>
				</span>
			</div>
			{put.change !== null && <Markdown text={put.change} />}
			{proposal.status !== "pending" && <Resolution proposal={proposal} at={proposal.peer.name} />}
			<details className="proposals-content">
				<summary>What it would record</summary>
				<FieldList fields={proposedFields(put)} />
			</details>
		</article>
	);
}

/** Strings as written; everything else as JSON. */
function Value({ value, side }: { value: unknown; side?: "old" | "new" }) {
	const tone = side === undefined ? "" : ` ${side}`;
	return typeof value === "string" ? (
		<div className={`proposals-value${tone}`}>{value}</div>
	) : (
		<pre className={`proposals-value mono${tone}`}>{JSON.stringify(value, null, 2)}</pre>
	);
}

function FieldName({ field, note }: { field: { label: string; data: boolean }; note?: string }) {
	return (
		<span className="proposals-field-name">
			<span className={field.data ? "mono" : undefined}>{field.label}</span>
			{note !== undefined && <span>{note}</span>}
		</span>
	);
}

/** What a proposal would record, with nothing to compare it with. */
function FieldList({ fields }: { fields: Field[] }) {
	return (
		<ul className="proposals-fields">
			{fields.map(field => (
				<li key={field.key} className="proposals-field">
					<FieldName field={field} />
					<Value value={field.value} />
				</li>
			))}
		</ul>
	);
}

function Differences({ comparison, against, old }: { comparison: Comparison; against: string; old: string }) {
	const { differences, unchanged } = comparison;
	return (
		<>
			<p className="hint">
				{differences.length === 0 ? "Nothing differs from" : "Compared with"} {against}.
				{unchanged > 0 && ` ${count(unchanged, "field")} unchanged.`}
			</p>
			<ul className="proposals-fields">
				{differences.map(difference => (
					<li key={difference.key} className={`proposals-field ${difference.kind}`}>
						<FieldName field={difference} note={difference.kind} />
						{difference.kind === "changed" ? (
							<div className="proposals-sides">
								<div className="proposals-side">
									{old}
									<Value value={difference.before} side="old" />
								</div>
								<div className="proposals-side">
									proposed
									<Value value={difference.after} side="new" />
								</div>
							</div>
						) : difference.kind === "added" ? (
							<Value value={difference.after} side="new" />
						) : (
							<Value value={difference.before} side="old" />
						)}
					</li>
				))}
			</ul>
		</>
	);
}
