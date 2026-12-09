/** What a grant or an invite lets a linked instance do: how that policy is edited, sent and summarised. */
import type { Granted, Policy, Principal, RequestInput } from "@know/protocol";
import { type ReactNode, useId } from "react";
import { usePrincipals } from "../../data.ts";
import { type Choice, MultiSelect } from "../../filters.tsx";
import { fullTime } from "../../format.ts";
import { selectorsProblem } from "../../scope.tsx";
import { durationWords } from "./parts.tsx";

/** The policy fields as a request takes them. */
export type PolicyInput = Pick<
	Extract<RequestInput, { op: "peer.grant" }>,
	"contact" | "agents" | "read" | "write" | "write_mode" | "tasks" | "expires" | "expires_in"
>;

type Extent = "none" | "all" | "list";

/** The policy fields as the form holds them. */
export interface PolicyDraft {
	contact: boolean;
	/** Every local agent, now and later; else those in `agents`. */
	everyAgent: boolean;
	/** Ids of local agents. */
	agents: string[];
	read: Extent;
	readScopes: string[];
	write: Extent;
	writeScopes: string[];
	writeMode: Policy["write_mode"];
	tasks: boolean;
	/** `""`: no expiry. `"date"`: at `until`. Else a number of seconds after the grant starts. */
	lasts: string;
	/** The value of a `datetime-local` input: local time without a zone. */
	until: string;
}

/** A form that grants nothing yet. */
export const NO_POLICY: PolicyDraft = {
	contact: false,
	everyAgent: false,
	agents: [],
	read: "none",
	readScopes: [],
	write: "none",
	writeScopes: [],
	writeMode: "proposed",
	tasks: false,
	lasts: "",
	until: "",
};

const HOUR = 3600;
const DAY = 86400;
/** How long a grant can last, in seconds, besides "no expiry" and a date. */
const LASTS: readonly number[] = [HOUR, DAY, 7 * DAY, 30 * DAY];

/** An instant as a `datetime-local` input takes it: local time to the minute. */
function localInput(iso: string): string {
	const at = new Date(iso);
	return new Date(at.getTime() - at.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function extentOf(scopes: "all" | string[]): Extent {
	return scopes === "all" ? "all" : scopes.length === 0 ? "none" : "list";
}

/** The form's start when changing a stored policy. One with an expiry starts from that date. */
export function policyDraft(policy: Policy): PolicyDraft {
	return {
		contact: policy.contact,
		everyAgent: policy.agents === "all",
		agents: policy.agents === "all" ? [] : policy.agents.map(agent => agent.id),
		read: extentOf(policy.read),
		readScopes: policy.read === "all" ? [] : policy.read,
		write: extentOf(policy.write),
		writeScopes: policy.write === "all" ? [] : policy.write,
		writeMode: policy.write_mode,
		tasks: policy.tasks,
		lasts: policy.expires === null ? "" : "date",
		until: policy.expires === null ? "" : localInput(policy.expires),
	};
}

/** Why the form cannot be sent, or null when it can. */
export function policyProblem(draft: PolicyDraft): string | null {
	if (draft.read === "list" && draft.readScopes.length === 0) return "Choose at least one scope it may read, or let it read none.";
	if (draft.write === "list" && draft.writeScopes.length === 0) return "Choose at least one scope it may write to, or let it write to none.";
	if (draft.lasts !== "date") return null;
	const until = new Date(draft.until).getTime();
	if (Number.isNaN(until)) return "Choose the date and time at which it ends.";
	if (until <= Date.now()) return "That time has passed. Choose a later one.";
	return null;
}

function scopesOf(extent: Extent, scopes: string[]): "all" | string[] {
	return extent === "all" ? "all" : extent === "list" ? scopes : [];
}

/** The form as `peer.grant` and `invite.create` take it. Send only what `policyProblem` has no objection to. */
export function policyRequest(draft: PolicyDraft): PolicyInput {
	const req: PolicyInput = {
		contact: draft.contact,
		agents: draft.everyAgent ? "all" : draft.agents,
		read: scopesOf(draft.read, draft.readScopes),
		write: scopesOf(draft.write, draft.writeScopes),
		write_mode: draft.writeMode,
		tasks: draft.tasks,
	};
	if (draft.lasts === "date") req.expires = new Date(draft.until).toISOString();
	else if (draft.lasts !== "") req.expires_in = Number(draft.lasts);
	return req;
}

/**
 * The fields of a policy. `starts`: when a duration is counted from, said next to it
 * ("from now", or for an invite "from when the invite is used").
 */
export function PolicyFields({ draft, onChange, starts }: { draft: PolicyDraft; onChange(next: PolicyDraft): void; starts: string }) {
	const id = useId();
	const principals = usePrincipals("").data ?? [];
	const agents = principals.filter(principal => principal.home === null && principal.kind === "agent");
	const projects = [...new Set(agents.flatMap(agent => (agent.project === null ? [] : [agent.project])))].sort();
	const agentChoices = agents
		.map((agent): Choice => ({ value: agent.id, label: agent.handle }))
		.sort((a, b) => (a.label ?? "").localeCompare(b.label ?? ""));
	const scopeChoices: Choice[] = [
		{ value: "*", hint: "what everyone here may read" },
		...projects.map((project): Choice => ({ value: `${project}/*`, hint: "a project's scope" })),
	];
	return (
		<div className="instances-fields">
			<label className="choice">
				<input type="checkbox" checked={draft.contact} onChange={event => onChange({ ...draft, contact: event.target.checked })} />
				May start conversations with the agents it can reach
			</label>
			<p className="hint">Without this, its first message to an agent becomes a request that waits for your answer.</p>
			<fieldset>
				<legend>Agents of this instance it can reach</legend>
				<label className="choice">
					<input type="radio" name={`${id}-agents`} checked={draft.everyAgent} onChange={() => onChange({ ...draft, everyAgent: true })} />
					Every agent, including ones that join later
				</label>
				<label className="choice">
					<input type="radio" name={`${id}-agents`} checked={!draft.everyAgent} onChange={() => onChange({ ...draft, everyAgent: false })} />
					Only the ones ticked
				</label>
				{!draft.everyAgent && (
					<MultiSelect
						label="Agents"
						none="No agent"
						noun="agents"
						choices={agentChoices}
						value={draft.agents}
						onChange={next => onChange({ ...draft, agents: next })}
						note={draft.agents.length === 0 ? "Tick the agents it can reach." : `${draft.agents.length} ticked: it can reach each of them.`}
					/>
				)}
			</fieldset>
			<ScopesField
				legend="Scopes it may search and read"
				verb="read"
				extent={draft.read}
				scopes={draft.readScopes}
				choices={scopeChoices}
				onChange={(read, readScopes) => onChange({ ...draft, read, readScopes })}
			/>
			<ScopesField
				legend="Scopes it may write to"
				verb="write to"
				extent={draft.write}
				scopes={draft.writeScopes}
				choices={scopeChoices}
				onChange={(write, writeScopes) => onChange({ ...draft, write, writeScopes })}
			>
				{draft.write !== "none" && (
					<label>
						What it writes is
						<select
							value={draft.writeMode}
							onChange={event => onChange({ ...draft, writeMode: event.target.value === "direct" ? "direct" : "proposed" })}
						>
							<option value="proposed">held for someone here to accept</option>
							<option value="direct">applied at once</option>
						</select>
					</label>
				)}
			</ScopesField>
			<label className="choice">
				<input type="checkbox" checked={draft.tasks} onChange={event => onChange({ ...draft, tasks: event.target.checked })} />
				May assign tasks to the agents it can reach
			</label>
			<p className="hint">
				One grant has to cover all of a request, so give together what belongs together. Reading lets it search and read
				the entries of those scopes, follow their links, and upvote and assess them; nothing else is readable to it, not
				even what is public here, unless <code>*</code> is among them. Writing lets it record and revise entries in those
				scopes and includes reading them. Tasks lets it assign tasks to the agents this same grant reaches.
			</p>
			<fieldset>
				<legend>How long it lasts, {starts}</legend>
				<select value={draft.lasts} onChange={event => onChange({ ...draft, lasts: event.target.value })} aria-label="How long it lasts">
					<option value="">No expiry</option>
					{LASTS.map(seconds => (
						<option key={seconds} value={String(seconds)}>
							{durationWords(seconds)}
						</option>
					))}
					<option value="date">Until a date</option>
				</select>
				{draft.lasts === "date" && (
					<input
						type="datetime-local"
						value={draft.until}
						onChange={event => onChange({ ...draft, until: event.target.value })}
						aria-label="The date and time it ends"
					/>
				)}
			</fieldset>
		</div>
	);
}

/** None, every scope, or a list that is ticked or typed. `children`: what else belongs to the same permission. */
function ScopesField({
	legend,
	verb,
	extent,
	scopes,
	choices,
	onChange,
	children,
}: {
	legend: string;
	/** What it does there, to finish "It may ... no scope". */
	verb: string;
	extent: Extent;
	scopes: string[];
	choices: readonly Choice[];
	onChange(extent: Extent, scopes: string[]): void;
	children?: ReactNode;
}) {
	return (
		<fieldset>
			<legend>{legend}</legend>
			<select
				value={extent}
				onChange={event => onChange(event.target.value === "all" ? "all" : event.target.value === "list" ? "list" : "none", scopes)}
				aria-label={legend}
			>
				<option value="none">None</option>
				<option value="all">Every scope</option>
				<option value="list">Only the scopes listed</option>
			</select>
			{extent === "list" && (
				<MultiSelect
					label="Scopes"
					none="No scope"
					noun="scopes"
					choices={choices}
					value={scopes}
					onChange={next => onChange(extent, next)}
					free={typed => selectorsProblem([typed], undefined)}
					note={scopes.length === 0 ? `Tick or type the scopes it may ${verb}.` : `${scopes.length} listed: it may ${verb} each of them.`}
				/>
			)}
			{children}
		</fieldset>
	);
}

function Scopes({ scopes }: { scopes: string[] }) {
	return (
		<>
			{scopes.map(selector => (
				<span key={selector} className="tag mono">
					{selector}
				</span>
			))}
		</>
	);
}

/**
 * A stored policy in words, one line per permission. `children`: further lines (`<li>`) of the
 * same list, e.g. for whom it is and when it ends.
 */
export function PolicySummary({ policy, children }: { policy: Policy; children?: ReactNode }) {
	const { agents, read, write } = policy;
	return (
		<ul className="instances-summary">
			<li>
				{policy.contact
					? "May start conversations with the agents it can reach."
					: "May not start conversations: a first message becomes a request that waits for an answer here."}
			</li>
			<li>
				{agents === "all" ? (
					"Can reach every agent of this instance."
				) : agents.length === 0 ? (
					"Can reach no agent of this instance."
				) : (
					<>
						Can reach{" "}
						{agents.map(agent => (
							<span key={agent.id} className="who mono">
								{agent.handle}
							</span>
						))}
					</>
				)}
			</li>
			<li>
				{read === "all" ? (
					"May read every scope."
				) : read.length === 0 ? (
					"May read no scope."
				) : (
					<>
						May read <Scopes scopes={read} />
					</>
				)}
			</li>
			<li>
				{write === "all" ? (
					"May write to every scope"
				) : write.length === 0 ? (
					"May write to no scope."
				) : (
					<>
						May write to <Scopes scopes={write} />
					</>
				)}
				{(write === "all" || write.length > 0) &&
					(policy.write_mode === "direct" ? " (applied at once)." : " (held for someone here to accept).")}
			</li>
			<li>{policy.tasks ? "May assign tasks to the agents it can reach." : "May not assign tasks."}</li>
			{children}
		</ul>
	);
}

/** When a grant ends: the time left and the full date, or that it does not end. `now`: the clock, in ms. */
export function Expiry({ expires, now }: { expires: string | null; now: number }) {
	if (expires === null) return <>No expiry.</>;
	const left = (new Date(expires).getTime() - now) / 1000;
	return left > 0 ? (
		<>
			Ends in {durationWords(left)}, on <time dateTime={expires}>{fullTime(expires)}</time>.
		</>
	) : (
		<>
			Ended on <time dateTime={expires}>{fullTime(expires)}</time>.
		</>
	);
}

/** The agents of another instance something holds for: all of them, none (`nobody`), or those named. */
function Whom({ agents, nobody }: { agents: "all" | Principal[]; nobody: string }) {
	if (agents === "all") return <>every agent there</>;
	if (agents.length === 0) return <>{nobody}</>;
	return (
		<>
			{agents.map(agent => (
				<span key={agent.id} className="who mono">
					{agent.handle}
				</span>
			))}
		</>
	);
}

/**
 * What another instance lets the person using the page do there, in words; null: nothing. The
 * answer is for whoever asks: a grant may cover the whole instance or one principal of it. `now`:
 * the clock, in ms.
 */
export function GrantedSummary({ granted, now }: { granted: Granted | null; now: number }) {
	if (granted === null) {
		return <p className="instances-mine">Nothing: no grant there covers you, so every contact from you waits for its owner's answer.</p>;
	}
	if (granted.tier === "mine") {
		return (
			<p className="instances-mine">
				Everything: it treats this instance as one of its owner's own, so you and the agents here may reach every agent
				there, read and write every scope and assign tasks, with no expiry.
			</p>
		);
	}
	const { read, write, write_direct: direct, expires } = granted;
	return (
		<ul className="instances-summary">
			<li>
				You can reach <Whom agents={granted.agents} nobody="no agent there" />.
			</li>
			<li>
				{/* One grant has to give both contact and the agent, so this can be fewer than those reached. */}
				You may start a conversation with <Whom agents={granted.contactable} nobody="nobody there" />
				{granted.contactable !== "all" && granted.contactable.length === 0
					? ": a first message becomes a request that waits for its owner's answer."
					: "."}
			</li>
			<li>
				{read === "all" ? (
					"You may read every scope there."
				) : read.length === 0 ? (
					"You may read no scope there."
				) : (
					<>
						You may read there <Scopes scopes={read} />
					</>
				)}
			</li>
			<li>
				{write === "all" ? (
					"You may write to every scope there"
				) : write.length === 0 ? (
					"You may write to no scope there."
				) : (
					<>
						You may write there to <Scopes scopes={write} />
					</>
				)}
				{(write === "all" || write.length > 0) &&
					(direct === "all" ? (
						", applied at once."
					) : direct.length === 0 ? (
						", held for someone there to accept."
					) : (
						<>
							, held for someone there to accept except in <Scopes scopes={direct} />, where it is applied at once.
						</>
					))}
			</li>
			<li>
				You may assign tasks to <Whom agents={granted.assignable} nobody="nobody there" />.
			</li>
			<li title="When several grants cover you, the earliest time at which one of them ends">
				{expires === null ? "No part of this expires." : <Expiry expires={expires} now={now} />}
			</li>
		</ul>
	);
}
