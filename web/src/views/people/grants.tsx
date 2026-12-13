/**
 * What a linked instance may do here, and what this instance may do there. The policy editor
 * itself is the one the Instances section has always used (`views/instances/grant.tsx`): only
 * the frame around it is this page's.
 */
import { Button, Group, Modal, NativeSelect, Paper, Stack, Text } from "@mantine/core";
import type { Grant, PeerInfo, Principal, RequestInput } from "@know/protocol";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { usePrincipals } from "../../data.ts";
import { count } from "../../format.ts";
import { useKnowd } from "../../knowd.tsx";
import { useNow } from "../../ui.tsx";
import { Expiry, GrantedSummary, NO_POLICY, PolicyFields, policyDraft, policyProblem, PolicySummary, policyRequest } from "../instances/grant.tsx";
import { useInstancesChanged } from "../instances/queries.ts";
import { ConfirmButton, Failure, Legacy, When } from "./parts.tsx";

type GrantRequest = Extract<RequestInput, { op: "peer.grant" }>;

/** How often the "in 3 days" of a grant's expiry is worked out again. */
const CLOCK_MS = 60_000;

export function Grants({ peer }: { peer: PeerInfo }) {
	const now = useNow(CLOCK_MS);
	/** The grant being changed, `"new"` for one being added, or null while the form is shut. */
	const [editing, setEditing] = useState<string | null>(null);
	if (peer.tier === "mine") {
		return (
			<Text size="sm">
				As one of your own instances it needs no grant: it may reach every agent, read and write every scope and assign tasks,
				with no expiry.
			</Text>
		);
	}
	const live = peer.grants.filter(grant => grant.live);
	const ended = peer.grants.filter(grant => !grant.live);
	const changing = live.find(grant => grant.id === editing) ?? null;
	return (
		<Stack gap="xs">
			{live.length === 0 && (
				<Text size="sm" c="dimmed">
					No grant is in force, so it can do nothing here.
				</Text>
			)}
			{live.map(grant => (
				<GrantRow key={grant.id} grant={grant} now={now} onChange={() => setEditing(grant.id)} />
			))}
			<Group gap="xs">
				<Button size="xs" variant="light" onClick={() => setEditing("new")}>
					Add a grant
				</Button>
				{live.length > 1 && (
					<Text size="xs" c="dimmed">
						Grants add up: a request is allowed when one grant covers all of it.
					</Text>
				)}
			</Group>
			{ended.length > 0 && <Ended grants={ended} now={now} />}
			<Modal
				opened={editing !== null}
				onClose={() => setEditing(null)}
				title={changing === null ? `A grant for ${peer.name}` : `The grant for ${peer.name}`}
				size="lg"
			>
				{editing !== null && <GrantEditor peer={peer} grant={changing} onDone={() => setEditing(null)} />}
			</Modal>
		</Stack>
	);
}

function Ended({ grants, now }: { grants: readonly Grant[]; now: number }) {
	const [shown, setShown] = useState(false);
	if (!shown) {
		return (
			<Button size="xs" variant="subtle" onClick={() => setShown(true)}>
				{count(grants.length, "ended grant")}
			</Button>
		);
	}
	return (
		<Stack gap="xs">
			{grants.map(grant => (
				<GrantRow key={grant.id} grant={grant} now={now} />
			))}
			<Button size="xs" variant="subtle" onClick={() => setShown(false)}>
				Hide the grants that ended
			</Button>
		</Stack>
	);
}

/** One grant in words. `onChange`: opens the form to change it; left out for a grant that ended. */
function GrantRow({ grant, now, onChange }: { grant: Grant; now: number; onChange?: () => void }) {
	const { connection } = useKnowd();
	const changed = useInstancesChanged();
	const revoke = useMutation({
		mutationFn: () => connection.request({ op: "peer.revoke", grant: grant.id }),
		onSuccess: () => changed(),
	});
	return (
		<Paper withBorder p="xs" opacity={grant.live ? 1 : 0.65}>
			<Legacy>
				<PolicySummary policy={grant}>
					<li>
						{grant.principal !== null ? (
							<>
								For <span className="who mono">{grant.principal.handle}</span> alone.
							</>
						) : (
							"For every principal of the instance."
						)}
					</li>
					<li>{grant.revoked_at !== null ? `Revoked ${grant.revoked_at.slice(0, 10)}.` : <Expiry expires={grant.expires} now={now} />}</li>
					{/* Who stands behind the grant: a person set it, or redeeming an invite started it. */}
					<li>
						{grant.invite !== null ? "Started by an invite" : `Set by ${grant.created_by.handle}`}, <When at={grant.created_at} />
					</li>
				</PolicySummary>
			</Legacy>
			{onChange && (
				<Group gap="xs" mt="xs">
					<Button size="xs" variant="default" disabled={revoke.isPending} onClick={onChange}>
						Change
					</Button>
					<ConfirmButton
						label="Revoke"
						consequence="The grant ends now. Conversations it opened stop accepting the other side's messages."
						confirm="Revoke this grant"
						destructive
						pending={revoke.isPending}
						onConfirm={() => revoke.mutate()}
					/>
				</Group>
			)}
			<Failure error={revoke.error} />
		</Paper>
	);
}

/** The grant form for a peer. `grant` null: a new grant; else the one it replaces. */
function GrantEditor({ peer, grant, onDone }: { peer: PeerInfo; grant: Grant | null; onDone(): void }) {
	const { connection } = useKnowd();
	const changed = useInstancesChanged();
	const [draft, setDraft] = useState(() => (grant ? policyDraft(grant) : NO_POLICY));
	/** The id of the one remote principal it is for; empty for the whole instance. */
	const [principal, setPrincipal] = useState(grant?.principal?.id ?? "");
	const known = (usePrincipals("").data ?? []).filter(other => other.home === peer.id);
	// The principal a grant is for stays choosable though the directory does not have it (any more).
	const own = grant?.principal ?? null;
	const theirs: readonly Principal[] = own !== null && !known.some(other => other.id === own.id) ? [own, ...known] : known;
	const problem = policyProblem(draft);
	// Not linked yet: the grant is recorded now and in force the moment the instance is accepted.
	const ahead = peer.status !== "accepted";
	const save = useMutation({
		mutationFn: async () => {
			const req: GrantRequest = { op: "peer.grant", peer: peer.id, when_accepted: ahead, ...policyRequest(draft) };
			if (principal !== "") req.principal = principal;
			const saved = await connection.request(req);
			// The new grant stands before the old one ends, so access never lapses in between.
			if (grant) await connection.request({ op: "peer.revoke", grant: grant.id });
			return saved;
		},
		onSuccess: onDone,
		// Also after a failure: the new grant may stand though the old one could not be ended.
		onSettled: () => changed(),
	});
	return (
		<Stack gap="sm">
			<NativeSelect
				label="For whom"
				value={principal}
				onChange={event => setPrincipal(event.currentTarget.value)}
				data={[{ value: "", label: `Every principal of ${peer.name}` }, ...theirs.map(other => ({ value: other.id, label: `Only ${other.handle}` }))]}
			/>
			{theirs.length === 0 && (
				<Text size="xs" c="dimmed">
					None of its principals is known here yet. They become known when its agents are listed, or when one of them makes
					contact.
				</Text>
			)}
			{ahead && (
				<Text size="xs" c="dimmed">
					{peer.name} is not linked yet:{" "}
					{peer.status === "pending"
						? "it asked to be linked and nobody here has answered."
						: "its owner has not answered this instance's request to be linked."}{" "}
					This grant is recorded now and is in force the moment that instance is accepted, with nobody asked again.
				</Text>
			)}
			<Legacy>
				<div className="instances-form">
					<PolicyFields draft={draft} onChange={setDraft} starts="from now" />
				</div>
			</Legacy>
			<Group gap="xs">
				{ahead ? (
					<ConfirmButton
						label={grant ? "Save changed grant" : "Add this grant"}
						consequence={`It allows nothing while ${peer.name} is not linked, and all of it the moment that instance is accepted.`}
						confirm="Grant it on those terms"
						variant="filled"
						size="sm"
						pending={save.isPending}
						disabled={problem !== null}
						onConfirm={() => save.mutate()}
					/>
				) : (
					<Button size="sm" disabled={problem !== null} loading={save.isPending} onClick={() => save.mutate()}>
						{grant ? "Save changed grant" : "Add this grant"}
					</Button>
				)}
				<Button size="sm" variant="subtle" disabled={save.isPending} onClick={onDone}>
					Cancel
				</Button>
				{problem !== null && (
					<Text size="sm" c="red">
						{problem}
					</Text>
				)}
			</Group>
			<Failure error={save.error} />
		</Stack>
	);
}

/** What a peer lets this instance do there, asked of it when the button is pressed. Read-only: its owner decides. */
export function GrantedThere({ peer }: { peer: PeerInfo }) {
	const { connection } = useKnowd();
	const now = useNow(CLOCK_MS);
	const granted = useMutation({ mutationFn: () => connection.request({ op: "peer.granted", peer: peer.id }) });
	return (
		<Stack gap="xs">
			<Group gap="xs">
				<Button size="xs" variant="default" loading={granted.isPending} onClick={() => granted.mutate()}>
					{granted.isSuccess ? "Ask again" : "Ask what it allows"}
				</Button>
				<Text size="xs" c="dimmed">
					Asks {peer.name} now. Its owner sets this over there; it cannot be changed from here.
				</Text>
			</Group>
			<Failure error={granted.error} />
			{granted.isSuccess && (
				<Legacy>
					<GrantedSummary granted={granted.data} now={now} />
				</Legacy>
			)}
		</Stack>
	);
}
