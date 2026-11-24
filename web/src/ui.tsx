/** Small pieces shared by the views. */
import type { EntryScore, Origin, Principal } from "@know/protocol";
import { useEffect, useState } from "react";
import { count, fullTime, shortCommit, shortTime } from "./format.ts";
import { useConnectionState } from "./knowd.tsx";

export function Time({ at }: { at: string }) {
	return (
		<time className="time" dateTime={at} title={fullTime(at)}>
			{shortTime(at)}
		</time>
	);
}

/** Marks content written on a branch that has not been merged: the main line may not have what it describes. */
export function BranchMark({ branch }: { branch: Origin }) {
	return (
		<span className="branch" title={`Written on branch ${branch.branch} of ${branch.project}, which has not been merged`}>
			<span className="mono">{branch.branch}</span>
			<span>{branch.project}</span>
			{/* Absent when no commit was recorded; a daemon may also send it as null. */}
			{branch.commit && (
				<span className="mono" title={branch.commit}>
					{shortCommit(branch.commit)}
				</span>
			)}
		</span>
	);
}

/** What a principal is: a person, or an agent and the person it works for. */
export function principalRole(principal: Principal): string {
	if (principal.kind === "user") return "person";
	return principal.owner === null ? "agent" : `agent of ${principal.owner}`;
}

/**
 * The letters of a principal's badge. An agent's come from its project: most agents are called
 * `main`, so their names would all read the same.
 */
export function principalInitials(principal: Principal, letters: 1 | 2 = 1): string {
	const source = principal.kind === "user" ? principal.name : (principal.id.split("/")[0] ?? principal.name);
	const [first = "?", second] = source.split(/[._-]+/).filter(part => part !== "");
	if (letters === 1) return first.slice(0, 1).toUpperCase();
	return (second === undefined ? first.slice(0, 2) : first.slice(0, 1) + second.slice(0, 1)).toUpperCase();
}

/** A principal's round initial badge; people and agents differ in colour. */
export function Avatar({ principal }: { principal: Principal }) {
	return (
		<span className={principal.kind === "user" ? "avatar user" : "avatar agent"} title={`${principal.id}, ${principalRole(principal)}`} aria-hidden="true">
			{principalInitials(principal)}
		</span>
	);
}

/** The current time, renewed every `everyMs`: for text that says how long something has lasted. */
export function useNow(everyMs: number): number {
	const [now, setNow] = useState(Date.now);
	useEffect(() => {
		const timer = window.setInterval(() => setNow(Date.now()), everyMs);
		return () => window.clearInterval(timer);
	}, [everyMs]);
	return now;
}

/** A daemon or connection error, next to whatever caused it. */
export function Problem({ error }: { error: Error | null }) {
	if (!error) return null;
	return (
		<p className="problem" role="alert">
			{error.message}
		</p>
	);
}

/** What a list or pane says while its query has nothing to show, and the query's error once it has one. */
export function QueryNote({ query, empty }: { query: { isPending: boolean; error: Error | null }; empty?: string | false }) {
	const { status } = useConnectionState();
	if (query.error) return <Problem error={query.error} />;
	if (query.isPending) return <p className="note">{status === "online" ? "Loading." : "Not connected to knowd."}</p>;
	return empty ? <p className="note">{empty}</p> : null;
}

/**
 * The derived confidence and what stands behind it. While nobody but the writer has checked the entry the
 * number is only their word, so it is shown as such and quieter. `terse` leaves out zero counts.
 */
export function Confidence({ score, terse = false }: { score: EntryScore; terse?: boolean }) {
	if (score.verified + score.refuted === 0) {
		return (
			<span className="unchecked" title="How sure the writer said they were. Nobody else has verified or refuted it yet.">
				{score.confidence.toFixed(2)} stated, unchecked
			</span>
		);
	}
	return (
		<>
			<span
				title={`Derived belief that the entry is correct: the writer's stated ${score.stated.toFixed(2)}, moved by each independent assessment`}
			>
				confidence {score.confidence.toFixed(2)}
			</span>
			{(!terse || score.verified > 0) && <span className="verified">{score.verified} verified</span>}
			{(!terse || score.refuted > 0) && <span className="refuted">{score.refuted} refuted</span>}
		</>
	);
}

/** Upvotes, and the confidence with what stands behind it. `terse` leaves out zero counts. */
export function Score({ score, terse = false }: { score: EntryScore; terse?: boolean }) {
	return (
		<span className="score">
			<span title="Agents and people who marked this entry useful">{count(score.upvotes, "upvote")}</span>
			<Confidence score={score} terse={terse} />
		</span>
	);
}
