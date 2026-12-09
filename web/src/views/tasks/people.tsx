/** How the Tasks view shows who a task is with: people and agents, and what an assignee's sessions say. */
import type { Principal, PrincipalInfo } from "@know/protocol";
import { useEffect, useState } from "react";
import { useHandles } from "../../data.ts";
import { fullTime, shortTime } from "../../format.ts";
import { principalInitials } from "../../ui.tsx";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const TICK_MS = 30_000;

/** The current time, renewed often enough for "5m ago" to stay true. */
export function useNow(): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), TICK_MS);
		return () => clearInterval(timer);
	}, []);
	return now;
}

function since(iso: string, now: number): string {
	const passed = Math.max(0, now - Date.parse(iso));
	if (passed < MINUTE) return "just now";
	if (passed < HOUR) return `${Math.floor(passed / MINUTE)}m ago`;
	if (passed < DAY) return `${Math.floor(passed / HOUR)}h ago`;
	if (passed < 30 * DAY) return `${Math.floor(passed / DAY)}d ago`;
	return shortTime(iso);
}

/** How long ago something happened. */
export function Ago({ at, now }: { at: string; now: number }) {
	return (
		<time className="time" dateTime={at} title={fullTime(at)}>
			{since(at, now)}
		</time>
	);
}

/** A principal, told apart as a person or as an agent with the person it works for. */
export function Person({ principal }: { principal: Principal }) {
	const handles = useHandles();
	// The owner is an id; the directory says who that is.
	const owner = principal.owner === null ? undefined : handles[principal.owner];
	const role = principal.kind === "user" ? "person" : owner === undefined ? "agent" : `agent of ${owner.replace(/^user\//, "")}`;
	return (
		<span className="tasks-person" title={`${principal.handle}: ${role}`}>
			<span className={`avatar ${principal.kind === "user" ? "user" : "agent"}`} aria-hidden="true">
				{principalInitials(principal)}
			</span>
			<span className="who">{principal.kind === "user" ? principal.name : principal.handle}</span>
			<span className="tasks-role">{role}</span>
		</span>
	);
}

/**
 * Whether a task's assignee is connected, and what its session says if that session is about this
 * task. Nothing while the directory is not known.
 */
export function Presence({ info, task, now }: { info: PrincipalInfo | undefined; task: string; now: number }) {
	if (!info) return null;
	if (!info.online) {
		return (
			<span className="tasks-presence">
				<span className="pill offline">offline</span>
				<span>
					last seen <Ago at={info.last_seen} now={now} />
				</span>
			</span>
		);
	}
	const session = info.sessions.find(candidate => candidate.state.task === task);
	if (!session) {
		return (
			<span className="tasks-presence">
				<span className="pill online">online</span>
				<span>no session reports this task</span>
			</span>
		);
	}
	const { status, detail, since: entered } = session.state;
	return (
		<span className="tasks-presence">
			<span className={`pill ${status}`} title={`Since ${fullTime(entered)}`}>
				{status}
			</span>
			{detail !== null && detail !== "" && (
				<span className="tasks-presence-detail" title={detail}>
					{detail}
				</span>
			)}
		</span>
	);
}

/** The directory as choices, by handle. */
export function PrincipalSelect({
	value,
	onChange,
	known,
	none,
	label,
}: {
	/** Principal id; empty for none. */
	value: string;
	onChange(id: string): void;
	known: readonly PrincipalInfo[];
	/** What the empty choice says. */
	none: string;
	/** For a select without a visible label. */
	label?: string;
}) {
	const choices = [...known].sort((a, b) => a.handle.localeCompare(b.handle));
	return (
		<select value={value} onChange={event => onChange(event.target.value)} aria-label={label}>
			<option value="">{none}</option>
			{choices.map(principal => (
				<option key={principal.id} value={principal.id}>
					{principal.handle}
				</option>
			))}
		</select>
	);
}
