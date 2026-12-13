/**
 * What a search by meaning says about itself, so that it never looks as if nothing happened:
 * whether it can work at all, what it found, and how close each result is.
 */
import { Alert, Anchor, Badge, Button, Group, Stack, Text } from "@mantine/core";
import { IconInfoCircle } from "@tabler/icons-react";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { count } from "../../format.ts";
import { useConnectionState } from "../../knowd.tsx";
import { CLOSENESS, type Closeness, useNav } from "./place.ts";
import { meaningText, useSearchStatus } from "./queries.ts";

/** The next looser setting, or null from the loosest. */
const LOOSER: Record<Closeness, Closeness | null> = { strict: "normal", normal: "loose", loose: null };

/**
 * The line under the search box while "By meaning" is ticked: whether the daemon can search by
 * meaning right now, how much of the knowledge base that covers, and what this mode does with it.
 */
export function MeaningStatus() {
	const { spot, narrowed } = useNav();
	const { find, mode } = spot;
	const status = useSearchStatus();
	const queryClient = useQueryClient();
	const searching = meaningText(find) !== null;
	// What a search could find changed (more is indexed, or the model came back): the lists on screen are asked for again.
	const coverage = status.data && `${status.data.available} ${status.data.embedded}`;
	const seen = useRef(coverage);
	useEffect(() => {
		if (searching && seen.current !== undefined && coverage !== undefined && coverage !== seen.current) {
			void queryClient.invalidateQueries({ queryKey: ["entries", "query"] });
		}
		seen.current = coverage;
	}, [coverage, searching, queryClient]);
	const words = (
		<Anchor size="sm" href={narrowed({ meaning: false })}>
			Search for words instead
		</Anchor>
	);
	const trouble = status.error || (status.data !== undefined && (!status.data.available || status.data.pending > 0));
	return (
		<Alert variant="light" color={trouble ? "yellow" : "gray"} icon={<IconInfoCircle size={18} />} py="xs" role="status">
			<Stack gap={4}>
				{status.error ? (
					<Text size="sm">Whether search by meaning is ready could not be asked: {status.error.message} {words}</Text>
				) : !status.data ? (
					<Text size="sm">Checking whether search by meaning is ready.</Text>
				) : !status.data.available ? (
					<Text size="sm">
						Search by meaning is not available right now: {status.data.problem ?? "the daemon gave no reason"}. Searching for
						words still works. {words}
					</Text>
				) : (
					<>
						{status.data.pending > 0 ? (
							<Text size="sm">
								{count(status.data.pending, "entry is", "entries are")} still being indexed and cannot be found by meaning
								yet; {status.data.embedded} can.
							</Text>
						) : (
							<Text size="sm">
								Search by meaning is ready: {count(status.data.embedded, "entry", "entries")} can be found by it.
							</Text>
						)}
						{status.data.excluded > 0 && (
							<Text
								size="xs"
								c="dimmed"
								title="Types can turn embedding off, e.g. for bulk inventory data. Such entries are found by words, type, topic and tags."
							>
								{count(status.data.excluded, "entry is", "entries are")} of types left out of it.
							</Text>
						)}
					</>
				)}
				{mode === "graph" ? (
					<Text size="xs" c="dimmed">
						The graph cannot be narrowed by meaning, so the search text is ignored here. Untick "By meaning" to match its words.
					</Text>
				) : !searching ? (
					<Text size="sm" fw={600}>
						Type what you are looking for in the search box: by meaning needs text to go by. Until then every entry is listed.
					</Text>
				) : (
					mode !== "list" && (
						<Text size="xs" c="dimmed">
							The topic counts ignore the search text: only the entries listed are narrowed by meaning.
						</Text>
					)
				)}
			</Stack>
		</Alert>
	);
}

/**
 * What a search by meaning came to, above its results: that it is running, how many entries are
 * close enough, or that none is, with the ways out. Nothing when the filters ask for no such search.
 */
export function MeaningFound({
	query,
	found,
}: {
	query: { isPending: boolean; isPlaceholderData: boolean; error: Error | null };
	found: number;
}) {
	const { spot, narrowed } = useNav();
	const online = useConnectionState().status === "online";
	const text = meaningText(spot.find);
	// Offline or failed, the list itself says so.
	if (text === null || query.error || !online) return null;
	if (query.isPending || query.isPlaceholderData) {
		return (
			<Text size="sm" c="dimmed" role="status">
				Searching by meaning for “{text}”.
			</Text>
		);
	}
	if (found > 0) {
		return (
			<Text size="sm" c="dimmed" role="status">
				{count(found, "entry", "entries")} close in meaning to “{text}”, closest first.
			</Text>
		);
	}
	const looser = LOOSER[spot.find.closeness];
	return (
		<Stack gap="xs" role="status">
			<Text size="sm">Nothing is close enough in meaning to “{text}”.</Text>
			<Group gap="sm">
				{looser !== null && (
					<Button
						size="xs"
						variant="default"
						component="a"
						href={narrowed({ closeness: looser })}
						title={`Also list entries whose closeness is at least ${CLOSENESS[looser].toFixed(2)} instead of ${CLOSENESS[spot.find.closeness].toFixed(2)}`}
					>
						Loosen
					</Button>
				)}
				<Button size="xs" variant="default" component="a" href={narrowed({ meaning: false })}>
					Search for these words instead
				</Button>
			</Group>
		</Stack>
	);
}

/** How close a result is in meaning to what was searched for. */
export function Similarity({ value }: { value: number }) {
	return (
		<Badge
			size="xs"
			variant="light"
			color="gray"
			title="How close this entry is in meaning to the search text: 1 is the same, and unrelated text still scores about 0.45"
		>
			closeness {value.toFixed(2)}
		</Badge>
	);
}
