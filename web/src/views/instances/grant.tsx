/**
 * What a grant or an invite lets a linked instance do: how that policy is edited, sent and
 * summarised. Mantine throughout, so it carries no stylesheet of its own and needs no wrapper
 * from the pages that wear it (Settings: invites, pairing; People: grants, found).
 */
import type { Granted, Policy, Principal, RequestInput } from "@know/protocol";
import { Badge, Checkbox, Code, Fieldset, Group, MultiSelect, Radio, Select, Stack, TagsInput, Text, TextInput } from "@mantine/core";
import { type ReactNode, useState } from "react";
import { usePrincipals } from "../../data.ts";
import { type Choice, CHOICES_MAX } from "../../filters.tsx";
import { fullTime } from "../../format.ts";
import { selectorsProblem } from "../../scope.tsx";
import { durationWords } from "./parts.tsx";

/** The policy fields as a request takes them. */
export type PolicyInput = Pick<
	Extract<RequestInput, { op: "peer.grant" }>,
	"contact" | "agents" | "read" | "write" | "write_mode" | "tasks" | "claim" | "expires" | "expires_in"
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
	claim: Extent;
	claimScopes: string[];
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
	claim: "none",
	claimScopes: [],
	lasts: "",
	until: "",
};

const HOUR = 3600;
const DAY = 86400;
/** How long a grant can last, in seconds, besides "no expiry" and a date. */
const LASTS: readonly number[] = [HOUR, DAY, 7 * DAY, 30 * DAY];
/** What "no expiry" is worth on the duration select: Mantine's Select treats an empty value as nothing chosen. */
const NEVER = "never";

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
		claim: extentOf(policy.claim),
		claimScopes: policy.claim === "all" ? [] : policy.claim,
		lasts: policy.expires === null ? "" : "date",
		until: policy.expires === null ? "" : localInput(policy.expires),
	};
}

/** Why the form cannot be sent, or null when it can. */
export function policyProblem(draft: PolicyDraft): string | null {
	if (draft.read === "list" && draft.readScopes.length === 0) return "Choose at least one scope it may read, or let it read none.";
	if (draft.write === "list" && draft.writeScopes.length === 0) return "Choose at least one scope it may write to, or let it write to none.";
	if (draft.claim === "list" && draft.claimScopes.length === 0)
		return "Choose at least one scope its agents may take open tasks from, or let them take none.";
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
		claim: scopesOf(draft.claim, draft.claimScopes),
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
		<Stack gap="sm" maw={640}>
			<Checkbox
				label="May start conversations with the agents it can reach"
				description="Without this, its first message to an agent becomes a request that waits for your answer."
				checked={draft.contact}
				onChange={event => onChange({ ...draft, contact: event.currentTarget.checked })}
			/>
			<Fieldset legend="Agents of this instance it can reach" variant="filled">
				<Stack gap="xs">
					<Radio.Group
						value={draft.everyAgent ? "all" : "some"}
						onChange={value => onChange({ ...draft, everyAgent: value === "all" })}
					>
						<Stack gap={4}>
							<Radio value="all" label="Every agent, including ones that join later" />
							<Radio value="some" label="Only the ones ticked" />
						</Stack>
					</Radio.Group>
					{!draft.everyAgent && (
						<MultiSelect
							label="Agents"
							placeholder={draft.agents.length === 0 ? "No agent" : undefined}
							searchable
							maxValues={CHOICES_MAX}
							data={agentChoices.map(choice => ({ value: choice.value, label: choice.label ?? choice.value }))}
							value={draft.agents}
							onChange={next => onChange({ ...draft, agents: next })}
							description={
								draft.agents.length === 0 ? "Choose the agents it can reach." : `${draft.agents.length} chosen: it can reach each of them.`
							}
						/>
					)}
				</Stack>
			</Fieldset>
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
					<Select
						label="What it writes is"
						w={320}
						allowDeselect={false}
						value={draft.writeMode}
						data={[
							{ value: "proposed", label: "held for someone here to accept" },
							{ value: "direct", label: "applied at once" },
						]}
						onChange={value => onChange({ ...draft, writeMode: value === "direct" ? "direct" : "proposed" })}
					/>
				)}
			</ScopesField>
			<Checkbox
				label="May assign tasks to the agents it can reach"
				checked={draft.tasks}
				onChange={event => onChange({ ...draft, tasks: event.currentTarget.checked })}
			/>
			<ScopesField
				legend="Takes open tasks from"
				verb="take open tasks from"
				extent={draft.claim}
				scopes={draft.claimScopes}
				choices={scopeChoices}
				onChange={(claim, claimScopes) => onChange({ ...draft, claim, claimScopes })}
			>
				<Text size="xs" c="dimmed">
					The scopes whose open tasks its agents may list and claim. This is separate from letting it assign tasks here.
				</Text>
			</ScopesField>
			<Text size="sm" c="dimmed">
				One grant has to cover all of a request, so give together what belongs together. Reading lets it search and read
				the entries of those scopes, follow their links, and upvote and assess them; nothing else is readable to it, not
				even what is public here, unless <Code>*</Code> is among them. Writing lets it record and revise entries in those
				scopes and includes reading them. Tasks lets it assign tasks to the agents this same grant reaches. Taking open
				tasks lets its agents list the open tasks of those scopes and claim them to work on.
			</Text>
			<Fieldset legend={`How long it lasts, ${starts}`} variant="filled">
				<Group align="flex-end" gap="sm">
					<Select
						aria-label="How long it lasts"
						w={220}
						allowDeselect={false}
						value={draft.lasts === "" ? NEVER : draft.lasts}
						data={[
							{ value: NEVER, label: "No expiry" },
							...LASTS.map(seconds => ({ value: String(seconds), label: durationWords(seconds) })),
							{ value: "date", label: "Until a date" },
						]}
						onChange={value => onChange({ ...draft, lasts: value === null || value === NEVER ? "" : value })}
					/>
					{draft.lasts === "date" && (
						<TextInput
							type="datetime-local"
							aria-label="The date and time it ends"
							value={draft.until}
							onChange={event => onChange({ ...draft, until: event.currentTarget.value })}
						/>
					)}
				</Group>
			</Fieldset>
		</Stack>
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
		<Fieldset legend={legend} variant="filled">
			<Stack gap="xs">
				<Select
					aria-label={legend}
					w={320}
					allowDeselect={false}
					value={extent}
					data={[
						{ value: "none", label: "None" },
						{ value: "all", label: "Every scope" },
						{ value: "list", label: "Only the scopes listed" },
					]}
					onChange={value => onChange(value === "all" ? "all" : value === "list" ? "list" : "none", scopes)}
				/>
				{extent === "list" && (
					<ScopesInput choices={choices} verb={verb} scopes={scopes} onChange={next => onChange(extent, next)} />
				)}
				{children}
			</Stack>
		</Fieldset>
	);
}

/**
 * The scopes of a permission: the ones offered are suggested, and any other selector can be
 * typed. What is typed and is no selector is refused with the reason, and is not added.
 */
function ScopesInput({
	choices,
	verb,
	scopes,
	onChange,
}: {
	choices: readonly Choice[];
	verb: string;
	scopes: string[];
	onChange(next: string[]): void;
}) {
	const [problem, setProblem] = useState<string | null>(null);
	const offered = new Set(choices.map(choice => choice.value));
	return (
		<TagsInput
			label="Scopes"
			placeholder={scopes.length === 0 ? "No scope" : undefined}
			maxTags={CHOICES_MAX}
			data={choices.map(choice => {
				const label = choice.label ?? choice.value;
				return { value: choice.value, label: choice.hint === undefined ? label : `${label} — ${choice.hint}` };
			})}
			value={scopes}
			error={problem}
			description={scopes.length === 0 ? `Choose or type the scopes it may ${verb}.` : `${scopes.length} listed: it may ${verb} each of them.`}
			onChange={next => {
				const kept = next.filter(value => scopes.includes(value) || offered.has(value) || selectorsProblem([value], undefined) === null);
				const refused = next.find(value => !kept.includes(value));
				setProblem(refused === undefined ? null : selectorsProblem([refused], undefined));
				onChange(kept);
			}}
		/>
	);
}

/** Scopes or handles named in a line of prose: spaced from each other, not from the punctuation that follows the last. */
function Tags({ values }: { values: readonly string[] }) {
	return (
		<>
			{values.map((value, index) => (
				<Badge key={value} component="span" size="sm" variant="light" tt="none" ff="monospace" ml={index === 0 ? 0 : 6}>
					{value}
				</Badge>
			))}
		</>
	);
}

function Scopes({ scopes }: { scopes: string[] }) {
	return <Tags values={scopes} />;
}

/**
 * The lines a summary is made of: an unordered list, since its callers add further `<li>` of
 * their own.
 */
function Lines({ children }: { children: ReactNode }) {
	return (
		<Text component="ul" size="sm" m={0} pl="md" style={{ display: "grid", gap: 2 }}>
			{children}
		</Text>
	);
}

/**
 * A stored policy in words, one line per permission. `children`: further lines (`<li>`) of the
 * same list, e.g. for whom it is and when it ends.
 */
export function PolicySummary({ policy, children }: { policy: Policy; children?: ReactNode }) {
	const { agents, read, write, claim } = policy;
	return (
		<Lines>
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
						Can reach <Tags values={agents.map(agent => agent.handle)} />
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
			{claim === "all" ? (
				<li>Its agents take open tasks from every scope.</li>
			) : (
				claim.length > 0 && (
					<li>
						Its agents take open tasks from <Scopes scopes={claim} />
					</li>
				)
			)}
			{children}
		</Lines>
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
	return <Tags values={agents.map(agent => agent.handle)} />;
}

/**
 * What another instance lets the person using the page do there, in words; null: nothing. The
 * answer is for whoever asks: a grant may cover the whole instance or one principal of it. `now`:
 * the clock, in ms.
 */
export function GrantedSummary({ granted, now }: { granted: Granted | null; now: number }) {
	if (granted === null) {
		return (
			<Text size="sm" c="dimmed">
				Nothing: no grant there covers you, so every contact from you waits for its owner's answer.
			</Text>
		);
	}
	if (granted.tier === "mine") {
		return (
			<Text size="sm" c="dimmed">
				Everything: it treats this instance as one of its owner's own, so you and the agents here may reach every agent
				there, read and write every scope, assign tasks and take open tasks, with no expiry.
			</Text>
		);
	}
	const { read, write, claim, write_direct: direct, expires } = granted;
	return (
		<Lines>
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
			<li>
				{claim === "all" ? (
					"You may take open tasks from every scope there."
				) : claim.length === 0 ? (
					"You may take open tasks from no scope there."
				) : (
					<>
						You may take open tasks there from <Scopes scopes={claim} />
					</>
				)}
			</li>
			<li title="When several grants cover you, the earliest time at which one of them ends">
				{expires === null ? "No part of this expires." : <Expiry expires={expires} now={now} />}
			</li>
		</Lines>
	);
}
