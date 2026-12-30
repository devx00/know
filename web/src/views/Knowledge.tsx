/**
 * The knowledge base, four ways: a result list, the topic tree, wiki pages and the reference
 * graph, all under the same filters. Mantine throughout, so it wears no `.legacy` wrapper; only
 * the graph's canvas keeps a stylesheet of its own.
 */
import "./knowledge/knowledge.css";
import {
	ActionIcon,
	Box,
	Button,
	Checkbox,
	Drawer,
	Group,
	Indicator,
	ScrollArea,
	SegmentedControl,
	Stack,
	TextInput,
	Title,
} from "@mantine/core";
import { IconBinaryTree2, IconFilter, IconList, IconNote, IconSearch, IconTopologyStar3, IconX } from "@tabler/icons-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import type { Who } from "../filters.tsx";
import { go, usePlace } from "../route.ts";
import { GraphMode } from "./knowledge/graph.tsx";
import { appliedCount, COMMIT_AFTER_MS, KnowledgeFilters } from "./knowledge/filters.tsx";
import { ListMode, TreeMode } from "./knowledge/lists.tsx";
import { MeaningStatus } from "./knowledge/meaning.tsx";
import { LeaveNote, NotesLine } from "./knowledge/notes.tsx";
import { type Find, MODE_LABELS, MODES, NavContext, navFrom, readSpot, useNav } from "./knowledge/place.ts";
import { WikiMode } from "./knowledge/wiki.tsx";

const SEARCH_MAX = 500;
/** How wide the filter rail is, where there is room for it beside what it narrows. */
const RAIL = 260;

const MODE_ICONS: Record<(typeof MODES)[number], ReactNode> = {
	list: <IconList size={15} />,
	tree: <IconBinaryTree2 size={15} />,
	wiki: <IconNote size={15} />,
	graph: <IconTopologyStar3 size={15} />,
};

export function Knowledge({ graphOnly = false }: { graphOnly?: boolean }) {
	const place = usePlace();
	const nav = useMemo(() => navFrom(readSpot(place), null, graphOnly), [place, graphOnly]);
	return (
		<NavContext.Provider value={nav}>
			{graphOnly ? <GraphMode /> : <Page />}
		</NavContext.Provider>
	);
}

function Page() {
	const { spot, to, narrowed } = useNav();
	const { find, mode } = spot;
	const [filtersOpen, setFiltersOpen] = useState(false);
	const [readPage, setReadPage] = useState(false);
	const wikiPage = mode === "wiki" && spot.entry !== null;
	const reading = wikiPage && readPage;
	const applied = appliedCount(find);
	// The graph needs every pixel it can get: beside the rail and its own panel the canvas was 345px
	// wide at 1280, where labels overlap and clip. There the filters live in the drawer alone.
	const rail = mode !== "graph" && !reading;
	const narrow = (change: Partial<Find>) => go(narrowed(change), { replace: true });
	return (
		<Stack h="100%" gap="md" p="md" style={{ minHeight: 0 }}>
			<Group justify="space-between" align="center" wrap="nowrap">
				<Title order={2}>Knowledge</Title>
				<Group gap="sm">
					{wikiPage && (
						<Button variant="subtle" onClick={() => setReadPage(value => !value)}>
							{reading ? "Exit reading mode" : "Reading mode"}
						</Button>
					)}
					<LeaveNote />
				</Group>
			</Group>

			{/* Unmount Search so its pending timer cannot send the reader back to the Wiki index. */}
			{!reading && (
				<Group gap="sm" align="center" wrap="wrap" role="search">
					<Search who={find.who} onChange={who => narrow({ who })} byMeaning={find.meaning} />
					<SegmentedControl
						value={mode}
						onChange={value => go(to({ mode: MODES.find(option => option === value) ?? "list" }))}
						aria-label="View of the knowledge base"
						data={MODES.map(option => ({
							value: option,
							label: (
								<Group gap={6} wrap="nowrap">
									{MODE_ICONS[option]}
									{MODE_LABELS[option]}
								</Group>
							),
						}))}
					/>
					<Indicator label={applied} size={16} disabled={applied === 0} hiddenFrom={rail ? "lg" : undefined}>
						<Button variant="default" leftSection={<IconFilter size={16} />} onClick={() => setFiltersOpen(true)}>
							Filters
						</Button>
					</Indicator>
				</Group>
			)}

			{!reading && find.meaning && <MeaningStatus />}
			{!reading && <NotesLine />}

			<Group align="flex-start" gap="lg" wrap="nowrap" style={{ flex: 1, minHeight: 0 }}>
				{rail && (
					<Box w={RAIL} visibleFrom="lg" style={{ flexShrink: 0, alignSelf: "stretch", minHeight: 0 }}>
						<ScrollArea h="100%" type="auto" offsetScrollbars>
							<KnowledgeFilters />
						</ScrollArea>
					</Box>
				)}
				<Box flex={1} miw={0} style={{ alignSelf: "stretch", minHeight: 0 }}>
					{mode === "list" && <ListMode />}
					{mode === "tree" && <TreeMode />}
					{mode === "wiki" && <WikiMode reading={reading} />}
					{mode === "graph" && <GraphMode />}
				</Box>
			</Group>

			<Drawer opened={filtersOpen} onClose={() => setFiltersOpen(false)} title="Filters" position="left" size={320} padding="lg">
				<KnowledgeFilters />
			</Drawer>
		</Stack>
	);
}

/**
 * The search box, with the switch that reads what is typed as an idea to find what is close to
 * rather than as words to match. Applied after a short pause and on Enter.
 */
function Search({ who, onChange, byMeaning }: { who: Who; onChange(next: Who): void; byMeaning: boolean }) {
	const { spot, narrowed } = useNav();
	const [draft, setDraft] = useState(who.q);
	// The value the box was last reconciled with, and the last one it asked for.
	const [seen, setSeen] = useState(who.q);
	const [sent, setSent] = useState<string | null>(null);
	if (seen !== who.q) {
		setSeen(who.q);
		// A value the box did not ask for (back/forward, a link) replaces what is typed; its own
		// arriving late must not undo what was typed since.
		if (sent !== who.q) setDraft(who.q);
		setSent(null);
	}
	const typed = draft.trim();
	const problem = typed.length > SEARCH_MAX ? `At most ${SEARCH_MAX} characters.` : null;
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
		<Group gap="xs" wrap="nowrap" flex="1 1 320px">
			<TextInput
				flex="1 1 240px"
				type="search"
				placeholder={byMeaning ? "What you are looking for, in your own words" : "Words to look for"}
				aria-label={byMeaning ? "Search by meaning" : "Search"}
				leftSection={<IconSearch size={16} />}
				rightSection={
					draft === "" ? null : (
						<ActionIcon variant="subtle" color="gray" aria-label="Clear the search" onClick={() => setDraft("")}>
							<IconX size={14} />
						</ActionIcon>
					)
				}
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
			{spot.mode !== "graph" && (
				<Checkbox
					size="sm"
					checked={byMeaning}
					onChange={() => go(narrowed({ meaning: !byMeaning }), { replace: true })}
					label="By meaning"
					title="Find entries close in meaning to the search text, closest first."
					style={{ flexShrink: 0 }}
				/>
			)}
		</Group>
	);
}
