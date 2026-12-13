/**
 * What waits for a person: a request from another instance to be linked or to contact an agent
 * here, with the digits to pass on, and the digits an instance this one asked wants back.
 */
import { Badge, Button, Code, Group, NativeSelect, Paper, Stack, Text, TextInput } from "@mantine/core";
import type { ContactRequest, PeerInfo, RequestInput } from "@know/protocol";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { count } from "../../format.ts";
import { useKnowd } from "../../knowd.tsx";
import { durationWords } from "../instances/parts.tsx";
import { useInstancesChanged } from "../instances/queries.ts";
import { Failure, MONO_INPUT, When } from "./parts.tsx";

type ResolveRequest = Extract<RequestInput, { op: "contact.resolve" }>;

const DAY = 86400;
/** How long the contact that accepting a request grants can last, in seconds, besides "no limit". */
const CONTACT_LASTS = [3600, DAY, 7 * DAY, 30 * DAY];
/** The shortest confirmation code `peer.confirm` takes. */
const CODE_MIN = 4;

/** A request that was accepted and whose digits have not arrived: the link is not in effect yet. */
export function waitingForCode(request: ContactRequest): boolean {
	return request.status === "accepted" && request.confirmation !== null && !request.confirmed;
}

export function Request({ request }: { request: ContactRequest }) {
	const { connection } = useKnowd();
	const changed = useInstancesChanged();
	/** Seconds the contact lasts, as the select has them; empty for no limit. */
	const [lasts, setLasts] = useState("");
	const resolve = useMutation({
		mutationFn: (accept: boolean) => {
			const req: ResolveRequest = { op: "contact.resolve", id: request.id, accept };
			if (accept && lasts !== "") req.expires_in = Number(lasts);
			return connection.request(req);
		},
		// Accepting can link the instance, and its principals become known here with it.
		onSuccess: () => changed(true),
	});
	const { from, to, peer, confirmation } = request;
	const waiting = waitingForCode(request);
	return (
		<Paper withBorder p="sm">
			<Stack gap="xs">
				<Group gap="xs">
					<Text size="sm" fw={600} ff="monospace">
						{from?.handle ?? "The instance itself"}
					</Text>
					<Text size="sm" c="dimmed">
						of {peer.name}
						{peer.status === "pending" && ", which is not linked yet,"} {to !== null ? `asks to contact ${to.handle}` : "asks to be linked"}
					</Text>
					<When at={request.created_at} />
					{waiting && (
						<Badge size="sm" color="yellow">
							accepted; waiting for the digits
						</Badge>
					)}
					{request.status === "pending" && (
						<Badge size="sm" color="yellow">
							waiting for you
						</Badge>
					)}
				</Group>
				{request.note !== null && <Text size="sm">{request.note}</Text>}
				{confirmation !== null && request.status !== "denied" && (
					<Stack gap={4}>
						<Group gap="xs">
							<Text size="sm">Digits to give them</Text>
							<Code fz="md">{confirmation}</Code>
						</Group>
						<Text size="xs" c="dimmed">
							{request.confirmed
								? "They sent the right digits. The link takes effect as soon as you accept."
								: "Give these digits to the person asking, by a way you know reaches them — a call, a message in another app — and only if you want them linked. They enter them on their own instance; nothing of this is sent there."}
						</Text>
						{request.wrong_tries > 0 && (
							<Text size="xs" c="red">
								{count(request.wrong_tries, "wrong try", "wrong tries")} so far. At five the request is declined and they have to
								ask again.
							</Text>
						)}
					</Stack>
				)}
				{request.status === "pending" ? (
					<Group gap="xs" align="flex-end">
						{to !== null && (
							<NativeSelect
								size="xs"
								label="How long the contact is allowed"
								value={lasts}
								onChange={event => setLasts(event.currentTarget.value)}
								data={[
									{ value: "", label: "Without a time limit" },
									...CONTACT_LASTS.map(seconds => ({ value: String(seconds), label: `For ${durationWords(seconds)}` })),
								]}
							/>
						)}
						<Button size="xs" loading={resolve.isPending} onClick={() => resolve.mutate(true)}>
							Accept
						</Button>
						<Button size="xs" variant="default" disabled={resolve.isPending} onClick={() => resolve.mutate(false)}>
							Decline
						</Button>
					</Group>
				) : (
					<Text size="xs" c="dimmed">
						{request.status === "accepted" ? "Accepted" : "Declined"}
						{request.resolved_by && ` by ${request.resolved_by.handle}`}.{waiting && " Nothing is granted there until the digits arrive."}
					</Text>
				)}
				<Failure error={resolve.error} />
			</Stack>
		</Paper>
	);
}

/**
 * The digits the other instance's owner gave the person here, by a call or a message elsewhere.
 * Entering them is what completes the link; nothing beside the field says what they are, because
 * this instance is never told.
 */
export function ConfirmCode({ peer }: { peer: PeerInfo }) {
	const { connection } = useKnowd();
	const changed = useInstancesChanged();
	const [code, setCode] = useState("");
	const confirm = useMutation({
		mutationFn: () => connection.request({ op: "peer.confirm", peer: peer.id, code: code.trim() }),
		onSuccess: () => {
			setCode("");
			changed(true);
		},
		// A wrong try counts: what is left of the request has changed either way.
		onError: () => changed(),
	});
	const answer = confirm.data;
	return (
		<Stack gap="xs">
			<Text size="sm">
				{peer.name} asks for the digits its owner gave you by another way. Five wrong tries close the request, and you would
				ask to be linked again.
			</Text>
			<Group gap="xs" align="flex-end">
				<TextInput
					size="xs"
					label="The digits they gave you"
					value={code}
					styles={MONO_INPUT}
					maxLength={20}
					autoComplete="off"
					onChange={event => setCode(event.currentTarget.value)}
				/>
				<Button size="xs" disabled={code.trim().length < CODE_MIN} loading={confirm.isPending} onClick={() => confirm.mutate()}>
					Send the digits
				</Button>
			</Group>
			{answer && (
				<Text size="sm" role="status">
					{answer.linked ? `The digits were right and ${answer.peer.name} is linked.` : "The digits were right. The link takes effect when its owner accepts."}
				</Text>
			)}
			<Failure error={confirm.error} />
		</Stack>
	);
}

/**
 * It asked for digits and closed the request: five wrong ones were entered, or it holds the
 * request no longer. There is nothing to enter any more; the way on is to ask to be linked again.
 */
export function CodeClosed({ peer }: { peer: PeerInfo }) {
	return (
		<Text size="sm" c="dimmed">
			{peer.name} asked for digits and closed the request — too many wrong ones were entered, or it holds it no longer.
			Nothing there waits for a code now, and nothing of yours is in effect there. Ask to be linked again, with its{" "}
			<Code>know://</Code> address or a pairing code, and its owner gives the person here new digits.
		</Text>
	);
}
