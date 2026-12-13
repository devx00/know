/** Named sets of readers that scopes refer to: `#/config/groups[/<name>][?new]`. */
import { Anchor, Button, Card, Code, Group as Row, NavLink, SimpleGrid, Stack, Text, Textarea, TextInput, Title } from "@mantine/core";
import type { Group } from "@know/protocol";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { useGroups, useGroupsChanged } from "../data.ts";
import { count } from "../format.ts";
import { nameProblem, SLUG_MAX } from "../identity.ts";
import { useKnowd } from "../knowd.tsx";
import { go, groupHref, placeHref, usePlace } from "../route.ts";
import { membersProblem, splitLines } from "../scope.tsx";
import { MONO, Part } from "./config/parts.tsx";
import { ConfirmButton, Failure, When } from "./people/parts.tsx";
import { QueryState } from "./tasks/parts.tsx";

const DESCRIPTION_MAX = 2000;

export function Groups() {
	const { path, params } = usePlace();
	const group = path[1] ?? null;
	/** The form for a new group is open. */
	const create = group === null && params.has("new");
	const groups = useGroups();
	const list = groups.data ?? [];
	const selected = list.find(known => known.name === group);
	return (
		<Part
			title="Groups"
			intro={
				<>
					A group names a set of readers. A scope refers to it as <Code>@name</Code> and then admits its members. Only people
					can create and change groups.
				</>
			}
		>
			<SimpleGrid cols={{ base: 1, sm: 2 }} spacing="md">
				<Stack gap={2}>
					<Stack gap={2}>
						<Button
							component="a"
							href={placeHref("config", ["groups"], { new: true })}
							size="xs"
							w="fit-content"
							mb="xs"
						>
							New group
						</Button>
						<QueryState query={groups} empty={list.length === 0 && "No groups yet."} />
						{list.map(known => (
							<NavLink
								key={known.name}
								component="a"
								href={groupHref(known.name)}
								active={known.name === group}
								aria-current={known.name === group || undefined}
								label={
									<Row gap="xs" justify="space-between" wrap="nowrap">
										<Text size="sm" fw={600} ff="monospace">
											@{known.name}
										</Text>
										<When at={known.updated_at} />
									</Row>
								}
								description={
									<>
										{known.description}
										{" · "}
										{count(known.members.length, "member")}
									</>
								}
							/>
						))}
					</Stack>
				</Stack>
				<Stack gap="sm">
					{group === null && !create ? (
						<Text size="sm" c="dimmed">
							Select a group to change it, or create one.
						</Text>
					) : (
						<Card withBorder padding="md">
							<Stack gap="sm">
								<Anchor href={groupHref()} size="sm">
									All groups
								</Anchor>
								{create ? (
									<GroupForm group={null} known={list} />
								) : selected ? (
									// Keyed by the stored group, so the form starts from it again once a change is saved.
									<GroupForm key={`${selected.name} ${selected.updated_at}`} group={selected} known={list} />
								) : (
									<QueryState query={groups} empty={`There is no group @${group}.`} />
								)}
							</Stack>
						</Card>
					)}
				</Stack>
			</SimpleGrid>
		</Part>
	);
}

/**
 * `group` null: a new group. An existing group keeps its name, which is what scopes refer to.
 * `known`: the existing groups, so that a new one does not silently replace one of them.
 */
function GroupForm({ group, known }: { group: Group | null; known: readonly Group[] }) {
	const { connection } = useKnowd();
	const changed = useGroupsChanged();
	const [name, setName] = useState(group?.name ?? "");
	const [description, setDescription] = useState(group?.description ?? "");
	const [text, setText] = useState(group?.members.join("\n") ?? "");
	const members = splitLines(text);
	const problem =
		nameProblem(name) ??
		(!group && known.some(other => other.name === name) ? `There already is a group @${name}. Select it to change it.` : null) ??
		(description.trim() === "" ? "Describe who the group is for." : null) ??
		membersProblem(members);
	const unchanged = group !== null && description.trim() === group.description && members.join("\n") === group.members.join("\n");
	const put = useMutation({
		mutationFn: () => connection.request({ op: "group.put", name, description: description.trim(), members }),
		onSuccess: saved => {
			changed(saved);
			if (!group) go(groupHref(saved.name));
		},
	});
	return (
		<>
			<Title order={3} size="h5" ff="monospace">
				{group ? `@${group.name}` : "New group"}
			</Title>
			<form
				onSubmit={event => {
					event.preventDefault();
					if (problem === null) put.mutate();
				}}
			>
				<Stack gap="sm">
					{!group && (
						<TextInput
							label="Name"
							value={name}
							maxLength={SLUG_MAX}
							placeholder="e.g. reviewers"
							spellCheck={false}
							autoCapitalize="off"
							autoComplete="off"
							onChange={event => setName(event.currentTarget.value.toLowerCase())}
						/>
					)}
					<Textarea
						label="Description"
						autosize
						minRows={2}
						maxLength={DESCRIPTION_MAX}
						value={description}
						placeholder="Who is in the group and what it is for."
						onChange={event => setDescription(event.currentTarget.value)}
					/>
					<Textarea
						label="Members, one per line"
						styles={{ input: { fontFamily: MONO } }}
						autosize
						minRows={4}
						maxRows={16}
						value={text}
						placeholder={"api/*\nknow\nknow/review"}
						spellCheck={false}
						autoCapitalize="off"
						onChange={event => setText(event.currentTarget.value)}
						description={
							<>
								<Code>project/*</Code> is every agent of a project, <Code>project</Code> its main agent,{" "}
								<Code>project/name</Code> another of its agents. Groups do not contain other groups.
							</>
						}
					/>
					<Row gap="xs">
						<Button type="submit" size="xs" disabled={problem !== null || unchanged} loading={put.isPending}>
							{group ? "Save group" : "Create group"}
						</Button>
						{problem !== null && (name !== "" || group !== null) && (
							<Text size="sm" c="red">
								{problem}
							</Text>
						)}
						{unchanged && (
							<Text size="sm" c="dimmed">
								No unsaved changes.
							</Text>
						)}
					</Row>
					<Failure error={put.error} />
				</Stack>
			</form>
			{group && <DeleteGroup name={group.name} />}
		</>
	);
}

function DeleteGroup({ name }: { name: string }) {
	const { connection } = useKnowd();
	const changed = useGroupsChanged();
	const remove = useMutation({
		mutationFn: () => connection.request({ op: "group.delete", name }),
		onSuccess: () => {
			changed();
			go(groupHref());
		},
	});
	return (
		<Stack gap="xs" mt="md">
			<Title order={4} size="h6">
				Delete this group
			</Title>
			<Text size="sm" c="dimmed">
				Deleting does not rewrite scopes. Entries and channels whose scope names <Code>@{name}</Code> keep the selector, but
				it then admits nobody through it: the former members lose access unless another selector admits them.
			</Text>
			<ConfirmButton
				label="Delete group"
				consequence={`Entries and channels whose scope names @${name} keep the selector, but it then admits nobody through it.`}
				confirm={`Delete @${name}`}
				destructive
				pending={remove.isPending}
				onConfirm={() => remove.mutate()}
			/>
			<Failure error={remove.error} />
		</Stack>
	);
}
