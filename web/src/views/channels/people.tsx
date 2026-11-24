/** How the principals of a conversation are named and told apart: people from agents, and whose each agent is. */
import type { ChannelSummary, Principal } from "@know/protocol";
import { agentHref } from "../../route.ts";
import { principalInitials } from "../../ui.tsx";

const USER_PREFIX = "user/";

/** A person's name from their principal id. */
export function personName(id: string): string {
	return id.startsWith(USER_PREFIX) ? id.slice(USER_PREFIX.length) : id;
}

/** A person by name, an agent by `<project>/<name>`. */
export function principalLabel(principal: Principal): string {
	return principal.kind === "user" ? principal.name : principal.id;
}

/** `me`: the principal id of the person using the page. */
export function principalRole(principal: Principal, me: string | null): string {
	if (principal.kind === "user") return principal.id === me ? "you" : "person";
	if (principal.owner === null) return "agent";
	return principal.owner === me ? "your agent" : `agent of ${personName(principal.owner)}`;
}

/** Who a direct channel is with: its participants without the user, or all of them when the user is not among them. */
export function counterparts(summary: ChannelSummary, me: string | null): Principal[] {
	const others = summary.participants.filter(principal => principal.id !== me);
	return others.length > 0 ? others : summary.participants;
}

/** What a conversation is called: `#name`, or the people and agents it is with. */
export function conversationTitle(summary: ChannelSummary, me: string | null): string {
	if (summary.kind === "topic") return `#${summary.name}`;
	const others = counterparts(summary, me);
	return others.length > 0 ? others.map(principalLabel).join(", ") : "Direct conversation";
}

/** Whether a conversation's name, description and participants hold every one of the lowercase `words`. */
export function conversationMatches(summary: ChannelSummary, words: readonly string[]): boolean {
	const text = [summary.name, summary.description, ...summary.participants.flatMap(principal => [principal.id, principal.owner ?? ""])]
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
		<span className={`avatar ${principal.kind} channels-avatar${small ? " channels-avatar-small" : ""}`} aria-hidden="true">
			{principalInitials(principal, 2)}
		</span>
	);
}

/** The badge of a whole conversation: its one counterpart, how many there are, or `#` for a topic channel. */
export function ConversationAvatar({ summary, me }: { summary: ChannelSummary; me: string | null }) {
	if (summary.kind === "topic") {
		return (
			<span className="avatar channels-avatar channels-avatar-topic" aria-hidden="true">
				#
			</span>
		);
	}
	const others = counterparts(summary, me);
	const [only] = others;
	if (others.length === 1 && only !== undefined) return <Avatar principal={only} />;
	return (
		<span className="avatar channels-avatar channels-avatar-group" aria-hidden="true">
			{others.length}
		</span>
	);
}

/** A principal by name with what it is; an agent links to its directory row. */
export function Who({ principal, me }: { principal: Principal; me: string | null }) {
	const label = principalLabel(principal);
	return (
		<span className="channels-who">
			{principal.kind === "agent" ? (
				<a className="channels-who-name" href={agentHref(principal.id)} title="Show in the agent directory">
					{label}
				</a>
			) : (
				<span className="channels-who-name">{label}</span>
			)}
			<span className={`channels-role channels-role-${principal.kind}`}>{principalRole(principal, me)}</span>
		</span>
	);
}
