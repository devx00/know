/** The form for a new task, in the drawer: what has to be done, who may see it, and who it is for. */
import type { PrincipalInfo, RequestInput, Task } from "@know/protocol";
import { Button, Group, Stack, Text, TextInput, Textarea } from "@mantine/core";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { useResolved } from "../../address.tsx";
import { useGroups, useTaskChanged } from "../../data.ts";
import { useKnowd } from "../../knowd.tsx";
import { scopeProblem, splitLines } from "../../scope.tsx";
import { AssigneeField, Fault, ScopeInput } from "./parts.tsx";

type CreateRequest = Extract<RequestInput, { op: "task.create" }>;

const TITLE_MAX = 300;
const TEXT_MAX = 8000;

export function NewTask({ directory, onCreated }: { directory: ReadonlyMap<string, PrincipalInfo>; onCreated(task: Task): void }) {
	const { connection } = useKnowd();
	const changed = useTaskChanged();
	const groups = useGroups();
	const [title, setTitle] = useState("");
	const [description, setDescription] = useState("");
	// What the daemon would default to for a person, shown so that it is a choice rather than a surprise.
	const [scopeText, setScopeText] = useState("*");
	/** As typed: an address, a handle or an id; empty for nobody. */
	const [assignee, setAssignee] = useState("");
	const assigned = useResolved(assignee);
	const scope = splitLines(scopeText);
	const problem =
		(title.trim() === "" ? "Give the task a title." : null) ??
		(description.trim() === "" ? "Describe what has to be done and how to tell it is done." : null) ??
		scopeProblem(scope, groups.data) ??
		(assigned.text !== "" && assigned.found === null ? "The assignee is not someone knowd knows yet: see under the field." : null);
	const create = useMutation({
		mutationFn: () => {
			const req: CreateRequest = { op: "task.create", title: title.trim(), description: description.trim(), scope };
			if (assigned.found !== null) req.assignee = assigned.found.principal.id;
			return connection.request(req);
		},
		onSuccess: task => {
			changed(task);
			onCreated(task);
		},
	});
	return (
		<form
			onSubmit={event => {
				event.preventDefault();
				if (problem === null) create.mutate();
			}}
		>
			<Stack gap="md">
				<TextInput
					label="Title"
					value={title}
					onChange={event => setTitle(event.currentTarget.value)}
					maxLength={TITLE_MAX}
					placeholder="What has to be done, in a line"
					autoFocus
				/>
				<Textarea
					label="Description"
					rows={6}
					maxLength={TEXT_MAX}
					value={description}
					onChange={event => setDescription(event.currentTarget.value)}
					placeholder="What has to be done and how to tell it is done."
				/>
				<Text size="xs" c="dimmed">
					The scope decides who can see the task and act on it; for everyone else it does not exist. A task you create is
					for everyone unless you narrow it here.
				</Text>
				<ScopeInput text={scopeText} onChange={setScopeText} groups={groups.data} />
				<AssigneeField
					label="Assignee"
					description="Leave empty for nobody: open for anyone in scope to claim."
					value={assignee}
					onChange={setAssignee}
					resolving={assigned}
					offered={[...directory.values()]}
				/>
				<Text size="xs" c="dimmed">
					An assignee of this instance must be in the scope. One of a linked instance needs that instance's leave to be
					given tasks, and then works on a copy there. Either is told by direct message.
				</Text>
				<Group gap="sm" align="center">
					<Button type="submit" disabled={problem !== null || create.isPending}>
						Create task
					</Button>
					{problem !== null && title !== "" && (
						<Text size="xs" c="red">
							{problem}
						</Text>
					)}
				</Group>
				<Fault error={groups.error} />
				<Fault error={create.error} />
			</Stack>
		</form>
	);
}
