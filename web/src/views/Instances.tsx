import type { InstanceInfo } from "@know/protocol";
import { placeHref, usePlace } from "../route.ts";
import { QueryNote } from "../ui.tsx";
import { Discovery } from "./instances/discovery.tsx";
import "./instances/instances.css";
import { Invites } from "./instances/invites.tsx";
import { Log } from "./instances/log.tsx";
import { CopyButton } from "./instances/parts.tsx";
import { Peers } from "./instances/peers.tsx";
import { useInstance } from "./instances/queries.ts";

const PARTS = [
	{ id: "peers", label: "Linked instances" },
	{ id: "invites", label: "Invites" },
	{ id: "discovery", label: "Discoverable agents" },
	{ id: "log", label: "Request log" },
] as const;
type Part = (typeof PARTS)[number]["id"];

/** Linking this instance with others and deciding what they may do here: `#/config/instances[/<part>]`. */
export function Instances() {
	const { path } = usePlace();
	const part: Part = PARTS.find(known => known.id === path[1])?.id ?? "peers";
	const instance = useInstance();
	const info = instance.data;
	return (
		<section className="stream">
			<QueryNote query={instance} />
			{info && <InstanceHead info={info} />}
			{/* Without an id there is nothing to link, invite to or list. */}
			{info && info.id !== null && (
				<>
					<div className="toolbar">
						<nav className="segmented" aria-label="Parts of Instances">
							{PARTS.map(({ id, label }) => (
								<a key={id} href={placeHref("config", ["instances", id])} aria-current={id === part ? "true" : undefined}>
									{label}
								</a>
							))}
						</nav>
					</div>
					<CurrentPart part={part} />
				</>
			)}
		</section>
	);
}

function CurrentPart({ part }: { part: Part }) {
	switch (part) {
		case "peers":
			return <Peers />;
		case "invites":
			return <Invites />;
		case "discovery":
			return <Discovery />;
		case "log":
			return <Log />;
	}
}

function InstanceHead({ info }: { info: InstanceInfo }) {
	const { id } = info;
	if (id === null) {
		return (
			<div className="instances-head">
				<h2>{info.name ?? "This instance"}</h2>
				<p>
					This instance has no link endpoint yet, so it has no id and cannot be linked with other instances. Everything else
					in Know works as before.
				</p>
				<p className="hint">
					To enable it, run <code>know-link run</code> on the host and give knowd the secret it creates (
					<code>KNOW_LINK_SECRET_FILE</code>). The steps are in <code>docs/collaboration.md</code>, under "Running a linked
					instance".
				</p>
			</div>
		);
	}
	return (
		<div className="instances-head">
			<div className="actions">
				<h2>{info.name ?? "This instance"}</h2>
				<span className={info.linked ? "pill online" : "pill waiting"}>{info.linked ? "link endpoint attached" : "link endpoint detached"}</span>
			</div>
			<div className="actions">
				<span className="hint">Instance id</span>
				<span className="mono instances-id">{id}</span>
				<CopyButton text={id} label="Copy id" />
			</div>
			<p className="hint">
				{info.hints.length > 0 ? (
					<>
						Dialled directly at <span className="mono">{info.hints.join(", ")}</span>.
					</>
				) : (
					"No direct address reported."
				)}{" "}
				{info.relays.length > 0 ? (
					<>
						Relays: <span className="mono">{info.relays.join(", ")}</span>.
					</>
				) : (
					"No relay reported."
				)}
			</p>
			{!info.linked && (
				<p className="instances-warning" role="status">
					The link endpoint is not attached. Nothing reaches or leaves this instance until it is back (
					<code>know-link status</code> on the host says why). Everything below can still be set up in the meantime.
				</p>
			)}
		</div>
	);
}
