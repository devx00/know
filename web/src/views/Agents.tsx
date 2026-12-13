/**
 * The directory, `#/agents?q=&owner=&agent=&project=&status=`: every agent and person knowd has
 * seen, a card each. Everything is narrowed in the page, so it stays live under any filter.
 * Mantine throughout, so it wears no `.legacy` wrapper and needs no stylesheet of its own.
 */
import type { PrincipalInfo } from "@know/protocol";
import { Button, Drawer, Group, Indicator, ScrollArea, SegmentedControl, SimpleGrid, Stack, Text, TextInput, Title } from "@mantine/core";
import { useDebouncedValue } from "@mantine/hooks";
import { IconFilter, IconSearch } from "@tabler/icons-react";
import { useEffect, useRef, useState } from "react";
import { useHandles, usePrincipals } from "../data.ts";
import { idOf, NO_WHO, readWho, type Who, whoParams } from "../filters.tsx";
import { count } from "../format.ts";
import { useConnectionState } from "../knowd.tsx";
import { go, placeHref, usePlace } from "../route.ts";
import { principalRole, refersTo, useNow, worksFor } from "../ui.tsx";
import { PrincipalCard } from "./agents/Card.tsx";
import { AgentFilters, appliedCount } from "./agents/Filters.tsx";
import { Note } from "./agents/parts.tsx";

/** What a principal can be listed by: whether it is connected, or what one of its sessions is doing. */
const STATUSES = ["all", "online", "working", "waiting", "idle", "offline"] as const;
type Status = (typeof STATUSES)[number];
const STATUS_LABELS: Record<Status, string> = {
	all: "All",
	online: "Online",
	working: "Working",
	waiting: "Waiting",
	idle: "Idle",
	offline: "Offline",
};
/** How often "for 12m" is brought up to date. */
const CLOCK_MS = 15_000;
/** How long after the last keystroke what is typed in the search box is applied. */
const COMMIT_AFTER_MS = 350;

function hasStatus(principal: PrincipalInfo, status: Status): boolean {
	switch (status) {
		case "all":
			return true;
		case "online":
			return principal.online;
		case "offline":
			return !principal.online;
		default:
			return principal.sessions.some(session => session.state.status === status);
	}
}

type Handles = Readonly<Record<string, string>>;

/** Whether a principal passes the text, user, agent and project filters: each by any of its values. `handles`: the directory's, by id. */
function matches(principal: PrincipalInfo, who: Who, handles: Handles): boolean {
	const text = who.q.trim().toLowerCase();
	if (who.agent.length > 0 && !who.agent.some(ref => refersTo(ref, principal))) return false;
	if (who.owner.length > 0 && !who.owner.some(person => worksFor(principal, person, handles))) return false;
	if (who.project.length > 0 && (principal.project === null || !who.project.includes(principal.project))) return false;
	if (text === "") return true;
	const said = [
		principal.handle,
		// So that an id copied from a card, a log or a database finds its principal.
		principal.id,
		principal.owner === null ? null : handles[principal.owner],
		principal.last_title,
		...principal.sessions.flatMap(session => [session.title, session.cwd, session.workqueue, session.state.detail]),
	];
	return said.some(value => value?.toLowerCase().includes(text));
}

export function Agents() {
	const { params } = usePlace();
	const who = readWho(params);
	const status = STATUSES.find(known => known === params.get("status")) ?? "all";
	const principals = usePrincipals("");
	const me = useConnectionState().principal?.id;
	const handles = useHandles();
	const now = useNow(CLOCK_MS);
	const [filtersOpen, setFiltersOpen] = useState(false);
	const all = principals.data ?? [];
	const narrowed = all.filter(principal => matches(principal, who, handles));
	const list = narrowed
		.filter(principal => hasStatus(principal, status))
		// Connected principals first, then this instance's before those of linked ones; within each by
		// handle, so a change of state does not reshuffle the page.
		.sort(
			(a, b) =>
				Number(b.online) - Number(a.online) || Number(a.home !== null) - Number(b.home !== null) || a.handle.localeCompare(b.handle),
		);
	const sessions = all.flatMap(principal => principal.sessions);
	// A link written before ids names principals by handle and people by name, which the filters
	// still resolve; the controls show who that is, and the next change writes the ids.
	const shown: Who = {
		...who,
		agent: who.agent.map(ref => idOf(ref, all, false) ?? ref),
		owner: who.owner.map(ref => idOf(ref, all, true) ?? ref),
	};
	const href = (next: Who, listed: Status) =>
		placeHref("agents", [], {
			...whoParams({ ...NO_WHO, q: next.q, owner: next.owner, agent: next.agent, project: next.project }),
			status: listed === "all" ? null : listed,
		});
	const applied = appliedCount(shown);
	return (
		<Stack h="100%" gap="md" p="md" style={{ minHeight: 0 }}>
			<Stack gap={4}>
				<Group gap="sm" align="baseline" wrap="wrap">
					<Title order={2}>Directory</Title>
					{principals.data && (
						<Text size="sm" c="dimmed">
							{count(all.length, "principal")}, {all.filter(principal => principal.online).length} online;{" "}
							{count(sessions.length, "session")}: {sessions.filter(session => session.state.status === "working").length} working,{" "}
							{sessions.filter(session => session.state.status === "waiting").length} waiting,{" "}
							{sessions.filter(session => session.state.status === "idle").length} idle.
						</Text>
					)}
				</Group>
				<Text size="sm" c="dimmed" maw="80ch">
					Every agent and person knowd has seen, and what each connected session says it is doing: working on something,
					waiting for someone or something, or idle. An agent works for the person named beside it, who takes part in every
					direct channel the agent is in.
				</Text>
			</Stack>

			<Group gap="sm" wrap="wrap" role="search">
				<Search text={who.q} onChange={next => go(href({ ...shown, q: next }, status), { replace: true })} />
				<Indicator label={applied} size={16} disabled={applied === 0}>
					<Button variant="default" leftSection={<IconFilter size={16} />} onClick={() => setFiltersOpen(true)}>
						Filters
					</Button>
				</Indicator>
			</Group>

			{/* The page's own axis, so it stays in front of the reader rather than behind the button. */}
			<ScrollArea type="auto" offsetScrollbars="x">
				<SegmentedControl
					size="xs"
					value={status}
					onChange={next => go(href(shown, next as Status))}
					aria-label="Status"
					data={STATUSES.map(known => ({
						value: known,
						label: `${STATUS_LABELS[known]} ${narrowed.filter(principal => hasStatus(principal, known)).length}`,
					}))}
				/>
			</ScrollArea>

			<Note
				query={principals}
				empty={list.length === 0 && (all.length === 0 ? "Nobody has connected yet." : "No principal matches these filters.")}
			/>

			<ScrollArea type="auto" offsetScrollbars style={{ flex: 1, minHeight: 0 }}>
				<SimpleGrid cols={{ base: 1, sm: 2, lg: 3 }} spacing="md" pb="xl">
					{list.map(principal => (
						<PrincipalCard
							key={principal.id}
							principal={principal}
							own={principal.id === me}
							role={principalRole(principal, handles)}
							now={now}
						/>
					))}
				</SimpleGrid>
			</ScrollArea>

			<Drawer opened={filtersOpen} onClose={() => setFiltersOpen(false)} title="Filters" position="left" size={320} padding="lg">
				<AgentFilters
					who={shown}
					onWho={next => go(href(next, status), { replace: true })}
					onClear={() => go(href({ ...NO_WHO, q: shown.q }, status))}
				/>
			</Drawer>
		</Stack>
	);
}

/** The search box: what is typed is applied a moment after the typing stops, and at once on Enter. */
function Search({ text, onChange }: { text: string; onChange(next: string): void }) {
	const applied = text.trim();
	const [draft, setDraft] = useState(text);
	const [debounced] = useDebouncedValue(draft, COMMIT_AFTER_MS);
	// The search text the draft was last reconciled with, and the last one this box asked for.
	const [seen, setSeen] = useState(applied);
	const [sent, setSent] = useState<string | null>(null);
	if (seen !== applied) {
		setSeen(applied);
		// A text this box did not ask for (back/forward, a link) replaces what is typed; its own
		// arriving late must not undo what was typed since.
		if (sent !== applied) setDraft(text);
		setSent(null);
	}
	const latest = useRef({ applied, onChange });
	useEffect(() => {
		latest.current = { applied, onChange };
	});
	const apply = (typed: string) => {
		if (typed === latest.current.applied) return;
		setSent(typed);
		latest.current.onChange(typed);
	};
	const pending = useRef(apply);
	pending.current = apply;
	useEffect(() => {
		pending.current(debounced.trim());
	}, [debounced]);
	return (
		<TextInput
			flex="1 1 240px"
			placeholder="Search handles, titles and states"
			aria-label="Search handles, titles and states"
			leftSection={<IconSearch size={16} />}
			value={draft}
			onChange={event => setDraft(event.currentTarget.value)}
			onKeyDown={event => {
				if (event.key === "Enter" && !event.nativeEvent.isComposing) apply(draft.trim());
			}}
			spellCheck={false}
			autoCapitalize="off"
			autoComplete="off"
		/>
	);
}
