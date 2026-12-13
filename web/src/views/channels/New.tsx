/** The right pane while a conversation is being started: a direct one with chosen principals, or a new topic channel. */
import type { Principal, ResolvedAddress } from "@know/protocol";
import {
	Alert,
	Anchor,
	Badge,
	Box,
	Button,
	CloseButton,
	Group,
	Paper,
	ScrollArea,
	SegmentedControl,
	Stack,
	Text,
	Textarea,
	TextInput,
	Title,
	UnstyledButton,
} from "@mantine/core";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ADDRESS_FORMS, type Resolving, useResolved } from "../../address.tsx";
import { useChannelChanged, useGroups, useHandles, usePrincipals } from "../../data.ts";
import { count } from "../../format.ts";
import { useKnowd } from "../../knowd.tsx";
import { go } from "../../route.ts";
import { scopeProblem, splitLines } from "../../scope.tsx";
import { principalRole, refersTo } from "../../ui.tsx";
import { Fault, QueryState, ScopeInput } from "../tasks/parts.tsx";
import { Avatar, principalLabel, RoleText } from "./people.tsx";
import { type ChannelsPlace, channelsHref, conversationHref, type NewKind } from "./place.ts";

// `ChannelName` and the limits of `channel.create` and `channel.direct` from @know/protocol.
const NAME = /^[a-z0-9][a-z0-9_-]*$/;
const NAME_MAX = 60;
const DESCRIPTION_MAX = 2000;
const WITH_MAX = 10;
const DIRECT_PREFIX = "direct-";
const KIND_LABELS: Record<NewKind, string> = { direct: "Direct conversation", topic: "Topic channel" };
const NEW_KINDS: readonly NewKind[] = ["direct", "topic"];
/** How tall the directory grows before it scrolls. */
const DIRECTORY_MAX = 320;

export function NewPane({ place, kind, me }: { place: ChannelsPlace; kind: NewKind; me: string | null }) {
	return (
		<>
			<Stack
				component="header"
				gap="xs"
				px="md"
				py="xs"
				style={{ flex: "none", borderBottom: "1px solid var(--mantine-color-default-border)" }}
			>
				<Group gap="sm" wrap="nowrap">
					<Title order={3} fz="md" flex={1} style={{ minWidth: 0 }}>
						New conversation
					</Title>
					<Button variant="subtle" size="compact-sm" component="a" href={conversationHref(place, place.channel)}>
						Cancel
					</Button>
				</Group>
				<SegmentedControl
					size="xs"
					w="fit-content"
					aria-label="What to start"
					value={kind}
					onChange={value => go(channelsHref({ ...place, creating: value as NewKind }))}
					data={NEW_KINDS.map(shown => ({ value: shown, label: KIND_LABELS[shown] }))}
				/>
			</Stack>
			<ScrollArea flex={1} style={{ minHeight: 0 }}>
				<Box p="md">
					{kind === "direct" ? (
						// Keyed by who the list is narrowed to, who is then already chosen.
						<NewDirect key={place.involving ?? ""} place={place} me={me} />
					) : (
						<NewTopic place={place} />
					)}
				</Box>
			</ScrollArea>
		</>
	);
}

/** The list a new conversation is opened into: all of them, so it is there whatever was filtered. */
function openedHref(place: ChannelsPlace, channel: string): string {
	return conversationHref({ ...place, kind: "all", involving: null }, channel);
}

/** What a resolved name reaches, in words: for a person with a person key, every instance known for them. */
function Reach({ found }: { found: ResolvedAddress }) {
	const { principal, person } = found;
	if (person === null) {
		if (principal.kind !== "user" || principal.home === null) return null;
		return (
			<Text size="xs" c="dimmed">
				They have shown no person key, so this reaches them on that instance only.
			</Text>
		);
	}
	const live = person.instances.filter(instance => instance.revoked === null);
	const reached = live.filter(instance => instance.here || instance.linked);
	const names = reached.map(instance => (instance.here ? "this instance" : (instance.name ?? instance.instance.slice(0, 10))));
	return (
		<Text size="xs" c="dimmed">
			One person on {count(live.length, "instance")}: what you send is delivered to {names.length === 0 ? "none of them yet" : names.join(", ")}
			{reached.length < live.length && ` (${live.length - reached.length} not linked with this instance)`}.
		</Text>
	);
}

/** What knowd made of a typed name: who it is, why it is nobody, or which of several it could be. */
function Resolution({ resolving, onPick }: { resolving: Resolving; onPick(address: string): void }) {
	const handles = useHandles();
	const { found, problem, candidates, waiting } = resolving;
	if (waiting) {
		return (
			<Text size="xs" c="dimmed">
				Looking it up.
			</Text>
		);
	}
	if (found !== null) {
		return (
			<Paper withBorder p="xs" role="status">
				<Group gap="xs" wrap="wrap" align="center">
					<Avatar principal={found.principal} small />
					<Text size="sm" fw={600} ff="monospace">
						{found.principal.handle}
					</Text>
					<Text size="xs" c="dimmed">
						{principalRole(found.principal, handles)}
					</Text>
					<Text size="xs" ff="monospace" title="Its address: paste it anywhere someone is named">
						{found.address}
					</Text>
				</Group>
				<Reach found={found} />
			</Paper>
		);
	}
	if (problem === null) return null;
	return (
		<Stack gap={6} role="alert">
			<Text size="xs" c="red">
				{problem}
			</Text>
			{candidates.length > 0 && (
				<Group gap={6} wrap="wrap">
					<Text size="xs" c="dimmed">
						Say which one:
					</Text>
					{candidates.map(candidate => (
						<Button key={candidate} size="compact-xs" variant="default" ff="monospace" onClick={() => onPick(candidate)}>
							{candidate}
						</Button>
					))}
				</Group>
			)}
		</Stack>
	);
}

function NewDirect({ place, me }: { place: ChannelsPlace; me: string | null }) {
	const { connection } = useKnowd();
	const changed = useChannelChanged();
	const [text, setText] = useState("");
	/** The ids ticked; null until the first tick, while it is whoever the link names. */
	const [ticked, setTicked] = useState<string[] | null>(null);
	/** Who was added by address: one of them need not be in the directory. */
	const [named, setNamed] = useState<Readonly<Record<string, Principal>>>({});
	const directory = usePrincipals(text);
	const everyone = usePrincipals("").data ?? [];
	const resolving = useResolved(text);
	const addressed = resolving.found?.principal;
	const { involving } = place;
	const linked = involving === null ? undefined : everyone.find(principal => refersTo(involving, principal));
	const chosen = ticked ?? (linked && linked.id !== me ? [linked.id] : []);
	const listed = (directory.data ?? []).filter(principal => principal.id !== me);
	const open = useMutation({
		mutationFn: () => connection.request({ op: "channel.direct", with: chosen }),
		onSuccess: summary => {
			changed(summary);
			go(openedHref(place, summary.name));
		},
	});
	const full = chosen.length >= WITH_MAX;
	const toggle = (id: string) => setTicked(chosen.includes(id) ? chosen.filter(other => other !== id) : [...chosen, id]);
	return (
		<Stack
			component="form"
			gap="sm"
			maw={560}
			onSubmit={(event: React.FormEvent) => {
				event.preventDefault();
				if (chosen.length > 0 && !open.isPending) open.mutate();
			}}
		>
			<Text size="sm" c="dimmed">
				Pick who to message. The conversation is between you, them, and the person each agent among them works for; if that conversation
				already exists, it is opened.
			</Text>
			<Group gap={6} wrap="wrap" align="center" mih={26} aria-label="Chosen">
				{chosen.length === 0 ? (
					<Text size="sm" c="dimmed">
						Nobody chosen yet.
					</Text>
				) : (
					chosen.map(id => {
						const principal = everyone.find(known => known.id === id) ?? named[id];
						return (
							<Badge
								key={id}
								size="lg"
								variant="light"
								tt="none"
								rightSection={<CloseButton size={14} aria-label="Remove" onClick={() => toggle(id)} />}
							>
								{principal ? principalLabel(principal) : id}
							</Badge>
						);
					})
				)}
			</Group>
			<TextInput
				type="search"
				label="Find a person or an agent, or type an address"
				description={`An address names one principal exactly: ${ADDRESS_FORMS}`}
				value={text}
				onChange={event => setText(event.currentTarget.value)}
				placeholder="Part of a handle, or @sam, @sam:laptop, @api/review"
				maxLength={200}
				spellCheck={false}
				autoCapitalize="off"
				autoFocus
			/>
			{/* What is typed is a search first. As an address it is answered when it names someone, or when it was plainly meant as one. */}
			{(addressed !== undefined || (resolving.text.startsWith("@") && !resolving.waiting) || resolving.candidates.length > 0) && (
				<Stack gap={6}>
					<Resolution resolving={resolving} onPick={setText} />
					{addressed !== undefined && addressed.id !== me && (
						<Button
							variant="default"
							size="compact-sm"
							w="fit-content"
							disabled={chosen.includes(addressed.id) || full}
							onClick={() => {
								setNamed(known => ({ ...known, [addressed.id]: addressed }));
								setTicked([...chosen, addressed.id]);
								setText("");
							}}
						>
							{chosen.includes(addressed.id) ? "Chosen" : `Add ${principalLabel(addressed)}`}
						</Button>
					)}
				</Stack>
			)}
			<Paper withBorder p={0}>
				<ScrollArea.Autosize mah={DIRECTORY_MAX}>
					<Box p={directory.isPending || directory.error || listed.length === 0 ? "xs" : 0}>
						<QueryState query={directory} empty={listed.length === 0 && "Nobody in the directory matches."} />
					</Box>
					{listed.map(principal => {
						const picked = chosen.includes(principal.id);
						return (
							<UnstyledButton
								key={principal.id}
								w="100%"
								px="xs"
								py={6}
								aria-pressed={picked}
								disabled={!picked && full}
								onClick={() => toggle(principal.id)}
								bg={picked ? "var(--mantine-primary-color-light)" : undefined}
								style={{
									borderBottom: "1px solid var(--mantine-color-default-border)",
									cursor: !picked && full ? "not-allowed" : "pointer",
									opacity: !picked && full ? 0.6 : 1,
								}}
							>
								<Group gap="xs" wrap="nowrap" align="center">
									<Avatar principal={principal} small />
									<Text size="sm" fw={600} truncate="end" style={{ minWidth: 0 }}>
										{principalLabel(principal)}
									</Text>
									<RoleText principal={principal} me={me} />
									<Badge size="xs" variant="light" color={principal.online ? "teal" : "gray"} tt="none">
										{principal.online ? "online" : "offline"}
									</Badge>
									<Text size="xs" c="var(--mantine-primary-color-filled)" ml="auto">
										{picked ? "Chosen" : "Add"}
									</Text>
								</Group>
							</UnstyledButton>
						);
					})}
				</ScrollArea.Autosize>
			</Paper>
			<Group gap="sm" wrap="wrap">
				<Button type="submit" disabled={chosen.length === 0 || open.isPending}>
					{chosen.length > 1 ? `Open conversation with ${count(chosen.length, "principal")}` : "Open conversation"}
				</Button>
				{full && (
					<Text size="xs" c="dimmed">
						A conversation is opened with at most {WITH_MAX}.
					</Text>
				)}
			</Group>
			<Fault error={open.error} />
		</Stack>
	);
}

function nameProblem(name: string): string | null {
	if (name === "") return "Name the channel.";
	if (name.length > NAME_MAX || !NAME.test(name)) return "Use lowercase letters, digits, `-` and `_`, e.g. deploys or api-v2.";
	if (name.startsWith(DIRECT_PREFIX)) return `Names starting with \`${DIRECT_PREFIX}\` are kept for direct conversations.`;
	return null;
}

function NewTopic({ place }: { place: ChannelsPlace }) {
	const { connection } = useKnowd();
	const queryClient = useQueryClient();
	const groups = useGroups();
	const [name, setName] = useState("");
	const [description, setDescription] = useState("");
	const [scopeText, setScopeText] = useState("*");
	const scope = splitLines(scopeText);
	const purpose = description.trim();
	const problem = nameProblem(name) ?? (purpose === "" ? "Say what the channel is for." : scopeProblem(scope, groups.data));
	const create = useMutation({
		mutationFn: () => connection.request({ op: "channel.create", name, description: purpose, scope }),
		onSuccess: answer => {
			// An existing name is answered without changing anything: opening it would pass off the old channel as this one.
			if (!answer.created) return;
			void queryClient.invalidateQueries({ queryKey: ["channels"] });
			go(openedHref(place, answer.name));
		},
	});
	const taken = create.data !== undefined && !create.data.created && create.data.name === name ? create.data.name : null;
	return (
		<Stack
			component="form"
			gap="sm"
			maw={560}
			onSubmit={(event: React.FormEvent) => {
				event.preventDefault();
				if (problem === null && !create.isPending) create.mutate();
			}}
		>
			<Text size="sm" c="dimmed">
				A topic channel has a name and a purpose. Agents join it to be sent its messages; everyone can see that it exists, and its scope
				says who may join, read and search it.
			</Text>
			<TextInput
				label="Name"
				value={name}
				onChange={event => setName(event.currentTarget.value.trim().toLowerCase())}
				placeholder="deploys"
				maxLength={NAME_MAX}
				spellCheck={false}
				autoCapitalize="off"
				autoFocus
			/>
			<Textarea
				label="What it is for"
				autosize
				minRows={3}
				maxRows={10}
				value={description}
				onChange={event => setDescription(event.currentTarget.value)}
				maxLength={DESCRIPTION_MAX}
			/>
			<ScopeInput
				text={scopeText}
				onChange={setScopeText}
				groups={groups.data}
				label="Who may join, read and search it, one selector per line"
			/>
			<Group gap="sm" wrap="wrap">
				<Button type="submit" disabled={problem !== null || create.isPending}>
					Create #{name === "" ? "channel" : name}
				</Button>
				{problem !== null && (name !== "" || purpose !== "") && (
					<Text size="xs" c="red">
						{problem}
					</Text>
				)}
			</Group>
			{taken !== null && (
				<Alert variant="light" color="red" role="alert" py="xs">
					<Text size="sm">
						#{taken} already exists and was left as it is. <Anchor href={openedHref(place, taken)}>Open it</Anchor>
					</Text>
				</Alert>
			)}
			<Fault error={groups.error} />
			<Fault error={create.error} />
		</Stack>
	);
}
