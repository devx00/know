/**
 * How this instance can be found and what it shows to who finds it, and the instances it found
 * itself: `#/config/discovery`. Being found grants nothing; that is Pairing and grants.
 */
import { type DiscoveryMethod, type DiscoveryMethodSettings, type DiscoverySettings, type Found, type HubInfo, principalHandle, type RequestInput } from "@know/protocol";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { count } from "../format.ts";
import { useKnowd } from "../knowd.tsx";
import { placeHref } from "../route.ts";
import { Problem, QueryNote, Time } from "../ui.tsx";
import { Discovery as Listed } from "./instances/discovery.tsx";
import "./instances/instances.css";
import { Confirmed, shortId } from "./instances/parts.tsx";
import { useDiscoverySettings, useFound, useInstancesChanged, usePeers } from "./instances/queries.ts";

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
const VIA: Record<DiscoveryMethod, string> = { url: "by its address", linked: "through a linked instance", mdns: "on the local network", hub: "through a hub" };
const REQUESTS: Record<Found["instance"]["pairing"]["requests"], string> = {
	invite: "links only with an invite or a pairing code",
	ask: "takes a request to be linked to its owner",
	auto: "accepts requests to be linked without anyone looking",
};
const INSTANCE_ID = /^[0-9a-f]{64}$/;
const KEY_SHOWN = 16;

export function Discovery() {
	const settings = useDiscoverySettings();
	// An instance found anywhere can be introduced through a hub this one asks.
	const hubs = (settings.data?.hubs ?? []).filter(hub => hub.query);
	return (
		<section className="stream">
			<div className="instances-part">
				<section>
					<h3>How this instance can be found</h3>
					<p className="hint">
						Being found is not access. Each way below only decides what someone can see: this instance's card, its people, its
						agents. Whoever finds something still has to be linked with this instance (see{" "}
						<a href={placeHref("config", ["pairing"])}>Pairing</a>) and be granted something before they can do anything.
					</p>
					<QueryNote query={settings} />
					{settings.data && <Methods settings={settings.data} />}
				</section>
			</div>
			<Listed />
			<div className="instances-part">
				<FoundList hubs={hubs} />
				<Look hubs={hubs} />
			</div>
		</section>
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
			<ul className="cards">
				{METHODS.map(method => (
					<li key={method.id}>
						<MethodCard method={method} value={settings.methods[method.id]} busy={busy} onChange={change => configure.mutate({ method: method.id, ...change })} />
					</li>
				))}
			</ul>
			<label className="choice">
				<input type="checkbox" checked={settings.browse_mdns} disabled={busy} onChange={event => configure.mutate({ browse_mdns: event.target.checked })} />
				Look for other instances on the local network. Looking does not make this instance findable.
			</label>
			<label className="choice">
				<input type="checkbox" checked={settings.serves_hub} disabled={busy} onChange={event => configure.mutate({ serves_hub: event.target.checked })} />
				Serve as a hub: a directory the instances linked with this one can publish to and search.
			</label>
			<Problem error={configure.error} />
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
		<article className="card">
			<div className="byline">
				<span className="who">{method.label}</span>
				<span className={value.on ? "pill online" : "pill offline"}>{value.on ? "on" : "off"}</span>
				{value.on && <span>shows {shown.length === 0 ? "nothing" : shown.join(", ")}</span>}
			</div>
			<p className="hint">{method.what}</p>
			<fieldset disabled={busy}>
				<legend>{method.label}</legend>
				{method.id !== "url" && (
					<label className="choice">
						<input type="checkbox" checked={value.on} onChange={event => onChange({ on: event.target.checked })} />
						On
					</label>
				)}
				<label className="choice">
					<input type="checkbox" checked={value.instance} disabled={!value.on} onChange={event => onChange({ instance: event.target.checked })} />
					Show this instance: its name, description, owner and how it takes requests
				</label>
				<label className="choice">
					<input type="checkbox" checked={value.people} disabled={!value.on} onChange={event => onChange({ people: event.target.checked })} />
					Show its people
				</label>
				<label>
					Agents shown
					<select
						value={value.agents}
						disabled={!value.on}
						onChange={event => onChange({ agents: event.target.value === "all" ? "all" : event.target.value === "listed" ? "listed" : "none" })}
					>
						<option value="none">None</option>
						<option value="listed">Those listed under Discoverable agents</option>
						<option value="all">All</option>
					</select>
				</label>
			</fieldset>
		</article>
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
			<h4 className="instances-direction">Hubs</h4>
			<p className="hint">
				A hub is a linked instance that serves as a directory. Publishing there puts what "Through a hub" shows where the hub's
				other instances can search it; asking it lets this instance find them.
			</p>
			{settings.hubs.length === 0 && <p className="note">No hub is used.</p>}
			<ul className="instances-agents">
				{settings.hubs.map(hub => (
					<li key={hub.peer.id}>
						<div className="actions">
							<span className="who mono">{hub.peer.name}</span>
							<label className="choice">
								<input
									type="checkbox"
									checked={hub.publish}
									disabled={set.isPending}
									onChange={event => set.mutate({ peer: hub.peer.id, publish: event.target.checked, query: hub.query })}
								/>
								publish there
							</label>
							<label className="choice">
								<input
									type="checkbox"
									checked={hub.query}
									disabled={set.isPending}
									onChange={event => set.mutate({ peer: hub.peer.id, publish: hub.publish, query: event.target.checked })}
								/>
								ask it when looking
							</label>
							{hub.published_at !== null && (
								<span className="hint">
									last published <Time at={hub.published_at} />
								</span>
							)}
							<span className="hint">Unticking both stops using it.</span>
						</div>
					</li>
				))}
			</ul>
			{candidates.length > 0 && (
				<div className="actions">
					<select value={adding} onChange={event => setAdding(event.target.value)} aria-label="A linked instance to use as a hub">
						<option value="">Use a linked instance as a hub</option>
						{candidates.map(peer => (
							<option key={peer.id} value={peer.id}>
								{peer.name}
							</option>
						))}
					</select>
					<button type="button" disabled={adding === "" || set.isPending} onClick={() => set.mutate({ peer: adding, publish: false, query: true })}>
						Ask it when looking
					</button>
				</div>
			)}
			<Problem error={set.error} />
		</>
	);
}

function FoundList({ hubs }: { hubs: readonly HubInfo[] }) {
	const found = useFound();
	const list = found.data ?? [];
	return (
		<section>
			<h3>Instances found</h3>
			<p className="hint">
				What this instance found on the local network and through its hubs. Nothing here is proven: a name is what the
				instance says of itself until the two are linked. Finding one does not link it.
			</p>
			<QueryNote query={found} empty={list.length === 0 && "Nothing was found. Looking on the local network and asking a hub are both off unless turned on above."} />
			<ul className="cards">
				{list.map(one => (
					<li key={`${one.via} ${one.instance.id}`}>
						<FoundCard found={one} hubs={hubs} />
					</li>
				))}
			</ul>
		</section>
	);
}

function FoundCard({ found, hubs }: { found: Found; hubs: readonly HubInfo[] }) {
	const { connection } = useKnowd();
	const { instance } = found;
	// The hub that listed it, else any hub this instance asks: the request goes through one of them.
	const through = found.hub ?? hubs[0]?.peer.id ?? null;
	const introduce = useMutation({
		mutationFn: (hub: string) => connection.request({ op: "hub.introduce", hub, instance: instance.id }),
	});
	return (
		<article className="card">
			<div className="byline">
				<span className="who mono">{instance.name}</span>
				<span className="mono" title={instance.id}>
					{shortId(instance.id)}
				</span>
				<span>found {VIA[found.via]}</span>
				<span className={found.linked ? "pill online" : "pill"}>{found.linked ? "linked with this instance" : "not linked"}</span>
				<span>
					seen <Time at={found.seen_at} />
				</span>
			</div>
			{instance.description !== null && <p className="prose">{instance.description}</p>}
			<p className="hint">
				{instance.owner !== null
					? `Says it belongs to ${instance.owner.name} (person key ${instance.owner.key.slice(0, KEY_SHOWN)}…). `
					: "Names no owner. "}
				It {REQUESTS[instance.pairing.requests]}
				{instance.pairing.confirm && ", and asks for digits its owner would give you by another way"}.
			</p>
			{instance.pairing.requests === "auto" && (
				<p className="instances-warning">It lets in whoever asks. Think about what you share with an instance that anyone can join.</p>
			)}
			{found.people.length > 0 && (
				<p>
					{count(found.people.length, "person", "people")}: {found.people.map(person => person.name).join(", ")}
				</p>
			)}
			{found.agents.length > 0 && (
				<ul className="instances-agents">
					{found.agents.map(agent => (
						<li key={agent.id}>
							<div className="byline">
								<span className="who mono">{principalHandle({ kind: "agent", project: agent.project, name: agent.name })}</span>
								{agent.owner !== null && <span>agent of {agent.owner}</span>}
								<span className={agent.online ? "pill online" : "pill offline"}>{agent.online ? (agent.status ?? "online") : "offline"}</span>
								{agent.auto_accept && (
									<span className="pill waiting" title="A request to contact it is accepted without a person looking">
										accepts contact without asking
									</span>
								)}
							</div>
							{agent.description !== null && <span>{agent.description}</span>}
						</li>
					))}
				</ul>
			)}
			{!found.linked && (
				<div className="actions">
					<a href={placeHref("config", ["pairing"], { instance: instance.id })}>Pair with a code</a>
					{through !== null && (
						<Confirmed
							label="Ask a hub to introduce you"
							consequence={`${instance.name} gets a request to be linked, with this instance's card. Its owner decides.`}
							confirm="Send the request"
							pending={introduce.isPending}
							onConfirm={() => introduce.mutate(through)}
						/>
					)}
					{introduce.data && (
						<span className="hint">
							{introduce.data.asked
								? `Asked. Its owner has to accept.${introduce.data.confirm === true ? " It asks for digits: its owner gives them to you, and the peer's card on Instances takes them." : ""}`
								: "The hub could not pass the request on."}
						</span>
					)}
				</div>
			)}
			<Problem error={introduce.error} />
		</article>
	);
}

/** Asks one instance, by id, what it shows. */
function Look({ hubs }: { hubs: readonly HubInfo[] }) {
	const { connection } = useKnowd();
	const [id, setId] = useState("");
	const [hints, setHints] = useState("");
	const instance = id.trim().toLowerCase();
	const problem = instance === "" ? "Give the instance's id." : !INSTANCE_ID.test(instance) ? "An instance id is 64 hex characters." : null;
	const look = useMutation({
		mutationFn: () => connection.request({ op: "discovery.look", instance, hints: hints.split(/[\s,]+/).filter(hint => hint !== "") }),
	});
	return (
		<section>
			<h3>Look up an instance</h3>
			<p className="hint">Asks one instance, by its id, what it shows to someone who has its address. It answers with its card, or refuses.</p>
			<form
				className="instances-form"
				onSubmit={event => {
					event.preventDefault();
					if (problem === null && !look.isPending) look.mutate();
				}}
			>
				<label>
					Instance id
					<input className="mono" value={id} onChange={event => setId(event.target.value)} maxLength={64} spellCheck={false} autoComplete="off" />
				</label>
				<label>
					Where to dial it, if it was not found here (optional; addresses separated by commas)
					<input className="mono" value={hints} onChange={event => setHints(event.target.value)} spellCheck={false} autoComplete="off" />
				</label>
				<div className="actions">
					<button type="submit" disabled={problem !== null || look.isPending}>
						Look it up
					</button>
					{problem !== null && id !== "" && <span className="problem">{problem}</span>}
				</div>
				<Problem error={look.error} />
			</form>
			{look.data && <FoundCard found={look.data} hubs={hubs} />}
		</section>
	);
}
