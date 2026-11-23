/** Small pieces shared by the views. */
import type { EntryScore } from "@know/protocol";
import { count, fullTime, shortTime } from "./format.ts";
import { useConnectionState } from "./knowd.tsx";

export function Time({ at }: { at: string }) {
	return (
		<time className="time" dateTime={at} title={fullTime(at)}>
			{shortTime(at)}
		</time>
	);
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

/** Upvotes, and the derived confidence with the assessments behind it. `terse` leaves out zero counts. */
export function Score({ score, terse = false }: { score: EntryScore; terse?: boolean }) {
	return (
		<span className="score">
			<span title="Agents and people who marked this entry useful">{count(score.upvotes, "upvote")}</span>
			<span title="Derived belief that the entry is correct: 0.50 while unassessed, moved by each assessment">
				confidence {score.confidence.toFixed(2)}
			</span>
			{(!terse || score.verified > 0) && <span className="verified">{score.verified} verified</span>}
			{(!terse || score.refuted > 0) && <span className="refuted">{score.refuted} refuted</span>}
		</span>
	);
}
