/** How the principals of a conversation are named and told apart: people from agents, and whose each agent is. */
import { type ChannelSummary, type Party, parties, partyLabel, type Principal } from "@know/protocol";
import { Anchor, Avatar as Badge, Group, Text, Tooltip } from "@mantine/core";
import { useHandles } from "../../data.ts";
import { agentHref } from "../../route.ts";
import { homeName, principalInitials } from "../../ui.tsx";

const USER_PREFIX = "user/";

/** A person by name, an agent by its handle (`<project>`, or `<project>/<name>`); one of a linked instance with `@` and that instance's name. */
export function principalLabel(principal: Principal): string {
	if (principal.kind !== "user") return principal.handle;
	const home = homeName(principal);
	return home === null ? principal.name : `${principal.name}@${home}`;
}

/**
 * What a principal is to the person using the page, whose principal id is `me`: a person, or whose
 * agent, and for one of a linked instance where it is. The owner is an id, named from the
 * directory; an agent is only "agent" until that is here.
 */
export function Role({ principal, me }: { principal: Principal; me: string | null }) {
	const handles = useHandles();
	const home = homeName(principal);
	const where = home === null ? "" : ` on ${home}`;
	if (principal.kind === "user") return principal.id === me ? "you" : `person${where}`;
	if (principal.owner === null) return `agent${where}`;
	if (principal.owner === me) return "your agent";
	const owner = handles[principal.owner];
	if (owner === undefined) return `agent${where}`;
	// A remote owner's handle names the instance already.
	return `agent of ${owner.startsWith(USER_PREFIX) ? owner.slice(USER_PREFIX.length) : owner}`;
}

/** What a principal's role reads as, beside its name. */
export function RoleText({ principal, me }: { principal: Principal; me: string | null }) {
	return (
		<Text component="span" size="xs" c="dimmed" style={{ whiteSpace: "nowrap" }}>
			<Role principal={principal} me={me} />
		</Text>
	);
}

/**
 * Who a direct channel is with, as parties: the user left out (their own other instances with
 * them), or everyone when that would leave nobody. A person with a person key takes part on every
 * instance of theirs and is one party here.
 */
export function counterparts(summary: ChannelSummary, me: string | null): Party[] {
	const all = parties(summary.participants);
	const others = all.filter(party => party.instances.every(principal => principal.id !== me));
	return others.length > 0 ? others : all;
}

/** What a party is called: its principal's label, and for a person on several instances how many. */
export function partyTitle(party: Party): string {
	return partyLabel(party, principalLabel);
}

/** The linked instances a conversation reaches into: the name this instance has for each, by instance id. */
export function conversationHomes(summary: ChannelSummary): Map<string, string> {
	const homes = new Map<string, string>();
	for (const principal of summary.participants) {
		const name = homeName(principal);
		if (principal.home !== null && name !== null) homes.set(principal.home, name);
	}
	return homes;
}

/** What a conversation is called: `#name`, or the people and agents it is with. */
export function conversationTitle(summary: ChannelSummary, me: string | null): string {
	if (summary.kind === "topic") return `#${summary.name}`;
	const others = counterparts(summary, me);
	return others.length > 0 ? others.map(partyTitle).join(", ") : "Direct conversation";
}

/**
 * Whether a conversation's name, description and participants hold every one of the lowercase
 * `words`. `handles`: the directory's handles by id, which name the people the participants work for.
 */
export function conversationMatches(summary: ChannelSummary, words: readonly string[], handles: Readonly<Record<string, string>>): boolean {
	const text = [
		summary.name,
		summary.description,
		...summary.participants.flatMap(principal => [principal.handle, (principal.owner !== null && handles[principal.owner]) || ""]),
	]
		.join("\n")
		.toLowerCase();
	return words.every(word => text.includes(word));
}

/** A channel the list does not know (yet): its name, unless that is a generated one. */
export function unknownTitle(name: string): string {
	return name.startsWith("direct-") ? "Direct conversation" : `#${name}`;
}

/** A round badge for people, a squared one for agents. */
export function Avatar({ principal, small = false }: { principal: Principal; small?: boolean }) {
	return (
		<Badge
			size={small ? 26 : 36}
			// Agents are squared, so they are told from people at a glance.
			radius={principal.kind === "agent" ? "sm" : "xl"}
			// Both filled: the light variant drew an agent's initials in grey on a square barely off
			// the background, which in the dark scheme was hard to make out at all.
			variant="filled"
			color={principal.kind === "user" ? "indigo" : "teal"}
			aria-hidden="true"
		>
			<Text fz={small ? 10 : 13} fw={600} lh={1}>
				{principalInitials(principal, 2)}
			</Text>
		</Badge>
	);
}

/** The badge of a whole conversation: its one counterpart, how many there are, or `#` for a topic channel. */
export function ConversationAvatar({ summary, me, size = 36 }: { summary: ChannelSummary; me: string | null; size?: number }) {
	const small = size < 36;
	if (summary.kind === "topic") {
		return (
			<Badge size={size} radius="sm" variant="outline" color="indigo" aria-hidden="true">
				<Text fz={small ? 13 : 17} fw={600} lh={1}>
					#
				</Text>
			</Badge>
		);
	}
	const others = counterparts(summary, me);
	const [only] = others;
	if (others.length === 1 && only !== undefined) return <Avatar principal={only.principal} small={small} />;
	return (
		<Badge size={size} radius="xl" variant="outline" color="gray" aria-hidden="true">
			<Text fz={small ? 10 : 13} fw={600} lh={1}>
				{others.length}
			</Text>
		</Badge>
	);
}

/** A party by name with what it is; an agent links to its directory row. A person on several instances says so. */
export function Who({ party, me }: { party: Party; me: string | null }) {
	const { principal } = party;
	const label = principalLabel(principal);
	const instances = party.instances.length > 1 ? party.instances.map(one => one.handle).join(", ") : null;
	return (
		<Group gap={5} align="baseline" wrap="nowrap" display="inline-flex">
			{principal.kind === "agent" ? (
				<Tooltip label="Show in the agent directory" withArrow openDelay={400}>
					<Anchor href={agentHref(principal.id)} size="sm" fw={600}>
						{label}
					</Anchor>
				</Tooltip>
			) : (
				<Tooltip label={instances === null ? label : `One person on several instances: ${instances}`} withArrow openDelay={400}>
					<Text size="sm" fw={600}>
						{label}
						{instances !== null && ` (${party.instances.length} instances)`}
					</Text>
				</Tooltip>
			)}
			<RoleText principal={principal} me={me} />
		</Group>
	);
}
