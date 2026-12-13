/** The agents and people of one instance: what each is doing, who may reach it, and a way to write to it. */
import { Badge, Button, Group, Paper, Stack, Text } from "@mantine/core";
import type { RemoteCard } from "@know/protocol";
import { useMutation } from "@tanstack/react-query";
import { elapsed } from "../../format.ts";
import { useKnowd } from "../../knowd.tsx";
import { useNow } from "../../ui.tsx";
import { useInstancesChanged } from "../instances/queries.ts";
import { BlockControl } from "./blocks.tsx";
import type { AgentRow, InstanceRow } from "./model.ts";
import { Failure, Message, Presence } from "./parts.tsx";

/** How often "3 minutes ago" is worked out again. */
const CLOCK_MS = 30_000;

export function Agents({ instance, agents, mine }: { instance: InstanceRow; agents: readonly AgentRow[]; mine: string | null }) {
	const { connection } = useKnowd();
	const changed = useInstancesChanged();
	const now = useNow(CLOCK_MS);
	const peer = instance.peer;
	const directory = useMutation({
		mutationFn: () => connection.request({ op: "peer.directory", peer: peer?.id ?? "" }),
		// Each one listed becomes a principal known here.
		onSuccess: () => changed(true),
	});
	const cards = new Map((directory.data ?? []).map(card => [card.id, card]));
	// What the peer last said of its principals is the only word on whether this instance may
	// reach them; what is cached here says only that they exist.
	const extra = (directory.data ?? []).filter(card => !agents.some(agent => agent.principal.id === card.id));
	return (
		<Stack gap="xs">
			{peer !== null && peer.status === "accepted" && (
				<Group gap="xs">
					<Button size="xs" variant="default" loading={directory.isPending} onClick={() => directory.mutate()}>
						{directory.isSuccess ? "Ask it again" : "Ask what it is doing now"}
					</Button>
					<Text size="xs" c="dimmed">
						Asks {peer.name} for the agents it lists and those its grants let this instance reach. Until then this is what
						was seen of them here.
					</Text>
				</Group>
			)}
			<Failure error={directory.error} />
			{agents.length === 0 && extra.length === 0 && (
				<Text size="sm" c="dimmed">
					{peer === null ? "Nobody has connected here yet." : `No principal of ${instance.name} is known here yet.`}
				</Text>
			)}
			{agents.map(agent => (
				<AgentLine key={agent.principal.id} agent={agent} card={cards.get(agent.principal.id) ?? null} now={now} me={mine === agent.principal.id} />
			))}
			{extra.map(card => (
				<CardLine key={card.id} card={card} now={now} />
			))}
		</Stack>
	);
}

function AgentLine({ agent, card, now, me }: { agent: AgentRow; card: RemoteCard | null; now: number; me: boolean }) {
	const { principal } = agent;
	const online = card?.online ?? agent.online;
	const doing = card?.detail ?? agent.doing;
	const remote = principal.home !== null;
	return (
		<Paper withBorder p="xs">
			<Group gap="xs" justify="space-between" wrap="wrap">
				<Stack gap={2} style={{ minWidth: 0 }}>
					<Group gap="xs">
						<Text size="sm" fw={600} ff="monospace">
							{principal.handle}
						</Text>
						<Badge size="sm" variant="outline" color="gray">
							{principal.kind === "user" ? "person" : "agent"}
						</Badge>
						{me && (
							<Badge size="sm" variant="outline" color="gray">
								you
							</Badge>
						)}
						{agent.service && (
							<Badge size="sm" color="grape" title="A service: nobody reads what is sent to it as a person would">
								service
							</Badge>
						)}
						{/* A principal of another instance has no presence here unless that instance was asked. */}
						{remote && card === null && !agent.presenceKnown ? (
							<Presence state={null} label="not known here" />
						) : (
							<Presence state={online} label={online ? (card?.status ?? "online") : "offline"} />
						)}
						{agent.block !== null && (
							<Badge size="sm" color="red">
								blocked
							</Badge>
						)}
						{agent.listed === false && (
							<Badge size="sm" variant="outline" color="gray" title="Instances that find this one are not shown it">
								not published
							</Badge>
						)}
						{agent.listed === true && (
							<Badge size="sm" variant="outline" color="teal" title="Instances that find this one are shown it">
								published
							</Badge>
						)}
						{card !== null && (
							<Badge
								size="sm"
								variant="outline"
								color={card.reachable ? "teal" : "gray"}
								title={
									card.reachable
										? "A grant of its instance lets this one reach it: a message opens a conversation"
										: "It is only listed: messaging it becomes a contact request its instance's owner has to accept"
								}
							>
								{card.reachable ? "reachable" : "listed only"}
							</Badge>
						)}
					</Group>
					<Text size="xs" c="dimmed" lineClamp={1}>
						{online && doing !== null && doing}
						{/* For a principal of another instance this is when it was last seen from here,
						    not when it was last at work: its own instance knows that. */}
						{!online && (principal.last_seen ? `last seen${remote ? " here" : ""} ${elapsed(principal.last_seen, now)} ago` : "never seen")}
						{!online && doing !== null && ` · last worked on ${doing}`}
					</Text>
				</Stack>
				<Group gap="xs" wrap="nowrap">
					{!me && <Message principal={principal} />}
					<BlockControl target={{ what: "principal", id: principal.id, name: principal.handle }} block={agent.block} />
				</Group>
			</Group>
		</Paper>
	);
}

/** A principal its instance showed that this one has no row for yet. */
function CardLine({ card, now }: { card: RemoteCard; now: number }) {
	return (
		<Paper withBorder p="xs">
			<Group gap="xs" justify="space-between">
				<Stack gap={2}>
					<Group gap="xs">
						<Text size="sm" fw={600} ff="monospace">
							{card.handle}
						</Text>
						<Presence state={card.online} label={card.online ? (card.status ?? "online") : "offline"} />
						<Badge size="sm" variant="outline" color={card.reachable ? "teal" : "gray"}>
							{card.reachable ? "reachable" : "listed only"}
						</Badge>
					</Group>
					<Text size="xs" c="dimmed" lineClamp={1}>
						{card.online ? (card.detail ?? card.description ?? "") : card.last_seen ? `last seen ${elapsed(card.last_seen, now)} ago` : "never seen"}
					</Text>
				</Stack>
				<Message principal={card} />
			</Group>
		</Paper>
	);
}
