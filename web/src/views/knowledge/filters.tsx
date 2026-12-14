/**
 * Everything that narrows the knowledge base, as a rail of ticked lists and small controls: the
 * choices are in front of the reader and ticking applies at once. The values and the requests they
 * stand for are the shared ones (web/src/filters.tsx); only the controls are this view's.
 */
import { Anchor, Badge, Button, Checkbox, Group, NumberInput, SegmentedControl, Select, Stack, Text, TextInput } from "@mantine/core";
import { type InputHTMLAttributes, useEffect, useRef, useState } from "react";
import { usePrincipals, useTypes } from "../../data.ts";
import { type Choice, idOf, useChoices, type Who } from "../../filters.tsx";
import { count } from "../../format.ts";
import { go } from "../../route.ts";
import { selectorsProblem } from "../../scope.tsx";
import { isNote } from "../../ui.tsx";
import { FilterGroup } from "../tasks/Filters.tsx";
import { Fault } from "../tasks/parts.tsx";
import { usePeers } from "../instances/queries.ts";
import {
	CLOSENESS,
	CLOSENESS_LABELS,
	CLOSENESS_LEVELS,
	DEFAULT_INSTANCES,
	type Find,
	GRAPH_LIMITS,
	LIMITS,
	type Nav,
	ORDERS,
	useNav,
} from "./place.ts";
import { meaningText, useNoteStatus, useTags } from "./queries.ts";

/** How long after the last keystroke what is typed in a filter is applied. */
export const COMMIT_AFTER_MS = 350;
// `Topic` and `Tag` from @know/protocol, with the limits the fields are cut to.
const TOPIC = /^[a-z][a-z0-9_-]*(\.[a-z0-9][a-z0-9_-]*)*$/;
const TOPIC_MAX = 120;
const TAG = /^[a-z0-9][a-z0-9_-]*$/;
const TAG_MAX = 60;

const WHO_FIELDS = [
	{ field: "scope", label: "Scope", title: "Where it belongs: what carries any of the scopes ticked" },
	{ field: "owner", label: "User", title: "A person: them and the agents that work for them" },
	{ field: "agent", label: "Agent", title: "The principal that recorded it" },
	{ field: "project", label: "Project", title: "The agents of a project" },
] as const satisfies readonly { field: Exclude<keyof Who, "q">; label: string; title: string }[];

function tagProblem(tag: string): string | null {
	return tag.length <= TAG_MAX && TAG.test(tag) ? null : `\`${tag}\` is not a tag. Tags are lowercase, e.g. perf or api-v2.`;
}

function topicProblem(topic: string): string | null {
	return topic.length <= TOPIC_MAX && TOPIC.test(topic) ? null : "A topic is dot-separated lowercase segments, e.g. project.area.";
}

/** Whether the filters look anywhere but at this instance and the person's own. */
export function elsewhere(find: Find): boolean {
	return find.instances.length !== DEFAULT_INSTANCES.length || !DEFAULT_INSTANCES.every(where => find.instances.includes(where));
}

/** How many filters narrow the view, for the button that opens the rail on a narrow window and for "Clear". */
export function appliedCount(find: Find): number {
	const { who } = find;
	return (
		who.scope.length +
		who.owner.length +
		who.agent.length +
		who.project.length +
		(who.q.trim() === "" ? 0 : 1) +
		(find.topic.trim() === "" ? 0 : 1) +
		find.type.length +
		find.tags.length +
		(find.min.trim() === "" ? 0 : 1) +
		(find.retired ? 1 : 0) +
		(find.notes === "exclude" ? 0 : 1) +
		(elsewhere(find) ? 1 : 0)
	);
}

/** The filters with nothing of the view's own set: what "Clear" goes to, the shared ones included. */
export function cleared(find: Find): Partial<Find> {
	return {
		who: { ...find.who, scope: [], owner: [], agent: [], project: [] },
		topic: "",
		type: [],
		tags: [],
		min: "",
		retired: false,
		meaning: false,
		closeness: "normal",
		notes: "exclude",
		instances: [...DEFAULT_INSTANCES],
	};
}

export function KnowledgeFilters() {
	const nav = useNav();
	const { spot, narrowed, to } = nav;
	const { find, mode } = spot;
	const types = useTypes();
	const tags = useTags(find.retired);
	const waiting = useNoteStatus().data?.pending ?? 0;
	const choices = useChoices();
	const listed = usePrincipals("").data ?? [];
	const linked = (usePeers().data ?? []).filter(peer => peer.status === "accepted");
	const mine = linked.filter(peer => peer.tier === "mine");
	// Applying a filter replaces the address instead of adding to the history: back leaves the page, not one keystroke.
	const narrow = (change: Partial<Find>) => go(narrowed(change), { replace: true });
	// A link written before ids names principals by handle and people by name, which knowd still
	// resolves. The controls show who that is, and the next change writes the ids.
	const who: Who = {
		...find.who,
		agent: find.who.agent.map(ref => idOf(ref, listed, false) ?? ref),
		owner: find.who.owner.map(ref => idOf(ref, listed, true) ?? ref),
	};
	const applied = appliedCount(find);
	const instances: Choice[] = [
		{ value: "here", label: "This instance" },
		{ value: "mine", label: "My other instances", hint: mine.length === 0 ? "none is linked" : mine.map(peer => peer.name).join(", ") },
		{ value: "all", label: "Every linked instance", hint: "each answers as far as it lets you read" },
		...linked.map((peer): Choice => ({ value: peer.name, group: "One instance", hint: peer.tier === "mine" ? "my own" : undefined })),
	];
	return (
		<Stack gap="lg">
			<Group justify="space-between" align="center">
				<Text size="sm" fw={600}>
					Filters
				</Text>
				{applied > 0 && (
					<Button size="compact-xs" variant="subtle" component="a" href={narrowed(cleared(find))}>
						Clear {applied}
					</Button>
				)}
			</Group>

			{find.meaning && (
				<Select
					size="xs"
					label="Closeness"
					description="How close in meaning an entry must be to the search text. Unrelated text still scores about 0.45."
					data={CLOSENESS_LEVELS.map(level => ({ value: level, label: `${CLOSENESS_LABELS[level]} (at least ${CLOSENESS[level].toFixed(2)})` }))}
					value={find.closeness}
					allowDeselect={false}
					onChange={value => narrow({ closeness: CLOSENESS_LEVELS.find(level => level === value) ?? "normal" })}
				/>
			)}

			{linked.length > 0 &&
				(mode === "list" ? (
					<Stack gap={6}>
						<FilterGroup
							label="Instances"
							title="Where the list searches: this instance, and the linked instances ticked"
							choices={instances}
							value={find.instances}
							// Nothing ticked would search nowhere.
							onChange={next => narrow({ instances: next.length === 0 ? ["here"] : next })}
							// The rail and the drawer scroll already: a list of its own inside one is a scroller in a scroller.
							scroll={false}
						/>
						<Text size="xs" c="dimmed">
							Each instance answers from what it holds, as far as it lets you read.
						</Text>
					</Stack>
				) : (
					<Text size="xs" c="dimmed">
						This instance only. <Anchor href={to({ mode: "list" })} inherit>
							The list
						</Anchor>{" "}
						also searches linked instances, since topic counts and the graph are worked out by one instance.
					</Text>
				))}

			{WHO_FIELDS.map(({ field, label, title }) => (
				<FilterGroup
					key={field}
					label={label}
					title={title}
					choices={choices[field]}
					value={who[field]}
					onChange={next => narrow({ who: { ...who, [field]: next } })}
					// A scope can also be typed: no list holds every selector that may exist.
					free={field === "scope" ? selector => selectorsProblem([selector], undefined) : undefined}
					scroll={false}
				/>
			))}

			<TextFilter
				label="Topic"
				value={find.topic}
				problem={topicProblem}
				onCommit={topic => narrow({ topic })}
				placeholder="project.area and below"
				title="A topic, with everything below it"
			/>

			<FilterGroup
				label="Type"
				title="Entries of any of the types ticked"
				// Notes are asked for with the switch below, not as a type: without it the daemon refuses the type.
				choices={types.data?.filter(type => !isNote({ type: type.name })).map(type => ({ value: type.name })) ?? []}
				value={find.type}
				onChange={type => narrow({ type })}
				scroll={false}
			/>

			<FilterGroup
				label="Tags, all of"
				title="Entries that carry all of the tags ticked"
				choices={tags.data?.map(used => ({ value: used.tag, hint: count(used.entries, "entry", "entries") })) ?? []}
				value={find.tags}
				onChange={chosen => narrow({ tags: chosen })}
				free={tagProblem}
				scroll={false}
			/>
			<Text size="xs" c="dimmed" mt={-12}>
				An entry must carry every tag ticked.
			</Text>

			<NumberFilter
				label="Minimum confidence"
				description="An unchecked entry counts by what its writer stated."
				value={find.min}
				onCommit={min => narrow({ min })}
			/>

			{/* A search by meaning lists the closest first, whatever order was picked before. */}
			{mode !== "graph" && meaningText(find) === null && (
				<Select
					size="xs"
					label="Order"
					data={Object.entries(ORDERS).map(([order, label]) => ({ value: order, label }))}
					value={find.order}
					allowDeselect={false}
					onChange={value => narrow({ order: value === "newest" || value === "top" ? value : "default" })}
				/>
			)}

			{(mode === "list" || mode === "tree") && (
				<Select
					size="xs"
					label="Limit"
					data={LIMITS.map(limit => String(limit))}
					value={String(find.limit)}
					allowDeselect={false}
					onChange={value => narrow({ limit: Number(value) })}
				/>
			)}

			{mode === "graph" && <GraphControls nav={nav} />}

			<Checkbox
				size="sm"
				checked={find.retired}
				onChange={event => narrow({ retired: event.currentTarget.checked })}
				label="Retired too"
				description="Entries whose subject no longer exists or holds, and resolved notes"
			/>

			<Stack gap={6}>
				<Group gap={6} align="baseline">
					<Text size="sm" fw={500}>
						Notes
					</Text>
					{waiting > 0 && (
						<Badge size="xs" variant="light" title={`${count(waiting, "note waits", "notes wait")} for review`}>
							{waiting}
						</Badge>
					)}
				</Group>
				<SegmentedControl
					size="xs"
					fullWidth
					value={find.notes}
					onChange={value => narrow({ notes: value === "include" || value === "only" ? value : "exclude" })}
					data={[
						{ value: "exclude", label: "Hidden" },
						{ value: "include", label: "With notes" },
						{ value: "only", label: "Only notes" },
					]}
					aria-label="What is done with notes"
				/>
				<Text size="xs" c="dimmed">
					A note is what someone thought worth knowing, in their own words, before anyone reviewed it. Notes are left out unless
					asked for.
				</Text>
			</Stack>

			<Fault error={types.error} />
			<Fault error={tags.error} />
		</Stack>
	);
}

/** The graph's own two controls: what the nodes are gathered by, and how many of them there are. */
function GraphControls({ nav }: { nav: Nav }) {
	const { spot, to } = nav;
	return (
		<>
			<Select
				size="xs"
				label="Group by"
				data={[
					{ value: "type", label: "Type" },
					{ value: "topic", label: "Topic" },
				]}
				value={spot.group}
				allowDeselect={false}
				onChange={value => go(to({ group: value === "topic" ? "topic" : "type" }), { replace: true })}
			/>
			<Select
				size="xs"
				label="Nodes"
				description="The graph shows the newest matching entries, up to this many"
				data={GRAPH_LIMITS.map(limit => String(limit))}
				value={String(spot.nodes)}
				allowDeselect={false}
				onChange={value => go(to({ nodes: Number(value) }), { replace: true })}
			/>
		</>
	);
}

/** The minimum confidence, applied after a short pause like the typed filters beside it. */
function NumberFilter({
	label,
	description,
	value,
	onCommit,
}: {
	label: string;
	description: string;
	value: string;
	onCommit(value: string): void;
}) {
	const [draft, setDraft] = useState(value);
	const [seen, setSeen] = useState(value);
	if (seen !== value) {
		setSeen(value);
		setDraft(value);
	}
	const typed = draft.trim();
	const number = Number(typed);
	const wrong = typed === "" || (number >= 0 && number <= 1) ? null : "A confidence is between 0 and 1.";
	const latest = useRef({ value, onCommit });
	useEffect(() => {
		latest.current = { value, onCommit };
	});
	useEffect(() => {
		const timer = window.setTimeout(() => {
			if (wrong === null && typed !== latest.current.value.trim()) latest.current.onCommit(typed);
		}, COMMIT_AFTER_MS);
		return () => window.clearTimeout(timer);
		// Only typing restarts the pause: what runs then reads the rest as it is by then.
	}, [draft]);
	return (
		<NumberInput
			size="xs"
			label={label}
			description={description}
			placeholder="0 to 1"
			min={0}
			max={1}
			step={0.05}
			value={draft}
			onChange={next => setDraft(String(next))}
			error={wrong}
		/>
	);
}

/**
 * A filter that is typed: applied after a short pause and on Enter, like the search box above it.
 * `problem` says why what is typed cannot be sent yet, which holds it back.
 */
export function TextFilter({
	label,
	value,
	problem,
	onCommit,
	title,
	...input
}: {
	label: string;
	/** What is applied now. */
	value: string;
	problem(typed: string): string | null;
	onCommit(value: string): void;
	title: string;
} & Pick<InputHTMLAttributes<HTMLInputElement>, "placeholder">) {
	const [draft, setDraft] = useState(value);
	// The value the draft was last reconciled with, and the last one this field asked for.
	const [seen, setSeen] = useState(value);
	const [sent, setSent] = useState<string | null>(null);
	if (seen !== value) {
		setSeen(value);
		// A value this field did not ask for (back/forward, a link) replaces what is typed; its own
		// arriving late must not undo what was typed since.
		if (sent !== value) setDraft(value);
		setSent(null);
	}
	const typed = draft.trim();
	const wrong = typed === "" ? null : problem(typed);
	const latest = useRef({ value, onCommit });
	useEffect(() => {
		latest.current = { value, onCommit };
	});
	const commit = () => {
		if (wrong !== null || typed === latest.current.value.trim()) return;
		setSent(typed);
		latest.current.onCommit(typed);
	};
	const pending = useRef(commit);
	pending.current = commit;
	useEffect(() => {
		const timer = window.setTimeout(() => pending.current(), COMMIT_AFTER_MS);
		return () => window.clearTimeout(timer);
		// Only typing restarts the pause: `commit` reads the rest when it runs.
	}, [draft]);
	return (
		<TextInput
			size="xs"
			label={label}
			title={title}
			value={draft}
			onChange={event => setDraft(event.currentTarget.value)}
			onKeyDown={event => {
				if (event.key === "Enter" && !event.nativeEvent.isComposing) commit();
			}}
			error={wrong}
			spellCheck={false}
			autoCapitalize="off"
			autoComplete="off"
			{...input}
		/>
	);
}
