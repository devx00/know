import type { Entry, Proposal } from "@know/protocol";

/** One thing an entry records: its title, topic, tags, summary, or a top-level key of its data. */
export interface Field {
	/** Unique among an entry's fields; a data key may be called like a field of the entry itself. */
	key: string;
	label: string;
	/** A key of `data`, which is shown as the identifier it is. */
	data: boolean;
	value: unknown;
}

/** A field that a proposal would change. `before` is absent when added, `after` when removed. */
export interface Difference {
	key: string;
	label: string;
	data: boolean;
	kind: "changed" | "added" | "removed";
	before?: unknown;
	after?: unknown;
}

export interface Comparison {
	differences: Difference[];
	unchanged: number;
}

type Content = Pick<Entry, "title" | "topic" | "tags" | "summary" | "data">;

/** `absent` is a field without a value: no summary, or a data key the side does not have. */
const absent = Symbol("absent");
type Side = Map<string, { label: string; data: boolean; value: unknown }>;

function sideOf(content: Content): Side {
	const side: Side = new Map();
	side.set("title", { label: "Title", data: false, value: content.title });
	side.set("topic", { label: "Topic", data: false, value: content.topic });
	// Tags are a set: their order says nothing.
	side.set("tags", { label: "Tags", data: false, value: [...content.tags].sort() });
	side.set("summary", { label: "Summary", data: false, value: content.summary ?? absent });
	for (const [key, value] of Object.entries(content.data)) side.set(`data:${key}`, { label: key, data: true, value });
	return side;
}

/** Everything a proposal would record, for showing it without anything to compare it with. */
export function proposedFields(put: Proposal["put"]): Field[] {
	const fields: Field[] = [];
	for (const [key, field] of sideOf(put)) {
		if (field.value !== absent) fields.push({ key, ...field });
	}
	return fields;
}

/** What `put` would change in `current`. Values are the same when their JSON text is. */
export function compare(current: Content, put: Proposal["put"]): Comparison {
	const before = sideOf(current);
	const after = sideOf(put);
	const differences: Difference[] = [];
	let unchanged = 0;
	for (const key of new Set([...before.keys(), ...after.keys()])) {
		const old = before.get(key);
		const next = after.get(key);
		const named = next ?? old;
		if (named === undefined) continue;
		const { label, data } = named;
		const was = old === undefined ? absent : old.value;
		const becomes = next === undefined ? absent : next.value;
		if (was === absent && becomes === absent) continue;
		if (was === absent) differences.push({ key, label, data, kind: "added", after: becomes });
		else if (becomes === absent) differences.push({ key, label, data, kind: "removed", before: was });
		else if (JSON.stringify(was) !== JSON.stringify(becomes)) differences.push({ key, label, data, kind: "changed", before: was, after: becomes });
		else unchanged++;
	}
	return { differences, unchanged };
}
