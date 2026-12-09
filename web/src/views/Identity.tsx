/** The person key: what makes someone one person on all their instances. `#/config/identity`. */
import type { PersonInfo, PersonInstance, PersonStatus, RequestInput } from "@know/protocol";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { count } from "../format.ts";
import { useKnowd } from "../knowd.tsx";
import { placeHref } from "../route.ts";
import { Problem, QueryNote, Time } from "../ui.tsx";
import "./instances/instances.css";
import { Confirmed, CopyButton, durationWords, shortId } from "./instances/parts.tsx";
import { useInstancesChanged, usePeers, usePeople, usePersonStatus } from "./instances/queries.ts";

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
		<section className="stream">
			<div className="instances-part">
				<section>
					<h3>Your person key</h3>
					<p className="hint">
						A person key makes you one person on every instance you own. Each of your instances holds a certificate signed with
						it, so others can check that an instance is yours instead of taking its word. A message sent to you then arrives on
						all of them as one conversation, and what you read or answer on one is read or answered on all.
					</p>
					<QueryNote query={status} />
					{data && (data.person === null ? <NoKey /> : <Key person={data.person} />)}
				</section>
				{data?.person?.holds_key && <Certify person={data.person} />}
				{data && <Adopt status={data} />}
				{data && <Secret person={data.person} />}
				<People own={data?.person?.id ?? null} />
			</div>
		</section>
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
			<p className="note">
				You have no person key on this instance. Other instances know you only as a person of this one, and your own instances
				are "yours" on your word alone.
			</p>
			<p className="hint">
				If this is your first instance, create the key here. If you have a key on another instance, do not create a second
				one: certify this instance there and adopt the certificate below, or import the secret key.
			</p>
			<div className="actions">
				<Confirmed
					label="Create my person key"
					consequence="A new key pair is made. Its secret stays on this instance, which is certified as yours. A second key would make you a second person."
					confirm="Create the key"
					pending={create.isPending}
					onConfirm={() => create.mutate()}
				/>
			</div>
			<Problem error={create.error} />
		</>
	);
}

function Key({ person }: { person: PersonInfo }) {
	return (
		<>
			<div className="byline">
				<span className="who mono">{person.name}</span>
				<span className={person.holds_key ? "pill online" : "pill"}>{person.holds_key ? "secret key held here" : "secret key not here"}</span>
			</div>
			<div className="actions">
				<span className="hint">Person key</span>
				<span className="mono instances-id">{person.key}</span>
				<CopyButton text={person.key} label="Copy key" />
			</div>
			<p className="hint">
				{person.holds_key
					? "This instance holds the secret key: here you can certify and revoke your instances."
					: "This instance holds a certificate, not the secret key: certify and revoke on an instance that holds it, or import the secret key below."}
			</p>
			<h4 className="instances-direction">Your instances</h4>
			<ul className="instances-agents">
				{person.instances.map(instance => (
					<li key={instance.instance}>
						<InstanceRow instance={instance} holdsKey={person.holds_key} />
					</li>
				))}
			</ul>
		</>
	);
}

function InstanceRow({ instance, holdsKey }: { instance: PersonInstance; holdsKey: boolean }) {
	const { connection } = useKnowd();
	const changed = useInstancesChanged();
	const revoke = useMutation({
		mutationFn: () => connection.request({ op: "person.revoke", instance: instance.instance }),
		onSuccess: () => changed(true),
	});
	return (
		<>
			<div className="byline">
				<span className="who mono">{instance.here ? "this instance" : (instance.name ?? "not linked here")}</span>
				<span className="mono" title={instance.instance}>
					{shortId(instance.instance)}
				</span>
				{instance.revoked !== null ? (
					<span className="status denied">
						revoked <Time at={instance.revoked} />
					</span>
				) : (
					<span className={instance.here || instance.linked ? "pill online" : "pill offline"}>
						{instance.here ? "here" : instance.linked ? "linked: your messages are delivered there" : "not linked with this instance"}
					</span>
				)}
				<span>
					certified <Time at={instance.issued} />
				</span>
				{instance.expires !== null && instance.revoked === null && (
					<span>
						until <Time at={instance.expires} />
					</span>
				)}
			</div>
			{holdsKey && !instance.here && instance.revoked === null && (
				<div className="actions">
					<Confirmed
						label="Revoke"
						consequence="For an instance that was lost or given away. It stops being you everywhere this is heard: no messages of yours go there and it is not believed when it speaks as you. It cannot be undone; you would certify it anew."
						confirm="Revoke this instance"
						destructive
						quiet
						pending={revoke.isPending}
						onConfirm={() => revoke.mutate()}
					/>
				</div>
			)}
			<Problem error={revoke.error} />
		</>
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
		<section>
			<h3>Certify another instance as yours</h3>
			<p className="instances-warning">
				Only certify an instance you control. It will be treated as you: your messages are delivered there, and what it does
				counts as done by you.
			</p>
			<form
				className="instances-form"
				onSubmit={event => {
					event.preventDefault();
					if (problem === null && !certify.isPending) certify.mutate();
				}}
			>
				<label>
					A linked instance
					<select value={instance} onChange={event => setInstance(event.target.value)}>
						<option value="">None of these</option>
						{peers.map(peer => (
							<option key={peer.id} value={peer.id}>
								{peer.name}
								{mine.has(peer.id) ? " (certified already)" : ""}
							</option>
						))}
					</select>
				</label>
				{instance === "" && (
					<label>
						Or the full id of one that is not linked (shown there under Config, Instances)
						<input className="mono" value={typed} onChange={event => setTyped(event.target.value)} maxLength={64} spellCheck={false} autoComplete="off" />
					</label>
				)}
				<label>
					The certificate holds
					<select value={lasts} onChange={event => setLasts(event.target.value)}>
						<option value="">Until you revoke it</option>
						{CERTIFICATE_LASTS.map(seconds => (
							<option key={seconds} value={String(seconds)}>
								For {durationWords(seconds)}
							</option>
						))}
					</select>
				</label>
				<div className="actions">
					<button type="submit" disabled={problem !== null || certify.isPending}>
						Certify
					</button>
					{problem !== null && (instance !== "" || typed !== "") && <span className="problem">{problem}</span>}
				</div>
				<Problem error={certify.error} />
			</form>
			{certify.data && (
				<div className="instances-result" role="status">
					<p>
						{certify.data.sent
							? "The certificate was offered to that instance over the link. It takes effect when you adopt it there: Config, Identity, Adopt a certificate."
							: "The instance is not linked, so the certificate was not sent. Carry it there and paste it under Config, Identity, Adopt a certificate."}
					</p>
					<input className="instances-url" readOnly value={certify.data.certificate} aria-label="The certificate" onFocus={event => event.target.select()} />
					<p className="hint">A certificate is not a secret: it says that instance is yours and only works there.</p>
					<div className="actions">
						<CopyButton text={certify.data.certificate} label="Copy certificate" />
						<button type="button" className="quiet" onClick={() => certify.reset()}>
							Dismiss
						</button>
					</div>
				</div>
			)}
		</section>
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
		<section>
			<h3>Adopt a certificate</h3>
			<p className="hint">
				A certificate made for this instance on the instance that holds your secret key. Adopting it is what makes this
				instance yours{status.person !== null && "; you can only adopt one of the key you already have"}.
			</p>
			{status.offers.length === 0 ? (
				<p className="note">No linked instance has offered this one a certificate.</p>
			) : (
				<ul className="cards">
					{status.offers.map(offer => (
						<li key={offer.certificate}>
							<article className="card">
								<div className="byline">
									<span>
										Instance <span className="who mono">{offer.from.name}</span> offers to make this instance one of
									</span>
									<span className="who mono">{offer.person.name}</span>
									<span className="mono" title={offer.person.key}>
										key {offer.person.key.slice(0, KEY_SHOWN)}…
									</span>
									<Time at={offer.at} />
								</div>
								<div className="actions">
									<Confirmed
										label="Adopt"
										consequence={consequence(offer.person.name)}
										confirm={`Become ${offer.person.name} here`}
										pending={adopt.isPending}
										onConfirm={() => adopt.mutate(offer.certificate)}
									/>
								</div>
							</article>
						</li>
					))}
				</ul>
			)}
			<form
				className="instances-form"
				onSubmit={event => {
					event.preventDefault();
				}}
			>
				<label>
					Or paste a certificate carried here by hand
					<textarea className="mono" rows={3} value={pasted} onChange={event => setPasted(event.target.value)} maxLength={2000} spellCheck={false} />
				</label>
				<div className="actions">
					{problem === null ? (
						<Confirmed
							label="Adopt"
							consequence={consequence("the person it names")}
							confirm="Adopt this certificate"
							pending={adopt.isPending}
							onConfirm={() => adopt.mutate(certificate)}
						/>
					) : (
						<button type="button" disabled>
							Adopt
						</button>
					)}
					{problem !== null && certificate !== "" && <span className="problem">{problem}</span>}
				</div>
			</form>
			<Problem error={adopt.error} />
		</section>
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
		<section>
			<h3>The secret key</h3>
			<p className="instances-warning">
				Whoever has the secret key is you, on every instance, and can certify instances of their own as yours. Keep a copy
				somewhere safe, and show it nowhere else.
			</p>
			{person?.holds_key && (
				<>
					<div className="actions">
						{exported.data ? (
							<button type="button" onClick={() => exported.reset()}>
								Hide the secret key
							</button>
						) : (
							<Confirmed
								label="Export the secret key"
								consequence="It is shown on this screen in full. Make sure nobody else can see it, and that the page is not being recorded or shared."
								confirm="Show the secret key"
								destructive
								pending={exported.isPending}
								onConfirm={() => exported.mutate()}
							/>
						)}
					</div>
					{exported.data && (
						<div className="instances-result" role="status">
							<input className="instances-url" readOnly value={exported.data.secret} aria-label="The secret key" onFocus={event => event.target.select()} />
							<div className="actions">
								<CopyButton text={exported.data.secret} label="Copy secret key" />
								<span className="hint">It is hidden again when you leave this page.</span>
							</div>
						</div>
					)}
					<Problem error={exported.error} />
				</>
			)}
			{!person?.holds_key && (
				<form
					className="instances-form"
					onSubmit={event => {
						event.preventDefault();
						if (problem === null && !imported.isPending) imported.mutate();
					}}
				>
					<label>
						Import your secret key, as another of your instances exports it
						<input
							type="password"
							className="mono"
							value={secret}
							onChange={event => setSecret(event.target.value)}
							maxLength={400}
							spellCheck={false}
							autoComplete="off"
						/>
					</label>
					<p className="hint">
						This instance is then certified as yours and can certify and revoke your other instances. Import it only on an
						instance you control: whoever runs this instance can read the key. To make this instance yours without bringing
						the key here, adopt a certificate instead.
					</p>
					<div className="actions">
						<button type="submit" className="destructive" disabled={problem !== null || imported.isPending}>
							Import the secret key
						</button>
						{problem !== null && secret !== "" && <span className="problem">{problem}</span>}
					</div>
					<Problem error={imported.error} />
				</form>
			)}
		</section>
	);
}

/** Everyone with a person key this instance knows of, besides the person using the page. */
function People({ own }: { own: string | null }) {
	const people = usePeople();
	const others = (people.data ?? []).filter(person => person.id !== own);
	return (
		<section>
			<h3>People known by their key</h3>
			<p className="hint">
				People of this instance and of linked ones who showed a person key, with the instances certified for each. What is
				sent to such a person goes to every one of their instances this instance is linked with. Who is linked is under{" "}
				<a href={placeHref("config", ["instances"])}>Instances</a>.
			</p>
			<QueryNote query={people} empty={others.length === 0 && "Nobody else has shown a person key yet."} />
			<ul className="cards">
				{others.map(person => {
					const live = person.instances.filter(instance => instance.revoked === null);
					return (
						<li key={person.id}>
							<article className="card">
								<div className="byline">
									<span className="who mono">{person.name}</span>
									{person.local !== null && <span className="pill">a person of this instance</span>}
									<span className="mono" title={person.key}>
										key {person.key.slice(0, KEY_SHOWN)}…
									</span>
									<span>
										{count(live.length, "instance")}:{" "}
										{live.map(instance => (instance.here ? "this one" : (instance.name ?? `${shortId(instance.instance)} (not linked)`))).join(", ")}
									</span>
								</div>
							</article>
						</li>
					);
				})}
			</ul>
		</section>
	);
}
