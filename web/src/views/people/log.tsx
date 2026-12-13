/** What one instance asked of this one, and whether it was allowed: `peer.log` for that peer. */
import { Badge, Button, Group, Paper, Stack, Text } from "@mantine/core";
import type { PeerLogEntry } from "@know/protocol";
import { usePeerLog } from "../instances/queries.ts";
import { Note, When } from "./parts.tsx";

export function Log({ peer }: { peer: string }) {
	const log = usePeerLog(peer);
	const entries = log.data?.pages.flat() ?? [];
	return (
		<Stack gap="xs">
			<Text size="sm" c="dimmed">
				Every request of this instance is written down with the grant that allowed it or the reason it was refused, newest
				first.
			</Text>
			<Note query={log} empty={entries.length === 0 && "It has asked nothing yet."} />
			{entries.map(entry => (
				<Row key={entry.seq} entry={entry} />
			))}
			{log.hasNextPage && (
				<Button size="xs" variant="default" loading={log.isFetchingNextPage} onClick={() => void log.fetchNextPage()}>
					Load older
				</Button>
			)}
		</Stack>
	);
}

function Row({ entry }: { entry: PeerLogEntry }) {
	return (
		<Paper withBorder p="xs">
			<Group gap="xs">
				<When at={entry.at} />
				<Text size="sm" ff="monospace">
					{entry.principal?.handle ?? "the instance"}
				</Text>
				<Text size="sm" ff="monospace" c="dimmed">
					{entry.op}
				</Text>
				<Badge size="sm" color={entry.allowed ? "teal" : "yellow"}>
					{entry.allowed ? "allowed" : "refused"}
				</Badge>
				{entry.allowed && entry.grant !== null && (
					<Text size="xs" c="dimmed" title={`Grant ${entry.grant}`}>
						a grant allowed it
					</Text>
				)}
			</Group>
			{entry.detail !== null && (
				<Text size="sm" mt={4}>
					{entry.detail}
				</Text>
			)}
			{!entry.allowed && entry.reason !== null && (
				<Text size="sm" c="red" mt={4}>
					{entry.reason}
				</Text>
			)}
		</Paper>
	);
}
