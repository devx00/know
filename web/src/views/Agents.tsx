import { MAIN_AGENT, type PrincipalInfo, readsMessages, sessionRoleText, type SessionInfo } from "@know/protocol";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { useChannelChanged, useHandles, usePrincipalChanged, usePrincipalRenamed, usePrincipals } from "../data.ts";
import { FilterBar, NO_WHO, readWho, type Who, whoParams } from "../filters.tsx";
import { count, elapsed, fullTime } from "../format.ts";
import { nameProblem, ownerIs } from "../identity.ts";
import { useConnectionState, useKnowd } from "../knowd.tsx";
import { channelHref, directHref, go, placeHref, taskHref, usePlace } from "../route.ts";
import { Avatar, homeName, Problem, principalRole, QueryNote, refersTo, Time, useNow, worksFor } from "../ui.tsx";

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
const FIELDS = ["q", "owner", "agent", "project"] as const;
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

type Handles = Readonly<Record<string, string>>;

/** Whether a principal passes the text, user, agent and project filters: each by any of its values. `handles`: the directory's, by id. */
function matches(principal: PrincipalInfo, who: Who, handles: Handles): boolean {
	const text = who.q.trim().toLowerCase();
	if (who.agent.length > 0 && !who.agent.some(ref => refersTo(ref, principal))) return false;
	if (who.owner.length > 0 && !who.owner.some(person => worksFor(principal, person, handles))) return false;
	if (who.project.length > 0 && (principal.project === null || !who.project.includes(principal.project))) return false;
	if (text === "") return true;
	const said = [
		principal.handle,
		// So that an id copied from a card, a log or a database finds its principal.
		principal.id,
		principal.owner === null ? null : handles[principal.owner],
		principal.last_title,
		...principal.sessions.flatMap(session => [session.title, session.cwd, session.workqueue, session.state.detail]),
	];
	return said.some(value => value?.toLowerCase().includes(text));
}

/** Why `handle` cannot be the new handle of `principal`, or null when knowd may take it. */
function handleProblem(handle: string, principal: PrincipalInfo): string | null {
	const parts = handle.split("/");
	const [first = "", name] = parts;
	if (principal.kind === "user") {
		if (parts.length !== 2 || first !== "user") return "A person's handle stays user/<name>.";
		return nameProblem(name ?? "");
	}
	if (parts.length > 2) return "An agent's handle is <project> for the project's main agent, <project>/<name> for any other.";
	if (first === "user") return "`user` is for people: name the project the agent works in.";
	return nameProblem(first) ?? (name === undefined ? null : nameProblem(name));
}

/** The directory: `#/agents?q=&owner=&project=&status=`. Everything is narrowed in the page, so it stays live under any filter. */
export function Agents() {
	const { params } = usePlace();
	const who = readWho(params);
	const status = STATUSES.find(known => known === params.get("status")) ?? "all";
	const principals = usePrincipals("");
	const me = useConnectionState().principal?.id;
	const handles = useHandles();
	const now = useNow(CLOCK_MS);
	const all = principals.data ?? [];
	const narrowed = all.filter(principal => matches(principal, who, handles));
	const list = narrowed
		.filter(principal => hasStatus(principal, status))
		// Connected principals first, then this instance's before those of linked ones; within each by
		// handle, so a change of state does not reshuffle the page.
		.sort(
			(a, b) =>
				Number(b.online) - Number(a.online) || Number(a.home !== null) - Number(b.home !== null) || a.handle.localeCompare(b.handle),
		);
	const sessions = all.flatMap(principal => principal.sessions);
	const href = (next: Who, shown: Status) =>
		placeHref("agents", [], {
			...whoParams({ ...NO_WHO, q: next.q, owner: next.owner, agent: next.agent, project: next.project }),
			status: shown === "all" ? null : shown,
		});
	return (
		<section className="stream agents">
			<div className="toolbar">
				<FilterBar value={who} onChange={next => go(href(next, status), { replace: true })} fields={FIELDS} searchLabel="Search handles, titles and states">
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
						<PrincipalCard principal={principal} own={principal.id === me} role={principalRole(principal, handles)} now={now} />
					</li>
				))}
			</ul>
		</section>
	);
}

/**
 * `own`: the card of the person using the page, who cannot message themselves. `role`: what the
 * principal is and whom it works for. `now`: the clock the durations are told by.
 */
function PrincipalCard({ principal, own, role, now }: { principal: PrincipalInfo; own: boolean; role: string; now: number }) {
	const [renaming, setRenaming] = useState(false);
	const { connection } = useKnowd();
	const changed = useChannelChanged();
	const updated = usePrincipalChanged();
	const open = useMutation({
		mutationFn: () => connection.request({ op: "channel.direct", with: [principal.id] }),
		onSuccess: channel => {
			changed(channel);
			go(channelHref(channel.name));
		},
	});
	const curate = useMutation({
		mutationFn: () => connection.request({ op: "note.curator", principal: principal.id, curator: !principal.curator }),
		onSuccess: updated,
	});
	// A principal of a linked instance: this instance does not see its sessions, and only its home changes it.
	const home = homeName(principal);
	return (
		<article className="card agents-card">
			<header className="agents-head">
				<Avatar principal={principal} />
				<span className="agents-name">
					<span className="who mono">{principal.handle}</span>
					<span className="agents-role">
						{role}
						{own && " (you)"}
					</span>
				</span>
				{principal.curator && (
					<span className="pill working" title="A curator: it may read and resolve every note, whatever its scope, to turn notes into entries">
						curator
					</span>
				)}
				{home === null ? (
					<span
						className={principal.online ? "pill online" : "pill offline"}
						// Writing here reaches nobody: say so where the reader decides whether to message.
						title={principal.online && !readsMessages(principal) ? "A service: nothing connected here reads messages" : undefined}
					>
						{principal.online ? (readsMessages(principal) ? "online" : "online · reads no messages") : "offline"}
					</span>
				) : (
					<a
						className="pill remote"
						href={placeHref("config", ["instances"])}
						title={`A principal of the linked instance ${home}. What it may do here is what that instance was granted`}
					>
						on {home}
					</a>
				)}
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
					{home === null ? "Last seen" : "Last heard of here"} <Time at={principal.last_seen} />
					{principal.last_title !== null && <>, working on: {principal.last_title}</>}
				</p>
			)}
			<div className="actions">
				{!own && (
					<button type="button" disabled={open.isPending} onClick={() => open.mutate()} title={`Open the direct channel between you and ${principal.handle}, creating it if there is none`}>
						Message
					</button>
				)}
				<a href={directHref(principal.id)}>Direct channels</a>
				{principal.kind === "agent" && home === null && <a href={placeHref("tasks", [], { agent: principal.id })}>Tasks</a>}
				<a href={placeHref("activity", [], { agent: principal.id })}>Activity</a>
				{home === null && (
					<button type="button" className="quiet" aria-expanded={renaming} onClick={() => setRenaming(shown => !shown)}>
						Rename
					</button>
				)}
				{home === null && principal.kind === "agent" && (
					<button
						type="button"
						className="quiet"
						disabled={curate.isPending}
						onClick={() => curate.mutate()}
						title={
							principal.curator
								? "It goes back to reading only the notes its scopes admit it to"
								: "A curator may read and resolve every note, whatever its scope, and read the entries a waiting note is about. For the agent that turns notes into entries"
						}
					>
						{principal.curator ? "End curating" : "Make curator"}
					</button>
				)}
			</div>
			<Problem error={open.error} />
			<Problem error={curate.error} />
			{/* Keyed by the handle, so the form starts from the new one after a rename by anyone. */}
			{renaming && <RenameForm key={principal.handle} principal={principal} own={own} onDone={() => setRenaming(false)} />}
			<PrincipalId id={principal.id} home={principal.home} />
		</article>
	);
}

/**
 * The id everything stored refers to: not what anyone calls the principal, but what stays when the
 * handle changes. `home`: the id of the instance that issued it, for a principal of a linked one.
 */
function PrincipalId({ id, home }: { id: string; home: string | null }) {
	const [copied, setCopied] = useState(false);
	return (
		<p className="agents-id" title="This principal's id. It never changes; the handle above can be renamed.">
			<span>id</span>
			<code className="mono">{id}</code>
			{/* Absent outside a secure context (plain http on a LAN address); the id can still be selected. */}
			{navigator.clipboard !== undefined && (
				<button
					type="button"
					className="quiet"
					onClick={() => {
						void navigator.clipboard.writeText(id).then(() => setCopied(true));
					}}
				>
					{copied ? "Copied" : "Copy"}
				</button>
			)}
			{home !== null && (
				<>
					<span title="The instance this principal belongs to, by its id. Only that instance vouches for it">instance</span>
					<code className="mono" title={home}>
						{home.slice(0, 12)}…
					</code>
				</>
			)}
		</p>
	);
}

/** Gives a principal another handle. `own`: it is the person using the page, the owner, whose new name the page follows. */
function RenameForm({ principal, own, onDone }: { principal: PrincipalInfo; own: boolean; onDone(): void }) {
	const { connection } = useKnowd();
	const renamed = usePrincipalRenamed();
	const [handle, setHandle] = useState(principal.handle);
	const typed = handle.trim();
	// `<project>/main` is the project's main agent, whose handle is `<project>`: knowd reads it so, and so does the form.
	const next = principal.kind === "agent" && typed.endsWith(`/${MAIN_AGENT}`) ? typed.slice(0, -MAIN_AGENT.length - 1) : typed;
	const problem = handleProblem(next, principal);
	const rename = useMutation({
		mutationFn: () => connection.request({ op: "principal.rename", principal: principal.id, handle: next }),
		onSuccess: answer => {
			renamed();
			// The page declares who it is by name on every reconnect: left at the old one, knowd would
			// refuse it as somebody other than the owner.
			if (own) ownerIs(answer.name);
			onDone();
		},
	});
	return (
		<form
			className="agents-rename"
			onSubmit={event => {
				event.preventDefault();
				if (problem === null && next !== principal.handle) rename.mutate();
			}}
		>
			<label>
				{principal.kind === "user" ? "New handle: user/<name>" : "New handle: <project> for the project's main agent, <project>/<name> for any other"}
				<input
					className="mono"
					value={handle}
					onChange={event => setHandle(event.target.value.toLowerCase())}
					spellCheck={false}
					autoCapitalize="off"
					autoComplete="off"
					autoFocus
				/>
			</label>
			<p className="hint">
				{principal.kind === "user"
					? "Everything they wrote and take part in stays theirs. Their other clients say who they are by name, so `user.name` in their configuration has to follow, or they connect as a new person."
					: "Everything it wrote, takes part in and was granted stays its own; in another project, that project's scopes admit it. Its sessions say who they are by project and name, so its configuration has to follow, or it connects as a new agent."}
			</p>
			<div className="actions">
				<button type="submit" disabled={problem !== null || next === principal.handle || rename.isPending}>
					Rename
				</button>
				<button type="button" className="quiet" onClick={onDone}>
					Cancel
				</button>
				{problem !== null && next !== "" && <span className="problem">{problem}</span>}
			</div>
			<Problem error={rename.error} />
		</form>
	);
}

function Session({ session, now }: { session: SessionInfo; now: number }) {
	const { state } = session;
	return (
		<>
			{sessionRoleText(session) === null ? (
				<span className="agents-state">
					<span className={`pill ${state.status}`}>{state.status}</span>
					{state.detail !== null && <span className="agents-detail">{state.detail}</span>}
					<span className="time" title={`Since ${fullTime(state.since)}`}>
						for {elapsed(state.since, now)}
					</span>
					{state.task !== null && <a href={taskHref(state.task)}>Task</a>}
				</span>
			) : (
				// A service says what it does: its status says less about it than the work it runs on its own.
				<span className="agents-state">{sessionRoleText(session)}</span>
			)}
			<span className="agents-facts">
				<span className={session.title === null ? "agents-untitled" : undefined}>{session.title ?? "untitled session"}</span>
				{session.cwd !== null && <span className="mono">{session.cwd}</span>}
				<span title={`Connected ${fullTime(session.connected_at)}`}>connected for {elapsed(session.connected_at, now)}</span>
				{/* What client a session runs, and whether it is behind this knowd: an old client may show stale things. */}
				{session.client !== null && (
					<span className={session.stale ? "status denied" : undefined} title={session.stale ? "Its client protocol is behind this daemon's" : undefined}>
						{session.client.kind}
						{session.client.version !== null && ` ${session.client.version}`}
						{session.stale && " · out of date"}
					</span>
				)}
				{session.client === null && session.stale && <span className="status denied">a client from before clients said what they are · out of date</span>}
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
