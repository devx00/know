/** Which scopes are open, and who was granted access: `#/config/scopes[/<selector>][?new]`. */
import { Anchor, Badge, Button, Card, Code, Group as Row, NativeSelect, NavLink, SimpleGrid, Stack, Text, Textarea, TextInput } from "@mantine/core";
import type { Group, Principal, PrincipalInfo, ScopeInfo } from "@know/protocol";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { useGroups, usePrincipals, useScopes, useScopesChanged } from "../data.ts";
import { useKnowd } from "../knowd.tsx";
import { go, placeHref, usePlace } from "../route.ts";
import { restrictableProblem } from "../scope.tsx";
import { MONO, Part } from "./config/parts.tsx";
import { Failure, MONO_INPUT } from "./people/parts.tsx";
import { QueryState } from "./tasks/parts.tsx";

const DESCRIPTION_MAX = 2000;
const SELECTOR_MAX = 170;

export function Scopes() {
	const { path, params } = usePlace();
	const selector = path[1] ?? null;
	const create = selector === null && params.has("new");
	const search = params.get("q") ?? "";
	const needle = search.trim().toLowerCase();
	const scopes = useScopes();
	const principals = usePrincipals("");
	const groups = useGroups();
	const list = scopes.data ?? [];
	const selected = list.find(scope => scope.selector === selector);
	const filtered = needle === "" ? list : list.filter(scope =>
		scope.selector.toLowerCase().includes(needle) || (scope.description ?? "").toLowerCase().includes(needle),
	);
	const allHref = placeHref("config", ["scopes"], { q: search });
	// People read everything already, so only agents can gain anything from a grant; and a scope
	// cannot be granted to a principal of a linked instance, whose access is that instance's grants.
	const agents = principals.data?.filter(principal => principal.kind !== "user" && principal.home === null) ?? [];
	return (
		<Part
			title="Scopes"
			intro={
				<>
					A scope is a place knowledge is kept and a rule for who may read it: <Code>project/*</Code>,{" "}
					<Code>project/name</Code> or <Code>@group</Code>. By default a scope is restricted: only the readers it names can
					search it or read what is there. <strong>Opening</strong> a scope lets anyone who names it in a search read what is
					there; it is still not searched by default, so its content stays out of a session until that session goes looking.
					A <strong>grant</strong> admits one principal to a restricted scope it is not named by: the scope then counts as
					one of its own, searched by default and readable. Only people can open, restrict, grant and revoke. Listed here are
					the scopes that are open or have grants; every other scope is restricted.
				</>
			}
		>
			<Failure error={principals.error} />
			<Failure error={groups.error} />
			<SimpleGrid cols={{ base: 1, sm: 2 }} spacing="md">
				<Stack gap={2}>
					<Button component="a" href={placeHref("config", ["scopes"], { new: true, q: search })} size="xs" w="fit-content" mb="xs">
						New scope
					</Button>
					<TextInput
						label="Filter scopes"
						placeholder="Selector or description"
						value={search}
						mb="xs"
						onChange={event => go(placeHref("config", selector === null ? ["scopes"] : ["scopes", selector], {
							new: create,
							q: event.currentTarget.value,
						}), { replace: true })}
					/>
					<QueryState query={scopes} empty={list.length === 0 && "No scope is open or has grants: every scope admits only the readers it names."} />
					{list.length > 0 && filtered.length === 0 && <Text size="sm" c="dimmed">No scopes match this filter.</Text>}
					{filtered.map(scope => (
						<NavLink
							key={scope.selector}
							component="a"
							href={placeHref("config", ["scopes", scope.selector], { q: search })}
							active={scope.selector === selector}
							aria-current={scope.selector === selector || undefined}
							label={
								<Row gap="xs" justify="space-between">
									<Text size="sm" fw={600} ff="monospace">{scope.selector}</Text>
									<Badge size="sm" color={scope.open ? "green" : "gray"}>{scope.open ? "open" : "restricted"}</Badge>
								</Row>
							}
							description={scope.description}
						/>
					))}
				</Stack>
				<Stack gap="sm">
					{selector === null && !create ? (
						<Text size="sm" c="dimmed">Select a scope to change it, or create one.</Text>
					) : (
						<>
							<Anchor href={allHref} size="sm">All scopes</Anchor>
							{create ? (
								<NewScope known={list} groups={groups.data} agents={agents} />
							) : selected ? (
								// Reset the description after a saved change, or when switching scopes.
								<ScopeCard key={`${selected.selector} ${selected.open} ${selected.description ?? ""}`} scope={selected} agents={agents} />
							) : (
								<QueryState query={scopes} empty={`Scope ${selector} is not listed: it is restricted and has no grants.`} />
							)}
						</>
					)}
				</Stack>
			</SimpleGrid>
		</Part>
	);
}

/** Opens or grants a selector. Existing selectors can also be changed in their selected editor. */
function NewScope({ known, groups, agents }: { known: readonly ScopeInfo[]; groups: Group[] | undefined; agents: readonly PrincipalInfo[] }) {
	const { connection } = useKnowd();
	const changed = useScopesChanged();
	const [selector, setSelector] = useState("");
	const [description, setDescription] = useState("");
	const name = selector.trim();
	const listed = known.find(scope => scope.selector === name);
	const problem = restrictableProblem(name, groups) ?? (listed?.open ? `${name} is already open. Select it in the list to change it.` : null);
	const open = useMutation({
		mutationFn: () => {
			const text = description.trim();
			return connection.request(
				text === "" ? { op: "scope.set", selector: name, open: true } : { op: "scope.set", selector: name, open: true, description: text },
			);
		},
		onSuccess: () => {
			changed();
			go(placeHref("config", ["scopes", name]));
		},
	});
	return (
		<Card withBorder padding="sm">
			<form
				onSubmit={event => {
					event.preventDefault();
					if (problem === null) open.mutate();
				}}
			>
				<Stack gap="sm">
					<TextInput
						label="Selector"
						value={selector}
						styles={MONO_INPUT}
						maxLength={SELECTOR_MAX}
						placeholder="api/*, api, api/review or @reviewers"
						spellCheck={false}
						autoCapitalize="off"
						autoComplete="off"
						onChange={event => setSelector(event.currentTarget.value.toLowerCase())}
					/>
					<Textarea
						label="Description, when opening it"
						autosize
						minRows={2}
						maxLength={DESCRIPTION_MAX}
						value={description}
						placeholder="What belongs in this scope, so a reader knows whether to look there."
						onChange={event => setDescription(event.currentTarget.value)}
					/>
					<Row gap="xs">
						<Button type="submit" size="xs" disabled={problem !== null} loading={open.isPending}>
							Open this scope
						</Button>
						{name !== "" && problem !== null && (
							<Text size="sm" c="red">
								{problem}
							</Text>
						)}
					</Row>
					<Failure error={open.error} />
					<GrantControl selector={name} problem={restrictableProblem(name, groups)} granted={listed?.grants ?? []} agents={agents} onGranted={() => go(placeHref("config", ["scopes", name]))} />
				</Stack>
			</form>
		</Card>
	);
}

function ScopeCard({ scope, agents }: { scope: ScopeInfo; agents: readonly PrincipalInfo[] }) {
	const { connection } = useKnowd();
	const changed = useScopesChanged();
	const [description, setDescription] = useState(scope.description ?? "");
	const { selector } = scope;
	const set = useMutation({
		mutationFn: (open: boolean) => connection.request({ op: "scope.set", selector, open, description: description.trim() }),
		onSuccess: (_, open) => {
			changed();
			if (!open && scope.grants.length === 0) go(placeHref("config", ["scopes"]));
		},
	});
	const revoke = useMutation({
		mutationFn: (principal: string) => connection.request({ op: "scope.revoke", selector, principal }),
		onSuccess: () => {
			changed();
			if (!scope.open && scope.grants.length === 1) go(placeHref("config", ["scopes"]));
		},
	});
	const unchanged = description.trim() === (scope.description ?? "");
	return (
		<Card withBorder padding="sm">
			<Stack gap="xs">
				<Row gap="xs">
					<Text size="sm" fw={700} ff="monospace">
						{selector}
					</Text>
					<Badge size="sm" color={scope.open ? "green" : "gray"}>
						{scope.open ? "open" : "restricted"}
					</Badge>
					<Text size="sm" c="dimmed">
						{scope.open ? "anyone who names it in a search may read what is there" : "only the readers it names, and those granted access"}
					</Text>
					<Anchor href={placeHref("knowledge", [], { scope: selector })} size="sm">
						Search this scope
					</Anchor>
				</Row>
				<Textarea
					label="Description"
					autosize
					minRows={2}
					maxLength={DESCRIPTION_MAX}
					value={description}
					placeholder="What belongs in this scope."
					onChange={event => setDescription(event.currentTarget.value)}
				/>
				<Row gap="xs">
					<Button size="xs" variant="default" disabled={unchanged} loading={set.isPending} onClick={() => set.mutate(scope.open)}>
						Save description
					</Button>
					<Button size="xs" variant="default" loading={set.isPending} onClick={() => set.mutate(!scope.open)}>
						{scope.open ? "Restrict again" : "Open this scope"}
					</Button>
					{scope.open && scope.grants.length === 0 && (
						<Text size="sm" c="dimmed">
							Restricted and without grants, it leaves this list.
						</Text>
					)}
				</Row>
				<Failure error={set.error} />
				<Row gap="xs">
					<Text size="sm" c="dimmed">
						Granted access:
					</Text>
					{scope.grants.length === 0 && (
						<Text size="sm" c="dimmed">
							nobody
						</Text>
					)}
					{scope.grants.map(principal => (
						<Row key={principal.id} gap={4}>
							<Text size="sm" ff="monospace" fw={600}>
								{principal.handle}
							</Text>
							<Button size="compact-xs" variant="subtle" loading={revoke.isPending} onClick={() => revoke.mutate(principal.id)}>
								Revoke
							</Button>
						</Row>
					))}
				</Row>
				<Failure error={revoke.error} />
				<GrantControl selector={selector} problem={null} granted={scope.grants} agents={agents} />
			</Stack>
		</Card>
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
	onGranted,
}: {
	selector: string;
	problem: string | null;
	granted: readonly Principal[];
	agents: readonly PrincipalInfo[];
	onGranted?: () => void;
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
			onGranted?.();
		},
	});
	const candidates = agents.filter(agent => !granted.some(holder => holder.id === agent.id));
	return (
		<>
			<Row gap="xs" align="flex-end">
				<NativeSelect
					aria-label="Principal to grant access"
					w={260}
					value={principal}
					styles={{ input: { fontFamily: MONO } }}
					data={[{ value: "", label: "Choose an agent" }, ...candidates.map(agent => ({ value: agent.id, label: agent.handle }))]}
					onChange={event => setPrincipal(event.currentTarget.value)}
				/>
				<Button type="button" size="xs" variant="default" disabled={problem !== null || principal === ""} loading={grant.isPending} onClick={() => grant.mutate()}>
					Grant access
				</Button>
				<Text size="sm" c="dimmed">
					It will search this scope by default and read what is there. People read everything already.
				</Text>
			</Row>
			<Failure error={grant.error} />
		</>
	);
}
