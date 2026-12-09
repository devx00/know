import type { Group, Principal, PrincipalInfo, ScopeInfo } from "@know/protocol";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { useGroups, usePrincipals, useScopes, useScopesChanged } from "../data.ts";
import { useKnowd } from "../knowd.tsx";
import { placeHref } from "../route.ts";
import { restrictableProblem } from "../scope.tsx";
import { Problem, QueryNote } from "../ui.tsx";

const DESCRIPTION_MAX = 2000;
const SELECTOR_MAX = 170;

export function Scopes() {
	const scopes = useScopes();
	const principals = usePrincipals("");
	const groups = useGroups();
	const list = scopes.data ?? [];
	// People read everything already, so only agents can gain anything from a grant; and a scope
	// cannot be granted to a principal of a linked instance, whose access is that instance's grants.
	const agents = principals.data?.filter(principal => principal.kind !== "user" && principal.home === null) ?? [];
	return (
		<section className="stream">
			<p className="hint">
				A scope is a place knowledge is kept and a rule for who may read it: <code>project/*</code>, <code>project/name</code>{" "}
				or <code>@group</code>. By default a scope is restricted: only the readers it names can search it or read what is
				there. <strong>Opening</strong> a scope lets anyone who names it in a search read what is there; it is still not
				searched by default, so its content stays out of a session until that session goes looking. A{" "}
				<strong>grant</strong> admits one principal to a restricted scope it is not named by: the scope then counts as one
				of its own, searched by default and readable. Only people can open, restrict, grant and revoke. Listed here are the
				scopes that are open or have grants; every other scope is restricted.
			</p>
			<NewScope known={list} groups={groups.data} agents={agents} />
			<Problem error={principals.error} />
			<Problem error={groups.error} />
			<QueryNote query={scopes} empty={list.length === 0 && "No scope is open or has grants: every scope admits only the readers it names."} />
			<ul className="cards">
				{list.map(scope => (
					<li key={scope.selector}>
						{/* Keyed by what is stored, so the description starts from it again once a change is saved. */}
						<ScopeCard key={`${scope.open} ${scope.description ?? ""}`} scope={scope} agents={agents} />
					</li>
				))}
			</ul>
		</section>
	);
}

/** Opens or grants a selector that is not listed yet. `known`: the listed ones, which are changed on their own cards. */
function NewScope({ known, groups, agents }: { known: readonly ScopeInfo[]; groups: Group[] | undefined; agents: readonly PrincipalInfo[] }) {
	const { connection } = useKnowd();
	const changed = useScopesChanged();
	const [selector, setSelector] = useState("");
	const [description, setDescription] = useState("");
	const name = selector.trim();
	const listed = known.find(scope => scope.selector === name);
	const problem = restrictableProblem(name, groups) ?? (listed?.open ? `${name} is already open. Change it on its card below.` : null);
	const open = useMutation({
		mutationFn: () => {
			const text = description.trim();
			return connection.request(
				text === "" ? { op: "scope.set", selector: name, open: true } : { op: "scope.set", selector: name, open: true, description: text },
			);
		},
		onSuccess: () => {
			changed();
			setSelector("");
			setDescription("");
		},
	});
	return (
		<form
			className="scope-set"
			onSubmit={event => {
				event.preventDefault();
				if (problem === null) open.mutate();
			}}
		>
			<label>
				Selector
				<input
					value={selector}
					onChange={event => setSelector(event.target.value.toLowerCase())}
					maxLength={SELECTOR_MAX}
					placeholder="accounts/*, accounts, accounts/review or @reviewers"
					spellCheck={false}
					autoCapitalize="off"
					autoComplete="off"
				/>
			</label>
			<label>
				Description, when opening it
				<textarea
					className="plain"
					rows={2}
					maxLength={DESCRIPTION_MAX}
					value={description}
					onChange={event => setDescription(event.target.value)}
					placeholder="What belongs in this scope, so a reader knows whether to look there."
				/>
			</label>
			<div className="actions">
				<button type="submit" disabled={problem !== null || open.isPending}>
					Open this scope
				</button>
				{name !== "" && problem !== null && <span className="problem">{problem}</span>}
			</div>
			<Problem error={open.error} />
			<GrantControl selector={name} problem={restrictableProblem(name, groups)} granted={listed?.grants ?? []} agents={agents} />
		</form>
	);
}

function ScopeCard({ scope, agents }: { scope: ScopeInfo; agents: readonly PrincipalInfo[] }) {
	const { connection } = useKnowd();
	const changed = useScopesChanged();
	const [description, setDescription] = useState(scope.description ?? "");
	const { selector } = scope;
	const set = useMutation({
		mutationFn: (open: boolean) => connection.request({ op: "scope.set", selector, open, description: description.trim() }),
		onSuccess: changed,
	});
	const revoke = useMutation({
		mutationFn: (principal: string) => connection.request({ op: "scope.revoke", selector, principal }),
		onSuccess: changed,
	});
	const unchanged = description.trim() === (scope.description ?? "");
	return (
		<article className="card">
			<div className="byline">
				<span className="who mono">{selector}</span>
				<span className={scope.open ? "status open" : "status"}>{scope.open ? "open" : "restricted"}</span>
				<span>
					{scope.open ? "anyone who names it in a search may read what is there" : "only the readers it names, and those granted access"}
				</span>
				<a href={placeHref("knowledge", [], { scope: selector })}>
					Search this scope
				</a>
			</div>
			<label>
				Description
				<textarea
					rows={2}
					maxLength={DESCRIPTION_MAX}
					value={description}
					onChange={event => setDescription(event.target.value)}
					placeholder="What belongs in this scope."
				/>
			</label>
			<div className="actions">
				<button type="button" disabled={unchanged || set.isPending} onClick={() => set.mutate(scope.open)}>
					Save description
				</button>
				<button type="button" disabled={set.isPending} onClick={() => set.mutate(!scope.open)}>
					{scope.open ? "Restrict again" : "Open this scope"}
				</button>
				{scope.open && scope.grants.length === 0 && (
					<span className="hint">Restricted and without grants, it leaves this list.</span>
				)}
			</div>
			<Problem error={set.error} />
			<div className="byline">
				<span>Granted access:</span>
				{scope.grants.length === 0 && <span>nobody</span>}
			</div>
			{scope.grants.length > 0 && (
				<ul className="grants">
					{scope.grants.map(principal => (
						<li key={principal.id}>
							<span className="who mono">{principal.handle}</span>
							<button type="button" className="quiet" disabled={revoke.isPending} onClick={() => revoke.mutate(principal.id)}>
								Revoke
							</button>
						</li>
					))}
				</ul>
			)}
			<Problem error={revoke.error} />
			<GrantControl selector={selector} problem={null} granted={scope.grants} agents={agents} />
		</article>
	);
}

/**
 * Grants one of `agents` access to `selector`. `problem`: why the selector cannot be granted yet, or null.
 * `granted`: who already has a grant.
 */
function GrantControl({
	selector,
	problem,
	granted,
	agents,
}: {
	selector: string;
	problem: string | null;
	granted: readonly Principal[];
	agents: readonly PrincipalInfo[];
}) {
	const { connection } = useKnowd();
	const changed = useScopesChanged();
	/** The id of the agent chosen; empty for none. */
	const [principal, setPrincipal] = useState("");
	const grant = useMutation({
		mutationFn: () => connection.request({ op: "scope.grant", selector, principal }),
		onSuccess: () => {
			changed();
			setPrincipal("");
		},
	});
	const candidates = agents.filter(agent => !granted.some(holder => holder.id === agent.id));
	return (
		<>
			<div className="actions">
				<select value={principal} onChange={event => setPrincipal(event.target.value)} aria-label="Principal to grant access">
					<option value="">Choose an agent</option>
					{candidates.map(agent => (
						<option key={agent.id} value={agent.id}>
							{agent.handle}
						</option>
					))}
				</select>
				<button type="button" disabled={problem !== null || principal === "" || grant.isPending} onClick={() => grant.mutate()}>
					Grant access
				</button>
				<span className="hint">It will search this scope by default and read what is there. People read everything already.</span>
			</div>
			<Problem error={grant.error} />
		</>
	);
}
