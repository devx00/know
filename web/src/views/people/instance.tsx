/**
 * One instance at a glance, and everything a person can do with it: accept it, say what it may
 * do here, rename it, certify it as one's own, block it, unlink it, and read what it has asked.
 */
import { Accordion, Badge, Box, Button, Code, CopyButton, Divider, Group, Modal, SimpleGrid, Stack, Text, TextInput, Tooltip } from "@mantine/core";
import type { Found, PeerInfo, PersonInfo, Tier } from "@know/protocol";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { count, elapsed } from "../../format.ts";
import { nameProblem, SLUG_MAX } from "../../identity.ts";
import { useKnowd } from "../../knowd.tsx";
import { placeHref } from "../../route.ts";
import { useNow } from "../../ui.tsx";
import { shortId } from "../instances/parts.tsx";
import { useInstancesChanged } from "../instances/queries.ts";
import { Agents } from "./agents.tsx";
import { BlockControl } from "./blocks.tsx";
import { Grants, GrantedThere } from "./grants.tsx";
import { Log } from "./log.tsx";
import { ASKS_TO_LINK, type AgentRow, CAME_ABOUT, type InstanceRow, WANTS_DIGITS } from "./model.ts";
import { ConfirmButton, Elsewhere, Fact, Failure, MONO_INPUT, Presence, When } from "./parts.tsx";
import { CodeClosed, ConfirmCode, Request } from "./requests.tsx";

/** How often "3 minutes ago" is worked out again. */
const CLOCK_MS = 30_000;

/** The badge for an instance that is not linked yet: what it is waiting on, in its own words. */
function notLinkedYet(peer: PeerInfo): string {
	if (peer.status === "pending") return ASKS_TO_LINK;
	if (peer.wants_code) return WANTS_DIGITS;
	// It asked for digits and dropped the request, so nothing there waits for an answer any more.
	if (peer.code_closed) return "asked; it closed that request";
	return "waiting for its owner";
}

/**
 * The line every view of the page shows for an instance, with its details folded underneath.
 * `agents`: the principals to list under it — all of them by instance, and one person's by person.
 * `me`: the person using the page, which decides whether certifying is theirs to do.
 */
export function Instance({ row, agents, me, mine }: { row: InstanceRow; agents: readonly AgentRow[]; me: PersonInfo | null; mine: string | null }) {
	const now = useNow(CLOCK_MS);
	const peer = row.peer;
	// The badge for an instance that is not linked yet already says what it waits on, so the badge
	// for what waits here leaves that out: a pending peer read "asks to be linked" twice in a row.
	const waiting = peer !== null && peer.status !== "accepted" ? row.waiting.filter(item => item !== notLinkedYet(peer)) : row.waiting;
	return (
		<Accordion.Item value={row.id}>
			<Accordion.Control>
				<Group gap="xs" wrap="wrap">
					<Text size="sm" fw={700} ff="monospace">
						{row.name}
					</Text>
					{row.here && (
						<Badge size="sm" color="indigo">
							this instance
						</Badge>
					)}
					{row.given !== row.name && (
						<Text size="xs" c="dimmed" title="The name here is this instance's own; a peer renaming itself never changes it">
							calls itself {row.given}
						</Text>
					)}
					{peer !== null && (
						<Badge size="sm" variant={row.mine ? "filled" : "light"} color={row.mine ? "indigo" : "gray"}>
							{row.mine ? "my own instance" : "someone else's"}
						</Badge>
					)}
					{/* "Proved" is about a certificate another instance showed; this one is simply the
					    one whose person is using it. */}
					{row.here && row.person !== null && (
						<Badge size="sm" color="teal" variant="outline" title="The person whose key this instance holds">
							{row.person.name}'s
						</Badge>
					)}
					{!row.here && row.person !== null && (
						<Badge size="sm" color="teal" variant="outline" title="It showed a certificate signed with this person's key, which this instance checked">
							proved to be {row.person.name}'s
						</Badge>
					)}
					{!row.here && row.person === null && peer !== null && (
						<Badge size="sm" color="gray" variant="outline" title="It showed no certificate of a person key: whose it is rests on what you were told">
							owner not proven
						</Badge>
					)}
					{peer !== null && peer.status === "accepted" && (
						<Presence state={row.connected} label={row.connected === null ? "connection unknown" : row.connected ? "connected" : "not connected"} />
					)}
					{peer !== null && peer.status !== "accepted" && (
						<Badge size="sm" color="yellow">
							{notLinkedYet(peer)}
						</Badge>
					)}
					{row.here && <Presence state={row.connected} label={row.connected === true ? "link endpoint attached" : "link endpoint detached"} />}
					{row.outdated && (
						<Badge size="sm" color="orange">
							out of date
						</Badge>
					)}
					{row.block !== null && (
						<Badge size="sm" color="red">
							blocked
						</Badge>
					)}
					{waiting.length > 0 && (
						<Badge size="sm" color="yellow" variant="filled">
							{waiting.length === 1 ? waiting[0] : `${waiting.length} things wait for you`}
						</Badge>
					)}
					<Text size="xs" c="dimmed">
						{agents.length === 0 ? "no agent known here" : count(agents.length, "agent")}
						{row.lastSeen !== null && ` · last heard from ${elapsed(row.lastSeen, now)} ago`}
					</Text>
				</Group>
			</Accordion.Control>
			<Accordion.Panel>
				<Details row={row} agents={agents} me={me} mine={mine} />
			</Accordion.Panel>
		</Accordion.Item>
	);
}

function Details({ row, agents, me, mine }: { row: InstanceRow; agents: readonly AgentRow[]; me: PersonInfo | null; mine: string | null }) {
	const peer = row.peer;
	return (
		<Stack gap="md">
			{peer?.outdated != null && (
				<Text size="sm" c="orange">
					It speaks version {peer.outdated.their_protocol} of the instance protocol and answers {peer.outdated.their_min} and up,
					this instance speaks {peer.outdated.our_protocol} and answers {peer.outdated.our_min} and up. Requests between the two
					are refused until Know on {peer.outdated.side === "them" ? row.name : "this instance"} is updated; the link and its
					grants stand.
				</Text>
			)}
			{/* What it does not do is only known once it has said what it speaks. */}
			{peer !== null && peer.outdated === null && peer.speaks !== null && peer.missing.length > 0 && (
				<Text size="sm" c="dimmed">
					It does not do {peer.missing.join(", ")}: an older build of Know than this one.
				</Text>
			)}
			<SimpleGrid cols={{ base: 2, md: 4 }} spacing="sm">
				<Fact label="Id">
					<Group gap={4} wrap="nowrap">
						<Text size="sm" ff="monospace" title={row.id}>
							{shortId(row.id)}
						</Text>
						<CopyButton value={row.id}>
							{({ copied, copy }) => (
								<Button size="compact-xs" variant="subtle" onClick={copy}>
									{copied ? "Copied" : "Copy"}
								</Button>
							)}
						</CopyButton>
					</Group>
				</Fact>
				{peer !== null && (
					<>
						<Fact label="Linked">
							{peer.accepted_at !== null ? <When at={peer.accepted_at} /> : peer.status === "pending" ? "not yet: it asked here" : "not yet: it was asked"}
						</Fact>
						<Fact label="Came about">{peer.accepted_by === null ? "not recorded" : CAME_ABOUT[peer.accepted_by]}</Fact>
						<Fact label="Last seen">{peer.last_seen === null ? "never" : <When at={peer.last_seen} />}</Fact>
						<Fact label="Speaks">
							{peer.speaks === null
								? "has not said"
								: `version ${peer.speaks.protocol}, answers ${peer.speaks.min} and up${peer.speaks.capabilities.length > 0 ? `; ${peer.speaks.capabilities.join(", ")}` : ""}`}
						</Fact>
						<Fact label="Waiting to be delivered">{peer.undelivered === 0 ? "nothing" : count(peer.undelivered, "message")}</Fact>
						{(peer.undeliverable ?? []).length > 0 && (
							<Fact label="Did not get through">
								{(peer.undeliverable ?? []).slice(0, 5).map(item => (
									<div key={`${item.queued_at}:${item.op}`}>
										{item.op} ({item.refused ? "refused" : `${count(item.attempts, "try", "tries")}, still tried`}, queued <When at={item.queued_at} />)
										{item.error === null ? "" : `: ${item.error}`}
									</div>
								))}
								{(peer.undeliverable_total ?? 0) > 5 && <div>and {(peer.undeliverable_total ?? 0) - 5} more</div>}
							</Fact>
						)}
					</>
				)}
				{row.info !== null && (
					<>
						<Fact label="Dialled at">{row.info.hints.length > 0 ? row.info.hints.join(", ") : "no direct address reported"}</Fact>
						<Fact label="Relays">{row.info.relays.length > 0 ? row.info.relays.join(", ") : "none reported"}</Fact>
					</>
				)}
			</SimpleGrid>
			{row.here && <Here row={row} />}
			{peer !== null && <Actions peer={peer} row={row} me={me} />}
			{peer !== null && peer.status === "requested" && peer.wants_code && <ConfirmCode peer={peer} />}
			{peer !== null && peer.status === "requested" && !peer.wants_code && peer.code_closed && <CodeClosed peer={peer} />}
			{row.requests.length > 0 && (
				<Stack gap="xs">
					<Text fw={600} size="sm">
						What it asks of you
					</Text>
					{row.requests.map(request => (
						<Request key={request.id} request={request} />
					))}
				</Stack>
			)}
			{peer !== null && (
				<SimpleGrid cols={{ base: 1, md: 2 }} spacing="md">
					<Stack gap="xs">
						<Text fw={600} size="sm">
							What it may do here
						</Text>
						<Grants peer={peer} />
					</Stack>
					<Stack gap="xs">
						<Text fw={600} size="sm">
							What this instance may do there
						</Text>
						<GrantedThere peer={peer} />
					</Stack>
				</SimpleGrid>
			)}
			<Divider />
			<Stack gap="xs">
				<Text fw={600} size="sm">
					Its agents
				</Text>
				<Agents instance={row} agents={agents} mine={mine} />
			</Stack>
		</Stack>
	);
}

/** This instance: what it is for linking, and where the settings about it still live. */
function Here({ row }: { row: InstanceRow }) {
	if (row.info === null || row.info.id === null) {
		return (
			<Text size="sm">
				This instance has no link endpoint yet, so it has no id and cannot be linked with other instances. To enable it, run{" "}
				<Code>know-link run</Code> on the host and give knowd the secret it creates (<Code>KNOW_LINK_SECRET_FILE</Code>).
			</Text>
		);
	}
	return (
		<Stack gap="xs">
			{!row.info.linked && (
				<Text size="sm" c="orange" role="status">
					The link endpoint is not attached. Nothing reaches or leaves this instance until it is back (<Code>know-link status</Code>{" "}
					on the host says why).
				</Text>
			)}
			<Group gap="md">
				<Elsewhere href={placeHref("config", ["discovery"])}>How this instance can be found</Elsewhere>
				<Elsewhere href={placeHref("config", ["pairing"])}>How it takes requests to be linked</Elsewhere>
				<Elsewhere href={placeHref("config", ["identity"])}>Your person key</Elsewhere>
				<Elsewhere href={placeHref("config", ["instances"])}>Invites and the request log</Elsewhere>
			</Group>
		</Stack>
	);
}

/** Everything that changes what a peer is here: accepting it, its tier, its name, certifying, blocking, unlinking. */
function Actions({ peer, row, me }: { peer: PeerInfo; row: InstanceRow; me: PersonInfo | null }) {
	const { connection } = useKnowd();
	const changed = useInstancesChanged();
	const [renaming, setRenaming] = useState(false);
	const [log, setLog] = useState(false);
	const accept = useMutation({
		mutationFn: (tier: Tier) => connection.request({ op: "peer.accept", peer: peer.id, tier }),
		onSuccess: () => changed(true),
	});
	const setTier = useMutation({
		mutationFn: (tier: Tier) => connection.request({ op: "peer.set", peer: peer.id, tier }),
		onSuccess: () => changed(),
	});
	const remove = useMutation({
		mutationFn: () => connection.request({ op: "peer.remove", peer: peer.id }),
		onSuccess: () => changed(),
	});
	const certify = useMutation({
		mutationFn: () => connection.request({ op: "person.certify", instance: peer.id }),
		onSuccess: () => changed(),
	});
	const revoke = useMutation({
		mutationFn: () => connection.request({ op: "person.revoke", instance: peer.id }),
		onSuccess: () => changed(),
	});
	const look = useMutation({ mutationFn: () => connection.request({ op: "discovery.look", instance: peer.id, hints: [] }) });
	const busy = accept.isPending || setTier.isPending || remove.isPending;
	// Certifying is a person's own doing, with the key this instance holds, and only for an
	// instance they said is theirs; revoking only makes sense for one it certified.
	const holdsKey = me !== null && me.holds_key && peer.tier === "mine";
	const certified = me !== null && peer.person?.id === me.id;
	return (
		<Stack gap="xs">
			{renaming ? (
				<Rename peer={peer} onDone={() => setRenaming(false)} />
			) : (
				<Group gap="xs">
					{peer.status === "pending" && (
						<>
							<Button size="xs" loading={accept.isPending} onClick={() => accept.mutate("peer")}>
								Accept
							</Button>
							<ConfirmButton
								label="Accept as my own"
								consequence="As one of your own instances it may do everything here, for good, without grants."
								confirm="Accept and trust it with everything"
								pending={busy}
								onConfirm={() => accept.mutate("mine")}
							/>
						</>
					)}
					<Button size="xs" variant="default" disabled={busy} onClick={() => setRenaming(true)}>
						Rename
					</Button>
					{peer.status !== "pending" &&
						(peer.tier === "peer" ? (
							<ConfirmButton
								label="Make it my own instance"
								consequence="It may then do everything here, for good, without grants."
								confirm="Trust it with everything"
								pending={busy}
								onConfirm={() => setTier.mutate("mine")}
							/>
						) : (
							<ConfirmButton
								label="Make it someone else's"
								consequence="It may then do only what its grants say."
								confirm="Limit it to its grants"
								pending={busy}
								onConfirm={() => setTier.mutate("peer")}
							/>
						))}
					{holdsKey && !certified && (
						<ConfirmButton
							label="Certify it as mine"
							consequence={`A certificate of your person key says ${peer.name} is yours. It is treated as you there: your messages are delivered to it, and what it does counts as yours. Only certify an instance you control.`}
							confirm="Certify it"
							pending={certify.isPending}
							onConfirm={() => certify.mutate()}
						/>
					)}
					{holdsKey && certified && (
						<ConfirmButton
							label="Revoke its certificate"
							consequence="For an instance that was lost or given away. It stops being you everywhere this is heard, and it cannot be undone; you would certify it anew."
							confirm="Revoke it"
							destructive
							pending={revoke.isPending}
							onConfirm={() => revoke.mutate()}
						/>
					)}
					<Tooltip label="Dials it now and shows what it answers; it grants nothing either way" withArrow>
						<Button size="xs" variant="subtle" loading={look.isPending} onClick={() => look.mutate()}>
							Look it up
						</Button>
					</Tooltip>
					<Button size="xs" variant="subtle" onClick={() => setLog(true)}>
						Request log
					</Button>
					<BlockControl target={{ what: "instance", id: peer.id, name: peer.name }} block={row.block} />
					<ConfirmButton
						label="Unlink"
						consequence={`The link with ${peer.name} ends${unlinkGrants(peer)}: nothing of it reaches anyone here and nothing of this instance reaches it. Its principals and what they wrote here stay.`}
						confirm={`Unlink ${peer.name}`}
						destructive
						pending={remove.isPending}
						onConfirm={() => remove.mutate()}
					/>
				</Group>
			)}
			{/* Outside the row of buttons above, so the answer does not land between them. */}
			{look.data && <Dialled found={look.data} />}
			{certify.data && (
				<Text size="sm" role="status">
					{certify.data.sent
						? `The certificate was offered to ${peer.name} over the link. It takes effect when it is adopted there.`
						: `${peer.name} is not linked, so the certificate was not sent. Carry it there and adopt it under Config, Identity.`}
				</Text>
			)}
			<Failure error={accept.error} />
			<Failure error={setTier.error} />
			<Failure error={remove.error} />
			<Failure error={certify.error} />
			<Failure error={revoke.error} />
			<Failure error={look.error} />
			<Modal opened={log} onClose={() => setLog(false)} title={`What ${peer.name} asked of this instance`} size="xl">
				{log && <Log peer={peer.id} />}
			</Modal>
		</Stack>
	);
}

/** How many grants an unlink takes with it, in the words the warning uses. */
function unlinkGrants(peer: PeerInfo): string {
	const live = peer.grants.filter(grant => grant.live).length;
	if (live === 0) return "";
	return live === 1 ? " and its one grant with it" : ` and its ${live} grants with it`;
}

/** What an instance answered when it was dialled. */
function Dialled({ found }: { found: Found }) {
	const { instance } = found;
	return (
		<Box w="100%">
			<Text size="sm" role="status">
				It answers as <Code>{instance.name}</Code>
				{instance.owner !== null && `, says it belongs to ${instance.owner.name}`}
				{instance.description !== null && `: ${instance.description}`}. It shows {count(found.agents.length, "agent")} and{" "}
				{count(found.people.length, "person", "people")}.
			</Text>
		</Box>
	);
}

/** The name this instance calls a peer by, which is the `@name` at the end of its principals' handles. */
function Rename({ peer, onDone }: { peer: PeerInfo; onDone(): void }) {
	const { connection } = useKnowd();
	const changed = useInstancesChanged();
	const [name, setName] = useState(peer.name);
	const problem = nameProblem(name);
	const rename = useMutation({
		mutationFn: (chosen: string) => connection.request({ op: "peer.set", peer: peer.id, name: chosen }),
		onSuccess: () => {
			// Every handle of its principals ends in the name.
			changed(true);
			onDone();
		},
	});
	const given = peer.given_name.toLowerCase();
	return (
		<Stack gap="xs">
			<Group gap="xs" align="flex-end">
				<TextInput
					size="xs"
					label="The name this instance calls it by"
					value={name}
					styles={MONO_INPUT}
					maxLength={SLUG_MAX}
					spellCheck={false}
					autoCapitalize="off"
					autoComplete="off"
					error={name === peer.name ? null : problem}
					onChange={event => setName(event.currentTarget.value.toLowerCase())}
				/>
				<Button size="xs" disabled={problem !== null || name === peer.name} loading={rename.isPending} onClick={() => rename.mutate(name)}>
					Save name
				</Button>
				{given !== peer.name && nameProblem(given) === null && (
					<Button size="xs" variant="default" loading={rename.isPending} onClick={() => rename.mutate(given)}>
						Call it {given}, as it calls itself
					</Button>
				)}
				<Button size="xs" variant="subtle" disabled={rename.isPending} onClick={onDone}>
					Cancel
				</Button>
			</Group>
			<Text size="xs" c="dimmed">
				It is the <Code>@{name === "" ? "name" : name}</Code> at the end of its principals' handles, so renaming it renames them
				all here. The other instance does not see this name.
			</Text>
			<Failure error={rename.error} />
		</Stack>
	);
}
