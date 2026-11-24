/** Who may read an entry or a channel, or see a task: how a scope is shown, checked and edited. */
import type { Group } from "@know/protocol";
import { useMutation } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { useGroups } from "./data.ts";
import { Problem } from "./ui.tsx";

// `ScopeSelector`, `GroupMember` and their limits from @know/protocol, restated: importing the
// schemas themselves would pull zod into the bundle.
const SELECTOR = /^(\*|@[a-z0-9][a-z0-9._-]*|[a-z0-9][a-z0-9._-]*\/(\*|[a-z0-9][a-z0-9._-]*))$/;
const MEMBER = /^[a-z0-9][a-z0-9._-]*\/(\*|[a-z0-9][a-z0-9._-]*)$/;
const SELECTOR_MAX = 170;
const SCOPE_MAX = 20;
const MEMBERS_MAX = 200;

export function isPublic(scope: readonly string[]): boolean {
	return scope.includes("*");
}

/** Selectors or members as typed, one per line: trimmed, without blanks or repeats. */
export function splitLines(text: string): string[] {
	return [...new Set(text.split("\n").map(line => line.trim()))].filter(line => line !== "");
}

/** Why `selectors` cannot be sent as a list of scopes, or null when they can. `groups`: the existing ones, once known. */
export function selectorsProblem(selectors: string[], groups: Group[] | undefined): string | null {
	if (selectors.length > SCOPE_MAX) return `At most ${SCOPE_MAX} selectors.`;
	for (const selector of selectors) {
		if (selector.length > SELECTOR_MAX || !SELECTOR.test(selector)) {
			return `\`${selector}\` is not a selector. Use \`*\`, \`<project>/*\`, \`<project>/<name>\` or \`@<group>\`, in lowercase.`;
		}
		if (selector.startsWith("@") && groups && !groups.some(group => `@${group.name}` === selector)) {
			return `There is no group ${selector}. Create it under Groups first.`;
		}
	}
	return null;
}

/** Why `selectors` cannot be sent as a scope, or null when it can. `groups`: the existing ones, once known. */
export function scopeProblem(selectors: string[], groups: Group[] | undefined): string | null {
	if (selectors.length === 0) return "Name at least one reader. `*` is everyone.";
	return selectorsProblem(selectors, groups);
}

/** Why `selector` cannot be opened, restricted or granted, or null when it can. */
export function restrictableProblem(selector: string, groups: Group[] | undefined): string | null {
	if (selector === "") return "Name a selector.";
	if (selector === "*") return "`*` is everyone and always open. Name a narrower scope.";
	return selectorsProblem([selector], groups);
}

/** Why `members` cannot be a group's members, or null when they can. */
export function membersProblem(members: string[]): string | null {
	if (members.length > MEMBERS_MAX) return `A group holds at most ${MEMBERS_MAX} members.`;
	for (const member of members) {
		if (member.length > SELECTOR_MAX || !MEMBER.test(member)) {
			return `\`${member}\` is not a member. Use \`<project>/*\` or \`<project>/<name>\`, in lowercase; groups do not nest.`;
		}
	}
	return null;
}

/** A scope's selectors. A public scope reads "everyone". */
export function ScopeChips({ scope }: { scope: readonly string[] }) {
	return (
		<span className="scope" title="Scope: who may read the content, besides its creator and people">
			{isPublic(scope) ? (
				<span>everyone</span>
			) : (
				scope.map(selector => (
					<span key={selector} className="tag mono">
						{selector}
					</span>
				))
			)}
		</span>
	);
}

/** Replaces a scope. `save` sends it and resolves once the daemon has accepted it. */
export function ScopeEditor({ scope, save }: { scope: readonly string[]; save(scope: string[]): Promise<unknown> }) {
	return (
		<details className="scope-edit">
			<summary>Change scope</summary>
			{/* Keyed by the stored scope, so the form starts from it again once a change is saved. */}
			<ScopeForm key={scope.join("\n")} scope={scope} save={save} />
		</details>
	);
}

/**
 * Selectors as typed, one per line, with the shortcuts for filling them in. Goes inside a form.
 * `label` and `hint` default to those of a scope (who may read an item); a list with a `hint` of
 * its own is not one, so it gets no shortcut to "everyone".
 */
export function ScopeField({
	text,
	onChange,
	groups,
	label = "Readers, one selector per line",
	hint,
}: {
	text: string;
	onChange(text: string): void;
	groups: Group[] | undefined;
	label?: string;
	hint?: ReactNode;
}) {
	const selectors = splitLines(text);
	const unused = groups?.filter(group => !selectors.includes(`@${group.name}`)) ?? [];
	return (
		<>
			<label>
				{label}
				<textarea
					rows={Math.min(Math.max(selectors.length + 1, 3), 8)}
					value={text}
					onChange={event => onChange(event.target.value)}
					spellCheck={false}
					autoCapitalize="off"
				/>
			</label>
			<p className="hint">
				{hint ?? (
					<>
						<code>*</code> everyone, <code>project/*</code> every agent of a project, <code>project/name</code> one principal,{" "}
						<code>@group</code> the members of a group. The creator and people can always read it. A scope that contains{" "}
						<code>*</code> is stored as just <code>*</code>.
					</>
				)}
			</p>
			<div className="actions">
				{hint === undefined && !selectors.includes("*") && (
					<button type="button" onClick={() => onChange("*")}>
						Everyone
					</button>
				)}
				{unused.map(group => (
					<button
						key={group.name}
						type="button"
						title={group.description}
						onClick={() => onChange([...selectors.filter(selector => selector !== "*"), `@${group.name}`].join("\n"))}
					>
						Add @{group.name}
					</button>
				))}
			</div>
		</>
	);
}

function ScopeForm({ scope, save }: { scope: readonly string[]; save(scope: string[]): Promise<unknown> }) {
	const groups = useGroups();
	const [text, setText] = useState(scope.join("\n"));
	const selectors = splitLines(text);
	const problem = scopeProblem(selectors, groups.data);
	const changed = selectors.join("\n") !== scope.join("\n");
	const change = useMutation({ mutationFn: () => save(selectors) });
	return (
		<form
			className="scope-form"
			onSubmit={event => {
				event.preventDefault();
				if (problem === null && changed) change.mutate();
			}}
		>
			<ScopeField text={text} onChange={setText} groups={groups.data} />
			<div className="actions">
				<button type="submit" disabled={problem !== null || !changed || change.isPending}>
					Save scope
				</button>
				{problem !== null && <span className="problem">{problem}</span>}
			</div>
			<Problem error={groups.error} />
			<Problem error={change.error} />
		</form>
	);
}
