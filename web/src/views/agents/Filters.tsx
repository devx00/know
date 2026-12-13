/**
 * The directory's filters as ticked lists rather than dropdowns, behind the Filters button. The
 * values and the choices are the shared ones (web/src/filters.tsx); the control each field is
 * picked with is the one the board uses, so the two pages tick alike.
 */
import { Button, Group, Stack } from "@mantine/core";
import { type Who, useChoices } from "../../filters.tsx";
import { FilterGroup } from "../tasks/Filters.tsx";

const FIELDS = [
	{ field: "owner", label: "User", title: "A person: them and the agents that work for them" },
	{ field: "agent", label: "Agent", title: "One principal, whatever it is called now" },
	{ field: "project", label: "Project", title: "The agents of a project" },
] as const satisfies readonly { field: Exclude<keyof Who, "q" | "scope">; label: string; title: string }[];

/**
 * How many of the ticked filters narrow the list, for the button that opens the panel. The search
 * box and the status are controls of the page itself, in front of the reader already.
 */
export function appliedCount(who: Who): number {
	return who.owner.length + who.agent.length + who.project.length;
}

export function AgentFilters({
	who,
	onWho,
	onClear,
}: {
	who: Who;
	onWho(next: Who): void;
	/** Every list emptied at once: one change, since each of them is a page of its own in the history. */
	onClear(): void;
}) {
	const choices = useChoices();
	const applied = appliedCount(who);
	return (
		<Stack gap="lg">
			{/* No heading of its own: the drawer this sits in is titled Filters already. */}
			{applied > 0 && (
				<Group justify="flex-end">
					<Button size="compact-xs" variant="subtle" onClick={onClear}>
						Clear {applied}
					</Button>
				</Group>
			)}
			{FIELDS.map(({ field, label, title }) => (
				<FilterGroup
					key={field}
					label={label}
					title={title}
					choices={choices[field]}
					value={who[field]}
					onChange={next => onWho({ ...who, [field]: next })}
				/>
			))}
		</Stack>
	);
}
