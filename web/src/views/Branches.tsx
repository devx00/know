import type { BranchInfo } from "@know/protocol";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { useBranches, useBranchesChanged, usePrincipals } from "../data.ts";
import { count, shortCommit } from "../format.ts";
import { useKnowd } from "../knowd.tsx";
import { navigate, type Route } from "../route.ts";
import { Problem, QueryNote, Time } from "../ui.tsx";

export function Branches({ route }: { route: Extract<Route, { view: "branches" }> }) {
	const { project } = route;
	const principals = usePrincipals("");
	const projects = [...new Set(principals.data?.flatMap(principal => (principal.project === null ? [] : [principal.project])))].sort();
	// A project named by the link stays selectable before the directory has loaded, or if no agent of it is known.
	if (project !== null && !projects.includes(project)) projects.unshift(project);
	return (
		<section className="stream">
			<div className="toolbar">
				<label>
					Project
					<select value={project ?? ""} onChange={event => navigate({ view: "branches", project: event.target.value || null })}>
						<option value="">Choose a project</option>
						{projects.map(name => (
							<option key={name}>{name}</option>
						))}
					</select>
				</label>
			</div>
			<p className="hint">
				Knowledge written on a feature branch is marked with it, because it may describe code the main line does not have
				yet. Listed are the project's branches that still have marked content. <strong>Merge</strong> when the branch has
				been merged: its content becomes main-line content and loses the mark. <strong>Abandon</strong> when the branch was
				dropped without merging: the entries whose current revision was written on it are retired, and their history stays.
			</p>
			<Problem error={principals.error} />
			{project === null ? (
				<p className="note">
					{principals.data && projects.length === 0 ? "No agent of any project is known yet." : "Choose a project to see its branches."}
				</p>
			) : (
				<BranchList key={project} project={project} />
			)}
		</section>
	);
}

function BranchList({ project }: { project: string }) {
	const branches = useBranches(project);
	const list = branches.data ?? [];
	return (
		<>
			<QueryNote query={branches} empty={list.length === 0 && `No branch of ${project} has marked content.`} />
			<ul className="cards">
				{list.map(branch => (
					<li key={branch.name}>
						<BranchCard project={project} branch={branch} />
					</li>
				))}
			</ul>
		</>
	);
}

function BranchCard({ project, branch }: { project: string; branch: BranchInfo }) {
	const { connection } = useKnowd();
	const changed = useBranchesChanged();
	const [confirming, setConfirming] = useState(false);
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
		<article className="card">
			<div className="byline">
				<span className="who mono">{name}</span>
				<span title="Entries whose current revision was written on it">{count(branch.entries, "entry", "entries")}</span>
				{branch.commit !== null && (
					<span className="mono" title={`Newest commit recorded: ${branch.commit}`}>
						{shortCommit(branch.commit)}
					</span>
				)}
				<span>
					last written <Time at={branch.last_written} />
				</span>
			</div>
			<div className="actions">
				{confirming ? (
					<>
						<span className="problem">
							Abandoning retires the {count(branch.entries, "entry", "entries")} whose current revision was written on{" "}
							<span className="mono">{name}</span>. Their history stays, and an agent updating one brings it back.
						</span>
						<button type="button" className="destructive" disabled={busy} onClick={() => abandon.mutate()}>
							Abandon {name} and retire its entries
						</button>
						<button type="button" className="quiet" disabled={busy} onClick={() => setConfirming(false)}>
							Keep it
						</button>
					</>
				) : (
					<>
						<button type="button" className="primary" disabled={busy} onClick={() => merge.mutate()}>
							Merge
						</button>
						<button type="button" disabled={busy} onClick={() => setConfirming(true)}>
							Abandon
						</button>
					</>
				)}
			</div>
			<Problem error={merge.error} />
			<Problem error={abandon.error} />
		</article>
	);
}
