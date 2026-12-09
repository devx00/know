/** What linked instances asked of this one, and whether it was allowed. */
import type { PeerLogEntry } from "@know/protocol";
import { useState } from "react";
import { QueryNote, Time } from "../../ui.tsx";
import { shortId } from "./parts.tsx";
import { usePeerLog, usePeers } from "./queries.ts";

export function Log() {
	/** The id of the instance to narrow to; empty for all. */
	const [peer, setPeer] = useState("");
	const peers = usePeers();
	const log = usePeerLog(peer === "" ? null : peer);
	const entries = log.data?.pages.flat() ?? [];
	return (
		<div className="instances-part">
			<p className="hint">
				Every request of a linked instance is written down here with the grant that allowed it or the reason it was refused,
				newest first.
			</p>
			<label className="instances-narrow">
				Instance
				<select value={peer} onChange={event => setPeer(event.target.value)}>
					<option value="">Every instance</option>
					{(peers.data ?? []).map(known => (
						<option key={known.id} value={known.id}>
							{known.name}
						</option>
					))}
				</select>
			</label>
			<QueryNote
				query={log}
				empty={entries.length === 0 && (peer === "" ? "No linked instance has asked anything of this one yet." : "This instance has asked nothing yet.")}
			/>
			<ul className={log.isPlaceholderData ? "instances-log stale" : "instances-log"}>
				{entries.map(entry => (
					<li key={entry.seq}>
						<LogRow entry={entry} />
					</li>
				))}
			</ul>
			{log.hasNextPage && (
				<div className="actions">
					<button type="button" disabled={log.isFetchingNextPage} onClick={() => void log.fetchNextPage()}>
						Load older
					</button>
				</div>
			)}
		</div>
	);
}

function LogRow({ entry }: { entry: PeerLogEntry }) {
	return (
		<>
			<div className="byline">
				<Time at={entry.at} />
				<span className="who mono" title={entry.peer}>
					{entry.peer_name ?? shortId(entry.peer)}
				</span>
				<span className={entry.principal ? "mono" : undefined}>{entry.principal?.handle ?? "the instance"}</span>
				<span className="mono">{entry.op}</span>
				<span className={entry.allowed ? "pill online" : "pill waiting"}>{entry.allowed ? "allowed" : "refused"}</span>
				{entry.allowed && entry.grant !== null && (
					<span title={`Grant ${entry.grant}`}>a grant allowed it</span>
				)}
			</div>
			{entry.detail !== null && <p className="prose">{entry.detail}</p>}
			{!entry.allowed && entry.reason !== null && <p className="problem">{entry.reason}</p>}
		</>
	);
}
