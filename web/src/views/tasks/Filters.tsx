/**
 * The filters as ticked lists rather than dropdowns: every choice is in front of the reader, and
 * ticking applies at once. The values and the requests they stand for are the shared ones
 * (web/src/filters.tsx); only the controls are these. Shared with Activity, which narrows by the
 * same five things.
 */
import { Button, Checkbox, Group, ScrollArea, SegmentedControl, Stack, Text, TextInput } from "@mantine/core";
import { IconSearch } from "@tabler/icons-react";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { CHOICES_MAX, type Choice, type Who, useChoices } from "../../filters.tsx";
import { selectorsProblem } from "../../scope.tsx";
import { type AgentRole, ROLES } from "./place.ts";

/** From how many choices on a list gets a box to narrow it by typing. */
const FIND_FROM = 8;
/** How tall a list of choices grows before it scrolls. */
const LIST_MAX = 190;
/** How long after the last keystroke what is typed in the search box is applied. */
const COMMIT_AFTER_MS = 350;
const SEARCH_MAX = 500;

const ROLE_LABELS: Record<AgentRole, string> = { any: "either", assignee: "assignee", creator: "creator" };

const FIELDS = [
	{ field: "scope", label: "Scope", title: "Where it belongs: what carries any of the scopes ticked" },
	{ field: "owner", label: "User", title: "A person: them and the agents that work for them" },
	{ field: "agent", label: "Agent", title: "The principal that did it" },
	{ field: "project", label: "Project", title: "The agents of a project" },
] as const satisfies readonly { field: Exclude<keyof Who, "q">; label: string; title: string }[];

/** How many filters narrow the board, for the button that opens this panel and for "Clear". */
export function appliedCount(who: Who, ready: boolean): number {
	return who.scope.length + who.owner.length + who.agent.length + who.project.length + (who.q.trim() === "" ? 0 : 1) + (ready ? 1 : 0);
}

export function TaskFilters({
	who,
	role,
	ready,
	onWho,
	onRole,
	onReady,
	onClear,
}: {
	who: Who;
	role: AgentRole;
	ready: boolean;
	onWho(next: Who): void;
	onRole(next: AgentRole): void;
	onReady(next: boolean): void;
	/** Everything off at once: one change, since each of the others is a page of its own in the history. */
	onClear(): void;
}) {
	const applied = appliedCount(who, ready);
	return (
		<Stack gap="lg">
			<Group justify="space-between" align="center">
				<Text size="sm" fw={600}>
					Filters
				</Text>
				{applied > 0 && (
					<Button size="compact-xs" variant="subtle" onClick={onClear}>
						Clear {applied}
					</Button>
				)}
			</Group>
			<Checkbox
				checked={ready}
				onChange={event => onReady(event.currentTarget.checked)}
				label="Ready work only"
				description="Open, every task it waits for done, no area held by a claimed task"
				size="sm"
			/>
			{who.agent.length > 0 && (
				<Stack gap={6}>
					<Text size="sm" fw={500}>
						Agent is the
					</Text>
					<SegmentedControl
						size="xs"
						fullWidth
						value={role}
						onChange={next => onRole(next as AgentRole)}
						data={ROLES.map(other => ({ value: other, label: ROLE_LABELS[other] }))}
						aria-label="How the agent is involved in the task"
					/>
					<Text size="xs" c="dimmed">
						{role === "any" ? "Tasks it created and tasks assigned to it." : `Tasks where it is the ${role}.`}
					</Text>
				</Stack>
			)}
			<WhoFilters who={who} onWho={onWho} />
		</Stack>
	);
}

/** The four shared filters (scope, user, agent, project) as ticked lists: every view that narrows by who shows the same ones. */
export function WhoFilters({ who, onWho }: { who: Who; onWho(next: Who): void }) {
	const choices = useChoices();
	return (
		<>
			{FIELDS.map(({ field, label, title }) => (
				<FilterGroup
					key={field}
					label={label}
					title={title}
					choices={choices[field]}
					value={who[field]}
					onChange={next => onWho({ ...who, [field]: next })}
					// A scope can also be typed: no list holds every selector that may exist.
					free={field === "scope" ? selector => selectorsProblem([selector], undefined) : undefined}
				/>
			))}
		</>
	);
}

/**
 * One filter: every choice as a checkbox, with a box to narrow a long list and, where it is
 * allowed, to add a value by hand. Knowledge files its own filters the same way, and the
 * directory's (views/agents/Filters.tsx) tick with this control too, so the pages behave alike.
 * `scroll`: false where the panel around it already scrolls, so a long list does not scroll
 * inside a scroller.
 */
export function FilterGroup({
	label,
	title,
	choices,
	value,
	onChange,
	free,
	scroll = true,
}: {
	label: string;
	title: string;
	choices: readonly Choice[];
	value: readonly string[];
	onChange(next: string[]): void;
	/** Given when a value outside the choices can be typed and added with Enter: why it cannot be one, or null. */
	free?(typed: string): string | null;
	/** Whether a long list scrolls in a box of its own. */
	scroll?: boolean;
}) {
	const [typed, setTyped] = useState("");
	const offered = new Set(choices.map(choice => choice.value));
	// A value from a link, or one typed in, is a choice like any other: it keeps its row so it can be unticked.
	const all: Choice[] = [...value.filter(chosen => !offered.has(chosen)).map(chosen => ({ value: chosen })), ...choices];
	const text = typed.trim();
	const needle = text.toLowerCase();
	const shown = all.filter(choice => [choice.value, choice.label, choice.hint, choice.group].some(part => part?.toLowerCase().includes(needle)));
	const exact = all.find(choice => choice.value === text);
	const full = value.length >= CHOICES_MAX;
	const problem = free && text !== "" && !exact ? free(text) : null;
	const addable = free !== undefined && text !== "" && !exact && problem === null && !full;

	const add = (chosen: string) => {
		if (value.includes(chosen) || full) return;
		onChange([...value, chosen]);
	};
	const onFindKey = (event: KeyboardEvent<HTMLInputElement>) => {
		if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
		event.preventDefault();
		// The value typed in full, else a new one where those are taken, else the one choice left on the list.
		const meant = exact?.value ?? (addable ? text : shown.length === 1 ? shown[0]?.value : undefined);
		if (meant === undefined) return;
		add(meant);
		setTyped("");
	};

	const list = (
		<Checkbox.Group value={[...value]} onChange={onChange}>
			<Stack gap={6} pr="xs">
				{shown.map((choice, index) => (
					<Stack key={choice.value} gap={6}>
						{choice.group !== undefined && choice.group !== shown[index - 1]?.group && (
							<Text size="xs" c="dimmed" tt="uppercase" fw={600} lts={0.4} mt={index === 0 ? 0 : 4}>
								{choice.group}
							</Text>
						)}
						<Checkbox
							value={choice.value}
							size="xs"
							disabled={!value.includes(choice.value) && full}
							label={
								<Group gap={6} wrap="wrap" align="baseline">
									<Text size="xs">{choice.label ?? choice.value}</Text>
									{choice.hint !== undefined && (
										<Text size="xs" c="dimmed">
											{choice.hint}
										</Text>
									)}
								</Group>
							}
						/>
					</Stack>
				))}
			</Stack>
		</Checkbox.Group>
	);

	return (
		<Stack gap={6}>
			<Group gap={6} justify="space-between" align="baseline">
				<Text size="sm" fw={500} title={title}>
					{label}
				</Text>
				{value.length > 0 && (
					<Button size="compact-xs" variant="subtle" onClick={() => onChange([])}>
						Clear
					</Button>
				)}
			</Group>
			{(free !== undefined || all.length >= FIND_FROM) && (
				<TextInput
					size="xs"
					type="search"
					value={typed}
					onChange={event => setTyped(event.currentTarget.value)}
					onKeyDown={onFindKey}
					placeholder={free ? "Find, or type one and press Enter" : "Find"}
					aria-label={free ? `Find or add: ${label}` : `Find: ${label}`}
					spellCheck={false}
					autoCapitalize="off"
					autoComplete="off"
					error={problem !== null && shown.length === 0 ? problem : undefined}
				/>
			)}
			{addable && (
				<Text size="xs" c="dimmed">
					Enter adds <Text span ff="monospace" inherit>{text}</Text>.
				</Text>
			)}
			{shown.length === 0 && problem === null && !addable && (
				<Text size="xs" c="dimmed">
					{all.length === 0 ? "Nothing to choose from yet." : "Nothing matches."}
				</Text>
			)}
			{shown.length > 0 && (scroll ? <ScrollArea.Autosize mah={LIST_MAX} type="auto">{list}</ScrollArea.Autosize> : list)}
			{full && (
				<Text size="xs" c="dimmed">
					At most {CHOICES_MAX} at once.
				</Text>
			)}
			{!full && value.length > 1 && (
				<Text size="xs" c="dimmed">
					{value.length} ticked: any of them matches.
				</Text>
			)}
		</Stack>
	);
}

/** The search box: what is typed is applied a moment after the typing stops, and at once on Enter. */
export function SearchBox({ who, onChange, label }: { who: Who; onChange(next: Who): void; label: string }) {
	const applied = who.q.trim();
	const [draft, setDraft] = useState(who.q);
	// The search text the draft was last reconciled with, and the last one this box asked for.
	const [seen, setSeen] = useState(applied);
	const [sent, setSent] = useState<string | null>(null);
	if (seen !== applied) {
		setSeen(applied);
		// A text this box did not ask for (back/forward, a link) replaces what is typed; its own
		// arriving late must not undo what was typed since.
		if (sent !== applied) setDraft(who.q);
		setSent(null);
	}
	const typed = draft.trim();
	const problem = typed.length > SEARCH_MAX ? `Search for at most ${SEARCH_MAX} characters.` : null;
	const latest = useRef({ who, onChange });
	useEffect(() => {
		latest.current = { who, onChange };
	});
	const apply = () => {
		if (problem !== null || typed === latest.current.who.q.trim()) return;
		setSent(typed);
		latest.current.onChange({ ...latest.current.who, q: typed });
	};
	const pending = useRef(apply);
	pending.current = apply;
	useEffect(() => {
		// Only typing restarts the pause; what runs then is the newest `apply`, which reads the rest as it is by then.
		const timer = window.setTimeout(() => pending.current(), COMMIT_AFTER_MS);
		return () => window.clearTimeout(timer);
	}, [draft]);
	return (
		<TextInput
			flex="1 1 240px"
			placeholder={label}
			aria-label={label}
			leftSection={<IconSearch size={16} />}
			value={draft}
			onChange={event => setDraft(event.currentTarget.value)}
			onKeyDown={event => {
				if (event.key === "Enter" && !event.nativeEvent.isComposing) apply();
			}}
			error={problem}
			spellCheck={false}
			autoCapitalize="off"
			autoComplete="off"
		/>
	);
}
