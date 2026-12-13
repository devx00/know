/**
 * Messaging: the conversations on the left with the inbox pinned at their top, and whichever of
 * them is open on the right. Mantine throughout, so the page wears no `.legacy` wrapper;
 * `channels.css` holds only what Mantine has no counterpart for.
 */
import { Box, Button, Group, Stack, Text } from "@mantine/core";
import { useMediaQuery } from "@mantine/hooks";
import { IconChevronLeft } from "@tabler/icons-react";
import { useState } from "react";
import { useChannels } from "../data.ts";
import { useConnectionState } from "../knowd.tsx";
import { usePlace } from "../route.ts";
import "./channels/channels.css";
import { Conversation } from "./channels/Conversation.tsx";
import { ChannelList } from "./channels/List.tsx";
import { NewPane } from "./channels/New.tsx";
import { conversationHref, readPlace } from "./channels/place.ts";
import { SearchPane } from "./channels/Search.tsx";
import { InboxPane } from "./inbox/Pane.tsx";
import { useInboxWaiting } from "./inbox/queries.ts";

/** Below this the two panes do not fit beside each other, and one is shown at a time. */
const ONE_PANE = "(max-width: 800px)";
/**
 * How wide the conversation list is while both panes are shown. The least is what a row needs for a
 * badge beside a title; the share is what leaves the conversation beside it room on a 900 window and the filter box its placeholder on a 1280 one.
 */
const LIST_WIDTH = "clamp(250px, 32%, 380px)";

export function Messaging() {
	const place = readPlace(usePlace());
	const me = useConnectionState().principal?.id ?? null;
	const channels = useChannels();
	const waiting = useInboxWaiting();
	// Kept here so it outlives whatever the right pane shows.
	const [filter, setFilter] = useState("");
	const all = channels.data ?? [];
	const { channel, creating, inbox, search } = place;
	const occupied = creating !== null || search || inbox || channel !== null;
	// Read on the first render rather than in an effect: the page is only ever a browser's, and
	// deferring it showed both panes for a frame on a narrow window.
	const narrow = useMediaQuery(ONE_PANE, false, { getInitialValueInEffect: false });
	return (
		<Group h="100%" gap={0} align="stretch" wrap="nowrap" style={{ minHeight: 0 }}>
			{(!narrow || !occupied) && (
				<Box w={narrow ? "100%" : LIST_WIDTH} style={{ flex: "none", minHeight: 0 }}>
					<ChannelList
						channels={channels}
						place={place}
						me={me}
						filter={filter}
						onFilter={setFilter}
						waiting={waiting}
					/>
				</Box>
			)}
			{(!narrow || occupied) && (
				<Stack
					component="section"
					aria-label={inbox ? "Inbox" : "Conversation"}
					gap={0}
					flex={1}
					style={{ minWidth: 0, minHeight: 0, overflow: "hidden" }}
				>
					{narrow && (
						<Button
							variant="subtle"
							size="compact-sm"
							justify="flex-start"
							leftSection={<IconChevronLeft size={14} />}
							component="a"
							href={conversationHref(place, null)}
							style={{ flex: "none", borderBottom: "1px solid var(--mantine-color-default-border)", borderRadius: 0 }}
						>
							All conversations
						</Button>
					)}
					{inbox ? (
						<InboxPane place={place} waiting={waiting} />
					) : creating !== null ? (
						<NewPane place={place} kind={creating} me={me} />
					) : search ? (
						<SearchPane place={place} channels={all} me={me} />
					) : channel !== null ? (
						<Conversation key={channel} name={channel} summary={all.find(summary => summary.name === channel)} me={me} place={place} />
					) : (
						<Text size="sm" c="dimmed" ta="center" m="auto" p="xl" maw={420}>
							No conversation selected. Pick one on the left, open the inbox, start a new one, or search the messages of all of
							them.
						</Text>
					)}
				</Stack>
			)}
		</Group>
	);
}
