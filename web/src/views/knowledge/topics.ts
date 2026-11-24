/** The topic hierarchy: topics are dot-separated, and a topic stands for itself and everything below it. */
import type { TopicCount } from "@know/protocol";

export interface TopicNode {
	/** The whole topic, e.g. `know.daemon`. */
	topic: string;
	/** Its last segment. */
	name: string;
	/** Entries filed under exactly this topic. */
	own: number;
	/** Its own entries and those of every topic below it. */
	total: number;
	children: TopicNode[];
}

/** The tree the counts describe, by name at every level. A topic that only others lie below still gets a node. */
export function topicTree(counts: readonly TopicCount[]): TopicNode[] {
	const roots: TopicNode[] = [];
	const nodes = new Map<string, TopicNode>();
	const nodeFor = (topic: string): TopicNode => {
		const known = nodes.get(topic);
		if (known) return known;
		const cut = topic.lastIndexOf(".");
		const node: TopicNode = { topic, name: topic.slice(cut + 1), own: 0, total: 0, children: [] };
		nodes.set(topic, node);
		(cut < 0 ? roots : nodeFor(topic.slice(0, cut)).children).push(node);
		return node;
	};
	for (const { topic, entries } of counts) nodeFor(topic).own += entries;
	const finish = (level: TopicNode[]): number => {
		level.sort((a, b) => a.name.localeCompare(b.name));
		let sum = 0;
		for (const node of level) {
			node.total = node.own + finish(node.children);
			sum += node.total;
		}
		return sum;
	};
	finish(roots);
	return roots;
}

/** The node of `topic`, if any entry lies at or below it. */
export function findTopic(roots: readonly TopicNode[], topic: string): TopicNode | null {
	let level = roots;
	let found: TopicNode | null = null;
	let prefix = "";
	for (const segment of topic.split(".")) {
		prefix = prefix === "" ? segment : `${prefix}.${segment}`;
		found = level.find(node => node.topic === prefix) ?? null;
		if (found === null) return null;
		level = found.children;
	}
	return found;
}

/** A topic's ancestors and itself, outermost first: `a.b.c` gives `a`, `a.b`, `a.b.c`. */
export function topicPath(topic: string): string[] {
	const segments = topic.split(".");
	return segments.map((_, index) => segments.slice(0, index + 1).join("."));
}

/** Whether `topic` is `ancestor` or lies below it. */
export function isWithin(topic: string, ancestor: string): boolean {
	return topic === ancestor || topic.startsWith(`${ancestor}.`);
}
