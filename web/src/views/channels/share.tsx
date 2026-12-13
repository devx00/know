/**
 * Knowledge entries in conversations: sending one, attaching one to a message, the card a message
 * shows, and where an entry was shared. Mantine throughout, so it carries no stylesheet of its own.
 * The Knowledge view uses these too, and Mantine's components keep their own look inside `.legacy`.
 */
import type { EntryDetail, EntryResult, Message, RequestInput } from "@know/protocol";
import {
	Anchor,
	Badge,
	Box,
	Button,
	Checkbox,
	CloseButton,
	Group,
	Paper,
	ScrollArea,
	Stack,
	Text,
	Textarea,
	TextInput,
	UnstyledButton,
} from "@mantine/core";
import { keepPreviousData, useMutation, useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { preview } from "../../boundary.tsx";
import { SHARED_LIMIT, useChannelChanged, useChannels, useEntry, useEntryShared, useHandles, usePrincipals } from "../../data.ts";
import { count } from "../../format.ts";
import { useConnectionState, useKnowd } from "../../knowd.tsx";
import { channelHref, entryHref } from "../../route.ts";
import { isNote, NoteMark, Score, Time } from "../../ui.tsx";
import { CLOSENESS } from "../knowledge/place.ts";
import { entryLabel } from "../knowledge/queries.ts";
// The Mantine pieces step 2 built for the Tasks view; shared rather than written twice.
import { Fault, QueryState } from "../tasks/parts.tsx";
import { Avatar, ConversationAvatar, conversationMatches, conversationTitle, principalLabel, RoleText, unknownTitle } from "./people.tsx";

type QueryRequest = Extract<RequestInput, { op: "entry.query" }>;

/** The most `channel.post` takes. */
const BODY_MAX = 8000;
/** The most `entry.query` takes as `text` and as `semantic`. */
const TEXT_MAX = 500;
const SEMANTIC_MAX = 1000;
/** How many entries the attach search lists. */
const PICK_LIMIT = 8;
/** How much of an entry's content a card shows when it has no summary. */
const EXCERPT_MAX = 280;
/** How tall a list of things to pick from grows before it scrolls. */
const OPTIONS_MAX = 240;

function useMe(): string | null {
	return useConnectionState().principal?.id ?? null;
}

/** The start of what an entry says: its summary, or else the text among its data. */
function excerpt(entry: EntryDetail): string | null {
	if (entry.summary !== null) return entry.summary;
	const text = Object.values(entry.data)
		.filter((value): value is string => typeof value === "string" && value.trim() !== "")
		.join(" · ");
	if (text === "") return null;
	return text.length > EXCERPT_MAX ? `${text.slice(0, EXCERPT_MAX).trimEnd()}…` : text;
}

/** The entry a message shares, inside its bubble. A reader outside the entry's scope sees what its stub allows. */
export function EntryCard({ id }: { id: string }) {
	const detail = useEntry(id, null);
	const entry = detail.data;
	const text = entry === undefined ? null : entry.restricted ? entry.summary : excerpt(entry);
	return (
		<Paper
			withBorder
			p="xs"
			mt={4}
			bg="var(--mantine-color-body)"
			c="var(--mantine-color-text)"
			style={{
				minWidth: "min(260px, 100%)",
				maxWidth: 440,
				borderLeft: "3px solid var(--mantine-primary-color-filled)",
				overflowWrap: "anywhere",
			}}
		>
			<Stack gap={3}>
				<QueryState query={detail} />
				{entry && (
					<>
						<Text size="sm" fw={600}>
							{entry.restricted ? "Restricted entry" : entry.title}
						</Text>
						<Group gap={8} align="baseline" wrap="wrap">
							{isNote(entry) ? <NoteMark resolved={entry.retired} /> : <Badge size="xs" variant="light" color="gray" tt="none">{entry.type}</Badge>}
							<Badge size="xs" variant="light" color="indigo" tt="none">
								{entry.topic}
							</Badge>
							{entry.retired && !isNote(entry) && (
								<Badge size="xs" variant="outline" color="gray" tt="none">
									retired
								</Badge>
							)}
							{entry.restricted && (
								<Badge
									size="xs"
									variant="outline"
									color="gray"
									tt="none"
									title="Outside your scope: its title and data cannot be read. Access can be requested from the entry."
								>
									restricted
								</Badge>
							)}
						</Group>
						{text !== null && (
							<Text size="sm" lineClamp={4}>
								{text}
							</Text>
						)}
						<Score score={entry} terse />
					</>
				)}
				<Anchor href={entryHref(id)} size="xs" fw={600}>
					Open the entry
				</Anchor>
			</Stack>
		</Paper>
	);
}

/** What stands for a message that shares an entry and says nothing itself. */
export function SharedTitle({ id }: { id: string }) {
	const entry = useEntry(id, null).data;
	return <>{entry ? `Shared: ${entryLabel(entry)}` : "Shared an entry"}</>;
}

/** Where a sent entry went. */
interface Sent {
	name: string;
	title: string;
}

/** A conversation to send an entry to, or a principal to open one with. */
type Destination = { kind: "channel"; name: string; title: string } | { kind: "principal"; id: string; title: string };

export function SendToChannel({ entry }: { entry: string }) {
	const [open, setOpen] = useState(false);
	const [sent, setSent] = useState<Sent | null>(null);
	return (
		<Stack gap="xs" my="xs">
			<Group gap="sm" wrap="wrap">
				<Button variant="default" size="compact-sm" w="fit-content" aria-expanded={open} onClick={() => setOpen(!open)}>
					{open ? "Cancel sending" : "Send to channel"}
				</Button>
				{sent !== null && !open && (
					<Text size="sm" role="status">
						Sent to <Anchor href={channelHref(sent.name)}>{sent.title}</Anchor>.
					</Text>
				)}
			</Group>
			{open && (
				<SendForm
					entry={entry}
					onSent={where => {
						setSent(where);
						setOpen(false);
					}}
				/>
			)}
		</Stack>
	);
}

function SendForm({ entry, onSent }: { entry: string; onSent(where: Sent): void }) {
	const { connection } = useKnowd();
	const me = useMe();
	const changed = useChannelChanged();
	const channels = useChannels();
	const [text, setText] = useState("");
	const [to, setTo] = useState<Destination | null>(null);
	const [comment, setComment] = useState("");
	const directory = usePrincipals(text);
	const handles = useHandles();
	const words = text.toLowerCase().split(/\s+/).filter(word => word !== "");
	const conversations = (channels.data ?? []).filter(summary => !summary.restricted && conversationMatches(summary, words, handles));
	const principals = (directory.data ?? []).filter(principal => principal.id !== me);
	const send = useMutation({
		mutationFn: async (destination: Destination): Promise<Sent> => {
			let where: Sent;
			if (destination.kind === "channel") where = { name: destination.name, title: destination.title };
			else {
				const summary = await connection.request({ op: "channel.direct", with: [destination.id] });
				changed(summary);
				where = { name: summary.name, title: conversationTitle(summary, me) };
			}
			// The message itself comes back as activity, which alone adds it to the conversation.
			await connection.request({ op: "channel.post", channel: where.name, body: comment.trim(), entry });
			return where;
		},
		onSuccess: onSent,
	});
	return (
		<Paper
			component="form"
			withBorder
			p="sm"
			maw={560}
			onSubmit={(event: React.FormEvent) => {
				event.preventDefault();
				if (to !== null && !send.isPending) send.mutate(to);
			}}
		>
			<Stack gap="xs">
				{to !== null ? (
					<Group gap="xs" align="center" wrap="wrap">
						<Text size="xs" c="dimmed">
							To
						</Text>
						<Badge
							size="lg"
							variant="light"
							tt="none"
							rightSection={<CloseButton size={14} aria-label="Choose another" onClick={() => setTo(null)} />}
						>
							{to.title}
						</Badge>
						{to.kind === "principal" && (
							<Text size="xs" c="dimmed">
								in your direct conversation, opened if there is none yet
							</Text>
						)}
					</Group>
				) : (
					<>
						<TextInput
							type="search"
							value={text}
							onChange={event => setText(event.currentTarget.value)}
							placeholder="Find a conversation, a person or an agent"
							aria-label="Where to send it"
							maxLength={200}
							autoFocus
						/>
						<Paper withBorder p={0}>
							<ScrollArea.Autosize mah={OPTIONS_MAX}>
								<Box p={channels.isPending || channels.error ? "xs" : 0}>
									<QueryState query={channels} />
								</Box>
								{conversations.length > 0 && <OptionGroup label="Conversations" />}
								{conversations.map(summary => {
									const title = conversationTitle(summary, me);
									return (
										<Option key={summary.name} onClick={() => setTo({ kind: "channel", name: summary.name, title })}>
											<ConversationAvatar summary={summary} me={me} size={26} />
											<Text size="sm" fw={600} truncate="end" style={{ minWidth: 0 }}>
												{title}
											</Text>
											<Text size="xs" c="dimmed">
												{summary.kind === "topic" ? count(summary.members, "member") : "direct"}
											</Text>
										</Option>
									);
								})}
								{principals.length > 0 && <OptionGroup label="New direct conversation with" />}
								{principals.map(principal => (
									<Option
										key={principal.id}
										onClick={() => setTo({ kind: "principal", id: principal.id, title: principalLabel(principal) })}
									>
										<Avatar principal={principal} small />
										<Text size="sm" fw={600} truncate="end" style={{ minWidth: 0 }}>
											{principalLabel(principal)}
										</Text>
										<RoleText principal={principal} me={me} />
									</Option>
								))}
								{channels.data && directory.data && conversations.length === 0 && principals.length === 0 && (
									<Text size="sm" c="dimmed" p="xs">
										No conversation or principal matches.
									</Text>
								)}
								<Box p={directory.error ? "xs" : 0}>
									<Fault error={directory.error} />
								</Box>
							</ScrollArea.Autosize>
						</Paper>
					</>
				)}
				<Textarea
					label="Comment, optional"
					autosize
					minRows={2}
					maxRows={8}
					value={comment}
					onChange={event => setComment(event.currentTarget.value)}
					maxLength={BODY_MAX}
				/>
				<Group gap="sm" wrap="wrap">
					<Button type="submit" disabled={to === null || send.isPending}>
						{send.isPending ? "Sending" : "Send"}
					</Button>
					{to === null && (
						<Text size="xs" c="dimmed">
							Pick where to send it.
						</Text>
					)}
				</Group>
				<Fault error={send.error} />
			</Stack>
		</Paper>
	);
}

/** The heading over a run of things to pick from. */
function OptionGroup({ label }: { label: string }) {
	return (
		<Text size="xs" c="dimmed" fw={600} tt="uppercase" lts={0.4} px="xs" py={4} bg="var(--mantine-color-default-hover)">
			{label}
		</Text>
	);
}

/** One thing to pick from a list of them. */
function Option({
	children,
	onClick,
	disabled = false,
	active = false,
	title,
}: {
	children: React.ReactNode;
	onClick(): void;
	disabled?: boolean;
	active?: boolean;
	title?: string;
}) {
	return (
		<UnstyledButton
			w="100%"
			px="xs"
			py={5}
			disabled={disabled}
			title={title}
			onClick={onClick}
			bg={active ? "var(--mantine-primary-color-light)" : undefined}
			style={{
				borderBottom: "1px solid var(--mantine-color-default-border)",
				cursor: disabled ? "not-allowed" : "pointer",
				opacity: disabled ? 0.6 : 1,
			}}
		>
			<Group gap="xs" wrap="nowrap" align="center">
				{children}
			</Group>
		</UnstyledButton>
	);
}

/** An entry chosen to go with a message. */
export interface Attached {
	id: string;
	label: string;
}

/** The newest entries, or those matching `text` by its words or by its meaning. */
function useEntrySearch(text: string, meaning: boolean) {
	const { connection } = useKnowd();
	const online = useConnectionState().status === "online";
	const req: QueryRequest = { op: "entry.query", limit: PICK_LIMIT };
	const wanted = text.trim();
	if (wanted !== "") {
		if (meaning) {
			req.semantic = wanted.slice(0, SEMANTIC_MAX);
			// Without a floor every entry comes back, merely reordered.
			req.min_similarity = CLOSENESS.normal;
		} else req.text = wanted.slice(0, TEXT_MAX);
	}
	return useQuery({
		// Under the prefix the cache refetches whenever an entry changes.
		queryKey: ["entries", "query", req],
		queryFn: () => connection.request(req),
		enabled: online,
		placeholderData: keepPreviousData,
	});
}

/** Finds the entry to attach to a message being written. Lives inside the compose form, so it never submits. */
export function EntryPicker({ onPick, onCancel }: { onPick(entry: Attached): void; onCancel(): void }) {
	const [text, setText] = useState("");
	const [meaning, setMeaning] = useState(false);
	const found = useEntrySearch(text, meaning);
	const entries: EntryResult[] = found.data ?? [];
	return (
		<Stack gap={6} w="100%">
			<Group gap="xs" align="center" wrap="nowrap">
				<TextInput
					type="search"
					flex={1}
					value={text}
					onChange={event => setText(event.currentTarget.value)}
					onKeyDown={event => {
						if (event.key === "Enter") event.preventDefault();
						if (event.key === "Escape") onCancel();
					}}
					placeholder={meaning ? "Describe the entry you are looking for" : "Words in the entry's title or content"}
					aria-label="Find an entry to attach"
					maxLength={TEXT_MAX}
					autoFocus
				/>
				<Checkbox
					size="xs"
					label="By meaning"
					title="Rank entries by how close their content is to the text, whatever words they use"
					checked={meaning}
					onChange={event => setMeaning(event.currentTarget.checked)}
					style={{ whiteSpace: "nowrap" }}
				/>
				<Button variant="subtle" size="compact-sm" onClick={onCancel}>
					Cancel
				</Button>
			</Group>
			<Paper withBorder p={0}>
				<ScrollArea.Autosize mah={OPTIONS_MAX}>
					<Box p={found.isPending || found.error || entries.length === 0 ? "xs" : 0}>
						<QueryState
							query={found}
							empty={
								entries.length === 0 &&
								(text.trim() === "" ? "No entries yet." : meaning ? "Nothing is close enough in meaning." : "No entry matches these words.")
							}
						/>
					</Box>
					{/* What the last search found, while the next one is on its way. */}
					<Box opacity={found.isPlaceholderData ? 0.55 : 1}>
						{entries.map(entry => (
							<Option
								key={entry.id}
								disabled={entry.restricted}
								title={entry.restricted ? "Outside your scope: an entry you cannot read cannot be shared" : undefined}
								onClick={() => onPick({ id: entry.id, label: entryLabel(entry) })}
							>
								<Text size="sm" fw={600} truncate="end" style={{ minWidth: 0 }}>
									{entryLabel(entry)}
								</Text>
								<Text size="xs" c="dimmed">
									{entry.type}
								</Text>
								<Badge size="xs" variant="light" color="indigo" tt="none">
									{entry.topic}
								</Badge>
								{entry.retired && (
									<Badge size="xs" variant="outline" color="gray" tt="none">
										retired
									</Badge>
								)}
							</Option>
						))}
					</Box>
				</ScrollArea.Autosize>
			</Paper>
		</Stack>
	);
}

/** The messages that shared an entry: who, where, when and what they said about it. */
export function SharedIn({ id }: { id: string }) {
	const me = useMe();
	const shared = useEntryShared(id);
	const messages: Message[] = useMemo(() => shared.data?.messages ?? [], [shared.data]);
	const channels = useChannels().data ?? [];
	const byName = useMemo(() => new Map(channels.map(summary => [summary.name, summary])), [channels]);
	const total = shared.data?.total ?? 0;
	return (
		<>
			<QueryState query={shared} empty={total === 0 && "No message has shared this entry."} />
			{total > messages.length && (
				<Text size="sm" c="dimmed" mb={6}>
					{count(total, "message")} shared it; the {messages.length} you can read are below
					{total > SHARED_LIMIT && `, of the ${SHARED_LIMIT} most recent`}.
				</Text>
			)}
			<Stack gap="xs">
				{messages.map(message => {
					const summary = byName.get(message.channel);
					return (
						<Box
							key={message.id}
							pl="xs"
							style={{ borderLeft: "2px solid var(--mantine-color-default-border)", overflowWrap: "anywhere" }}
						>
							<Group gap={6} align="baseline" wrap="wrap">
								<Text size="sm" fw={600}>
									{message.created_by.id === me ? "You" : principalLabel(message.created_by)}
								</Text>
								<Text size="xs" c="dimmed">
									in
								</Text>
								<Anchor href={channelHref(message.channel)} size="sm">
									{summary ? conversationTitle(summary, me) : unknownTitle(message.channel)}
								</Anchor>
								<Time at={message.created_at} />
							</Group>
							{message.body !== "" && <Text size="sm">{preview(message.body)}</Text>}
						</Box>
					);
				})}
			</Stack>
		</>
	);
}

/** How many messages shared an entry, for a heading; nothing until it is known. */
export function SharedCount({ id }: { id: string }) {
	const total = useEntryShared(id).data?.total;
	return total === undefined ? null : (
		<Badge ml={4} size="sm" variant="light" color="gray" tt="none">
			{total}
		</Badge>
	);
}
