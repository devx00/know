/** Wiki sources and complete topic metadata; page search keeps the shared federation semantics. */
import type { EntryResult, InstanceAnswer, PeerInfo, RequestInput, TopicCount } from "@know/protocol";
import { useQueries, type UseQueryResult } from "@tanstack/react-query";
import { useMemo } from "react";
import { useConnectionState, useKnowd } from "../../knowd.tsx";
import { usePeers } from "../instances/queries.ts";
import { type Find, indexHref, type Spot } from "./place.ts";
import { narrowing, QUERY_MAX, searchWhere, useEntrySearch, type Where } from "./queries.ts";

type TopicsRequest = Extract<RequestInput, { op: "entry.topics" }>;
export interface WikiSources extends Where {
	instances: string[];
}

export interface WikiAnswer {
	entries: EntryResult[];
	instances: InstanceAnswer[];
}

export interface WikiQuery {
	peers: UseQueryResult<PeerInfo[], Error>;
	needsPeers: boolean;
	ready: boolean;
	sources: WikiSources;
	origins: (string | null)[];
	topics: UseQueryResult<TopicCount[], Error>[];
	counts: TopicCount[];
	complete: boolean;
	counted: boolean;
	pages: UseQueryResult<WikiAnswer, Error>;
	answer: WikiAnswer | undefined;
	entries: EntryResult[];
	searchComplete: boolean;
}

/** Resolve groups once for both counts and search. No linked peers never means "search here". */
export function wikiSources(find: Find, peers: readonly PeerInfo[]): WikiSources {
	const where = searchWhere(find, peers);
	const linked = peers.filter(peer => peer.status === "accepted");
	const instances = where === null
		? find.instances.includes("all") ? [] : find.instances.filter(source => source !== "here" && source !== "mine")
		: typeof where.instances === "string"
			? linked.filter(peer => where.instances === "all" || peer.tier === "mine").map(peer => peer.name)
			: where.instances;
	return {
		local: find.instances.includes("here"),
		instances: [...new Set(instances.map(source => linked.find(peer => peer.id === source || peer.name === source)?.name ?? source))],
	};
}

/** Keep group selectors on the wire: unlike explicit names, mine/all are not capped at 20 peers. */
export function wikiSearchWhere(find: Find, peers: readonly PeerInfo[]): Where {
	return searchWhere(find, peers) ?? wikiSources(find, peers);
}

export function wikiEntryKey(entry: Pick<EntryResult, "id" | "home">): string {
	return `${entry.home ?? ""} ${entry.id}`;
}

/** Topic and tag links from an externally opened page must still include its source. */
export function wikiIndexHref(spot: Spot, change: Partial<Find>, home: string | null, peers: readonly PeerInfo[]): string {
	const find = { ...spot.find, ...change };
	if (home !== null) {
		const source = peers.find(peer => peer.id === home || peer.name === home)?.name ?? home;
		if (!wikiSources(find, peers).instances.includes(source)) find.instances = [...find.instances, source];
	}
	return indexHref(spot, find);
}

/** Counts are exact-topic counts: shared topics add, while identical entry ids at different sources remain pages. */
export function wikiTopicCounts(answers: readonly (readonly TopicCount[] | undefined)[]): TopicCount[] {
	const counts = new Map<string, number>();
	for (const answer of answers) {
		for (const { topic, entries } of answer ?? []) counts.set(topic, (counts.get(topic) ?? 0) + entries);
	}
	return [...counts].map(([topic, entries]) => ({ topic, entries }));
}

export function wikiTopicRequest(find: Find, instance: string | null): TopicsRequest {
	return { op: "entry.topics", ...narrowing(find, false), ...(instance === null ? {} : { instance }) };
}

/** A refused, missing or unreachable source is not an empty successful search. */
export function wikiSearchAnswered(sources: WikiSources, answer: WikiAnswer | undefined): boolean {
	return answer !== undefined && (sources.local || sources.instances.length > 0)
		&& answer.instances.every(instance => instance.status === "answered")
		&& sources.instances.every(source => answer.instances.some(instance => instance.name === source || instance.instance === source));
}

/** A disabled or transitioning search must not expose a cached answer from a different source. */
export function wikiCurrentAnswer(ready: boolean, query: { isPlaceholderData: boolean; data: WikiAnswer | undefined }): WikiAnswer | undefined {
	return ready && !query.isPlaceholderData ? query.data : undefined;
}

export function useWiki(find: Find): WikiQuery {
	const peers = usePeers();
	const online = useConnectionState().status === "online";
	const { connection } = useKnowd();
	const needsPeers = find.instances.some(source => source !== "here");
	const ready = !needsPeers || peers.data !== undefined;
	const sources = useMemo(() => wikiSources(find, peers.data ?? []), [find, peers.data]);
	const origins: (string | null)[] = [...(sources.local ? [null] : []), ...sources.instances];
	const topics = useQueries({
		queries: origins.map(instance => {
			const req = wikiTopicRequest(find, instance);
			return {
				queryKey: ["entries", "wiki-topics", req],
				queryFn: () => connection.request(req),
				enabled: online && ready,
			};
		}),
	});
	const pages = useEntrySearch({ ...find, limit: QUERY_MAX }, ready ? wikiSearchWhere(find, peers.data ?? []) : null);
	// Never display a previous source's pages under the newly selected source, even during loading.
	const answer = wikiCurrentAnswer(ready, pages);
	const complete = online && ready && (!needsPeers || !peers.error) && topics.every(query => query.isSuccess && !query.isFetching);
	return {
		peers,
		needsPeers,
		ready,
		sources,
		origins,
		topics,
		counts: wikiTopicCounts(topics.map(query => query.data)),
		complete,
		counted: topics.some(query => query.data !== undefined),
		pages,
		answer,
		entries: answer?.entries ?? [],
		searchComplete: online && ready && (!needsPeers || !peers.error) && pages.isSuccess && !pages.isPlaceholderData && !pages.isFetching
			&& wikiSearchAnswered(sources, answer),
	};
}

