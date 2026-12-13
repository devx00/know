/**
 * The Tasks page: the board, the filters beside it, and the task or the new-task form in a drawer.
 * Mantine throughout, so it wears no `.legacy` wrapper and needs no stylesheet of its own.
 */
import type { PrincipalInfo } from "@know/protocol";
import { Anchor, Box, Button, Drawer, Group, Indicator, ScrollArea, Stack, Text, TextInput, Title } from "@mantine/core";
import { IconFilter, IconPlus, IconSearch } from "@tabler/icons-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { usePrincipals } from "../data.ts";
import { idOf, NO_WHO, readWho, type Who } from "../filters.tsx";
import { go, usePlace } from "../route.ts";
import { Board } from "./tasks/Board.tsx";
import { TaskPanel } from "./tasks/Detail.tsx";
import { appliedCount, TaskFilters } from "./tasks/Filters.tsx";
import { NewTask } from "./tasks/NewTask.tsx";
import { Fault, QueryState } from "./tasks/parts.tsx";
import { useNow } from "./tasks/people.tsx";
import { BOARD, type Links, readAct, readReady, readRole, type Target, tasksHref } from "./tasks/place.ts";
import { useBoard } from "./tasks/queries.ts";

/** How long after the last keystroke what is typed in the search box is applied. */
const COMMIT_AFTER_MS = 350;
const SEARCH_MAX = 500;

export function Tasks() {
	const place = usePlace();
	const who = readWho(place.params);
	const role = readRole(place.params);
	const ready = readReady(place.params);
	const task = place.path[0] || null;
	const target: Target = {
		task,
		create: task === null && place.params.has("new"),
		act: task === null ? null : readAct(place.params),
	};
	const links: Links = {
		board: tasksHref(who, role, BOARD, ready),
		create: tasksHref(who, role, { ...BOARD, create: true }, ready),
		task: (id, act = null) => tasksHref(who, role, { task: id, create: false, act }, ready),
	};

	const now = useNow();
	const board = useBoard(who, role, ready);
	const principals = usePrincipals("");
	const directory = useMemo(
		() => new Map<string, PrincipalInfo>((principals.data ?? []).map(principal => [principal.id, principal])),
		[principals.data],
	);
	// A link written before ids names principals by handle and people by name, which knowd still
	// resolves. The controls show who that is, and the next change writes the ids.
	const listed = principals.data ?? [];
	const shown: Who = {
		...who,
		agent: who.agent.map(ref => idOf(ref, listed, false) ?? ref),
		owner: who.owner.map(ref => idOf(ref, listed, true) ?? ref),
	};
	const filtered = who.q.trim() !== "" || [who.scope, who.owner, who.agent, who.project].some(chosen => chosen.length > 0);
	const applied = appliedCount(who, ready);
	const [filtersOpen, setFiltersOpen] = useState(false);

	const setWho = (next: Who) => go(tasksHref(next, role, target, ready), { replace: true });
	const readyCount = board.columns.find(column => column.key === "ready")?.tasks.length ?? 0;
	const filters = (
		<TaskFilters
			who={shown}
			role={role}
			ready={ready}
			onWho={setWho}
			onRole={next => go(tasksHref(shown, next, target, ready))}
			onReady={next => go(tasksHref(shown, role, target, next))}
			onClear={() => go(tasksHref(NO_WHO, "any", target))}
		/>
	);

	return (
		<Stack h="100%" gap="md" p="md" style={{ minHeight: 0 }}>
			<Group justify="space-between" align="center" wrap="nowrap">
				<Group gap="sm" align="baseline">
					<Title order={2}>Tasks</Title>
					{board.total > 0 && (
						<Text size="sm" c="dimmed">
							{readyCount} ready of {board.total}
						</Text>
					)}
				</Group>
				<Button component="a" href={links.create} leftSection={<IconPlus size={16} />}>
					New task
				</Button>
			</Group>

			<Group gap="sm" wrap="nowrap" role="search">
				<Search who={who} onChange={setWho} />
				{/* At every width, not only below the breakpoint: a rail beside the board left two of
				    the five columns off a 1400 window, and the board is what the page is for. */}
				<Indicator label={applied} size={16} disabled={applied === 0}>
					<Button variant="default" leftSection={<IconFilter size={16} />} onClick={() => setFiltersOpen(true)}>
						Filters
					</Button>
				</Indicator>
			</Group>

			<Fault error={board.error} />
			<Fault error={principals.error} />

			<Group align="stretch" gap="lg" wrap="nowrap" style={{ flex: 1, minHeight: 0 }}>
				<Box style={{ flex: 1, minWidth: 0, overflowX: "auto" }}>
					{board.total > 0 ? (
						<Board board={board} selected={target.task} links={links} directory={directory} now={now} readyOnly={ready} />
					) : board.isPending ? (
						<QueryState query={board} />
					) : board.error ? null : filtered ? (
						<Stack gap="sm" maw="62ch" mx="auto" mt="xl">
							<Text>No tasks match these filters.</Text>
							<Button variant="default" w="fit-content" component="a" href={tasksHref(NO_WHO, "any", target)}>
								Clear the filters
							</Button>
						</Stack>
					) : (
						<Stack gap="sm" maw="62ch" mx="auto" mt="xl">
							<Text>
								A task is a piece of work handed from one agent or person to another: someone creates it, a principal in
								its scope claims it or is assigned it, reports on it with notes, and completes it with a result. The board
								shows each task as a card in the column of its state.
							</Text>
							<Text>
								There are no tasks yet. <Anchor href={links.create}>Create the first one</Anchor>, or have an agent delegate
								work with{" "}
								<Text span ff="monospace">
									/delegate
								</Text>
								.
							</Text>
						</Stack>
					)}
				</Box>
			</Group>

			<Drawer opened={filtersOpen} onClose={() => setFiltersOpen(false)} title="Filters" position="left" size={320} padding="lg">
				{filters}
			</Drawer>

			<Drawer
				opened={target.task !== null}
				onClose={() => go(links.board)}
				position="right"
				size="xl"
				padding="lg"
				title={<Text fw={700}>Task</Text>}
				scrollAreaComponent={ScrollArea.Autosize}
			>
				{target.task !== null && (
					<TaskPanel key={target.task} id={target.task} act={target.act} links={links} directory={directory} now={now} />
				)}
			</Drawer>

			<Drawer
				opened={target.create}
				onClose={() => go(links.board)}
				position="right"
				size="lg"
				padding="lg"
				title={<Text fw={700}>New task</Text>}
				scrollAreaComponent={ScrollArea.Autosize}
			>
				{target.create && <NewTask directory={directory} onCreated={created => go(links.task(created.id))} />}
			</Drawer>
		</Stack>
	);
}

/** The search box: what is typed is applied a moment after the typing stops, and at once on Enter. */
function Search({ who, onChange }: { who: Who; onChange(next: Who): void }) {
	const applied = who.q.trim();
	const [draft, setDraft] = useState(who.q);
	// The search text the draft was last reconciled with, and the last one this box asked for.
	const [seen, setSeen] = useState(applied);
	const [sent, setSent] = useState<string | null>(null);
	if (seen !== applied) {
		setSeen(applied);
		// A text this box did not ask for (back/forward, a link) replaces what is typed; its own
		// arriving late must not undo what was typed since.
		if (sent !== applied) setDraft(who.q);
		setSent(null);
	}
	const typed = draft.trim();
	const problem = typed.length > SEARCH_MAX ? `Search for at most ${SEARCH_MAX} characters.` : null;
	const latest = useRef({ who, onChange });
	useEffect(() => {
		latest.current = { who, onChange };
	});
	const apply = () => {
		if (problem !== null || typed === latest.current.who.q.trim()) return;
		setSent(typed);
		latest.current.onChange({ ...latest.current.who, q: typed });
	};
	const pending = useRef(apply);
	pending.current = apply;
	useEffect(() => {
		// Only typing restarts the pause; what runs then is the newest `apply`, which reads the rest as it is by then.
		const timer = window.setTimeout(() => pending.current(), COMMIT_AFTER_MS);
		return () => window.clearTimeout(timer);
	}, [draft]);
	return (
		<TextInput
			flex="1 1 240px"
			placeholder="Search titles and descriptions"
			aria-label="Search titles and descriptions"
			leftSection={<IconSearch size={16} />}
			value={draft}
			onChange={event => setDraft(event.currentTarget.value)}
			onKeyDown={event => {
				if (event.key === "Enter" && !event.nativeEvent.isComposing) apply();
			}}
			error={problem}
			spellCheck={false}
			autoCapitalize="off"
			autoComplete="off"
		/>
	);
}
