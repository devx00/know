/**
 * How this instance takes requests to be linked, and linking by a short code:
 * `#/config/pairing[?instance=<id>]`. Being found is Discovery; this is who is let in.
 */
import { Badge, Button, Card, Checkbox, Collapse, Group, NativeSelect, Stack, Text, TextInput } from "@mantine/core";
import type { PairingSettings, RequestInput } from "@know/protocol";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { count } from "../format.ts";
import { useKnowd } from "../knowd.tsx";
import { placeHref, usePlace } from "../route.ts";
import { useNow } from "../ui.tsx";
import { CopyAction, Direction, Link, Mono, Part, Result, Warning } from "./config/parts.tsx";
import { GrantedSummary, NO_POLICY, PolicyFields, PolicySummary, policyDraft, policyProblem, policyRequest } from "./instances/grant.tsx";
import { shortId } from "./instances/parts.tsx";
import { useFound, useInstancesChanged, usePairingSettings } from "./instances/queries.ts";
import { ConfirmButton, Failure, MONO_INPUT } from "./people/parts.tsx";
import { QueryState } from "./tasks/parts.tsx";

type ConfigureRequest = Extract<RequestInput, { op: "pairing.configure" }>;
type Requests = PairingSettings["requests"];

/** A pairing code is valid for ten minutes at most. */
const CODE_VALID_S = 600;
const CODE = /^[A-Z0-9]{4}-?[A-Z0-9]{4}$/;
const INSTANCE_ID = /^[0-9a-f]{64}$/;
const CLOCK_MS = 60_000;
const REQUESTS: readonly { id: Requests; label: string; what: string }[] = [
	{
		id: "invite",
		label: "Only with an invite or a pairing code",
		what: "A request that carries neither is refused. Nobody is let in whom you did not hand something to.",
	},
	{ id: "ask", label: "Ask me", what: "A request without an invite waits under Instances until a person here accepts or declines it." },
	{
		id: "auto",
		label: "Accept automatically (a risk)",
		what: "A request is accepted at once, with the grant set below, without anyone looking. Whoever finds this instance is let in.",
	},
];

export function Pairing() {
	const settings = usePairingSettings();
	return (
		<Stack gap="lg">
			<Part
				title="Requests to be linked"
				intro={
					<>
						Another instance becomes linked with this one by an invite you handed out, by a pairing code, or by asking. This
						decides what happens when one asks without either. Being linked grants nothing by itself: what a linked instance
						may do is its grants, under <Link href={placeHref("people")}>People</Link>.
					</>
				}
			>
				<QueryState query={settings} />
				{/* Keyed by what is stored, so the grant fields start from it again once a change is saved. */}
				{settings.data && <Settings key={JSON.stringify(settings.data.auto_grant)} settings={settings.data} />}
			</Part>
			<CreateCode />
			<RedeemCode />
		</Stack>
	);
}

function Settings({ settings }: { settings: PairingSettings }) {
	const { connection } = useKnowd();
	const queryClient = useQueryClient();
	const [draft, setDraft] = useState(settings.auto_grant === null ? NO_POLICY : policyDraft(settings.auto_grant));
	/** Open from the start where the grant has to be set before requests can be accepted at all. */
	const [open, setOpen] = useState(settings.requests === "auto" || settings.auto_grant === null);
	const configure = useMutation({
		mutationFn: (change: Omit<ConfigureRequest, "op">) => connection.request({ op: "pairing.configure", ...change }),
		onSuccess: answer => queryClient.setQueryData(["instances", "pairing-settings"], answer),
	});
	const busy = configure.isPending;
	const auto = settings.requests === "auto";
	const grantProblem = policyProblem(draft);
	return (
		<>
			{auto && (
				<Warning alert>
					<strong>Requests are accepted automatically.</strong> Anyone who finds this instance, or is given its address, is
					linked without a person looking and gets the grant below. This is a security risk and is not recommended: use "Ask
					me", or hand out invites.
				</Warning>
			)}
			<Stack gap="sm">
				{REQUESTS.map(choice => (
					<Card
						key={choice.id}
						withBorder
						padding="sm"
						bd={settings.requests === choice.id ? "1px solid var(--mantine-primary-color-filled)" : undefined}
					>
						<Stack gap="xs">
							<Group gap="xs">
								<Text size="sm" fw={700}>
									{choice.label}
								</Text>
								{settings.requests === choice.id && (
									<Badge size="sm" color={choice.id === "auto" ? "yellow" : "green"}>
										in force
									</Badge>
								)}
							</Group>
							<Text size="sm" c={choice.id === "auto" ? "red" : "dimmed"}>
								{choice.what}
							</Text>
							{settings.requests !== choice.id &&
								(choice.id === "auto" ? (
									// knowd refuses `auto` with nothing granted: a stranger would be linked for nothing.
									settings.auto_grant === null ? (
										<Text size="sm" c="dimmed">
											Set below what an automatically accepted instance is granted first.
										</Text>
									) : (
										<ConfirmButton
											label="Accept automatically"
											consequence="Every instance that asks is linked at once, with no person looking. Anyone who can find or reach this instance gets in. Only for an instance that holds nothing you would not publish."
											confirm="Take the risk: accept automatically"
											destructive
											pending={busy}
											onConfirm={() => configure.mutate({ requests: "auto" })}
										/>
									)
								) : (
									<Button size="xs" variant="default" w="fit-content" disabled={busy} onClick={() => configure.mutate({ requests: choice.id })}>
										Use this
									</Button>
								))}
						</Stack>
					</Card>
				))}
			</Stack>
			<Checkbox
				label="The person asking must enter the digits you give them"
				checked={settings.confirm}
				disabled={busy}
				onChange={event => configure.mutate({ confirm: event.currentTarget.checked })}
				description="With this on, a request to be linked that carries no invite and no pairing code comes with six digits, shown to you on the request. Give them to the person asking by a way you know reaches them, and only if you want them linked; they enter them on their own instance. The link takes effect once you have accepted and the digits have arrived, in either order, so that an instance using someone else's name gets nowhere. Five wrong tries close the request."
			/>
			{/* Shown whether or not requests are accepted automatically: the grant has to be set before they can be. */}
			<Direction>What an automatically accepted instance is granted</Direction>
			{settings.auto_grant === null ? (
				<Text size="sm" c="dimmed">
					Nothing yet, so requests cannot be accepted automatically.
				</Text>
			) : (
				<PolicySummary policy={settings.auto_grant} />
			)}
			<Button size="xs" variant="subtle" w="fit-content" onClick={() => setOpen(!open)}>
				{open ? "Hide what is granted" : "Change what is granted"}
			</Button>
			<Collapse expanded={open}>
				<Stack gap="sm">
					<Warning>This is given to everyone who asks, unseen. It can never make an instance one of your own.</Warning>
					<PolicyFields draft={draft} onChange={setDraft} starts="once the instance is accepted" />
					<Group gap="xs">
						<Button size="xs" disabled={grantProblem !== null || busy} onClick={() => configure.mutate({ auto_grant: policyRequest(draft) })}>
							Save the grant
						</Button>
						<Button
							size="xs"
							variant="subtle"
							disabled={busy || settings.auto_grant === null}
							onClick={() => configure.mutate({ auto_grant: null })}
						>
							Grant nothing
						</Button>
						{grantProblem !== null && (
							<Text size="sm" c="red">
								{grantProblem}
							</Text>
						)}
					</Group>
				</Stack>
			</Collapse>
			<Failure error={configure.error} />
		</>
	);
}

/** A short code for someone to type in on their instance, in place of a long invite link. */
function CreateCode() {
	const { connection } = useKnowd();
	const changed = useInstancesChanged();
	const now = useNow(CLOCK_MS);
	const create = useMutation({
		mutationFn: () => connection.request({ op: "invite.create", short: true, tier: "peer", uses: 1, valid_for: CODE_VALID_S }),
		onSettled: () => changed(),
	});
	const made = create.data?.invite;
	const codeUrl = create.data?.code_url;
	const left = made?.code_until == null ? null : Math.max(0, Math.floor((Date.parse(made.code_until) - now) / 60_000));
	return (
		<Part
			title="Pairing code"
			intro="A code of eight characters that links one other instance with this one, for ten minutes. Read it out or type it into a chat with the person you mean; they enter it under Pairing on their instance. It links their instance and grants it nothing: give it a grant once it is linked."
		>
			<Button size="xs" w="fit-content" loading={create.isPending} onClick={() => create.mutate()}>
				Create a pairing code
			</Button>
			{made?.code != null && (
				<Result>
					<Text size="xl" fw={600} ff="monospace" lts={2}>
						{made.code}
					</Text>
					<Text size="sm" c="dimmed">
						Shown only this once.{" "}
						{left === null
							? "It can be used once."
							: left > 0
								? `It can be used once, for another ${count(left, "minute")}.`
								: "Its ten minutes are up: make a new one."}{" "}
						A few wrong guesses end it.
					</Text>
					{codeUrl !== undefined && (
						<>
							<Text size="sm" c="dimmed">
								The same code as one link, for someone who can be sent one: it links at once, as an invite link does, and
								runs out with the code. An instance older than this one reads it as a plain address and asks to be linked.
							</Text>
							<TextInput
								readOnly
								value={codeUrl}
								styles={MONO_INPUT}
								aria-label="The link that carries the pairing code"
								onFocus={event => event.currentTarget.select()}
							/>
						</>
					)}
					<Group gap="xs">
						<CopyAction text={made.code} label="Copy code" />
						{codeUrl !== undefined && <CopyAction text={codeUrl} label="Copy code link" />}
						<Button size="xs" variant="subtle" onClick={() => create.reset()}>
							Dismiss
						</Button>
					</Group>
				</Result>
			)}
			<Failure error={create.error} />
		</Part>
	);
}

/** Entering a code someone else made. A code names no instance, so the instance is chosen with it. */
function RedeemCode() {
	const { connection } = useKnowd();
	const changed = useInstancesChanged();
	const { params } = usePlace();
	const now = useNow(CLOCK_MS);
	const found = useFound().data ?? [];
	const [code, setCode] = useState("");
	const [instance, setInstance] = useState(params.get("instance") ?? "");
	const typed = code.trim().toUpperCase();
	const target = instance.trim().toLowerCase();
	const known = found.find(one => one.instance.id === target);
	const problem = !CODE.test(typed)
		? "A pairing code is eight letters and digits, shown as ABCD-EFGH."
		: !INSTANCE_ID.test(target)
			? "Say which instance the code is for: pick one that was found, or paste its id."
			: null;
	const connect = useMutation({
		// A code names no instance: where one was found here, its addresses go with it, as a found
		// instance need not be dialable by its id alone.
		mutationFn: () => connection.request({ op: "peer.connect", code: typed, instance: target, hints: known?.instance.hints ?? [] }),
		onSuccess: () => {
			changed(true);
			setCode("");
		},
	});
	const answer = connect.data;
	return (
		<Part title="Enter a pairing code">
			<form
				onSubmit={event => {
					event.preventDefault();
					if (problem === null && !connect.isPending) connect.mutate();
				}}
			>
				<Stack gap="sm" maw={640}>
					<TextInput
						label="The code you were given"
						value={code}
						styles={MONO_INPUT}
						maxLength={9}
						placeholder="ABCD-EFGH"
						spellCheck={false}
						autoCapitalize="characters"
						autoComplete="off"
						onChange={event => setCode(event.currentTarget.value)}
					/>
					{found.length > 0 && (
						<NativeSelect
							label="The instance it is for, among those found"
							value={known ? target : ""}
							data={[
								{ value: "", label: "Not one of these" },
								...found
									.filter(one => !one.linked)
									.map(one => ({ value: one.instance.id, label: `${one.instance.name} (${shortId(one.instance.id)})` })),
							]}
							onChange={event => setInstance(event.currentTarget.value)}
						/>
					)}
					{!known && (
						<TextInput
							label="The instance's id, as its owner reads it under Config, Instances"
							value={instance}
							styles={MONO_INPUT}
							maxLength={64}
							spellCheck={false}
							autoComplete="off"
							onChange={event => setInstance(event.currentTarget.value)}
						/>
					)}
					<Group gap="xs">
						<Button type="submit" size="xs" disabled={problem !== null} loading={connect.isPending}>
							Pair
						</Button>
						{problem !== null && (code !== "" || instance !== "") && (
							<Text size="sm" c="red">
								{problem}
							</Text>
						)}
					</Group>
					<Failure error={connect.error} />
				</Stack>
			</form>
			{answer && (
				<Result>
					<Text size="sm">
						{answer.accepted ? (
							<>
								Linked with <Mono>{answer.peer.name}</Mono>.
							</>
						) : (
							<>
								Asked <Mono>{answer.peer.name}</Mono>. Its owner has to accept before anything can be sent there.
							</>
						)}
					</Text>
					{answer.confirm && (
						<Text size="sm" c="dimmed">
							It also wants digits: its owner has six digits for you. Ask them for the digits by a way you know reaches them,
							and enter them on its card under <Link href={placeHref("people")}>People</Link>. Nothing is granted there until
							they have accepted and the digits have arrived.
						</Text>
					)}
					{answer.accepted && (
						<GrantedSummary granted={answer.granted} now={now} />
					)}
					<Button size="xs" variant="subtle" w="fit-content" onClick={() => connect.reset()}>
						Dismiss
					</Button>
				</Result>
			)}
		</Part>
	);
}
