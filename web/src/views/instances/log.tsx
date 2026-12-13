/** What linked instances asked of this one, and whether it was allowed. */
import { Badge, Button, Group, NativeSelect, Stack, Text } from "@mantine/core";
import type { PeerLogEntry } from "@know/protocol";
import { useState } from "react";
import { Part } from "../config/parts.tsx";
import { When } from "../people/parts.tsx";
import { QueryState } from "../tasks/parts.tsx";
import { shortId } from "./parts.tsx";
import { usePeerLog, usePeers } from "./queries.ts";

export function Log() {
	/** The id of the instance to narrow to; empty for all. */
	const [peer, setPeer] = useState("");
	const peers = usePeers();
	const log = usePeerLog(peer === "" ? null : peer);
	const entries = log.data?.pages.flat() ?? [];
	return (
		<Part
			title="Request log"
			intro="Every request of a linked instance is written down here with the grant that allowed it or the reason it was refused, newest first."
		>
			<NativeSelect
				label="Instance"
				w={260}
				value={peer}
				data={[{ value: "", label: "Every instance" }, ...(peers.data ?? []).map(known => ({ value: known.id, label: known.name }))]}
				onChange={event => setPeer(event.currentTarget.value)}
			/>
			<QueryState
				query={log}
				empty={entries.length === 0 && (peer === "" ? "No linked instance has asked anything of this one yet." : "This instance has asked nothing yet.")}
			/>
			<Stack gap="xs" opacity={log.isPlaceholderData ? 0.55 : 1}>
				{entries.map(entry => (
					<LogRow key={entry.seq} entry={entry} />
				))}
			</Stack>
			{log.hasNextPage && (
				<Button size="xs" variant="default" w="fit-content" loading={log.isFetchingNextPage} onClick={() => void log.fetchNextPage()}>
					Load older
				</Button>
			)}
		</Part>
	);
}

function LogRow({ entry }: { entry: PeerLogEntry }) {
	return (
		<Stack gap={4} pt="xs" style={{ borderTop: "1px solid var(--mantine-color-default-border)" }}>
			<Group gap="xs">
				<When at={entry.at} />
				<Text size="sm" fw={600} ff="monospace" title={entry.peer}>
					{entry.peer_name ?? shortId(entry.peer)}
				</Text>
				<Text size="sm" ff={entry.principal ? "monospace" : undefined}>
					{entry.principal?.handle ?? "the instance"}
				</Text>
				<Text size="sm" ff="monospace" c="dimmed">
					{entry.op}
				</Text>
				<Badge size="sm" color={entry.allowed ? "green" : "yellow"}>
					{entry.allowed ? "allowed" : "refused"}
				</Badge>
				{entry.allowed && entry.grant !== null && (
					<Text size="sm" c="dimmed" title={`Grant ${entry.grant}`}>
						a grant allowed it
					</Text>
				)}
			</Group>
			{entry.detail !== null && <Text size="sm">{entry.detail}</Text>}
			{!entry.allowed && entry.reason !== null && (
				<Text size="sm" c="red">
					{entry.reason}
				</Text>
			)}
		</Stack>
	);
}
