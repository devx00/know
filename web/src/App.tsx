/**
 * The frame: Mantine's `AppShell` with the views grouped as the prototype the owner chose has
 * them, and the command palette. A view that has not been converted yet keeps its hand-written
 * content, wrapped in `.legacy` so that this stylesheet's bare-element rules reach it and not
 * Mantine's components (web/src/styles.css says the same). A view converted to Mantine drops that
 * wrapper.
 */
import {
	ActionIcon,
	AppShell,
	Badge,
	Box,
	Burger,
	Divider,
	Group,
	Kbd,
	NavLink,
	ScrollArea,
	Text,
	Tooltip,
	UnstyledButton,
	useComputedColorScheme,
	useMantineColorScheme,
} from "@mantine/core";
import { useDebouncedValue, useDisclosure } from "@mantine/hooks";
import { Spotlight, spotlight, type SpotlightActionGroupData } from "@mantine/spotlight";
import {
	IconActivity,
	IconBook2,
	IconChecklist,
	IconDeviceDesktop,
	IconMessages,
	IconMoon,
	IconSearch,
	IconSettings,
	IconSun,
	IconUsers,
} from "@tabler/icons-react";
import { principalHandle } from "@know/protocol";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useAccessRequests, useChannels, usePrincipals } from "./data.ts";
import { count } from "./format.ts";
import { currentOwner, nameProblem, type Owner, ownerIs, refreshOwner, SLUG_MAX, sessionId, subscribeOwner } from "./identity.ts";
import { useConnectionState, useKnowd } from "./knowd.tsx";
import { channelHref, entryHref, go, type Place, placeHref, taskHref, usePlace, type View } from "./route.ts";
import { Activity } from "./views/Activity.tsx";
import { Agents } from "./views/Agents.tsx";
import { Config } from "./views/Config.tsx";
import { useInboxWaiting } from "./views/inbox/queries.ts";
import { useInstance, usePendingContacts } from "./views/instances/queries.ts";
import { Knowledge } from "./views/Knowledge.tsx";
import { Messaging } from "./views/Messaging.tsx";
import { People } from "./views/People.tsx";
import { usePendingProposals } from "./views/proposals/queries.ts";
import { Tasks } from "./views/Tasks.tsx";

/** The header's height, which the page's own cell is the viewport minus. */
const HEADER = 56;

/** How often knowd is asked whose instance this is, while its answer is not one the page can connect under. */
const OWNER_POLL_MS = 3000;

/** A navigation item: where it goes, and how to tell it is the page being shown. */
interface Item {
	label: string;
	icon: typeof IconBook2;
	href: string;
	/** Which view, and for the settings sections which first path segment, it stands for. */
	view: View;
	section?: string;
	badge?: "messaging" | "settings" | "instances";
}

const GROUPS: { title: string; items: Item[] }[] = [
	{
		title: "Day to day",
		items: [
			{ label: "Knowledge", icon: IconBook2, href: placeHref("knowledge"), view: "knowledge" },
			{ label: "Tasks", icon: IconChecklist, href: placeHref("tasks"), view: "tasks" },
			// The conversations and the inbox are one page: the inbox is pinned at the top of its
			// conversation list and keeps the address it had.
			{ label: "Messaging", icon: IconMessages, href: placeHref("channels"), view: "channels", badge: "messaging" },
			{ label: "Activity", icon: IconActivity, href: placeHref("activity"), view: "activity" },
		],
	},
	{
		title: "People",
		items: [
			// Everyone and every instance this one knows, linked or not: the page the instances and
			// the blocks of Config moved into.
			{ label: "People", icon: IconUsers, href: placeHref("people"), view: "people", badge: "instances" },
			{ label: "Directory", icon: IconDeviceDesktop, href: placeHref("agents"), view: "agents" },
		],
	},
	{
		title: "Administration",
		items: [{ label: "Settings", icon: IconSettings, href: placeHref("config"), view: "config", badge: "settings" }],
	},
];

export function App() {
	const { connection } = useKnowd();
	// A Know instance belongs to one person, its owner: knowd names them and the page connects as
	// them. The name changes only when the owner renames themselves, under Agents.
	const owner = useSyncExternalStore(subscribeOwner, currentOwner);
	const { status } = useConnectionState();
	const place = usePlace();
	const [opened, { toggle, close }] = useDisclosure(false);
	useEffect(() => {
		if (owner.state === "owner") connection.identify(sessionId(), owner.name);
	}, [connection, owner]);
	useEffect(() => {
		// While knowd names no owner, and while it names one but will not have the page, its answer is
		// asked for again: an instance set up, or an owner renamed from another client, is followed
		// without a reload.
		if (owner.state === "owner" && status !== "offline") return;
		void refreshOwner();
		const timer = window.setInterval(() => void refreshOwner(), OWNER_POLL_MS);
		return () => window.clearInterval(timer);
	}, [owner.state, status]);
	useEffect(() => {
		// A link in a form this page no longer writes (a former view, an unknown one) is shown as the
		// place it was read as, and the address is put right without a step for Back to trip over.
		const first = location.hash.replace(/^#\/?/, "").split(/[/?]/)[0];
		if (first !== "" && first !== place.view) {
			go(placeHref(place.view, place.path, Object.fromEntries(place.params)), { replace: true });
		}
	}, [place]);
	if (owner.state !== "owner") return <Unowned owner={owner} />;
	return (
		<AppShell header={{ height: HEADER }} navbar={{ width: 248, breakpoint: "sm", collapsed: { mobile: !opened } }} padding="md">
			<AppShell.Header>
				<Header name={owner.name} opened={opened} onToggle={toggle} />
			</AppShell.Header>
			<AppShell.Navbar p="sm" component="nav" aria-label="Views">
				<Navbar place={place} onGo={close} />
			</AppShell.Navbar>
			{/* One bounded cell: every page was built to scroll its own panes inside the frame, not to
			    let the document scroll. Main starts at the top of the viewport and carries the header as
			    padding, so its height is the viewport itself; the header and the padding come off inside. */}
			<AppShell.Main h="100dvh" style={{ minHeight: 0 }}>
				<CurrentView view={place.view} />
			</AppShell.Main>
			<Palette />
		</AppShell>
	);
}

function CurrentView({ view }: { view: View }) {
	// `.page-frame` is the bounded cell every view is laid out in. A view converted to Mantine is
	// rendered in it alone; one still hand-written also wears `.legacy`, which is what the old
	// stylesheet's bare-element rules hang on. The two are separate classes because only the frame
	// is a frame: `.legacy` is worn by anything that wants those rules.
	if (
		view === "tasks" ||
		view === "channels" ||
		view === "inbox" ||
		view === "knowledge" ||
		view === "activity" ||
		view === "people" ||
		view === "agents"
	) {
		return (
			<div className="page-frame">
				{view === "tasks" && <Tasks />}
				{view === "knowledge" && <Knowledge />}
				{view === "activity" && <Activity />}
				{/* The conversations and the inbox are one page; `#/inbox` opens it with the inbox shown. */}
				{(view === "channels" || view === "inbox") && <Messaging />}
				{view === "people" && <People />}
				{view === "agents" && <Agents />}
			</div>
		);
	}
	return (
		<div className="legacy page-frame">
			{view === "config" && <Config />}
		</div>
	);
}

/** What waits for an answer, by the same queries the old sidebar asked. */
function useBadges(): Record<NonNullable<Item["badge"]>, { count: number; title: string }> {
	const unread = useChannels().data?.filter(channel => channel.unread > 0).length ?? 0;
	const requests = useAccessRequests("pending").data?.length ?? 0;
	const contacts = usePendingContacts();
	const proposals = usePendingProposals();
	const waiting = useInboxWaiting();
	return {
		messaging: {
			count: unread + waiting,
			title: `${count(unread, "conversation")} with unread messages, ${count(waiting, "conversation")} in which someone wrote to you and you have not answered`,
		},
		instances: { count: contacts, title: `${count(contacts, "request", "requests")} from other instances` },
		// Contact requests are People's, not Settings': the badge there is the one that answers them.
		settings: {
			count: requests + proposals,
			title: `Waiting for an answer: ${count(requests, "access request")}, ${count(proposals, "proposal")}`,
		},
	};
}

type Badges = Record<NonNullable<Item["badge"]>, { count: number; title: string }>;

/** Whether `item` stands for where the page is now. */
function current(item: Item, place: Place): boolean {
	// Messaging stands for the conversations and for the inbox, which is a pane of the same page.
	if (item.view === "channels" ? place.view !== "channels" && place.view !== "inbox" : place.view !== item.view) return false;
	// Instances is a settings section of its own in the navigation: it is current only for that
	// section, and Settings for every other.
	if (item.view !== "config") return true;
	return item.section === undefined ? place.path[0] !== "instances" : place.path[0] === item.section;
}

function NavItem({ item, place, badges, onGo }: { item: Item; place: Place; badges: Badges; onGo(): void }) {
	const here = current(item, place);
	const badge = item.badge === undefined ? undefined : badges[item.badge];
	return (
		<NavLink
			component="a"
			href={item.href}
			active={here}
			// Mantine marks `data-active`; a screen reader needs this.
			aria-current={here ? "page" : undefined}
			label={item.label}
			leftSection={<item.icon size={18} stroke={1.6} />}
			rightSection={
				badge && badge.count > 0 ? (
					// Round only while one digit fits in a circle: `circle` sets the width to the height,
					// and two digits were cut off in it.
					<Badge size="sm" circle={badge.count < 10} variant={here ? "filled" : "light"} title={badge.title}>
						{badge.count > 99 ? "99+" : badge.count}
					</Badge>
				) : null
			}
			onClick={onGo}
		/>
	);
}

function Navbar({ place, onGo }: { place: Place; onGo(): void }) {
	const badges = useBadges();
	const { status, error } = useConnectionState();
	const live = status === "online" ? "Live" : status === "connecting" ? "Connecting" : `Offline, retrying: ${error ?? "knowd is unreachable"}`;
	const colour = status === "online" ? "var(--mantine-color-teal-6)" : status === "connecting" ? "var(--mantine-color-yellow-6)" : "var(--mantine-color-red-6)";
	return (
		<>
			<AppShell.Section grow component={ScrollArea} type="never">
				{GROUPS.map((group, index) => (
					<Box key={group.title} mt={index === 0 ? 0 : "lg"}>
						<Text size="xs" c="dimmed" fw={700} tt="uppercase" lts={0.6} px="xs" mb={6}>
							{group.title}
						</Text>
						{group.items.map(item => (
							<NavItem key={item.label} item={item} place={place} badges={badges} onGo={onGo} />
						))}
					</Box>
				))}
			</AppShell.Section>
			<AppShell.Section>
				<Divider my="xs" />
				<Group gap="xs" px="xs" py={4} wrap="nowrap" role="status">
					<Box w={8} h={8} style={{ borderRadius: 8, background: colour }} />
					<Text size="xs" c="dimmed">
						{live}
					</Text>
				</Group>
			</AppShell.Section>
		</>
	);
}

function Header({ name, opened, onToggle }: { name: string; opened: boolean; onToggle(): void }) {
	const { principal } = useConnectionState();
	const instance = useInstance().data;
	const badges = useBadges();
	const waiting = badges.messaging.count + badges.settings.count;
	const handle = principal?.handle ?? principalHandle({ kind: "user", name });
	return (
		<Group h="100%" px="md" justify="space-between" wrap="nowrap">
			<Group gap="sm" wrap="nowrap">
				<Burger opened={opened} onClick={onToggle} hiddenFrom="sm" size="sm" aria-label="Views" aria-expanded={opened} />
				{/* Folded away, the navigation's counts would be invisible until it is opened. Round only
				    while one digit fits, as in the navigation: `circle` sets the width to the height,
				    and a two-digit count was cut to "2..". */}
				{waiting > 0 && (
					<Badge size="sm" circle={waiting < 10} hiddenFrom="sm" title="Waiting for you across the pages">
						{waiting > 99 ? "99+" : waiting}
					</Badge>
				)}
				<Text component="a" href={placeHref("knowledge")} fw={700} size="lg" style={{ letterSpacing: "-0.02em", color: "inherit", textDecoration: "none" }}>
					Know
				</Text>
				{instance?.name !== null && instance?.name !== undefined && (
					<Badge variant="light" color="gray" size="sm" visibleFrom="sm" title={instance.linked ? "This instance; its link endpoint is attached" : "This instance; no link endpoint is attached"}>
						{instance.name}
					</Badge>
				)}
			</Group>
			<Group gap="xs" wrap="nowrap">
				<UnstyledButton onClick={spotlight.open} aria-label="Search anything">
					<Group
						gap="xs"
						px="sm"
						py={6}
						wrap="nowrap"
						visibleFrom="xs"
						style={theme => ({
							border: `1px solid light-dark(${theme.colors.gray[3]}, ${theme.colors.dark[4]})`,
							borderRadius: theme.radius.md,
							minWidth: 220,
						})}
					>
						<IconSearch size={15} opacity={0.6} />
						<Text size="sm" c="dimmed">
							Search anything
						</Text>
						<Kbd size="xs" ml="auto">
							⌘K
						</Kbd>
					</Group>
				</UnstyledButton>
				<ActionIcon variant="subtle" color="gray" onClick={spotlight.open} hiddenFrom="xs" aria-label="Search">
					<IconSearch size={18} />
				</ActionIcon>
				<SchemeToggle />
				<Who name={name} handle={handle} />
			</Group>
		</Group>
	);
}

function SchemeToggle() {
	const { setColorScheme } = useMantineColorScheme();
	// What is on the screen, not what is configured: `auto` has to flip to the other one, not to itself.
	const dark = useComputedColorScheme("light") === "dark";
	return (
		<Tooltip label={dark ? "Light" : "Dark"}>
			<ActionIcon variant="subtle" color="gray" onClick={() => setColorScheme(dark ? "light" : "dark")} aria-label="Colour scheme">
				{dark ? <IconSun size={18} /> : <IconMoon size={18} />}
			</ActionIcon>
		</Tooltip>
	);
}

/** Who you are: this instance's one person, whom knowd names. There is nobody else here to be. */
function Who({ name, handle }: { name: string; handle: string }) {
	return (
		<Group gap="xs" wrap="nowrap" title={`This instance is yours: you are ${handle}. To rename yourself, use Rename on your card under Agents`}>
			<Box className="avatar user" aria-hidden="true">
				{name.slice(0, 1).toUpperCase()}
			</Box>
			<Text size="sm" visibleFrom="sm">
				{handle}
			</Text>
		</Group>
	);
}

/** The command palette: the pages, and what the daemon finds for what is typed. */
const LIMIT = 6;

function Palette() {
	const [query, setQuery] = useState("");
	// The daemon is asked only for what the person stopped typing.
	const [settled] = useDebouncedValue(query.trim(), 250);
	const found = useSpotlightSearch(settled);
	const offline = useConnectionState().status !== "online";
	const pages = useMemo(
		() => ({
			group: "Pages",
			// The inbox is a pane of Messaging rather than a page of its own, and is named here so
			// that looking for it still goes there.
			actions: [
				...GROUPS.flatMap(group =>
					group.items.map(item => ({
						id: `page-${item.label}`,
						label: item.label,
						description: group.title,
						onClick: () => go(item.href),
					})),
				),
				{ id: "page-Inbox", label: "Inbox", description: "Day to day", onClick: () => go(placeHref("inbox")) },
			],
		}),
		[],
	);
	// `limit` is a total across groups, so each group is cut itself: otherwise one letter fills it
	// with pages and the entries and tasks knowd found never show.
	const lowered = query.trim().toLowerCase();
	const shownPages = { ...pages, actions: pages.actions.filter(action => lowered === "" || action.label.toLowerCase().includes(lowered)) };
	const groups: SpotlightActionGroupData[] = [shownPages, ...found]
		.map(group => ({ ...group, actions: group.actions.slice(0, LIMIT) }))
		.filter(group => group.actions.length > 0);
	return (
		<Spotlight
			actions={groups}
			query={query}
			onQueryChange={setQuery}
			shortcut="mod + K"
			// ⌘K is a chord no text field consumes, and the page's own search boxes are where the hands
			// already are: the palette opens from them too, rather than being inert exactly there.
			tagsToIgnore={[]}
			triggerOnContentEditable
			nothingFound={offline ? "knowd is unreachable; only the pages are listed." : "Nothing matches that."}
			highlightQuery
			// What the daemon matched it matched on more than the label (a description, a body), so
			// Spotlight must not filter those again; the pages are filtered here, by their names.
			// Its own `limit` is a total across groups, which would fill with pages: each group is
			// cut to `LIMIT` instead.
			filter={(_query, actions) => actions}
			searchProps={{
				leftSection: <IconSearch size={18} />,
				placeholder: "Go to a page, an entry, a task, a channel or an agent…",
				// Spotlight highlights nothing until an arrow key is pressed, so Enter would do
				// nothing on the results the daemon returned. It takes the first one, as a palette does.
				onKeyDown: event => {
					if (event.key !== "Enter" || event.defaultPrevented) return;
					if (document.querySelector("[data-selected] button, button[data-selected]") !== null) return;
					const first = document.querySelector<HTMLButtonElement>("button[class*='Spotlight-action']");
					if (first === null) return;
					event.preventDefault();
					first.click();
				},
			}}
		/>
	);
}

/** Entries, tasks, channels and principals matching `text`, each group left out while it is empty. */
function useSpotlightSearch(text: string): SpotlightActionGroupData[] {
	const { connection } = useKnowd();
	const { status } = useConnectionState();
	const online = status === "online";
	const [found, setFound] = useState<SpotlightActionGroupData[]>([]);
	const channels = useChannels().data ?? [];
	const principals = usePrincipals(text).data ?? [];
	useEffect(() => {
		if (!online || text === "") {
			setFound([]);
			return;
		}
		let current = true;
		void (async () => {
			const [entries, tasks] = await Promise.all([
				connection.request({ op: "entry.query", text, limit: 8 }),
				connection.request({ op: "task.list", text, status: "all", limit: 8 }),
			]);
			if (!current) return;
			setFound([
				{
					group: "Entries",
					actions: entries.map(entry => ({
						id: `entry-${entry.id}`,
						// A restricted entry comes back as a stub, which has no title.
						label: "title" in entry ? entry.title : `Restricted entry ${entry.id.slice(0, 8)}`,
						description: entry.topic,
						onClick: () => go(entryHref(entry.id)),
					})),
				},
				{
					group: "Tasks",
					actions: tasks.map(task => ({ id: `task-${task.id}`, label: task.title, description: task.status, onClick: () => go(taskHref(task.id)) })),
				},
			]);
		})().catch(() => {
			// A failed request is a lost connection or a refusal; the palette simply shows no results.
			if (current) setFound([]);
		});
		return () => {
			current = false;
		};
	}, [connection, online, text]);
	const lowered = text.toLowerCase();
	const matching = text === "" ? [] : channels.filter(channel => channel.name.toLowerCase().includes(lowered));
	const groups: SpotlightActionGroupData[] = [
		...found,
		{
			group: "Channels",
			actions: matching.slice(0, 8).map(channel => ({
				id: `channel-${channel.name}`,
				label: channel.name,
				description: channel.kind === "direct" ? "direct" : (channel.description ?? "topic channel"),
				onClick: () => go(channelHref(channel.name)),
			})),
		},
		{
			group: "Agents & people",
			actions: (text === "" ? [] : principals.slice(0, 8)).map(principal => ({
				id: `principal-${principal.id}`,
				label: principal.handle,
				description: principal.online ? "online" : "offline",
				// The directory has no page per principal: it is narrowed to them, by the filter that
				// names a person (`owner`) or an agent (`agent`).
				onClick: () => go(placeHref("agents", [], principal.kind === "user" ? { owner: principal.id } : { agent: principal.id })),
			})),
		},
	];
	// Offline the daemon answers nothing, but its last answers are still cached (`keepPreviousData`),
	// and listing people and channels that may since have gone would be a lie: only the pages remain.
	if (!online) return [];
	return groups.filter(group => group.actions.length > 0);
}

/**
 * Before the page can connect: knowd is not answering, or answers that this instance has no owner
 * yet. There is nothing to choose here but the owner of an instance that has none.
 */
function Unowned({ owner }: { owner: Exclude<Owner, { state: "owner" }> }) {
	// knowd answers from the address the page came from, in milliseconds: anything said while the
	// first answer is awaited would only flash.
	if (owner.state === "asking") return null;
	return (
		<main className="welcome legacy">
			<h1>Know</h1>
			{owner.state === "unreachable" ? (
				<>
					<p>
						This page cannot reach knowd, so it cannot tell whose instance this is. It keeps asking: when knowd answers, the
						page goes on by itself.
					</p>
					<p className="problem" role="alert">
						{owner.error}
					</p>
				</>
			) : (
				<Claim people={owner.people} />
			)}
		</main>
	);
}

/**
 * Whose instance this is, settled from the page.
 *
 * An instance nobody has used is claimed by naming its person. One whose database holds people
 * from before an instance had one is claimed by choosing between those people and nothing else:
 * knowd refuses any other name there, because a new name would add a person to choose between
 * rather than choose one — which is what this page used to do, once per attempt, and then show
 * the same form again.
 *
 * Either way the choice is one click, and nothing of anybody's is written to before it: the page
 * has no connection at all until a name is chosen, and choosing connects as that person and tells
 * knowd (`owner.set`). Their principal, what they recorded and what they wrote are untouched.
 */
function Claim({ people }: { people: string[] }) {
	const { connection } = useKnowd();
	const { status, error } = useConnectionState();
	const [choice, setChoice] = useState<string | null>(null);
	const [refusal, setRefusal] = useState<string | null>(null);
	useEffect(() => {
		if (choice !== null) connection.identify(sessionId(), choice);
	}, [choice, connection]);
	useEffect(() => {
		// `owner.set` needs a session, so it waits for the handshake the line above started. Saying
		// it again on a reconnect is harmless: the owner is settled by then and knowd answers it.
		if (choice === null || status !== "online") return;
		let left = false;
		connection.request({ op: "owner.set", name: choice }).then(
			set => {
				if (!left) ownerIs(set.owner.name);
			},
			(err: unknown) => {
				if (left) return;
				setRefusal(err instanceof Error ? err.message : String(err));
				setChoice(null);
			},
		);
		return () => {
			left = true;
		};
	}, [choice, connection, status]);
	// A refused `hello` leaves the connection retrying under that name; the page says why and lets
	// another be chosen rather than waiting for a handshake that will not come.
	const waiting = choice !== null && status !== "offline";
	const trouble = refusal ?? (choice !== null && status === "offline" ? error : null);
	const said =
		trouble === null ? null : (
			<p className="problem" role="alert">
				{trouble}
			</p>
		);
	if (people.length === 0) {
		return (
			<>
				<p>
					This instance has no owner yet. A Know instance belongs to one person: the name you enter becomes its owner, and
					everything recorded, posted and assessed here is recorded under it.
				</p>
				<p className="hint">
					Usually <code className="mono">know setup</code> settles this on the machine running knowd, from your{" "}
					<code className="mono">user.name</code>, so that the browser and the CLI are the same person.
				</p>
				{said}
				<NameForm onSubmit={setChoice} busy={waiting} />
			</>
		);
	}
	return (
		<>
			<p>
				This instance has no owner yet, and its database holds {count(people.length, "person", "people")} from before an instance had
				one. Choose which of them it belongs to. The others are left exactly as they are — what they recorded, wrote and
				assessed stays theirs — but from then on this instance is the one you choose, and nothing connects here as anybody
				else.
			</p>
			<div className="actions">
				{people.map(name => (
					<button
						key={name}
						type="button"
						disabled={waiting}
						onClick={() => {
							setRefusal(null);
							setChoice(name);
						}}
					>
						{`This instance is ${name}'s`}
					</button>
				))}
			</div>
			<p className="hint">
				The same choice on the machine running knowd is <code className="mono">know owner &lt;name&gt;</code>, which also
				lists the other people's agents to take on. A name that is none of these is refused until one of them is chosen,
				so that trying one adds nobody.
			</p>
			{waiting ? <p className="hint">{`Connecting as ${choice}…`}</p> : said}
		</>
	);
}

/**
 * Names the owner of an instance that has none: the first person to connect settles whose it is.
 * `busy` while that connection is being made, so that a second name cannot be sent after the
 * first.
 */
function NameForm({ onSubmit, busy }: { onSubmit(name: string): void; busy: boolean }) {
	const [name, setName] = useState("");
	const problem = nameProblem(name);
	return (
		<form
			className="name-form"
			onSubmit={event => {
				event.preventDefault();
				if (problem === null) onSubmit(name);
			}}
		>
			<label>
				Name
				<input
					value={name}
					onChange={event => setName(event.target.value.toLowerCase())}
					maxLength={SLUG_MAX}
					placeholder="e.g. sam"
					spellCheck={false}
					autoCapitalize="off"
					autoComplete="off"
					autoFocus
				/>
			</label>
			{name !== "" && problem !== null ? (
				<p className="problem" role="alert">
					{problem}
				</p>
			) : (
				<p className="hint">
					{name === ""
						? "Lowercase letters, digits, `.`, `_` and `-`."
						: `This instance will be ${principalHandle({ kind: "user", name })}'s.`}
				</p>
			)}
			<div className="actions">
				<button type="submit" disabled={problem !== null || busy}>
					Become the owner
				</button>
			</div>
		</form>
	);
}
