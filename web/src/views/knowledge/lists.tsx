/** The two modes that put a result list beside the selected entry: flat, or under a topic tree. */
import { useMemo, useState } from "react";
import { count } from "../../format.ts";
import { QueryNote } from "../../ui.tsx";
import { EntrySide, Results, type TopicToggles, TopicTree } from "./parts.tsx";
import { useNav } from "./place.ts";
import { useTopics } from "./queries.ts";
import { findTopic, topicTree } from "./topics.ts";

export function ListMode() {
	const { spot } = useNav();
	return (
		<div className={spot.entry === null ? "knowledge-body knowledge-two" : "knowledge-body knowledge-two knowledge-selected"}>
			<section className="knowledge-pane knowledge-side" aria-label="Entries">
				<Results find={spot.find} federated />
			</section>
			<EntrySide />
		</div>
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
		<div className={spot.entry === null ? "knowledge-body knowledge-three" : "knowledge-body knowledge-three knowledge-selected"}>
			<nav className="knowledge-pane knowledge-side knowledge-topics" aria-label="Topics">
				<QueryNote query={topics} empty={roots.length === 0 && "No entries match, so there are no topics."} />
				{roots.length > 0 && (
					<TopicTree
						roots={roots}
						selected={topic}
						href={next => narrowed({ topic: next })}
						toggled={toggled}
						onToggle={setToggled}
					/>
				)}
			</nav>
			<section className="knowledge-pane knowledge-side" aria-label="Entries of the topic">
				<header className="knowledge-pane-head">
					<h2 className={topic === "" ? undefined : "mono"}>{topic === "" ? "All topics" : topic}</h2>
					{topics.data && (
						<span className="hint">
							{count(total, "entry", "entries")}
							{node !== null && node.children.length > 0 && `, ${node.own} here and ${node.total - node.own} below`}
						</span>
					)}
				</header>
				<Results find={spot.find} />
			</section>
			<EntrySide />
		</div>
	);
}
