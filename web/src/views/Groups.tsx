import type { Group } from "@know/protocol";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { useGroups, useGroupsChanged } from "../data.ts";
import { count } from "../format.ts";
import { nameProblem, SLUG_MAX } from "../identity.ts";
import { useKnowd } from "../knowd.tsx";
import { go, groupHref, placeHref, usePlace } from "../route.ts";
import { membersProblem, splitLines } from "../scope.tsx";
import { Problem, QueryNote, Time } from "../ui.tsx";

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
		<div className={group === null && !create ? "split" : "split selected"}>
			<section className="master">
				<div className="toolbar">
					<a href={placeHref("config", ["groups"], { new: true })}>New group</a>
				</div>
				<p className="hint">
					A group names a set of readers. A scope refers to it as <code>@name</code> and then admits its members. Only people
					can create and change groups.
				</p>
				<QueryNote query={groups} empty={list.length === 0 && "No groups yet."} />
				<ul className="rows">
					{list.map(known => (
						<li key={known.name}>
							<a
								className={known.name === group ? "row current" : "row"}
								href={groupHref(known.name)}
								aria-current={known.name === group || undefined}
							>
								<span className="row-head">
									<span className="row-title mono">@{known.name}</span>
									<Time at={known.updated_at} />
								</span>
								<span className="excerpt">{known.description}</span>
								<span className="row-meta">
									<span>{count(known.members.length, "member")}</span>
								</span>
							</a>
						</li>
					))}
				</ul>
			</section>
			<section className="detail">
				{group === null && !create ? (
					<p className="empty">Select a group to change it, or create one.</p>
				) : (
					<article className="entry">
						<a className="back" href={groupHref()}>
							All groups
						</a>
						{create ? (
							<GroupForm group={null} known={list} />
						) : selected ? (
							// Keyed by the stored group, so the form starts from it again once a change is saved.
							<GroupForm key={`${selected.name} ${selected.updated_at}`} group={selected} known={list} />
						) : (
							<QueryNote query={groups} empty={`There is no group @${group}.`} />
						)}
					</article>
				)}
			</section>
		</div>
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
			<h2 className="mono">{group ? `@${group.name}` : "New group"}</h2>
			<form
				className="group-form"
				onSubmit={event => {
					event.preventDefault();
					if (problem === null) put.mutate();
				}}
			>
				{!group && (
					<label>
						Name
						<input
							value={name}
							onChange={event => setName(event.target.value.toLowerCase())}
							maxLength={SLUG_MAX}
							placeholder="e.g. reviewers"
							spellCheck={false}
							autoCapitalize="off"
							autoComplete="off"
						/>
					</label>
				)}
				<label>
					Description
					<textarea
						rows={2}
						maxLength={DESCRIPTION_MAX}
						value={description}
						onChange={event => setDescription(event.target.value)}
						placeholder="Who is in the group and what it is for."
					/>
				</label>
				<label>
					Members, one per line
					<textarea
						rows={Math.min(Math.max(members.length + 1, 4), 16)}
						value={text}
						onChange={event => setText(event.target.value)}
						placeholder={"accounts/*\nknow\nknow/review"}
						spellCheck={false}
						autoCapitalize="off"
					/>
				</label>
				<p className="hint">
					<code>project/*</code> is every agent of a project, <code>project</code> its main agent, <code>project/name</code>{" "}
					another of its agents. Groups do not contain other groups.
				</p>
				<div className="actions">
					<button type="submit" disabled={problem !== null || unchanged || put.isPending}>
						{group ? "Save group" : "Create group"}
					</button>
					{problem !== null && (name !== "" || group !== null) && <span className="problem">{problem}</span>}
					{unchanged && <span className="hint">No unsaved changes.</span>}
				</div>
				<Problem error={put.error} />
			</form>
			{group && <DeleteGroup name={group.name} />}
		</>
	);
}

function DeleteGroup({ name }: { name: string }) {
	const { connection } = useKnowd();
	const changed = useGroupsChanged();
	const [confirming, setConfirming] = useState(false);
	const remove = useMutation({
		mutationFn: () => connection.request({ op: "group.delete", name }),
		onSuccess: () => {
			changed();
			go(groupHref());
		},
	});
	return (
		<section className="danger">
			<h3>Delete this group</h3>
			<p className="hint">
				Deleting does not rewrite scopes. Entries and channels whose scope names <code>@{name}</code> keep the selector, but it
				then admits nobody through it: the former members lose access unless another selector admits them.
			</p>
			<div className="actions">
				{confirming ? (
					<>
						<button type="button" className="destructive" disabled={remove.isPending} onClick={() => remove.mutate()}>
							Delete @{name}
						</button>
						<button type="button" className="quiet" disabled={remove.isPending} onClick={() => setConfirming(false)}>
							Keep it
						</button>
					</>
				) : (
					<button type="button" onClick={() => setConfirming(true)}>
						Delete group
					</button>
				)}
			</div>
			<Problem error={remove.error} />
		</section>
	);
}
