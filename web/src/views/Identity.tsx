/**
 * The person key: what makes someone one person on all their instances. `#/config/identity`.
 * The instances themselves, and the people known by their key, are listed on People; what is
 * kept here is the key and what is done with it.
 */
import { Badge, Button, Card, Group, NativeSelect, Stack, Text, Textarea, TextInput } from "@mantine/core";
import type { PersonInfo, PersonInstance, PersonStatus, RequestInput } from "@know/protocol";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { useKnowd } from "../knowd.tsx";
import { CopyAction, Copyable, MONO, Mono, Part, Result, Warning } from "./config/parts.tsx";
import { durationWords, shortId } from "./instances/parts.tsx";
import { useInstancesChanged, usePeers, usePersonStatus } from "./instances/queries.ts";
import { ConfirmButton, Failure, MONO_INPUT, When } from "./people/parts.tsx";
import { QueryState } from "./tasks/parts.tsx";

type CertifyRequest = Extract<RequestInput, { op: "person.certify" }>;

const DAY = 86400;
/** How long a certificate can hold, in seconds, besides "until revoked". */
const CERTIFICATE_LASTS: readonly number[] = [30 * DAY, 365 * DAY];
const INSTANCE_ID = /^[0-9a-f]{64}$/;
const CERTIFICATE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const KEY_SHOWN = 16;

export function Identity() {
	const status = usePersonStatus();
	const data = status.data;
	return (
		<Stack gap="lg">
			<Part
				title="Your person key"
				intro="A person key makes you one person on every instance you own. Each of your instances holds a certificate signed with it, so others can check that an instance is yours instead of taking its word. A message sent to you then arrives on all of them as one conversation, and what you read or answer on one is read or answered on all."
			>
				<QueryState query={status} />
				{data && (data.person === null ? <NoKey /> : <Key person={data.person} />)}
			</Part>
			{data?.person && <Certificates person={data.person} />}
			{data?.person?.holds_key && <Certify person={data.person} />}
			{data && <Adopt status={data} />}
			{data && <Secret person={data.person} />}
		</Stack>
	);
}

function NoKey() {
	const { connection } = useKnowd();
	const changed = useInstancesChanged();
	const create = useMutation({
		mutationFn: () => connection.request({ op: "person.create" }),
		onSuccess: () => changed(true),
	});
	return (
		<>
			<Text size="sm">
				You have no person key on this instance. Other instances know you only as a person of this one, and your own instances
				are "yours" on your word alone.
			</Text>
			<Text size="sm" c="dimmed">
				If this is your first instance, create the key here. If you have a key on another instance, do not create a second
				one: certify this instance there and adopt the certificate below, or import the secret key.
			</Text>
			<ConfirmButton
				label="Create my person key"
				consequence="A new key pair is made. Its secret stays on this instance, which is certified as yours. A second key would make you a second person."
				confirm="Create the key"
				pending={create.isPending}
				onConfirm={() => create.mutate()}
			/>
			<Failure error={create.error} />
		</>
	);
}

function Key({ person }: { person: PersonInfo }) {
	return (
		<>
			<Group gap="xs">
				<Text size="sm" fw={700} ff="monospace">
					{person.name}
				</Text>
				<Badge size="sm" color={person.holds_key ? "green" : "gray"}>
					{person.holds_key ? "secret key held here" : "secret key not here"}
				</Badge>
			</Group>
			<Group gap="xs">
				<Text size="sm" c="dimmed">
					Person key
				</Text>
				<Text size="sm" ff="monospace" style={{ overflowWrap: "anywhere" }}>
					{person.key}
				</Text>
				<CopyAction text={person.key} label="Copy key" />
			</Group>
			<Text size="sm" c="dimmed">
				{person.holds_key
					? "This instance holds the secret key: here you can certify and revoke your instances."
					: "This instance holds a certificate, not the secret key: certify and revoke on an instance that holds it, or import the secret key below."}{" "}
				Each certificate of your key is listed below, with what it was made for and when.
			</Text>
		</>
	);
}

/**
 * Every certificate of the key, as `person.status` knows them: the linked instances, the ones
 * that are not linked, and the ones already taken back. This is the only place a certificate of
 * an unlinked instance, or of a linked one that is not one of your own, can be revoked.
 */
function Certificates({ person }: { person: PersonInfo }) {
	return (
		<Part
			title="Certificates of your key"
			intro="Every instance your key has certified. Revoking one takes that instance out of your person: nothing sent to you reaches it any more, and no instance believes it when it speaks as you."
		>
			{person.instances.length === 0 ? (
				<Text size="sm" c="dimmed">
					No instance holds a certificate of your key.
				</Text>
			) : (
				<Stack gap="sm">
					{person.instances.map(known => (
						<Certificate key={known.instance} known={known} holdsKey={person.holds_key} />
					))}
				</Stack>
			)}
		</Part>
	);
}

function Certificate({ known, holdsKey }: { known: PersonInstance; holdsKey: boolean }) {
	const { connection } = useKnowd();
	const changed = useInstancesChanged();
	const revoke = useMutation({
		mutationFn: () => connection.request({ op: "person.revoke", instance: known.instance }),
		onSuccess: () => changed(true),
	});
	const ranOut = known.expires !== null && Date.parse(known.expires) <= Date.now();
	const whose = known.name ?? (known.linked ? "A linked instance" : "An instance not linked here");
	return (
		<Card withBorder padding="sm">
			<Stack gap="xs">
				<Group gap="xs">
					<Text size="sm" fw={700}>
						{whose}
					</Text>
					<Mono title={known.instance}>{shortId(known.instance)}</Mono>
					<CopyAction text={known.instance} label="Copy id" />
					{known.here ? (
						<Badge size="sm" color="blue">
							this instance
						</Badge>
					) : (
						<Badge size="sm" color={known.linked ? "green" : "gray"}>
							{known.linked ? "linked" : "not linked"}
						</Badge>
					)}
					{known.revoked !== null && (
						<Badge size="sm" color="red">
							revoked
						</Badge>
					)}
					{known.revoked === null && ranOut && (
						<Badge size="sm" color="orange">
							ran out
						</Badge>
					)}
				</Group>
				<Group gap="xs">
					<Text size="sm" c="dimmed">
						Certified
					</Text>
					<When at={known.issued} />
					<Text size="sm" c="dimmed">
						{known.expires === null ? "· until revoked" : ranOut ? "· ran out" : "· until"}
					</Text>
					{known.expires !== null && <When at={known.expires} />}
					{known.principal !== null && (
						<Text size="sm" c="dimmed" ff="monospace">
							{known.principal.handle}
						</Text>
					)}
				</Group>
				{known.revoked !== null ? (
					<Group gap="xs">
						<Text size="sm" c="dimmed">
							Revoked
						</Text>
						<When at={known.revoked} />
					</Group>
				) : known.here ? (
					<Text size="sm" c="dimmed">
						This is the instance you are on. Revoke it from another instance that holds your key.
					</Text>
				) : holdsKey ? (
					<Group gap="xs">
						<ConfirmButton
							label="Revoke"
							consequence={`${whose} is then no instance of yours to anyone who hears of it: it gets nothing sent to you and is not believed when it speaks as you. This cannot be undone; to have it back you certify it anew.`}
							confirm="Revoke this certificate"
							destructive
							pending={revoke.isPending}
							onConfirm={() => revoke.mutate()}
						/>
					</Group>
				) : (
					<Group gap="xs">
						<Button size="xs" variant="default" disabled>
							Revoke
						</Button>
						<Text size="sm" c="dimmed">
							Only an instance that holds your secret key can revoke a certificate.
						</Text>
					</Group>
				)}
				<Failure error={revoke.error} />
			</Stack>
		</Card>
	);
}

function Certify({ person }: { person: PersonInfo }) {
	const { connection } = useKnowd();
	const changed = useInstancesChanged();
	const peers = usePeers().data ?? [];
	/** A linked instance's id from the list, or a full id typed in. */
	const [instance, setInstance] = useState("");
	const [typed, setTyped] = useState("");
	const [lasts, setLasts] = useState("");
	const mine = new Set(person.instances.filter(known => known.revoked === null).map(known => known.instance));
	const target = instance !== "" ? instance : typed.trim().toLowerCase();
	const problem =
		target === ""
			? "Choose the instance."
			: instance === "" && !INSTANCE_ID.test(target)
				? "An instance that is not linked is named by its full id: 64 hex characters."
				: null;
	const certify = useMutation({
		mutationFn: () => {
			const req: CertifyRequest = { op: "person.certify", instance: target };
			if (lasts !== "") req.expires_in = Number(lasts);
			return connection.request(req);
		},
		onSuccess: () => changed(),
	});
	return (
		<Part title="Certify another instance as yours">
			<Warning>
				Only certify an instance you control. It will be treated as you: your messages are delivered there, and what it does
				counts as done by you.
			</Warning>
			<form
				onSubmit={event => {
					event.preventDefault();
					if (problem === null && !certify.isPending) certify.mutate();
				}}
			>
				<Stack gap="sm" maw={640}>
					<NativeSelect
						label="A linked instance"
						value={instance}
						data={[
							{ value: "", label: "None of these" },
							...peers.map(peer => ({ value: peer.id, label: `${peer.name}${mine.has(peer.id) ? " (certified already)" : ""}` })),
						]}
						onChange={event => setInstance(event.currentTarget.value)}
					/>
					{instance === "" && (
						<TextInput
							label="Or the full id of one that is not linked (shown there under Config, Instances)"
							value={typed}
							styles={MONO_INPUT}
							maxLength={64}
							spellCheck={false}
							autoComplete="off"
							onChange={event => setTyped(event.currentTarget.value)}
						/>
					)}
					<NativeSelect
						label="The certificate holds"
						value={lasts}
						data={[
							{ value: "", label: "Until you revoke it" },
							...CERTIFICATE_LASTS.map(seconds => ({ value: String(seconds), label: `For ${durationWords(seconds)}` })),
						]}
						onChange={event => setLasts(event.currentTarget.value)}
					/>
					<Group gap="xs">
						<Button type="submit" size="xs" disabled={problem !== null} loading={certify.isPending}>
							Certify
						</Button>
						{problem !== null && (instance !== "" || typed !== "") && (
							<Text size="sm" c="red">
								{problem}
							</Text>
						)}
					</Group>
					<Failure error={certify.error} />
				</Stack>
			</form>
			{certify.data && (
				<Result>
					<Text size="sm">
						{certify.data.sent
							? "The certificate was offered to that instance over the link. It takes effect when you adopt it there: Config, Identity, Adopt a certificate."
							: "The instance is not linked, so the certificate was not sent. Carry it there and paste it under Config, Identity, Adopt a certificate."}
					</Text>
					<Copyable value={certify.data.certificate} label="The certificate" />
					<Text size="sm" c="dimmed">
						A certificate is not a secret: it says that instance is yours and only works there.
					</Text>
					<Group gap="xs">
						<CopyAction text={certify.data.certificate} label="Copy certificate" />
						<Button size="xs" variant="subtle" onClick={() => certify.reset()}>
							Dismiss
						</Button>
					</Group>
				</Result>
			)}
		</Part>
	);
}

function Adopt({ status }: { status: PersonStatus }) {
	const { connection } = useKnowd();
	const changed = useInstancesChanged();
	const [pasted, setPasted] = useState("");
	const certificate = pasted.trim();
	const adopt = useMutation({
		mutationFn: (given: string) => connection.request({ op: "person.adopt", certificate: given }),
		onSuccess: () => {
			changed(true);
			setPasted("");
		},
	});
	const problem = certificate === "" ? "Paste the certificate." : !CERTIFICATE.test(certificate) ? "That is not a certificate as Certify shows it." : null;
	const consequence = (name: string) =>
		`On this instance you become ${name}: what is sent to them arrives here too, and what you do here counts as theirs. Adopt only a certificate you made yourself.`;
	return (
		<Part
			title="Adopt a certificate"
			intro={
				<>
					A certificate made for this instance on the instance that holds your secret key. Adopting it is what makes this
					instance yours{status.person !== null && "; you can only adopt one of the key you already have"}.
				</>
			}
		>
			{status.offers.length === 0 ? (
				<Text size="sm" c="dimmed">
					No linked instance has offered this one a certificate.
				</Text>
			) : (
				<Stack gap="sm">
					{status.offers.map(offer => (
						<Card key={offer.certificate} withBorder padding="sm">
							<Stack gap="xs">
								<Group gap="xs">
									<Text size="sm">
										Instance <Mono>{offer.from.name}</Mono> offers to make this instance one of <Mono>{offer.person.name}</Mono>
									</Text>
									<Text size="sm" ff="monospace" c="dimmed" title={offer.person.key}>
										key {offer.person.key.slice(0, KEY_SHOWN)}…
									</Text>
									<When at={offer.at} />
								</Group>
								<ConfirmButton
									label="Adopt"
									consequence={consequence(offer.person.name)}
									confirm={`Become ${offer.person.name} here`}
									pending={adopt.isPending}
									onConfirm={() => adopt.mutate(offer.certificate)}
								/>
							</Stack>
						</Card>
					))}
				</Stack>
			)}
			<Stack gap="sm" maw={640}>
				<Textarea
					label="Or paste a certificate carried here by hand"
					styles={{ input: { fontFamily: MONO } }}
					autosize
					minRows={3}
					maxLength={2000}
					value={pasted}
					spellCheck={false}
					onChange={event => setPasted(event.currentTarget.value)}
				/>
				<Group gap="xs">
					{problem === null ? (
						<ConfirmButton
							label="Adopt"
							consequence={consequence("the person it names")}
							confirm="Adopt this certificate"
							pending={adopt.isPending}
							onConfirm={() => adopt.mutate(certificate)}
						/>
					) : (
						<Button size="xs" variant="default" disabled>
							Adopt
						</Button>
					)}
					{problem !== null && certificate !== "" && (
						<Text size="sm" c="red">
							{problem}
						</Text>
					)}
				</Group>
			</Stack>
			<Failure error={adopt.error} />
		</Part>
	);
}

/** Taking the secret key out of this instance, and bringing one in. */
function Secret({ person }: { person: PersonInfo | null }) {
	const { connection } = useKnowd();
	const changed = useInstancesChanged();
	const [secret, setSecret] = useState("");
	const exported = useMutation({ mutationFn: () => connection.request({ op: "person.export" }) });
	const imported = useMutation({
		mutationFn: () => connection.request({ op: "person.import", secret: secret.trim() }),
		onSuccess: () => {
			changed(true);
			setSecret("");
		},
	});
	// The limits of `person.import`.
	const problem = secret.trim().length < 40 || secret.trim().length > 400 ? "That is not a secret key as Export shows it." : null;
	return (
		<Part title="The secret key">
			<Warning>
				Whoever has the secret key is you, on every instance, and can certify instances of their own as yours. Keep a copy
				somewhere safe, and show it nowhere else.
			</Warning>
			{person?.holds_key && (
				<>
					{exported.data ? (
						<Button size="xs" variant="default" w="fit-content" onClick={() => exported.reset()}>
							Hide the secret key
						</Button>
					) : (
						<ConfirmButton
							label="Export the secret key"
							consequence="It is shown on this screen in full. Make sure nobody else can see it, and that the page is not being recorded or shared."
							confirm="Show the secret key"
							destructive
							pending={exported.isPending}
							onConfirm={() => exported.mutate()}
						/>
					)}
					{exported.data && (
						<Result>
							<Copyable value={exported.data.secret} label="The secret key" />
							<Group gap="xs">
								<CopyAction text={exported.data.secret} label="Copy secret key" />
								<Text size="sm" c="dimmed">
									It is hidden again when you leave this page.
								</Text>
							</Group>
						</Result>
					)}
					<Failure error={exported.error} />
				</>
			)}
			{!person?.holds_key && (
				<form
					onSubmit={event => {
						event.preventDefault();
						if (problem === null && !imported.isPending) imported.mutate();
					}}
				>
					<Stack gap="sm" maw={640}>
						<TextInput
							label="Import your secret key, as another of your instances exports it"
							type="password"
							styles={MONO_INPUT}
							value={secret}
							maxLength={400}
							spellCheck={false}
							autoComplete="off"
							onChange={event => setSecret(event.currentTarget.value)}
							description="This instance is then certified as yours and can certify and revoke your other instances. Import it only on an instance you control: whoever runs this instance can read the key. To make this instance yours without bringing the key here, adopt a certificate instead."
						/>
						<Group gap="xs">
							<Button type="submit" size="xs" color="red" disabled={problem !== null} loading={imported.isPending}>
								Import the secret key
							</Button>
							{problem !== null && secret !== "" && (
								<Text size="sm" c="red">
									{problem}
								</Text>
							)}
						</Group>
						<Failure error={imported.error} />
					</Stack>
				</form>
			)}
		</Part>
	);
}
