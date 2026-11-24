import type { PrincipalInfo, SessionInfo } from "@know/protocol";
import { useMutation } from "@tanstack/react-query";
import { useChannelChanged, usePrincipals } from "../data.ts";
import { FilterBar, NO_WHO, readWho, type Who, whoParams } from "../filters.tsx";
import { count, elapsed, fullTime } from "../format.ts";
import { useConnectionState, useKnowd } from "../knowd.tsx";
import { channelHref, directHref, go, placeHref, taskHref, usePlace } from "../route.ts";
import { Avatar, Problem, principalRole, QueryNote, Time, useNow } from "../ui.tsx";

/** What a principal can be listed by: whether it is connected, or what one of its sessions is doing. */
const STATUSES = ["all", "online", "working", "waiting", "idle", "offline"] as const;
type Status = (typeof STATUSES)[number];
const STATUS_LABELS: Record<Status, string> = {
	all: "All",
	online: "Online",
	working: "Working",
	waiting: "Waiting",
	idle: "Idle",
	offline: "Offline",
};
const FIELDS = ["q", "owner", "project"] as const;
/** How often "for 12m" is brought up to date. */
const CLOCK_MS = 15_000;

function hasStatus(principal: PrincipalInfo, status: Status): boolean {
	switch (status) {
		case "all":
			return true;
		case "online":
			return principal.online;
		case "offline":
			return !principal.online;
		default:
			return principal.sessions.some(session => session.state.status === status);
	}
}

/** Whether a principal passes the text, user and project filters: each by any of its values. */
function matches(principal: PrincipalInfo, who: Who): boolean {
	const text = who.q.trim().toLowerCase();
	if (who.owner.length > 0 && !who.owner.some(owner => principal.id === `user/${owner}` || principal.owner === `user/${owner}`)) return false;
	if (who.project.length > 0 && (principal.project === null || !who.project.includes(principal.project))) return false;
	if (text === "") return true;
	const said = [
		principal.id,
		principal.owner,
		principal.last_title,
		...principal.sessions.flatMap(session => [session.title, session.cwd, session.workqueue, session.state.detail]),
	];
	return said.some(value => value?.toLowerCase().includes(text));
}

/** The directory: `#/agents?q=&owner=&project=&status=`. Everything is narrowed in the page, so it stays live under any filter. */
export function Agents() {
	const { params } = usePlace();
	const who = readWho(params);
	const status = STATUSES.find(known => known === params.get("status")) ?? "all";
	const principals = usePrincipals("");
	const me = useConnectionState().principal?.id;
	const now = useNow(CLOCK_MS);
	const all = principals.data ?? [];
	const narrowed = all.filter(principal => matches(principal, who));
	const list = narrowed
		.filter(principal => hasStatus(principal, status))
		// Connected principals first; within each half by id, so a change of state does not reshuffle the page.
		.sort((a, b) => Number(b.online) - Number(a.online) || a.id.localeCompare(b.id));
	const sessions = all.flatMap(principal => principal.sessions);
	const href = (next: Who, shown: Status) =>
		placeHref("agents", [], {
			...whoParams({ ...NO_WHO, q: next.q, owner: next.owner, project: next.project }),
			status: shown === "all" ? null : shown,
		});
	return (
		<section className="stream agents">
			<div className="toolbar">
				<FilterBar value={who} onChange={next => go(href(next, status), { replace: true })} fields={FIELDS} searchLabel="Search ids, titles and states">
					<nav className="segmented" aria-label="Status">
						{STATUSES.map(known => (
							<a key={known} href={href(who, known)} aria-current={known === status ? "true" : undefined}>
								{STATUS_LABELS[known]} {narrowed.filter(principal => hasStatus(principal, known)).length}
							</a>
						))}
					</nav>
				</FilterBar>
			</div>
			<p className="hint">
				Every agent and person knowd has seen, and what each connected session says it is doing: working on something,
				waiting for someone or something, or idle. An agent works for the person named beside it, who takes part in every
				direct channel the agent is in.
				{principals.data &&
					` ${count(all.length, "principal")}, ${all.filter(principal => principal.online).length} online; ${count(sessions.length, "session")}: ${sessions.filter(session => session.state.status === "working").length} working, ${sessions.filter(session => session.state.status === "waiting").length} waiting, ${sessions.filter(session => session.state.status === "idle").length} idle.`}
			</p>
			<QueryNote query={principals} empty={list.length === 0 && (all.length === 0 ? "Nobody has connected yet." : "No principal matches these filters.")} />
			<ul className="agents-grid">
				{list.map(principal => (
					<li key={principal.id}>
						<PrincipalCard principal={principal} own={principal.id === me} now={now} />
					</li>
				))}
			</ul>
		</section>
	);
}

/** `own`: the card of the person using the page, who cannot message themselves. `now`: the clock the durations are told by. */
function PrincipalCard({ principal, own, now }: { principal: PrincipalInfo; own: boolean; now: number }) {
	const { connection } = useKnowd();
	const changed = useChannelChanged();
	const open = useMutation({
		mutationFn: () => connection.request({ op: "channel.direct", with: [principal.id] }),
		onSuccess: channel => {
			changed(channel);
			go(channelHref(channel.name));
		},
	});
	return (
		<article className="card agents-card">
			<header className="agents-head">
				<Avatar principal={principal} />
				<span className="agents-name">
					<span className="who mono">{principal.id}</span>
					<span className="agents-role">
						{principalRole(principal)}
						{own && " (you)"}
					</span>
				</span>
				<span className={principal.online ? "pill online" : "pill offline"}>{principal.online ? "online" : "offline"}</span>
			</header>
			{principal.sessions.length > 0 ? (
				<ul className="agents-sessions">
					{principal.sessions.map((session, index) => (
						// Sessions carry no id, and two can connect in the same instant; their place in the list settles it.
						<li key={`${session.connected_at} ${index}`}>
							<Session session={session} now={now} />
						</li>
					))}
				</ul>
			) : (
				<p className="hint">
					Last seen <Time at={principal.last_seen} />
					{principal.last_title !== null && <>, working on: {principal.last_title}</>}
				</p>
			)}
			<div className="actions">
				{!own && (
					<button type="button" disabled={open.isPending} onClick={() => open.mutate()} title={`Open the direct channel between you and ${principal.id}, creating it if there is none`}>
						Message
					</button>
				)}
				<a href={directHref(principal.id)}>Direct channels</a>
				{principal.kind === "agent" && <a href={placeHref("tasks", [], { agent: principal.id })}>Tasks</a>}
				<a href={placeHref("activity", [], { agent: principal.id })}>Activity</a>
			</div>
			<Problem error={open.error} />
		</article>
	);
}

function Session({ session, now }: { session: SessionInfo; now: number }) {
	const { state } = session;
	return (
		<>
			<span className="agents-state">
				<span className={`pill ${state.status}`}>{state.status}</span>
				{state.detail !== null && <span className="agents-detail">{state.detail}</span>}
				<span className="time" title={`Since ${fullTime(state.since)}`}>
					for {elapsed(state.since, now)}
				</span>
				{state.task !== null && <a href={taskHref(state.task)}>Task</a>}
			</span>
			<span className="agents-facts">
				<span className={session.title === null ? "agents-untitled" : undefined}>{session.title ?? "untitled session"}</span>
				{session.cwd !== null && <span className="mono">{session.cwd}</span>}
				<span title={`Connected ${fullTime(session.connected_at)}`}>connected for {elapsed(session.connected_at, now)}</span>
			</span>
			{session.workqueue !== null && (
				<span className="agents-facts">
					<span className="kind" title="It works on the tasks assigned to its principal as they arrive, under these instructions">
						work queue
					</span>
					<span>{session.workqueue}</span>
				</span>
			)}
		</>
	);
}
