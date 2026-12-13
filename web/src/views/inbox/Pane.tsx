/**
 * The inbox as Messaging shows it: the right pane, chosen from the top of the conversation list, at
 * `#/inbox[?state=all]`. One item per conversation in which someone wrote to the person and waits
 * for an answer. Mantine throughout, so it wears no `.legacy` wrapper and needs no stylesheet of
 * its own.
 */
import { asksPerson, type Handoff, type InboxItem, isKnowdPrincipal, noticeTitle, type RequestInput } from "@know/protocol";
import {
	Anchor,
	Badge,
	Box,
	Button,
	Card,
	Group,
	Menu,
	Radio,
	ScrollArea,
	Stack,
	Text,
	Textarea,
	TextInput,
	Title,
} from "@mantine/core";
import { IconDotsVertical } from "@tabler/icons-react";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { useResolved } from "../../address.tsx";
import { Prose } from "../../boundary.tsx";
import { useHandles, usePrincipals } from "../../data.ts";
import { count } from "../../format.ts";
import { nameProblem, SLUG_MAX } from "../../identity.ts";
import { useConnectionState, useKnowd } from "../../knowd.tsx";
import { channelHref } from "../../route.ts";
import { homeName, principalRole, Time } from "../../ui.tsx";
import { Avatar } from "../channels/people.tsx";
import { type ChannelsPlace, inboxHref } from "../channels/place.ts";
// The Mantine pieces step 2 built for the Tasks view; shared rather than written twice.
import { AssigneeField, Fault, QueryState } from "../tasks/parts.tsx";
import { useHandoffs, useInbox, useInboxChanged } from "./queries.ts";
import { type BlockTerms, BlockTermsFields, DAY_BLOCK, termsRequest } from "./terms.tsx";

type DismissRequest = Extract<RequestInput, { op: "inbox.dismiss" }>;
type HandRequest = Extract<RequestInput, { op: "inbox.hand" }>;
type BlockWhat = NonNullable<DismissRequest["block"]>["what"];
type Act = "respond" | "hand" | "block";

const BODY_MAX = 8000;
const PROMPT_MAX = 4000;
const CWD_MAX = 1000;
const STATE_LABELS: Record<InboxItem["state"], string> = {
	new: "waits for you",
	answered: "answered",
	dismissed: "set aside",
	handed: "handed to an agent",
};
/** The colour each state is shown in, the one the other statuses of the page use. */
const STATE_COLOURS: Record<InboxItem["state"], string> = { new: "yellow", answered: "teal", dismissed: "gray", handed: "teal" };

/** `waiting`: how many items wait for an answer, the count the conversation list and the sidebar show. */
export function InboxPane({ place, waiting }: { place: ChannelsPlace; waiting: number }) {
	const all = place.inboxAll;
	const inbox = useInbox(all ? "all" : "open");
	// Under "Waiting" only what asks: a shown item is open, but it waits for nobody, and the count
	// beside the page is taken the same way.
	const items = (inbox.data ?? []).filter(item => all || asksPerson(item));
	const handoffs = useHandoffs(items.some(item => item.handoff !== null));
	return (
		<Stack h="100%" gap={0} style={{ minHeight: 0 }}>
			<Group
				component="header"
				gap="sm"
				px="md"
				py="xs"
				wrap="nowrap"
				style={{ flex: "none", borderBottom: "1px solid var(--mantine-color-default-border)" }}
			>
				<Title order={3} fz="md" style={{ flex: "none" }}>
					Inbox
				</Title>
				{waiting > 0 && (
					<Badge size="sm" circle={waiting < 10} title={count(waiting, "conversation")}>
						{waiting > 99 ? "99+" : waiting}
					</Badge>
				)}
				{/* Links rather than a segmented control: each state is an address of its own. */}
				<Group gap={0} role="navigation" aria-label="Which items" ml="auto" wrap="nowrap">
					<Button variant={all ? "default" : "filled"} size="compact-sm" radius={0} component="a" href={inboxHref(place, false)}>
						Waiting
					</Button>
					<Button variant={all ? "filled" : "default"} size="compact-sm" radius={0} component="a" href={inboxHref(place, true)}>
						All
					</Button>
				</Group>
			</Group>
			<ScrollArea flex={1} p="md" style={{ minHeight: 0 }}>
				<Stack gap="md" maw={900}>
					<Text size="sm" c="dimmed" maw="80ch">
						When someone writes to you directly, the conversation waits here until you answer it, set it aside or hand it to an
						agent. A message sent to you as a person arrives on every instance of yours; what you do with it on one is done on
						all of them.
					</Text>
					<QueryState query={inbox} empty={items.length === 0 && (all ? "Nothing has arrived for you yet." : "Nothing waits for you.")} />
					{/* What the last request answered, while the next one is on its way. */}
					<Stack gap="md" opacity={inbox.isPlaceholderData ? 0.55 : 1}>
						{items.map(item => (
							<ItemCard key={item.id} item={item} handoff={handoffs.data?.find(known => known.id === item.handoff)} />
						))}
					</Stack>
				</Stack>
			</ScrollArea>
		</Stack>
	);
}

function ItemCard({ item, handoff }: { item: InboxItem; handoff: Handoff | undefined }) {
	const { connection } = useKnowd();
	const changed = useInboxChanged();
	const handles = useHandles();
	const me = useConnectionState().principal?.id;
	const [act, setAct] = useState<Act | null>(null);
	const dismiss = useMutation({
		mutationFn: () => connection.request({ op: "inbox.dismiss", id: item.id }),
		onSuccess: changed,
	});
	const { from, last } = item;
	// A notice is this instance speaking: nothing reads an answer to it, there is no sender to
	// block, and handing it on would ask an agent to answer knowd.
	const notice = isKnowdPrincipal(from);
	// Open items the rule only shows are acted on here like any other; what they do not do is wait.
	const open = item.state === "new";
	const waiting = open && asksPerson(item);
	const toggle = (next: Act) => setAct(current => (current === next ? null : next));
	return (
		<Card component="article">
			<Stack gap="xs">
				<Group gap="sm" align="center" wrap="wrap">
					<Avatar principal={from} small />
					<Text size="sm" fw={600} ff={notice ? undefined : "monospace"}>
						{notice ? noticeTitle(last.body) : from.handle}
					</Text>
					<Text size="xs" c="dimmed">
						{principalRole(from, handles)}
					</Text>
					{/* `principalRole` names the instance only where it does not name an owner, and who wrote
					    from where is what decides whether an item is answered at all. */}
					{homeName(from) !== null && (
						<Badge size="xs" variant="light" color="indigo" tt="none">
							on {homeName(from)}
						</Badge>
					)}
					{item.for.id !== me && (
						<Text size="xs" c="dimmed">
							to{" "}
							<Text span inherit fw={600} ff="monospace">
								{item.for.handle}
							</Text>
						</Text>
					)}
					<Text size="xs" c="dimmed">
						{count(item.messages, "message")}
					</Text>
					<Time at={item.updated_at} />
					<Badge size="sm" variant="light" color={waiting ? STATE_COLOURS.new : open ? "gray" : STATE_COLOURS[item.state]} tt="none" ml="auto">
						{waiting ? STATE_LABELS.new : open ? "shown, not waiting" : STATE_LABELS[item.state]}
					</Badge>
				</Group>
				<Box style={{ overflowWrap: "anywhere" }}>
					{last.created_by.id !== from.id && (
						<Text span size="sm" fw={600}>
							{last.created_by.handle}:{" "}
						</Text>
					)}
					{last.body !== "" ? (
						<Prose text={last.body} />
					) : (
						<Text span size="sm">
							{last.entry !== null ? "Shared a knowledge entry." : "An empty message."}
						</Text>
					)}
				</Box>
				{item.state === "handed" && <Handed item={item} handoff={handoff} />}
				<Group gap="sm" align="center" wrap="wrap">
					{open &&
						(notice ? (
							<Button
								size="compact-sm"
								variant="default"
								disabled={dismiss.isPending}
								onClick={() => dismiss.mutate()}
								title="Sets the notice aside: it stops waiting for you. What it says happened stands."
							>
								Dismiss
							</Button>
						) : (
							<>
								<Button size="compact-sm" aria-expanded={act === "respond"} onClick={() => toggle("respond")}>
									Respond
								</Button>
								{/* The rest on demand: one card offers one obvious answer, the others are a menu away. */}
								<Menu position="bottom-start" withinPortal>
									<Menu.Target>
										<Button variant="default" size="compact-sm" leftSection={<IconDotsVertical size={14} />}>
											More
										</Button>
									</Menu.Target>
									<Menu.Dropdown>
										<Menu.Item onClick={() => toggle("hand")}>Hand to an agent</Menu.Item>
										<Menu.Item
											disabled={dismiss.isPending}
											onClick={() => dismiss.mutate()}
											title="Sets it aside without answering. The sender is not told. A later message from them opens a new item."
										>
											Dismiss
										</Menu.Item>
										<Menu.Item color="red" onClick={() => toggle("block")}>
											Block the sender
										</Menu.Item>
									</Menu.Dropdown>
								</Menu>
							</>
						))}
					<Anchor size="sm" href={channelHref(item.channel)}>
						Open the conversation
					</Anchor>
				</Group>
				<Fault error={dismiss.error} />
				{open && act === "respond" && <RespondForm item={item} onDone={() => setAct(null)} />}
				{open && act === "hand" && <HandForm item={item} onDone={() => setAct(null)} />}
				{open && act === "block" && <BlockForm item={item} onDone={() => setAct(null)} />}
			</Stack>
		</Card>
	);
}

/** Where a handed item went, and for a new session what became of starting it. */
function Handed({ item, handoff }: { item: InboxItem; handoff: Handoff | undefined }) {
	const failed = item.handed_to === null && handoff?.status === "failed";
	return (
		<Text size="sm" c={failed ? "red" : "dimmed"}>
			{item.handed_to !== null ? (
				<>
					Handed to{" "}
					<Text span inherit fw={600} ff="monospace">
						{item.handed_to.handle}
					</Text>
					.
				</>
			) : handoff === undefined || handoff.status === "pending" ? (
				"Handed to a new session, which no host has started yet. A component on your machine that starts sessions has to be running for that."
			) : handoff.status === "claimed" ? (
				`Handed to a new session, which ${handoff.host ?? "a host"} is starting.`
			) : handoff.status === "failed" ? (
				`The new session could not be started: ${handoff.error ?? "no reason was given"}.`
			) : (
				"Handed to a new session, which was started."
			)}
			{item.prompt !== null && <> Your instruction: {item.prompt}</>}
		</Text>
	);
}

/** What an action asks for, under the buttons that opened it. */
function ActForm({ children, onSubmit }: { children: React.ReactNode; onSubmit(): void }) {
	return (
		<Stack
			component="form"
			gap="sm"
			maw={640}
			pt="xs"
			style={{ borderTop: "1px solid var(--mantine-color-default-border)" }}
			onSubmit={(event: React.FormEvent) => {
				event.preventDefault();
				onSubmit();
			}}
		>
			{children}
		</Stack>
	);
}

function RespondForm({ item, onDone }: { item: InboxItem; onDone(): void }) {
	const { connection } = useKnowd();
	const changed = useInboxChanged();
	const [body, setBody] = useState("");
	const text = body.trim();
	const respond = useMutation({
		mutationFn: () => connection.request({ op: "inbox.respond", id: item.id, body: text }),
		onSuccess: () => {
			changed();
			onDone();
		},
	});
	return (
		<ActForm
			onSubmit={() => {
				if (text !== "" && !respond.isPending) respond.mutate();
			}}
		>
			<Textarea
				label="Your answer, posted in the conversation as you"
				autosize
				minRows={3}
				maxRows={12}
				maxLength={BODY_MAX}
				value={body}
				onChange={event => setBody(event.currentTarget.value)}
				autoFocus
			/>
			<Group gap="sm" wrap="wrap">
				<Button type="submit" disabled={text === "" || respond.isPending}>
					Send
				</Button>
				<Button variant="subtle" onClick={onDone}>
					Cancel
				</Button>
			</Group>
			<Fault error={respond.error} />
		</ActForm>
	);
}

function HandForm({ item, onDone }: { item: InboxItem; onDone(): void }) {
	const { connection } = useKnowd();
	const changed = useInboxChanged();
	const [fresh, setFresh] = useState(false);
	/** The agent as typed or picked: an address, a handle or an id. */
	const [to, setTo] = useState("");
	const [project, setProject] = useState("");
	const [cwd, setCwd] = useState("");
	const [prompt, setPrompt] = useState("");
	const resolving = useResolved(fresh ? "" : to);
	const directory = usePrincipals("").data ?? [];
	// This instance's agents first: they are the ones a session of the person's is likely to be.
	const agents = directory
		.filter(principal => principal.kind === "agent" && principal.id !== item.from.id)
		.sort((a, b) => Number(a.home !== null) - Number(b.home !== null) || Number(b.online) - Number(a.online) || a.handle.localeCompare(b.handle));
	const agent = resolving.found?.principal;
	const problem = fresh
		? project !== ""
			? nameProblem(project)
			: null
		: agent === undefined
			? "Choose the agent."
			: agent.kind !== "agent"
				? "That is a person. An item is handed to an agent."
				: null;
	const hand = useMutation({
		mutationFn: () => {
			const req: HandRequest = { op: "inbox.hand", id: item.id };
			if (!fresh && agent !== undefined) req.to = agent.id;
			if (fresh && (project !== "" || cwd.trim() !== "")) {
				req.session = {};
				if (project !== "") req.session.project = project;
				if (cwd.trim() !== "") req.session.cwd = cwd.trim();
			}
			if (prompt.trim() !== "") req.prompt = prompt.trim();
			return connection.request(req);
		},
		onSuccess: () => {
			changed();
			onDone();
		},
	});
	return (
		<ActForm
			onSubmit={() => {
				if (problem === null && !hand.isPending) hand.mutate();
			}}
		>
			<Radio.Group
				label="Who deals with it"
				value={fresh ? "fresh" : "existing"}
				onChange={value => setFresh(value === "fresh")}
				name={`inbox-hand-${item.id}`}
			>
				<Stack gap={6} mt={6}>
					<Radio value="existing" label="An agent that exists" />
					<Radio value="fresh" label="A new session" />
				</Stack>
			</Radio.Group>
			{fresh ? (
				<>
					<Text size="sm" c="dimmed">
						knowd cannot start sessions itself. It records the hand-off, and the component on your machine that starts sessions picks it
						up; until one is running, the hand-off waits. The session is given who wrote, what they wrote, your instruction and how to
						answer.
					</Text>
					<TextInput
						label="Project the session works in (optional; otherwise the host chooses)"
						value={project}
						onChange={event => setProject(event.currentTarget.value.trim().toLowerCase())}
						maxLength={SLUG_MAX}
						spellCheck={false}
						autoCapitalize="off"
						autoComplete="off"
						styles={{ input: { fontFamily: "var(--mantine-font-family-monospace)" } }}
					/>
					<TextInput
						label="Directory to start it in, on the host (optional)"
						value={cwd}
						onChange={event => setCwd(event.currentTarget.value)}
						maxLength={CWD_MAX}
						spellCheck={false}
						autoComplete="off"
						styles={{ input: { fontFamily: "var(--mantine-font-family-monospace)" } }}
					/>
				</>
			) : (
				<AssigneeField
					label="Agent: pick one below, or type part of its handle or its address"
					description="The agent is sent the conversation and your instruction by direct message."
					value={to}
					onChange={setTo}
					resolving={resolving}
					offered={agents}
					autoFocus
				/>
			)}
			<Textarea
				label="What it should do with it (optional)"
				autosize
				minRows={2}
				maxRows={10}
				maxLength={PROMPT_MAX}
				value={prompt}
				onChange={event => setPrompt(event.currentTarget.value)}
			/>
			<Group gap="sm" wrap="wrap">
				<Button type="submit" disabled={problem !== null || hand.isPending}>
					Hand over
				</Button>
				<Button variant="subtle" onClick={onDone}>
					Cancel
				</Button>
				{problem !== null && (fresh || to.trim() !== "") && !resolving.waiting && resolving.problem === null && (
					<Text size="xs" c="red">
						{problem}
					</Text>
				)}
			</Group>
			<Fault error={hand.error} />
		</ActForm>
	);
}

function BlockForm({ item, onDone }: { item: InboxItem; onDone(): void }) {
	const { connection } = useKnowd();
	const changed = useInboxChanged();
	const handles = useHandles();
	const [what, setWhat] = useState<BlockWhat>("principal");
	const [terms, setTerms] = useState<BlockTerms>(DAY_BLOCK);
	const { from } = item;
	const home = homeName(from);
	const owner = from.kind === "user" ? from.handle : from.owner === null ? undefined : handles[from.owner];
	const block = useMutation({
		mutationFn: () => connection.request({ op: "inbox.dismiss", id: item.id, block: { what, ...termsRequest(terms) } }),
		onSuccess: () => {
			changed();
			onDone();
		},
	});
	const choices: { what: BlockWhat; label: string }[] = [
		{ what: "principal", label: `Only ${from.handle}` },
		{
			what: "person",
			label:
				from.kind === "user"
					? `${from.handle} as a person: all their instances and every agent that works for them`
					: `The person it works for${owner === undefined ? "" : ` (${owner})`}: all their instances and every agent that works for them`,
		},
	];
	if (home !== null) choices.push({ what: "instance", label: `The whole instance ${home}: everyone and everything on it` });
	return (
		<ActForm
			onSubmit={() => {
				if (!block.isPending) block.mutate();
			}}
		>
			<Radio.Group
				label="Whom to block"
				value={what}
				onChange={value => setWhat(value as BlockWhat)}
				name={`inbox-block-${item.id}`}
			>
				<Stack gap={6} mt={6}>
					{choices.map(choice => (
						<Radio key={choice.what} value={choice.what} label={choice.label} />
					))}
				</Stack>
			</Radio.Group>
			<BlockTermsFields terms={terms} onChange={setTerms} />
			<Text size="sm" c="dimmed">
				This sets the item aside and blocks the sender. Whatever a blocked sender sends to this instance is refused before it reaches
				anyone, and logged; they are told they are blocked. Lift a block under Config, Blocks.
			</Text>
			<Group gap="sm" wrap="wrap">
				<Button type="submit" color="red" disabled={block.isPending}>
					Dismiss and block
				</Button>
				<Button variant="subtle" onClick={onDone}>
					Cancel
				</Button>
			</Group>
			<Fault error={block.error} />
		</ActForm>
	);
}
