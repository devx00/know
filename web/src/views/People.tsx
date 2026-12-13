/**
 * Everyone and every instance this one knows, reachable or not, in one place: `#/people[/<view>]`.
 *
 * Two ways in over the same rows — by person and by instance — with the instances found but not
 * linked, and the blocks in force, beside them. Nothing here is a new op: the overview is built
 * in `people/model.ts` from what knowd already answers.
 */
import { Accordion, Avatar, Badge, Card, Checkbox, Group, ScrollArea, SegmentedControl, Stack, Text, TextInput, Title } from "@mantine/core";
import { IconSearch } from "@tabler/icons-react";
import type { PersonInfo } from "@know/protocol";
import { useMemo, useState } from "react";
import { usePrincipals } from "../data.ts";
import { count } from "../format.ts";
import { go, placeHref, usePlace } from "../route.ts";
import { useBlocks } from "./inbox/queries.ts";
import { useContacts, useDiscovery, useInstance, usePeers, usePeople, usePersonStatus } from "./instances/queries.ts";
import { Blocks } from "./people/blocks.tsx";
import { ConnectButton, FoundInstances, MyAddress } from "./people/found.tsx";
import { Instance } from "./people/instance.tsx";
import { agentsOf, buildOverview, filterInstances, filterPeople, type Filters, NO_FILTERS, type PersonRow, unclaimed } from "./people/model.ts";
import { Note } from "./people/parts.tsx";
import { Request } from "./people/requests.tsx";

const VIEWS = [
	{ value: "person", label: "By person" },
	{ value: "instance", label: "By instance" },
	{ value: "found", label: "Found, not linked" },
	{ value: "blocks", label: "Blocked" },
] as const;
type Which = (typeof VIEWS)[number]["value"];

const BOXES: readonly { key: keyof Omit<Filters, "text">; label: string; title: string }[] = [
	{ key: "reachable", label: "Reachable now", title: "Connected instances, and those with an agent online" },
	{ key: "mine", label: "Mine", title: "This instance and the ones trusted as your own" },
	{ key: "others", label: "Others", title: "Instances of someone else" },
	{ key: "blocked", label: "Blocked", title: "Instances or agents this instance refuses" },
	{ key: "waiting", label: "Waiting for me", title: "A request, digits to pass on, a certificate offered, messages undelivered" },
	{ key: "outdated", label: "Outdated", title: "Instances outside this one's range, or lacking what it can do" },
];

export function People() {
	const { path } = usePlace();
	const which: Which = VIEWS.find(view => view.value === path[0])?.value ?? "person";
	const [filters, setFilters] = useState<Filters>(NO_FILTERS);
	const instance = useInstance();
	const peers = usePeers();
	const principals = usePrincipals("");
	const people = usePeople();
	const contacts = useContacts("all");
	const blocks = useBlocks(false);
	const discovery = useDiscovery();
	const status = usePersonStatus();
	const me = status.data?.person ?? null;
	const overview = useMemo(
		() =>
			buildOverview({
				instance: instance.data,
				peers: peers.data ?? [],
				principals: principals.data ?? [],
				people: people.data ?? [],
				contacts: contacts.data ?? [],
				blocks: blocks.data ?? [],
				discovery: discovery.data?.cards ?? [],
				me,
				offers: new Set((status.data?.offers ?? []).map(offer => offer.from.id)),
			}),
		[instance.data, peers.data, principals.data, people.data, contacts.data, blocks.data, discovery.data, me, status.data],
	);
	const shownPeople = useMemo(() => filterPeople(overview.people, filters), [overview, filters]);
	const shownInstances = useMemo(() => filterInstances(overview.instances, filters), [overview, filters]);
	// This instance is always here, so counting it among the connected would never say anything.
	const connected = overview.instances.filter(row => !row.here && row.connected === true).length;
	// The principal of the person using the page, who is not offered a button to message themselves.
	const own = overview.people.find(person => person.you)?.local?.id ?? null;
	return (
		<ScrollArea h="100%" type="auto" offsetScrollbars="y">
			{/* `offsetScrollbars` keeps the cards clear of the scrollbar instead of under it, and
			    `miw={0}` so a long line inside shrinks with the window rather than widening the page. */}
			<Stack gap="md" pb="xl" maw={1100} miw={0}>
				<Group justify="space-between" align="flex-start" wrap="wrap">
					<Stack gap={2}>
						<Title order={2}>People</Title>
						<Text size="sm" c="dimmed">
							{count(overview.people.length, "person", "people")} on {count(overview.instances.length, "instance")}
							{/* Only the others can be connected: this one is the one the page is read from. */}
							{overview.instances.length > 1 &&
								(connected === 0 ? ", none of the others connected now" : `, ${count(connected, "other instance")} connected now`)}
							{overview.waiting.length > 0 && `, ${count(overview.waiting.length, "request")} waiting for you`}.
						</Text>
					</Stack>
					<Group gap="xs">
						<ConnectButton />
						<MyAddress />
					</Group>
				</Group>
				{/* Four names do not fit a narrow window side by side, and none of them may be cut
				    off: the switch scrolls sideways instead. */}
				<ScrollArea type="auto" offsetScrollbars="x">
					<SegmentedControl
						size="sm"
						value={which}
						onChange={value => go(placeHref("people", [value]))}
						data={VIEWS.map(view => ({
							value: view.value,
							label: view.value === "blocks" && overview.blocks.length > 0 ? `${view.label} (${overview.blocks.length})` : view.label,
						}))}
					/>
				</ScrollArea>
				{(which === "person" || which === "instance") && (
					<Card padding="sm">
						<Stack gap="xs">
							<TextInput
								value={filters.text}
								placeholder="A name, a handle or an instance"
								leftSection={<IconSearch size={16} />}
								aria-label="Search people, agents and instances"
								onChange={event => setFilters({ ...filters, text: event.currentTarget.value })}
							/>
							<Group gap="md" wrap="wrap">
								{BOXES.map(box => (
									<Checkbox
										key={box.key}
										size="xs"
										label={box.label}
										title={box.title}
										checked={filters[box.key]}
										onChange={event => setFilters({ ...filters, [box.key]: event.currentTarget.checked })}
									/>
								))}
							</Group>
						</Stack>
					</Card>
				)}
				{(which === "person" || which === "instance") && overview.waiting.length > 0 && (
					<Card>
						<Stack gap="xs">
							<Text fw={600}>Waiting for your answer</Text>
							<Text size="sm" c="dimmed">
								Another instance asks here when it wants to be linked, or when one of its principals wants to contact an
								agent it has no grant for. Accepting links the instance if it was not linked yet, and lets that principal
								contact the one it asked for. It grants nothing else.
							</Text>
							{overview.waiting.map(request => (
								<Request key={request.id} request={request} />
							))}
						</Stack>
					</Card>
				)}
				{which === "person" && (
					<Stack gap="md">
						<Note
							query={peers}
							empty={shownPeople.length === 0 && (overview.people.length === 0 ? "Nobody has connected here yet." : "Nobody matches these filters.")}
						/>
						{shownPeople.map(person => (
							<Person key={person.id} person={person} me={me} mine={own} />
						))}
					</Stack>
				)}
				{which === "instance" && (
					<Card padding="xs">
						<Note
							query={peers}
							empty={shownInstances.length === 0 && "No instance matches these filters."}
						/>
						<Accordion variant="separated" chevronPosition="left" multiple>
							{shownInstances.map(row => (
								<Instance key={row.id} row={row} agents={row.agents} me={me} mine={own} />
							))}
						</Accordion>
						{shownInstances.length > 1 && (
							<Text size="xs" c="dimmed" p="xs">
								{shownInstances
									.slice(1)
									.filter(row => unclaimed(row, overview.people) > 0)
									.map(row => `${row.name}: ${count(unclaimed(row, overview.people), "agent")} whose owner is not known here`)
									.join(". ")}
							</Text>
						)}
					</Card>
				)}
				{which === "found" && <FoundInstances />}
				{which === "blocks" && <Blocks />}
			</Stack>
		</ScrollArea>
	);
}

/** One person: who they are here, and each of their instances with their agents under it. */
function Person({ person, me, mine }: { person: PersonRow; me: PersonInfo | null; mine: string | null }) {
	const instances = person.instances;
	const agents = instances.reduce((total, row) => total + agentsOf(row, person).length, 0);
	return (
		<Card padding="sm">
			<Stack gap="xs">
				<Group gap="sm" align="center" wrap="wrap">
					<Avatar color={person.you ? "indigo" : "gray"} radius="xl" size="md">
						{person.name.slice(0, 1).toUpperCase()}
					</Avatar>
					<Stack gap={0}>
						<Group gap="xs">
							<Text fw={700}>{person.name}</Text>
							{person.you && (
								<Badge size="sm" color="indigo">
									you
								</Badge>
							)}
							{person.kind === "key" && (
								<Badge size="sm" variant="outline" color="teal" title="One identity on every instance that holds a certificate of their key">
									person key
								</Badge>
							)}
							{person.kind === "principal" && (
								<Badge size="sm" variant="outline" color="gray" title="No person key: on each instance they are a person of their own">
									no person key
								</Badge>
							)}
							{person.kind === "unknown" && (
								<Badge size="sm" variant="outline" color="gray" title="No person of this instance is known here yet">
									owner not known
								</Badge>
							)}
							{person.holdsKey && (
								<Badge size="sm" variant="outline" color="indigo" title="This instance holds their secret key: it can certify and revoke their instances">
									key held here
								</Badge>
							)}
							{person.block !== null && (
								<Badge size="sm" color="red">
									blocked
								</Badge>
							)}
						</Group>
						<Text size="xs" c="dimmed">
							{person.local !== null && `${person.local.handle} · `}
							{count(instances.length, "instance")}, {count(agents, "agent")}
							{person.elsewhere.length > 0 && `, and ${count(person.elsewhere.length, "instance")} this one is not linked with`}
						</Text>
					</Stack>
				</Group>
				<Accordion variant="separated" chevronPosition="left" multiple>
					{instances.map(row => (
						<Instance key={row.id} row={row} agents={agentsOf(row, person)} me={me} mine={mine} />
					))}
				</Accordion>
			</Stack>
		</Card>
	);
}
