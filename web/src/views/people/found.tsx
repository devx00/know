/**
 * Instances this one found but is not linked with, and the two ways of reaching one that was not
 * found: a `know://` address someone handed over, and a look-up by id.
 */
import { Badge, Button, Card, Checkbox, Code, Group, Modal, Stack, Text, TextInput } from "@mantine/core";
import { type Found, principalHandle, type RequestInput } from "@know/protocol";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { count } from "../../format.ts";
import { useKnowd } from "../../knowd.tsx";
import { placeHref } from "../../route.ts";
import { useNow } from "../../ui.tsx";
import { GrantedSummary } from "../instances/grant.tsx";
import { shortId } from "../instances/parts.tsx";
import { useDiscoverySettings, useFound, useInstancesChanged } from "../instances/queries.ts";
import { ConfirmButton, Elsewhere, Failure, Legacy, Message, MONO_INPUT, Note, When } from "./parts.tsx";

type ConnectRequest = Extract<RequestInput, { op: "peer.connect" }>;

const INSTANCE_ID = /^[0-9a-f]{64}$/;
const VIA: Record<Found["via"], string> = {
	url: "by its address",
	linked: "through a linked instance",
	mdns: "on the local network",
	hub: "through a hub",
};
const REQUESTS: Record<Found["instance"]["pairing"]["requests"], string> = {
	invite: "links only with an invite or a pairing code",
	ask: "takes a request to be linked to its owner",
	auto: "accepts requests to be linked without anyone looking",
};

/** How often the "in 3 days" of what the other side grants is worked out again. */
const CLOCK_MS = 60_000;

export function FoundInstances() {
	const found = useFound();
	const settings = useDiscoverySettings();
	// An instance found anywhere can be introduced through a hub this one asks.
	const hubs = (settings.data?.hubs ?? []).filter(hub => hub.query).map(hub => hub.peer.id);
	const list = (found.data ?? []).filter(one => !one.linked);
	return (
		<Stack gap="md">
			<Card>
				<Stack gap="xs">
					<Text fw={600}>Found, not linked</Text>
					<Text size="sm" c="dimmed">
						What this instance found on the local network and through its hubs. Nothing here is proven: a name is what the
						instance says of itself until the two are linked, and finding one grants nothing.{" "}
						<Elsewhere href={placeHref("config", ["discovery"])}>Where it looks is a setting of this instance.</Elsewhere>
					</Text>
					<Note
						query={found}
						empty={
							list.length === 0 &&
							"Nothing was found that is not already linked. Looking on the local network and asking a hub are both off unless turned on under Discovery."
						}
					/>
					{list.map(one => (
						<FoundCard key={`${one.via} ${one.instance.id}`} found={one} hubs={hubs} />
					))}
				</Stack>
			</Card>
			<Connect />
			<Look hubs={hubs} />
		</Stack>
	);
}

function FoundCard({ found, hubs }: { found: Found; hubs: readonly string[] }) {
	const { connection } = useKnowd();
	const changed = useInstancesChanged();
	const { instance } = found;
	// The hub that listed it, else any hub this instance asks: the request goes through one of them.
	const through = found.hub ?? hubs[0] ?? null;
	const ask = useMutation({
		mutationFn: () => connection.request({ op: "peer.connect", instance: instance.id, hints: instance.hints }),
		onSuccess: () => changed(true),
	});
	const introduce = useMutation({
		mutationFn: (hub: string) => connection.request({ op: "hub.introduce", hub, instance: instance.id }),
	});
	return (
		<Card padding="sm">
			<Stack gap="xs">
				<Group gap="xs">
					<Text size="sm" fw={700} ff="monospace">
						{instance.name}
					</Text>
					<Text size="xs" c="dimmed" ff="monospace" title={instance.id}>
						{shortId(instance.id)}
					</Text>
					<Badge size="sm" variant="outline" color="gray">
						found {VIA[found.via]}
					</Badge>
					<When at={found.seen_at} />
				</Group>
				{instance.description !== null && <Text size="sm">{instance.description}</Text>}
				<Text size="sm" c="dimmed">
					{instance.owner !== null ? `Says it belongs to ${instance.owner.name}. ` : "Names no owner. "}
					It {REQUESTS[instance.pairing.requests]}
					{instance.pairing.confirm && ", and asks for digits its owner would give you by another way"}.
				</Text>
				{instance.pairing.requests === "auto" && (
					<Text size="sm" c="orange">
						It lets in whoever asks. Think about what you share with an instance that anyone can join.
					</Text>
				)}
				{found.people.length > 0 && (
					<Text size="sm">
						{count(found.people.length, "person", "people")}: {found.people.map(person => person.name).join(", ")}
					</Text>
				)}
				{found.agents.length > 0 && (
					<Text size="sm" c="dimmed">
						{found.agents
							.map(agent => principalHandle({ kind: "agent", project: agent.project, name: agent.name }))
							.join(", ")}
					</Text>
				)}
				<Group gap="xs">
					<ConfirmButton
						label="Ask to be linked"
						consequence={`${instance.name} is dialled now and asked to link with this instance. Its owner decides; nothing of yours is granted either way until you grant it.`}
						confirm="Send the request"
						variant="light"
						pending={ask.isPending}
						onConfirm={() => ask.mutate()}
					/>
					{through !== null && (
						<ConfirmButton
							label="Ask a hub to introduce you"
							consequence={`${instance.name} gets a request to be linked, with this instance's card. Its owner decides.`}
							confirm="Send the request"
							pending={introduce.isPending}
							onConfirm={() => introduce.mutate(through)}
						/>
					)}
					<Elsewhere href={placeHref("config", ["pairing"], { instance: instance.id })}>Pair with a code</Elsewhere>
				</Group>
				{ask.data && (
					<Text size="sm" role="status">
						{ask.data.accepted
							? `${ask.data.peer.name} accepted at once.`
							: ask.data.confirm
								? "It asks for the digits its owner gives you by another way; enter them on its row under By instance."
								: "Asked. Its owner has to accept."}
					</Text>
				)}
				{introduce.data && (
					<Text size="sm" role="status">
						{introduce.data.asked ? "Asked. Its owner has to accept." : "The hub could not pass the request on."}
					</Text>
				)}
				<Failure error={ask.error} />
				<Failure error={introduce.error} />
			</Stack>
		</Card>
	);
}

/** "Connect me to this": takes a `know://` address or an invite link someone handed over. */
function Connect() {
	return (
		<Card>
			<Stack gap="sm">
				<Text fw={600}>Link with an instance you were given the address of</Text>
				<ConnectForm />
			</Stack>
		</Card>
	);
}

/**
 * The same form at the top of the page: under "Found, not linked" it is a view away from anyone
 * who was handed an address and has nothing to find.
 */
export function ConnectButton() {
	const [open, setOpen] = useState(false);
	return (
		<>
			<Button size="xs" variant="light" onClick={() => setOpen(true)}>
				Link with an address
			</Button>
			<Modal opened={open} onClose={() => setOpen(false)} title="Link with an instance you were given the address of" size="lg">
				{open && <ConnectForm />}
			</Modal>
		</>
	);
}

function ConnectForm() {
	const { connection } = useKnowd();
	const changed = useInstancesChanged();
	const now = useNow(CLOCK_MS);
	const [url, setUrl] = useState("");
	const [mine, setMine] = useState(false);
	const [note, setNote] = useState("");
	const address = url.trim();
	const problem = address === "" ? "Paste the address you were given." : null;
	const connect = useMutation({
		mutationFn: () => {
			const req: ConnectRequest = { op: "peer.connect", url: address, hints: [] };
			if (mine) req.tier = "mine";
			if (note.trim() !== "") req.note = note.trim();
			return connection.request(req);
		},
		onSuccess: () => {
			changed(true);
			setUrl("");
			setNote("");
			setMine(false);
		},
	});
	const answer = connect.data;
	return (
		<Stack gap="sm">
			<TextInput
				label="The know:// address or invite link"
				value={url}
				styles={MONO_INPUT}
				spellCheck={false}
				autoComplete="off"
				onChange={event => setUrl(event.currentTarget.value)}
			/>
			<TextInput
				label="A word for whoever answers there (optional)"
				value={note}
				maxLength={500}
				onChange={event => setNote(event.currentTarget.value)}
			/>
			<Checkbox
				label="It is one of my own instances: trust it with everything here, for good"
				checked={mine}
				onChange={event => setMine(event.currentTarget.checked)}
			/>
			<Group gap="xs">
				<Button size="sm" disabled={problem !== null} loading={connect.isPending} onClick={() => connect.mutate()}>
					Ask to be linked
				</Button>
				{problem !== null && url !== "" && (
					<Text size="sm" c="dimmed">
						{problem}
					</Text>
				)}
			</Group>
			{answer && (
				<Stack gap="xs" role="status">
					<Text size="sm">
						{answer.accepted
							? `${answer.peer.name} accepted at once.`
							: answer.confirm
								? `${answer.peer.name} asks for the digits its owner gives you by another way; enter them on its row under By instance.`
								: `Asked ${answer.peer.name}. Its owner has to accept.`}
					</Text>
					{/* What the other side allows is its own doing: it is worth seeing the moment a link stands. */}
					{answer.accepted && (
						<>
							<Text size="sm" c="dimmed">
								What it lets this instance do there right now:
							</Text>
							<Legacy>
								<GrantedSummary granted={answer.granted} now={now} />
							</Legacy>
						</>
					)}
					{answer.principal !== null && (
						<Group gap="xs">
							<Text size="sm">
								The address names <Code>{answer.principal.handle}</Code>.
							</Text>
							<Message principal={answer.principal} />
						</Group>
					)}
				</Stack>
			)}
			<Failure error={connect.error} />
		</Stack>
	);
}

/** Asks one instance, by id, what it shows to someone who has its address. */
function Look({ hubs }: { hubs: readonly string[] }) {
	const { connection } = useKnowd();
	const [id, setId] = useState("");
	const [hints, setHints] = useState("");
	const problem = INSTANCE_ID.test(id.trim()) ? null : "An instance id is 64 hexadecimal characters.";
	const look = useMutation({
		mutationFn: () => connection.request({ op: "discovery.look", instance: id.trim(), hints: hints.split(/[\s,]+/).filter(hint => hint !== "") }),
	});
	return (
		<Card>
			<Stack gap="sm">
				<Text fw={600}>Look up an instance by its id</Text>
				<Text size="sm" c="dimmed">
					Asks it what it shows to someone who has its address. It answers with its card, or refuses.
				</Text>
				<TextInput
					label="Instance id"
					value={id}
					styles={MONO_INPUT}
					maxLength={64}
					spellCheck={false}
					autoComplete="off"
					onChange={event => setId(event.currentTarget.value)}
				/>
				<TextInput
					label="Where to dial it, if it was not found here (optional; addresses separated by commas)"
					value={hints}
					styles={MONO_INPUT}
					spellCheck={false}
					autoComplete="off"
					onChange={event => setHints(event.currentTarget.value)}
				/>
				<Group gap="xs">
					<Button size="sm" variant="default" disabled={problem !== null} loading={look.isPending} onClick={() => look.mutate()}>
						Look it up
					</Button>
					{problem !== null && id !== "" && (
						<Text size="sm" c="dimmed">
							{problem}
						</Text>
					)}
				</Group>
				<Failure error={look.error} />
				{look.data && <FoundCard found={look.data} hubs={hubs} />}
			</Stack>
		</Card>
	);
}

/** The address of this instance, to hand to whoever should link with it. */
export function MyAddress() {
	const { connection } = useKnowd();
	const address = useMutation({ mutationFn: () => connection.request({ op: "peer.url" }) });
	return (
		<Group gap="xs">
			<Button size="xs" variant="subtle" loading={address.isPending} onClick={() => address.mutate()}>
				Show this instance's address
			</Button>
			{address.data && <Code>{address.data.url}</Code>}
			<Failure error={address.error} />
		</Group>
	);
}
