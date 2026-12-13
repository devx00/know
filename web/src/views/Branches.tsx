/** Unmerged branches with knowledge written on them: `#/config/branches[/<project>]`. */
import { Button, Card, Group, NativeSelect, Stack, Text } from "@mantine/core";
import type { BranchInfo } from "@know/protocol";
import { useMutation } from "@tanstack/react-query";
import { useBranches, useBranchesChanged, usePrincipals } from "../data.ts";
import { count, shortCommit } from "../format.ts";
import { useKnowd } from "../knowd.tsx";
import { branchesHref, go, usePlace } from "../route.ts";
import { Part } from "./config/parts.tsx";
import { ConfirmButton, Failure, When } from "./people/parts.tsx";
import { QueryState } from "./tasks/parts.tsx";

export function Branches() {
	/** The project whose branches are listed. */
	const project = usePlace().path[1] ?? null;
	const principals = usePrincipals("");
	const projects = [...new Set(principals.data?.flatMap(principal => (principal.project === null ? [] : [principal.project])))].sort();
	// A project named by the link stays selectable before the directory has loaded, or if no agent of it is known.
	if (project !== null && !projects.includes(project)) projects.unshift(project);
	return (
		<Part
			title="Branches"
			intro={
				<>
					Knowledge written on a feature branch is marked with it, because it may describe code the main line does not have
					yet. Listed are the project's branches that still have marked content. <strong>Merge</strong> when the branch has
					been merged: its content becomes main-line content and loses the mark. <strong>Abandon</strong> when the branch
					was dropped without merging: the entries whose current revision was written on it are retired, and their history
					stays.
				</>
			}
		>
			<NativeSelect
				label="Project"
				w={260}
				value={project ?? ""}
				data={[{ value: "", label: "Choose a project" }, ...projects.map(name => ({ value: name, label: name }))]}
				onChange={event => go(branchesHref(event.currentTarget.value || null))}
			/>
			<Failure error={principals.error} />
			{project === null ? (
				<Text size="sm" c="dimmed">
					{principals.data && projects.length === 0 ? "No agent of any project is known yet." : "Choose a project to see its branches."}
				</Text>
			) : (
				<BranchList key={project} project={project} />
			)}
		</Part>
	);
}

function BranchList({ project }: { project: string }) {
	const branches = useBranches(project);
	const list = branches.data ?? [];
	return (
		<Stack gap="sm">
			<QueryState query={branches} empty={list.length === 0 && `No branch of ${project} has marked content.`} />
			{list.map(branch => (
				<BranchCard key={branch.name} project={project} branch={branch} />
			))}
		</Stack>
	);
}

function BranchCard({ project, branch }: { project: string; branch: BranchInfo }) {
	const { connection } = useKnowd();
	const changed = useBranchesChanged();
	const { name } = branch;
	const merge = useMutation({
		mutationFn: () => connection.request({ op: "branch.merge", project, name }),
		onSuccess: changed,
	});
	const abandon = useMutation({
		mutationFn: () => connection.request({ op: "branch.abandon", project, name }),
		onSuccess: changed,
	});
	const busy = merge.isPending || abandon.isPending;
	return (
		<Card withBorder padding="sm">
			<Stack gap="xs">
				<Group gap="xs">
					<Text size="sm" fw={700} ff="monospace">
						{name}
					</Text>
					<Text size="sm" c="dimmed" title="Entries whose current revision was written on it">
						{count(branch.entries, "entry", "entries")}
					</Text>
					{branch.commit !== null && (
						<Text size="sm" ff="monospace" c="dimmed" title={`Newest commit recorded: ${branch.commit}`}>
							{shortCommit(branch.commit)}
						</Text>
					)}
					<Text size="sm" c="dimmed">
						last written
					</Text>
					<When at={branch.last_written} />
				</Group>
				<Group gap="xs">
					<Button size="xs" disabled={busy} onClick={() => merge.mutate()}>
						Merge
					</Button>
					<ConfirmButton
						label="Abandon"
						variant="default"
						consequence={`Abandoning retires the ${count(branch.entries, "entry", "entries")} whose current revision was written on ${name}. Their history stays, and an agent updating one brings it back.`}
						confirm={`Abandon ${name} and retire its entries`}
						destructive
						pending={busy}
						onConfirm={() => abandon.mutate()}
					/>
				</Group>
				<Failure error={merge.error} />
				<Failure error={abandon.error} />
			</Stack>
		</Card>
	);
}
