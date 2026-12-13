/**
 * Replacing who may read an entry or a note. Its own module so that the entry pane and a note's
 * page can both use it without importing each other.
 */
import { Button, Group, Stack, Text } from "@mantine/core";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { useEntryRescoped, useGroups } from "../../data.ts";
import { useKnowd } from "../../knowd.tsx";
import { selectorsProblem, splitLines } from "../../scope.tsx";
import { Fault, ScopeInput } from "../tasks/parts.tsx";

export function ScopeChange({ id, scope }: { id: string; scope: readonly string[] }) {
	const { connection } = useKnowd();
	const rescoped = useEntryRescoped();
	const groups = useGroups();
	// Keyed by the stored scope, so the form starts from it again once a change is saved.
	const [text, setText] = useState(scope.join("\n"));
	const [seen, setSeen] = useState(scope.join("\n"));
	if (seen !== scope.join("\n")) {
		setSeen(scope.join("\n"));
		setText(scope.join("\n"));
	}
	const selectors = splitLines(text);
	const problem = selectors.length === 0 ? "Name at least one reader. `*` is everyone." : selectorsProblem(selectors, groups.data);
	const changed = selectors.join("\n") !== scope.join("\n");
	const change = useMutation({
		mutationFn: async () => rescoped(await connection.request({ op: "entry.scope", id, scope: selectors })),
	});
	return (
		<form
			noValidate
			onSubmit={event => {
				event.preventDefault();
				if (problem === null && changed) change.mutate();
			}}
		>
			<Stack gap={6}>
				<ScopeInput text={text} onChange={setText} groups={groups.data} />
				<Group gap="sm">
					<Button type="submit" size="xs" variant="default" disabled={problem !== null || !changed || change.isPending}>
						Save scope
					</Button>
					{problem !== null && (
						<Text size="xs" c="red">
							{problem}
						</Text>
					)}
				</Group>
				<Fault error={groups.error} />
				<Fault error={change.error} />
			</Stack>
		</form>
	);
}

