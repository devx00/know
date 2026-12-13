/** The two modes that list results: flat, or under the topic tree. The selected entry opens in the drawer beside them. */
import { Box, Flex, Group, ScrollArea, Stack, Text, Title } from "@mantine/core";
import { useMemo, useState } from "react";
import { count } from "../../format.ts";
import { QueryState } from "../tasks/parts.tsx";
import { EntryDrawer, Results, type TopicToggles, TopicTree } from "./parts.tsx";
import { useNav } from "./place.ts";
import { useTopics } from "./queries.ts";
import { findTopic, topicTree } from "./topics.ts";

/** How wide the topic rail is: enough for a topic's last segment and its count. */
const RAIL = 240;

export function ListMode() {
	const { spot } = useNav();
	return (
		<>
			<Results find={spot.find} federated />
			<EntryDrawer />
		</>
	);
}

export function TreeMode() {
	const { spot, narrowed } = useNav();
	const [toggled, setToggled] = useState<TopicToggles>(new Map());
	const topics = useTopics(spot.find);
	const roots = useMemo(() => topicTree(topics.data ?? []), [topics.data]);
	const topic = spot.find.topic.trim();
	const node = topic === "" ? null : findTopic(roots, topic);
	const total = topic === "" ? roots.reduce((sum, root) => sum + root.total, 0) : (node?.total ?? 0);
	return (
		<>
			{/* Side by side needs room for both: below `sm` the topics go above the entries. */}
			<Flex direction={{ base: "column", sm: "row" }} align={{ base: "stretch", sm: "flex-start" }} gap="lg" style={{ minHeight: 0 }}>
				<Box component="nav" w={{ base: "100%", sm: RAIL }} style={{ flexShrink: 0 }} aria-label="Topics">
					{/* The bar is drawn over the content: without the offset its 12px covered the counts on the right. */}
					<ScrollArea.Autosize mah={{ base: "30vh", sm: "70vh" }} type="auto" offsetScrollbars="y">
						<QueryState query={topics} empty={roots.length === 0 && "No entries match, so there are no topics."} />
						{roots.length > 0 && (
							<TopicTree roots={roots} selected={topic} href={next => narrowed({ topic: next })} toggled={toggled} onToggle={setToggled} />
						)}
					</ScrollArea.Autosize>
				</Box>
				<Stack flex={1} miw={0} gap="sm" aria-label="Entries of the topic">
					<Group gap="sm" align="baseline">
						<Title order={3} ff={topic === "" ? undefined : "monospace"}>
							{topic === "" ? "All topics" : topic}
						</Title>
						{topics.data && (
							<Text size="sm" c="dimmed">
								{count(total, "entry", "entries")}
								{node !== null && node.children.length > 0 && `, ${node.own} here and ${node.total - node.own} below`}
							</Text>
						)}
					</Group>
					<Results find={spot.find} />
				</Stack>
			</Flex>
			<EntryDrawer />
		</>
	);
}
