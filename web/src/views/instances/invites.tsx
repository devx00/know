/** Invites: links that carry access, for one of the person's own instances or for a colleague's. */
import { Badge, Button, Card, Checkbox, Group, NativeSelect, NumberInput, Radio, Stack, Text, Textarea } from "@mantine/core";
import type { InviteInfo, RequestInput, Tier } from "@know/protocol";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { usePrincipals } from "../../data.ts";
import { fullTime } from "../../format.ts";
import { useKnowd } from "../../knowd.tsx";
import { useNow } from "../../ui.tsx";
import { CopyAction, Copyable, Part, Result, Warning } from "../config/parts.tsx";
import { ConfirmButton, Failure, When } from "../people/parts.tsx";
import { QueryState } from "../tasks/parts.tsx";
import { Expiry, NO_POLICY, PolicyFields, PolicySummary, policyProblem, policyRequest } from "./grant.tsx";
import { durationWords } from "./parts.tsx";
import { useInstancesChanged, useInvites } from "./queries.ts";

type CreateRequest = Extract<RequestInput, { op: "invite.create" }>;

/** An invite just created, with the one copy of its URL. */
interface Created {
	id: string;
	url: string;
	/** The same invite with the pairing code in place of the token; only for a short invite. */
	codeUrl?: string;
	code?: string | null;
}

const HOUR = 3600;
const DAY = 86400;
/** How long an invite can be used, in seconds, besides "until revoked". */
const VALID_FOR: readonly number[] = [HOUR, DAY, 7 * DAY];
const USES_MAX = 1000;
const NOTE_MAX = 500;
const CLOCK_MS = 60_000;

export function Invites() {
	const invites = useInvites();
	const now = useNow(CLOCK_MS);
	/** Kept until dismissed: the daemon cannot show a URL again. */
	const [created, setCreated] = useState<readonly Created[]>([]);
	const list = invites.data ?? [];
	return (
		<Stack gap="lg">
			<Part
				title="New invite"
				intro="An invite is a link that links whoever opens it with this instance at once, with the access you choose here. Hand it over by a way only the right person reads."
			>
				<NewInvite onCreated={invite => setCreated(shown => [invite, ...shown])} />
				{created.map(invite => (
					<Result key={invite.id}>
						<Text size="sm">
							<strong>This link is shown only this once.</strong> The token in it is stored nowhere else, so copy it now. It
							stays here until you dismiss it or leave this page.
						</Text>
						<Copyable value={invite.url} label="The invite link" />
						{invite.codeUrl !== undefined && (
							<>
								<Text size="sm">
									<strong>Pairing code {invite.code}</strong>, short enough to read out. The link below carries the code
									rather than the token, so it runs out when the code does; an instance older than this one reads it as a
									plain address and asks to be linked without an invite.
								</Text>
								<Copyable value={invite.codeUrl} label="The link that carries the pairing code" />
							</>
						)}
						<Group gap="xs">
							<CopyAction text={invite.url} label="Copy link" />
							{invite.codeUrl !== undefined && <CopyAction text={invite.codeUrl} label="Copy code link" />}
							<Button
								size="xs"
								variant="subtle"
								onClick={() => setCreated(shown => shown.filter(other => other.id !== invite.id))}
							>
								Dismiss
							</Button>
						</Group>
					</Result>
				))}
			</Part>
			<Part title="Invites">
				<QueryState query={invites} empty={list.length === 0 && "No invite has been created yet."} />
				<Stack gap="sm">
					{list.map(invite => (
						<InviteCard key={invite.id} invite={invite} now={now} />
					))}
				</Stack>
			</Part>
		</Stack>
	);
}

function NewInvite({ onCreated }: { onCreated(invite: Created): void }) {
	const { connection } = useKnowd();
	const changed = useInstancesChanged();
	/** Whose instance the invite is for; null until chosen. */
	const [kind, setKind] = useState<Tier | null>(null);
	/** Seconds the link can be used, as the select has them; empty for until revoked. */
	const [validFor, setValidFor] = useState(String(DAY));
	const [note, setNote] = useState("");
	/** The id of the local agent the link hands over; empty for none. */
	const [handover, setHandover] = useState("");
	const [draft, setDraft] = useState({ ...NO_POLICY, contact: true });
	const [perPrincipal, setPerPrincipal] = useState(false);
	/** Whether the invite also gets a pairing code, short enough to read out, and a link carrying it. */
	const [withCode, setWithCode] = useState(false);
	const [uses, setUses] = useState("1");
	const agents = (usePrincipals("").data ?? [])
		.filter(principal => principal.home === null && principal.kind === "agent")
		.sort((a, b) => a.handle.localeCompare(b.handle));
	const times = Number(uses);
	const problem =
		kind !== "peer"
			? null
			: !Number.isInteger(times) || times < 1 || times > USES_MAX
				? `It can be used between 1 and ${USES_MAX} times.`
				: policyProblem(draft);
	const create = useMutation({
		mutationFn: () => {
			const req: CreateRequest =
				kind === "mine"
					? { op: "invite.create", tier: "mine", uses: 1, valid_for: Number(validFor) }
					: {
							op: "invite.create",
							tier: "peer",
							...policyRequest(draft),
							per_principal: perPrincipal,
							uses: times,
							valid_for: validFor === "" ? null : Number(validFor),
						};
			if (kind === "peer" && handover !== "") req.principal = handover;
			if (withCode) req.short = true;
			if (note.trim() !== "") req.note = note.trim();
			return connection.request(req);
		},
		onSuccess: ({ invite, url, code_url }) => {
			changed();
			onCreated({ id: invite.id, url, codeUrl: code_url, code: invite.code });
			setKind(null);
			setWithCode(false);
			setNote("");
		},
	});
	const choose = (next: Tier) => {
		setKind(next);
		// "Until revoked" is not offered for an instance that gets everything.
		if (next === "mine" && validFor === "") setValidFor(String(DAY));
	};
	const pick = (agent: string) => {
		setHandover(agent);
		// The grant reaches the agent handed over whatever the form says; ticking it shows that.
		if (agent !== "" && !draft.everyAgent && !draft.agents.includes(agent)) setDraft({ ...draft, agents: [...draft.agents, agent] });
	};
	return (
		<form
			onSubmit={event => {
				event.preventDefault();
				if (kind !== null && problem === null) create.mutate();
			}}
		>
			<Stack gap="sm" maw={640}>
				<Radio.Group label="Who the invite is for" value={kind ?? ""} onChange={value => choose(value === "mine" ? "mine" : "peer")}>
					<Stack gap={4} mt={4}>
						<Radio value="mine" label="For one of my own instances" />
						<Radio value="peer" label="For a colleague" />
					</Stack>
				</Radio.Group>
				{kind === "mine" && (
					<Warning>
						Whoever opens this link within the time below becomes an instance trusted with everything: it may reach every
						agent here, read and write every scope, assign tasks and take open tasks, for good. Hand it only to yourself. It can be used once.
					</Warning>
				)}
				{kind === "peer" && (
					<>
						<NativeSelect
							label="Agent to hand over (optional)"
							value={handover}
							data={[
								{ value: "", label: "None: the link only links the two instances" },
								...agents.map(agent => ({ value: agent.id, label: agent.handle })),
							]}
							onChange={event => pick(event.currentTarget.value)}
						/>
						{handover !== "" && (
							<Text size="sm" c="dimmed">
								The link names this agent, and its grant always lets the other side reach and contact it, whatever is set
								below.
							</Text>
						)}
						<PolicyFields draft={draft} onChange={setDraft} starts="from when the invite is used" />
						<Checkbox
							label="Only for whoever opens it, not for their whole instance"
							checked={perPrincipal}
							onChange={event => setPerPrincipal(event.currentTarget.checked)}
						/>
						<NumberInput
							label="How many times it can be used"
							min={1}
							max={USES_MAX}
							step={1}
							w={220}
							value={uses}
							onChange={value => setUses(String(value))}
						/>
					</>
				)}
				{kind !== null && (
					<>
						<NativeSelect
							label="How long the link can be used"
							value={validFor}
							data={[
								...VALID_FOR.map(seconds => ({ value: String(seconds), label: durationWords(seconds) })),
								...(kind === "peer" ? [{ value: "", label: "Until revoked" }] : []),
							]}
							onChange={event => setValidFor(event.currentTarget.value)}
						/>
						<Checkbox
							label="Also give it a pairing code, short enough to read out (good for ten minutes)"
							checked={withCode}
							onChange={event => setWithCode(event.currentTarget.checked)}
						/>
						<Textarea
							label="Note: what it is for, shown in the list below (optional)"
							autosize
							minRows={2}
							maxLength={NOTE_MAX}
							value={note}
							onChange={event => setNote(event.currentTarget.value)}
						/>
						<Group gap="xs">
							<Button type="submit" size="xs" disabled={problem !== null} loading={create.isPending}>
								Create invite link
							</Button>
							<Button type="button" size="xs" variant="subtle" disabled={create.isPending} onClick={() => setKind(null)}>
								Cancel
							</Button>
							{problem !== null && (
								<Text size="sm" c="red">
									{problem}
								</Text>
							)}
						</Group>
					</>
				)}
				<Failure error={create.error} />
			</Stack>
		</form>
	);
}

/** Why an invite can no longer be used. */
function spent(invite: InviteInfo, now: number): string {
	if (invite.revoked_at !== null) return "revoked";
	if (invite.used >= invite.uses) return "used up";
	if (invite.valid_until !== null && new Date(invite.valid_until).getTime() <= now) return "no longer valid";
	return "not usable";
}

function InviteCard({ invite, now }: { invite: InviteInfo; now: number }) {
	const { connection } = useKnowd();
	const changed = useInstancesChanged();
	const revoke = useMutation({
		mutationFn: () => connection.request({ op: "invite.revoke", id: invite.id }),
		onSuccess: () => changed(),
	});
	return (
		<Card withBorder padding="sm">
			<Stack gap="xs">
				<Group gap="xs">
					<Badge size="sm" color={invite.usable ? "green" : "gray"}>
						{invite.usable ? "usable" : spent(invite, now)}
					</Badge>
					<Text size="sm" fw={700}>
						{invite.tier === "mine" ? "For one of my own instances" : "For a colleague"}
					</Text>
					{invite.principal !== null && (
						<Text size="sm" c="dimmed">
							hands over{" "}
							<Text component="span" ff="monospace" fw={600} inherit>
								{invite.principal.handle}
							</Text>
						</Text>
					)}
					<Text size="sm" c="dimmed">
						used {invite.used} of {invite.uses}
					</Text>
					<Text size="sm" c="dimmed">
						{invite.valid_until !== null ? `link valid until ${fullTime(invite.valid_until)}` : "link valid until revoked"}
					</Text>
					{invite.revoked_at !== null && (
						<Group gap={4}>
							<Text size="sm" c="dimmed">
								revoked
							</Text>
							<When at={invite.revoked_at} />
						</Group>
					)}
				</Group>
				{invite.note !== null && <Text size="sm">{invite.note}</Text>}
				{invite.tier === "mine" ? (
					<Text size="sm" c="dimmed">
						Gives everything: whoever uses it may reach every agent, read and write every scope, assign tasks and take open tasks, with no
						expiry.
					</Text>
				) : (
					<PolicySummary policy={invite}>
						<li>{invite.per_principal ? "For the principal that opens it alone." : "For every principal of the instance that opens it."}</li>
						<li>
							{invite.expires_in !== null ? (
								`Its grant lasts ${durationWords(invite.expires_in)} from when the invite is used.`
							) : (
								<Expiry expires={invite.expires} now={now} />
							)}
						</li>
					</PolicySummary>
				)}
				<Group gap="xs">
					<Text size="sm" c="dimmed">
						Made by {invite.created_by.handle}
					</Text>
					<When at={invite.created_at} />
				</Group>
				{/* One that is used up or past its time has nothing left to stop. */}
				{invite.usable && (
					<ConfirmButton
						label="Revoke"
						consequence="The link stops working. Grants it already started stay; end those on the instance's card."
						confirm="Revoke this invite"
						destructive
						pending={revoke.isPending}
						onConfirm={() => revoke.mutate()}
					/>
				)}
				<Failure error={revoke.error} />
			</Stack>
		</Card>
	);
}
