/**
 * One principal of the directory: who it is, what each of its connected sessions is doing, and
 * what can be done with it here — message it, follow it to its channels, tasks and activity,
 * rename it, and make it a curator.
 */
import { MAIN_AGENT, type PrincipalInfo, readsMessages, type SessionInfo, type SessionStatus, sessionRoleText } from "@know/protocol";
import { ActionIcon, Anchor, Avatar, Badge, Box, Button, Card, Code, Group, Menu, Stack, Text, TextInput, Tooltip } from "@mantine/core";
import { IconCheck, IconCopy, IconDotsVertical } from "@tabler/icons-react";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { useChannelChanged, usePrincipalChanged, usePrincipalRenamed } from "../../data.ts";
import { elapsed, fullTime, shortTime } from "../../format.ts";
import { nameProblem, ownerIs } from "../../identity.ts";
import { useKnowd } from "../../knowd.tsx";
import { channelHref, directHref, go, placeHref, taskHref } from "../../route.ts";
import { homeName, principalInitials } from "../../ui.tsx";
import { DiscoveryEditor } from "./DiscoveryEditor.tsx";
import { Fault, Handle, MONO_INPUT } from "./parts.tsx";

/** What each state of a session is told apart by. */
const STATUS_COLOUR: Record<SessionStatus, string> = { working: "indigo", waiting: "yellow", idle: "gray" };

/** Why `handle` cannot be the new handle of `principal`, or null when knowd may take it. */
function handleProblem(handle: string, principal: PrincipalInfo): string | null {
	const parts = handle.split("/");
	const [first = "", name] = parts;
	if (principal.kind === "user") {
		if (parts.length !== 2 || first !== "user") return "A person's handle stays user/<name>.";
		return nameProblem(name ?? "");
	}
	if (parts.length > 2) return "An agent's handle is <project> for the project's main agent, <project>/<name> for any other.";
	if (first === "user") return "`user` is for people: name the project the agent works in.";
	return nameProblem(first) ?? (name === undefined ? null : nameProblem(name));
}

/**
 * `own`: the card of the person using the page, who cannot message themselves. `role`: what the
 * principal is and whom it works for. `now`: the clock the durations are told by.
 */
export function PrincipalCard({ principal, own, role, now }: { principal: PrincipalInfo; own: boolean; role: string; now: number }) {
	const [renaming, setRenaming] = useState(false);
	const [editingDiscovery, setEditingDiscovery] = useState(false);
	const { connection } = useKnowd();
	const changed = useChannelChanged();
	const updated = usePrincipalChanged();
	const open = useMutation({
		mutationFn: () => connection.request({ op: "channel.direct", with: [principal.id] }),
		onSuccess: channel => {
			changed(channel);
			go(channelHref(channel.name));
		},
	});
	const curate = useMutation({
		mutationFn: () => connection.request({ op: "note.curator", principal: principal.id, curator: !principal.curator }),
		onSuccess: updated,
	});
	// A principal of a linked instance: this instance does not see its sessions, and only its home changes it.
	const home = homeName(principal);
	const agent = principal.kind === "agent";
	return (
		<Card padding="md" radius="md" withBorder>
			<Stack gap="sm">
				<Group gap="sm" align="flex-start" wrap="nowrap">
					<Avatar color={principal.kind === "user" ? "indigo" : "teal"} radius="xl" size="md">
						{principalInitials(principal)}
					</Avatar>
					<Stack gap={0} style={{ flex: 1, minWidth: 0 }}>
						{/* `keep-all` so a hyphen inside a project's name is no break opportunity either; the parts
						    themselves are what folds, and only a part wider than the card is ever cut. */}
						<Text size="sm" fw={600} ff="monospace" style={{ overflowWrap: "break-word", wordBreak: "keep-all" }}>
							<Handle handle={principal.handle} />
						</Text>
						<Text size="xs" c="dimmed">
							{role}
							{own && " (you)"}
						</Text>
					</Stack>
				</Group>
				<Group gap={6} wrap="wrap">
					{principal.curator && (
						<Tooltip
							multiline
							w={260}
							label="A curator: it may read and resolve every note, whatever its scope, to turn notes into entries"
						>
							<Badge size="sm" color="violet">
								curator
							</Badge>
						</Tooltip>
					)}
					<Presence principal={principal} home={home} />
				</Group>

				{principal.sessions.length > 0 ? (
					<Stack gap="sm">
						{principal.sessions.map((session, index) => (
							// Sessions carry no id, and two can connect in the same instant; their place in the list settles it.
							<Session key={`${session.connected_at} ${index}`} session={session} now={now} />
						))}
					</Stack>
				) : (
					<Text size="sm" c="dimmed">
						{home === null ? "Last seen" : "Last heard of here"}{" "}
						<Text span inherit title={fullTime(principal.last_seen)}>
							{shortTime(principal.last_seen)}
						</Text>
						{principal.last_title !== null && <>, working on: {principal.last_title}</>}
					</Text>
				)}

				<Group gap="xs" justify="space-between" wrap="nowrap">
					{own ? (
						<Box />
					) : (
						<Tooltip label={`Open the direct channel between you and ${principal.handle}, creating it if there is none`}>
							<Button size="xs" variant="light" loading={open.isPending} onClick={() => open.mutate()}>
								Message
							</Button>
						</Tooltip>
					)}
					<Menu position="bottom-end" withinPortal>
						<Menu.Target>
							<ActionIcon variant="subtle" color="gray" aria-label={`More for ${principal.handle}`}>
								<IconDotsVertical size={16} />
							</ActionIcon>
						</Menu.Target>
						<Menu.Dropdown>
							{/* The links carry the id, so they hold after a rename. */}
							<Menu.Item component="a" href={directHref(principal.id)}>
								Direct channels
							</Menu.Item>
							{agent && home === null && (
								<Menu.Item component="a" href={placeHref("tasks", [], { agent: principal.id })}>
									Tasks
								</Menu.Item>
							)}
							<Menu.Item component="a" href={placeHref("activity", [], { agent: principal.id })}>
								Activity
							</Menu.Item>
							{home === null && (
								<>
									<Menu.Divider />
									<Menu.Item onClick={() => setRenaming(shown => !shown)}>Rename…</Menu.Item>
								</>
							)}
							{home === null && agent && (
								<Menu.Item onClick={() => setEditingDiscovery(true)}>Discovery…</Menu.Item>
							)}
							{home === null && agent && (
								<Menu.Item
									disabled={curate.isPending}
									onClick={() => curate.mutate()}
									title={
										principal.curator
											? "It goes back to reading only the notes its scopes admit it to"
											: "A curator may read and resolve every note, whatever its scope, and read the entries a waiting note is about. For the agent that turns notes into entries"
									}
								>
									{principal.curator ? "End curating" : "Make curator"}
								</Menu.Item>
							)}
						</Menu.Dropdown>
					</Menu>
				</Group>

				<Fault error={open.error} />
				<Fault error={curate.error} />
				{/* Keyed by the handle, so the form starts from the new one after a rename by anyone. */}
				{renaming && <RenameForm key={principal.handle} principal={principal} own={own} onDone={() => setRenaming(false)} />}
				{editingDiscovery && agent && home === null && (
					<DiscoveryEditor principal={principal} onClose={() => setEditingDiscovery(false)} />
				)}
				<PrincipalId id={principal.id} home={principal.home} />
			</Stack>
		</Card>
	);
}

/** Whether the principal is connected, or for one of a linked instance which instance it is on. */
function Presence({ principal, home }: { principal: PrincipalInfo; home: string | null }) {
	if (home !== null) {
		return (
			<Tooltip
				multiline
				w={260}
				label={`A principal of the linked instance ${home}. What it may do here is what that instance was granted. Opens the instances on People`}
			>
				<Badge size="sm" color="grape" component="a" href={placeHref("people", ["instance"])} style={{ cursor: "pointer" }}>
					on {home}
				</Badge>
			</Tooltip>
		);
	}
	if (!principal.online) {
		return (
			<Badge size="sm" color="gray">
				offline
			</Badge>
		);
	}
	// Writing here reaches nobody: say so where the reader decides whether to message.
	if (!readsMessages(principal)) {
		return (
			<Tooltip multiline w={260} label="A service: nothing connected here reads messages">
				<Badge size="sm" color="teal">
					online · reads no messages
				</Badge>
			</Tooltip>
		);
	}
	return (
		<Badge size="sm" color="teal">
			online
		</Badge>
	);
}

/**
 * The id everything stored refers to: not what anyone calls the principal, but what stays when the
 * handle changes. `home`: the id of the instance that issued it, for a principal of a linked one.
 */
function PrincipalId({ id, home }: { id: string; home: string | null }) {
	const [copied, setCopied] = useState(false);
	return (
		// One line: the id is long and says nothing when read, so it is kept whole in the title and on
		// the clipboard, and cut with an ellipsis where the card ends.
		<Group gap={6} align="center" wrap="nowrap">
			<Text size="xs" c="dimmed" title="This principal's id. It never changes; the handle above can be renamed.">
				id
			</Text>
			<Code
				title={id}
				style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", userSelect: "all" }}
			>
				{id}
			</Code>
			{/* Absent outside a secure context (plain http on a LAN address); the id can still be selected. */}
			{navigator.clipboard !== undefined && (
				<Tooltip label={copied ? "Copied" : "Copy the id"}>
					<ActionIcon
						size="sm"
						variant="subtle"
						color="gray"
						aria-label="Copy the id"
						onClick={() => {
							void navigator.clipboard.writeText(id).then(() => setCopied(true));
						}}
					>
						{copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
					</ActionIcon>
				</Tooltip>
			)}
			{home !== null && (
				<>
					<Text
						size="xs"
						c="dimmed"
						style={{ whiteSpace: "nowrap" }}
						title="The instance this principal belongs to, by its id. Only that instance vouches for it"
					>
						instance
					</Text>
					<Code title={home} style={{ whiteSpace: "nowrap" }}>
						{home.slice(0, 12)}…
					</Code>
				</>
			)}
		</Group>
	);
}

/** Gives a principal another handle. `own`: it is the person using the page, the owner, whose new name the page follows. */
function RenameForm({ principal, own, onDone }: { principal: PrincipalInfo; own: boolean; onDone(): void }) {
	const { connection } = useKnowd();
	const renamed = usePrincipalRenamed();
	const [handle, setHandle] = useState(principal.handle);
	const typed = handle.trim();
	// `<project>/main` is the project's main agent, whose handle is `<project>`: knowd reads it so, and so does the form.
	const next = principal.kind === "agent" && typed.endsWith(`/${MAIN_AGENT}`) ? typed.slice(0, -MAIN_AGENT.length - 1) : typed;
	const problem = handleProblem(next, principal);
	const rename = useMutation({
		mutationFn: () => connection.request({ op: "principal.rename", principal: principal.id, handle: next }),
		onSuccess: answer => {
			renamed();
			// The page declares who it is by name on every reconnect: left at the old one, knowd would
			// refuse it as somebody other than the owner.
			if (own) ownerIs(answer.name);
			onDone();
		},
	});
	return (
		<form
			onSubmit={event => {
				event.preventDefault();
				if (problem === null && next !== principal.handle) rename.mutate();
			}}
		>
			<Stack gap="xs">
				<TextInput
					label="New handle"
					description={
						principal.kind === "user" ? "user/<name>" : "<project> for the project's main agent, <project>/<name> for any other"
					}
					styles={MONO_INPUT}
					value={handle}
					onChange={event => setHandle(event.currentTarget.value.toLowerCase())}
					error={problem !== null && next !== "" ? problem : undefined}
					spellCheck={false}
					autoCapitalize="off"
					autoComplete="off"
					autoFocus
					size="xs"
				/>
				<Text size="xs" c="dimmed">
					{principal.kind === "user"
						? "Everything they wrote and take part in stays theirs. Their other clients say who they are by name, so `user.name` in their configuration has to follow, or the instance refuses them as somebody other than its owner."
						: "Everything it wrote, takes part in and was granted stays its own; in another project, that project's scopes admit it. Its sessions say who they are by project and name, so its configuration has to follow, or it connects as a new agent."}
				</Text>
				<Group gap="xs">
					<Button type="submit" size="xs" disabled={problem !== null || next === principal.handle} loading={rename.isPending}>
						Rename
					</Button>
					<Button type="button" size="xs" variant="subtle" onClick={onDone}>
						Cancel
					</Button>
				</Group>
				<Fault error={rename.error} />
			</Stack>
		</form>
	);
}

/** One connected session: what it is doing, what it runs as, and since when. */
function Session({ session, now }: { session: SessionInfo; now: number }) {
	const { state } = session;
	const role = sessionRoleText(session);
	return (
		<Box pl="sm" style={{ borderInlineStart: "2px solid var(--mantine-color-default-border)" }}>
			<Stack gap={4}>
				{role === null ? (
					<Group gap="xs" align="baseline" wrap="wrap">
						<Badge size="sm" color={STATUS_COLOUR[state.status]}>
							{state.status}
						</Badge>
						{state.detail !== null && (
							<Text size="sm" fw={600} style={{ overflowWrap: "anywhere" }}>
								{state.detail}
							</Text>
						)}
						<Text size="xs" c="dimmed" title={`Since ${fullTime(state.since)}`}>
							for {elapsed(state.since, now)}
						</Text>
						{state.task !== null && (
							<Anchor size="xs" href={taskHref(state.task)}>
								Task
							</Anchor>
						)}
					</Group>
				) : (
					// A service says what it does: its status says less about it than the work it runs on its own.
					<Text size="sm">{role}</Text>
				)}
				<Group gap="xs" align="baseline" wrap="wrap">
					<Text size="sm" c={session.title === null ? "dimmed" : undefined} fs={session.title === null ? "italic" : undefined}>
						{session.title ?? "untitled session"}
					</Text>
					{session.cwd !== null && (
						<Text size="xs" c="dimmed" ff="monospace" style={{ overflowWrap: "anywhere" }}>
							{session.cwd}
						</Text>
					)}
					<Text size="xs" c="dimmed" title={`Connected ${fullTime(session.connected_at)}`}>
						connected for {elapsed(session.connected_at, now)}
					</Text>
					{/* What client a session runs, and whether it is behind this knowd: an old client may show stale things. */}
					{session.client !== null && (
						<Text
							size="xs"
							c={session.stale ? "red" : "dimmed"}
							title={session.stale ? "Its client protocol is behind this daemon's" : undefined}
						>
							{session.client.kind}
							{session.client.version !== null && ` ${session.client.version}`}
							{session.stale && " · out of date"}
						</Text>
					)}
					{session.client === null && session.stale && (
						<Text size="xs" c="red">
							a client from before clients said what they are · out of date
						</Text>
					)}
				</Group>
				{session.workqueue !== null && (
					<Group gap="xs" align="baseline" wrap="wrap">
						<Tooltip multiline w={260} label="It works on the tasks assigned to its principal as they arrive, under these instructions">
							<Badge size="xs" variant="outline" color="gray">
								work queue
							</Badge>
						</Tooltip>
						<Text size="xs" c="dimmed" style={{ overflowWrap: "anywhere" }}>
							{session.workqueue}
						</Text>
					</Group>
				)}
			</Stack>
		</Box>
	);
}
