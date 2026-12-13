/**
 * How this instance can be found and what it shows to who finds it: `#/config/discovery`. Being
 * found grants nothing; that is Pairing and grants. What this instance found is on People, which
 * owns every list of other instances.
 */
import { Badge, Button, Card, Checkbox, Group, NativeSelect, Stack, Text } from "@mantine/core";
import type { DiscoveryMethod, DiscoveryMethodSettings, DiscoverySettings, RequestInput } from "@know/protocol";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useKnowd } from "../knowd.tsx";
import { placeHref } from "../route.ts";
import { Direction, Link, Part } from "./config/parts.tsx";
import { Discovery as Listed } from "./instances/discovery.tsx";
import { useDiscoverySettings, useInstancesChanged, usePeers } from "./instances/queries.ts";
import { Failure, When } from "./people/parts.tsx";
import { QueryState } from "./tasks/parts.tsx";

type ConfigureRequest = Extract<RequestInput, { op: "discovery.configure" }>;
type Change = Omit<ConfigureRequest, "op">;

const METHODS: readonly { id: DiscoveryMethod; label: string; what: string }[] = [
	{
		id: "url",
		label: "By address",
		what: "Whoever was given this instance's know:// address can ask it what it shows. An address can always be used; this decides what it shows.",
	},
	{ id: "linked", label: "By linked instances", what: "The instances this one is linked with can ask it what it shows." },
	{
		id: "mdns",
		label: "On the local network",
		what: "This instance announces itself by mDNS/Bonjour. Anyone on the same network can read its name, its owner's name and how it takes requests, without asking. Off unless turned on.",
	},
	{
		id: "hub",
		label: "Through a hub",
		what: "This instance publishes what it shows to the hubs chosen below, where instances linked with the hub can search it. Off unless turned on.",
	},
];

export function Discovery() {
	const settings = useDiscoverySettings();
	return (
		<Stack gap="lg">
			<Part
				title="How this instance can be found"
				intro={
					<>
						Being found is not access. Each way below only decides what someone can see: this instance's card, its people, its
						agents. Whoever finds something still has to be linked with this instance (see{" "}
						<Link href={placeHref("config", ["pairing"])}>Pairing</Link>) and be granted something before they can do
						anything. What this instance found is on <Link href={placeHref("people", ["found"])}>People</Link>.
					</>
				}
			>
				<QueryState query={settings} />
				{settings.data && <Methods settings={settings.data} />}
			</Part>
			<Listed />
		</Stack>
	);
}

function Methods({ settings }: { settings: DiscoverySettings }) {
	const { connection } = useKnowd();
	const queryClient = useQueryClient();
	const changed = useInstancesChanged();
	const configure = useMutation({
		mutationFn: (change: Change) => connection.request({ op: "discovery.configure", ...change }),
		onSuccess: answer => {
			queryClient.setQueryData(["instances", "discovery-settings"], answer);
			changed();
		},
	});
	const busy = configure.isPending;
	return (
		<>
			<Stack gap="sm">
				{METHODS.map(method => (
					<MethodCard
						key={method.id}
						method={method}
						value={settings.methods[method.id]}
						busy={busy}
						onChange={change => configure.mutate({ method: method.id, ...change })}
					/>
				))}
			</Stack>
			<Checkbox
				label="Look for other instances on the local network. Looking does not make this instance findable."
				checked={settings.browse_mdns}
				disabled={busy}
				onChange={event => configure.mutate({ browse_mdns: event.currentTarget.checked })}
			/>
			<Checkbox
				label="Serve as a hub: a directory the instances linked with this one can publish to and search."
				checked={settings.serves_hub}
				disabled={busy}
				onChange={event => configure.mutate({ serves_hub: event.currentTarget.checked })}
			/>
			<Failure error={configure.error} />
			<Hubs settings={settings} />
		</>
	);
}

function MethodCard({
	method,
	value,
	busy,
	onChange,
}: {
	method: (typeof METHODS)[number];
	value: DiscoveryMethodSettings;
	busy: boolean;
	onChange(change: Partial<Pick<Change, "on" | "instance" | "people" | "agents">>): void;
}) {
	const shown = [value.instance && "the instance", value.people && "its people", value.agents === "all" ? "all agents" : value.agents === "listed" && "listed agents"].filter(
		part => part !== false,
	);
	return (
		<Card withBorder padding="sm">
			<Stack gap="xs">
				<Group gap="xs">
					<Text size="sm" fw={700}>
						{method.label}
					</Text>
					<Badge size="sm" color={value.on ? "green" : "gray"}>
						{value.on ? "on" : "off"}
					</Badge>
					{value.on && (
						<Text size="sm" c="dimmed">
							shows {shown.length === 0 ? "nothing" : shown.join(", ")}
						</Text>
					)}
				</Group>
				<Text size="sm" c="dimmed">
					{method.what}
				</Text>
				<Stack gap={6}>
					{method.id !== "url" && (
						<Checkbox
							label="On"
							checked={value.on}
							disabled={busy}
							onChange={event => onChange({ on: event.currentTarget.checked })}
						/>
					)}
					<Checkbox
						label="Show this instance: its name, description, owner and how it takes requests"
						checked={value.instance}
						disabled={busy || !value.on}
						onChange={event => onChange({ instance: event.currentTarget.checked })}
					/>
					<Checkbox
						label="Show its people"
						checked={value.people}
						disabled={busy || !value.on}
						onChange={event => onChange({ people: event.currentTarget.checked })}
					/>
					<NativeSelect
						label="Agents shown"
						w={320}
						value={value.agents}
						disabled={busy || !value.on}
						data={[
							{ value: "none", label: "None" },
							{ value: "listed", label: "Those listed under Discoverable agents" },
							{ value: "all", label: "All" },
						]}
						onChange={event =>
							onChange({ agents: event.currentTarget.value === "all" ? "all" : event.currentTarget.value === "listed" ? "listed" : "none" })
						}
					/>
				</Stack>
			</Stack>
		</Card>
	);
}

/** The linked instances this one uses as directories. */
function Hubs({ settings }: { settings: DiscoverySettings }) {
	const { connection } = useKnowd();
	const queryClient = useQueryClient();
	const peers = usePeers().data ?? [];
	const [adding, setAdding] = useState("");
	const set = useMutation({
		mutationFn: (hub: { peer: string; publish: boolean; query: boolean }) => connection.request({ op: "hub.set", ...hub }),
		onSuccess: () => {
			setAdding("");
			void queryClient.invalidateQueries({ queryKey: ["instances", "discovery-settings"] });
		},
	});
	const candidates = peers.filter(peer => peer.status === "accepted" && !settings.hubs.some(hub => hub.peer.id === peer.id));
	return (
		<>
			<Direction>Hubs</Direction>
			<Text size="sm" c="dimmed">
				A hub is a linked instance that serves as a directory. Publishing there puts what "Through a hub" shows where the
				hub's other instances can search it; asking it lets this instance find them.
			</Text>
			{settings.hubs.length === 0 && (
				<Text size="sm" c="dimmed">
					No hub is used.
				</Text>
			)}
			<Stack gap="xs">
				{settings.hubs.map(hub => (
					<Group key={hub.peer.id} gap="md">
						<Text size="sm" fw={600} ff="monospace">
							{hub.peer.name}
						</Text>
						<Checkbox
							label="publish there"
							checked={hub.publish}
							disabled={set.isPending}
							onChange={event => set.mutate({ peer: hub.peer.id, publish: event.currentTarget.checked, query: hub.query })}
						/>
						<Checkbox
							label="ask it when looking"
							checked={hub.query}
							disabled={set.isPending}
							onChange={event => set.mutate({ peer: hub.peer.id, publish: hub.publish, query: event.currentTarget.checked })}
						/>
						{hub.published_at !== null && (
							<Group gap={4}>
								<Text size="sm" c="dimmed">
									last published
								</Text>
								<When at={hub.published_at} />
							</Group>
						)}
						<Text size="sm" c="dimmed">
							Unticking both stops using it.
						</Text>
					</Group>
				))}
			</Stack>
			{candidates.length > 0 && (
				<Group gap="xs" align="flex-end">
					<NativeSelect
						aria-label="A linked instance to use as a hub"
						w={320}
						value={adding}
						data={[
							{ value: "", label: "Use a linked instance as a hub" },
							...candidates.map(peer => ({ value: peer.id, label: peer.name })),
						]}
						onChange={event => setAdding(event.currentTarget.value)}
					/>
					<Button
						size="xs"
						variant="default"
						disabled={adding === ""}
						loading={set.isPending}
						onClick={() => set.mutate({ peer: adding, publish: false, query: true })}
					>
						Ask it when looking
					</Button>
				</Group>
			)}
			<Failure error={set.error} />
		</>
	);
}
