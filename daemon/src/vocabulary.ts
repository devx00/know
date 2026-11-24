/**
 * The vocabulary entries are filed under: their topics and tags. A shared knowledge base is found
 * by these, so two spellings of one thing (`adr` and `adrs`) split it. When a write introduces a
 * topic or tag that resembles existing ones, the writer is told which; nothing is refused.
 */
import type { VocabularyHint } from "@know/protocol";
import type { SQL } from "bun";

/** A revision a write just made, with what it is filed under. */
export interface Filed {
	id: string;
	revision: number;
	topic: string;
	tags: string[];
}

/** How many existing values a hint names at most. */
const CLOSEST = 5;

/** Row shape of the value select lists in {@link vocabularyHints}. */
interface ValueRow {
	kind: VocabularyHint["kind"];
	value: string;
	/** Live entries filed under it; 0 where it is not counted. */
	entries: number;
}

/**
 * A tag or a topic segment as it is compared: its `-`/`_` separated parts in the singular, and
 * those joined, so that `design-decisions`, `design_decision` and `designdecision` are one word.
 */
interface Word {
	parts: string[];
	joined: string;
}

function toWord(text: string): Word {
	const parts = text
		.split(/[-_]/)
		.filter(part => part.length > 0)
		.map(part => {
			if (part.length > 4 && part.endsWith("ies")) return `${part.slice(0, -3)}y`;
			if (part.length > 4 && /(ss|x|z|ch|sh)es$/.test(part)) return part.slice(0, -2);
			if (part.length > 3 && part.endsWith("s") && !part.endsWith("ss")) return part.slice(0, -1);
			return part;
		});
	return { parts, joined: parts.join("") };
}

/** Whether `a` becomes `b` by at most `most` single-character edits or swaps of neighbours. */
function withinEdits(a: string, b: string, most: number): boolean {
	if (Math.abs(a.length - b.length) > most) return false;
	// Optimal string alignment, row by row; `before` is the row two back, for swaps.
	let before: number[] = [];
	let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
	for (let i = 1; i <= a.length; i++) {
		const current = [i];
		let least = i;
		for (let j = 1; j <= b.length; j++) {
			const same = a[i - 1] === b[j - 1];
			let cost = Math.min((previous[j] ?? 0) + 1, (current[j - 1] ?? 0) + 1, (previous[j - 1] ?? 0) + (same ? 0 : 1));
			if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
				cost = Math.min(cost, (before[j - 2] ?? 0) + 1);
			}
			current.push(cost);
			least = Math.min(least, cost);
		}
		if (least > most) return false;
		before = previous;
		previous = current;
	}
	return (previous[b.length] ?? 0) <= most;
}

/**
 * How far apart two words are, lower being closer; null when they are unrelated.
 * 0: the same word in another number or with other separators (`adr`, `adrs`).
 * 1: one is the other with parts added (`design-decision`, `decision`).
 * 2: a likely misspelling (`deployement`, `deployment`), or with `abbreviations` one starting
 *    with the other (`infra`, `infrastructure`), which is only telling when the rest of a topic agrees.
 */
function wordDistance(a: Word, b: Word, abbreviations: boolean): number | null {
	if (a.joined === b.joined) return 0;
	const [fewer, more] = a.parts.length <= b.parts.length ? [a, b] : [b, a];
	if (fewer.joined.length >= 3 && fewer.parts.every(part => more.parts.includes(part))) return 1;
	// `phase1` and `phase2`, `v1` and `v2` are a series, not two spellings.
	if (a.joined.replace(/\d+/g, "#") === b.joined.replace(/\d+/g, "#")) return null;
	const [shorter, longer] = a.joined.length <= b.joined.length ? [a.joined, b.joined] : [b.joined, a.joined];
	if (abbreviations && shorter.length >= 4 && longer.startsWith(shorter)) return 2;
	// Short words are one edit from too many others to tell a slip from another word.
	if (shorter.length >= 6 && withinEdits(shorter, longer, shorter.length >= 10 ? 2 : 1)) return 2;
	return null;
}

/**
 * How far apart two topics are, lower being closer; null when they are unrelated.
 * The same words all through, however they are cut into segments (0): `accounts-api.auth` and
 * `accounts.api.auth`. Same depth: all segments but one the same word, and that one related (1 to 3).
 * One level apart: the deeper one is the other with a segment put in above the leaf (4), as
 * `accounts.auth` and `accounts.api.auth`: the same leaf, filed directly and under a sibling.
 */
function topicDistance(a: Word[], b: Word[]): number | null {
	if (a.map(segment => segment.joined).join("") === b.map(segment => segment.joined).join("")) return 0;
	if (a.length === b.length) {
		let distance = 0;
		let differing = 0;
		for (const [i, segment] of a.entries()) {
			const other = b[i];
			if (other === undefined || segment.joined === other.joined) continue;
			const apart = wordDistance(segment, other, true);
			if (apart === null || ++differing > 1) return null;
			distance = 1 + apart;
		}
		return distance;
	}
	const [shallow, deep] = a.length < b.length ? [a, b] : [b, a];
	if (deep.length !== shallow.length + 1) return null;
	// The segment put in can be anywhere but last: a topic and the topic below it are not confused.
	for (let skip = 0; skip < deep.length - 1; skip++) {
		const rest = deep.filter((_, i) => i !== skip);
		if (rest.every((segment, i) => segment.joined === shallow[i]?.joined)) return 4;
	}
	return null;
}

/** The existing values closest to `value`, closest first, the more used first among equals. */
function closest<W>(
	value: string,
	existing: { value: string; entries: number; word: W }[],
	toComparable: (text: string) => W,
	distance: (a: W, b: W) => number | null,
): string[] {
	const word = toComparable(value);
	return existing
		.flatMap(other => {
			const apart = distance(word, other.word);
			return apart === null ? [] : [{ ...other, apart }];
		})
		.sort((a, b) => a.apart - b.apart || b.entries - a.entries || (a.value < b.value ? -1 : 1))
		.slice(0, CLOSEST)
		.map(other => other.value);
}

/**
 * Hints for the topics and tags that `written`, the revisions one write just made, introduced:
 * those no live entry was filed under before the write, whatever its scope (the words used are
 * not content), and that resemble ones that were in use. Each value once, however many of the
 * revisions carry it.
 *
 * Telling what is new takes index lookups only. The whole vocabulary is read just when something
 * is new, once for all new values.
 */
export async function vocabularyHints(sql: SQL, written: Filed[]): Promise<VocabularyHint[]> {
	if (written.length === 0) return [];
	const made = JSON.stringify(written.map(({ id, revision }) => ({ id, revision })));
	const topics = sql.array([...new Set(written.map(filed => filed.topic))], "TEXT");
	const tags = sql.array([...new Set(written.flatMap(filed => filed.tags))], "TEXT");
	// In use before the write: on the current revision of an entry the write did not touch, or on
	// the revision that the write replaced. The two are looked up apart so that the first can use
	// the indexes over current revisions.
	const introduced: ValueRow[] = await sql`
		with made as materialized (
			select * from jsonb_to_recordset(${made}::text::jsonb) as m (id uuid, revision int)
		), replaced as materialized (
			select p.topic, p.tags
			from made m join entry_revisions p on p.entry_id = m.id and p.revision = m.revision - 1
			where not p.retired
		)
		select 'topic' as kind, v.value, 0 as entries
		from unnest(${topics}::text[]) as v (value)
		where not exists (select 1 from replaced p where p.topic = v.value)
			and not exists (
				select 1 from entry_revisions r
				where r.current and not r.retired and r.topic = v.value
					and not exists (select 1 from made m where m.id = r.entry_id))
		union all
		select 'tag', v.value, 0
		from unnest(${tags}::text[]) as v (value)
		where not exists (select 1 from replaced p where v.value = any (p.tags))
			and not exists (
				select 1 from entry_revisions r
				where r.current and not r.retired and r.tags @> array[v.value]
					and not exists (select 1 from made m where m.id = r.entry_id))`;
	if (introduced.length === 0) return [];

	const fresh = new Set(introduced.map(row => `${row.kind} ${row.value}`));
	const newTopics = introduced.some(row => row.kind === "topic");
	const newTags = introduced.some(row => row.kind === "tag");
	const inUse: ValueRow[] = await sql`
		select 'topic' as kind, r.topic as value, count(*)::int as entries
		from entry_revisions r
		where ${newTopics}::boolean and r.current and not r.retired
		group by r.topic
		union all
		select 'tag', t.tag, count(*)::int
		from entry_revisions r cross join lateral unnest(r.tags) as t (tag)
		where ${newTags}::boolean and r.current and not r.retired
		group by t.tag`;
	const toTopic = (text: string): Word[] => text.split(".").map(toWord);
	const known = inUse.filter(row => !fresh.has(`${row.kind} ${row.value}`));
	const knownTopics = known.filter(row => row.kind === "topic").map(row => ({ ...row, word: toTopic(row.value) }));
	const knownTags = known.filter(row => row.kind === "tag").map(row => ({ ...row, word: toWord(row.value) }));
	return introduced.flatMap(({ kind, value }) => {
		const similar =
			kind === "topic"
				? closest(value, knownTopics, toTopic, topicDistance)
				: closest(value, knownTags, toWord, (a, b) => wordDistance(a, b, false));
		return similar.length === 0 ? [] : [{ kind, value, similar }];
	});
}
