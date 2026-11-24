/**
 * Entry embeddings for semantic search, computed by a local Ollama so restricted content never
 * leaves the machine. Revisions are stored without an embedding; a background worker fills it in
 * for the current revision of every entry whose type is embedded (`embed` on `type.define`).
 */
import type { SQL } from "bun";

const EMBED_URL = (process.env.EMBED_URL ?? "http://127.0.0.1:11434").replace(/\/+$/, "");
const EMBED_MODEL = process.env.EMBED_MODEL ?? "nomic-embed-text";
/** Of `entry_revisions.embedding` (migration 008). */
const DIMENSIONS = 768;
/** nomic-embed-text is trained with task prefixes: stored text and queries must each carry theirs. */
const DOCUMENT_PREFIX = "search_document: ";
const QUERY_PREFIX = "search_query: ";
/**
 * Small on purpose: Ollama embeds one request at a time, so a search query waits for the batch in
 * flight, and that wait has to stay well inside {@link QUERY_TIMEOUT_MS} on a machine without a GPU.
 */
const BATCH = 4;
/** Bounds the work one entry can cause; the model would cut it off at its context window anyway. */
const MAX_TEXT_CHARS = 8000;
const RETRY_MIN_MS = 2_000;
const RETRY_MAX_MS = 5 * 60_000;
/**
 * Long enough for Ollama to load the model into memory on the first query after it was idle, and
 * below the clients' request timeout (10s in the extension) so that an unreachable service is
 * reported as such instead of as a daemon that did not answer.
 */
const QUERY_TIMEOUT_MS = 8_000;
const BATCH_TIMEOUT_MS = 120_000;
const PROBE_TIMEOUT_MS = 10_000;

/** The query could not be embedded; `message` completes "semantic search is unavailable: ...". */
export class EmbeddingUnavailable extends Error {}

/** The service answered, but not with embeddings. */
class ServiceError extends Error {
	constructor(
		readonly status: number,
		detail: string,
	) {
		super(`${EMBED_URL} answered ${status}: ${detail}`);
	}
}

let downloading = false;
let wake = Promise.withResolvers<void>();
/** Search queries being embedded right now; the worker starts no batch while there are any. */
let queries = 0;
let quiet = Promise.withResolvers<void>();

/** Tells the worker that an entry was just recorded. */
export function nudgeEmbedding(): void {
	wake.resolve();
}

async function post(path: string, body: Record<string, unknown>, timeoutMs?: number): Promise<Response> {
	const res = await fetch(EMBED_URL + path, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
		signal: timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs),
	});
	if (!res.ok) throw new ServiceError(res.status, (await res.text()).slice(0, 300));
	return res;
}

/** The vectors for `inputs`, in order, as pgvector literals. */
async function embed(inputs: string[], timeoutMs: number): Promise<string[]> {
	const res = await post("/api/embed", { model: EMBED_MODEL, input: inputs }, timeoutMs);
	const { embeddings } = (await res.json()) as { embeddings?: number[][] };
	if (embeddings?.length !== inputs.length) throw new Error(`${EMBED_URL} returned no embedding for some inputs`);
	return embeddings.map(vector => {
		if (vector.length !== DIMENSIONS) {
			throw new Error(
				`${EMBED_MODEL} produces ${vector.length} dimensions, entries.embedding holds ${DIMENSIONS}; set EMBED_MODEL to a ${DIMENSIONS}-dimension model`,
			);
		}
		return `[${vector.join(",")}]`;
	});
}

/**
 * The pgvector literal for a search query. Throws {@link EmbeddingUnavailable} rather than waiting
 * for a service that is down or a model that is still being downloaded.
 */
export async function embedQuery(query: string): Promise<string> {
	if (downloading) throw new EmbeddingUnavailable(`the embedding model ${EMBED_MODEL} is still being downloaded`);
	queries++;
	try {
		const [vector] = await embed([QUERY_PREFIX + query], QUERY_TIMEOUT_MS);
		if (vector === undefined) throw new Error("no embedding returned");
		// A query that just worked answers the status question too, without asking the model again.
		probe = { at: Date.now(), problem: Promise.resolve(null) };
		return vector;
	} catch (err) {
		if (err instanceof ServiceError && err.status === 404) {
			throw new EmbeddingUnavailable(`the embedding model ${EMBED_MODEL} is not downloaded yet`);
		}
		if (err instanceof ServiceError) throw new EmbeddingUnavailable(`the embedding service answered ${err.status}`);
		if (err instanceof DOMException && err.name === "TimeoutError") {
			throw new EmbeddingUnavailable(
				`the embedding service did not answer within ${QUERY_TIMEOUT_MS / 1000} seconds; it is probably busy indexing newly recorded entries`,
			);
		}
		throw new EmbeddingUnavailable("the embedding service is not reachable");
	} finally {
		queries--;
		if (queries === 0) {
			quiet.resolve();
			quiet = Promise.withResolvers<void>();
		}
	}
}

/** A page polls the status; this is how stale its answer may be, and at most how often the model is asked. */
const STATUS_TTL_MS = 5_000;
let probe: { at: number; problem: Promise<string | null> } | null = null;

/**
 * Why a search query could not be embedded right now, or null when it can. Asks the model for a
 * real embedding, since a service that is up may still lack the model or fail to load it. Callers
 * within {@link STATUS_TTL_MS} share one answer, and those arriving during a probe wait for it.
 */
export function embeddingProblem(): Promise<string | null> {
	const now = Date.now();
	if (probe === null || now - probe.at >= STATUS_TTL_MS) {
		probe = {
			at: now,
			problem: embedQuery("status").then(
				() => null,
				(err: unknown) => {
					if (err instanceof EmbeddingUnavailable) return err.message;
					throw err;
				},
			),
		};
	}
	return probe.problem;
}

/** Downloads the model through Ollama unless it is already there. */
async function ensureModel(): Promise<void> {
	try {
		await post("/api/show", { model: EMBED_MODEL }, PROBE_TIMEOUT_MS);
		return;
	} catch (err) {
		if (!(err instanceof ServiceError) || err.status !== 404) throw err;
	}
	console.log(`embedding: downloading ${EMBED_MODEL}`);
	downloading = true;
	try {
		// Streamed, and without a deadline of ours: a failed download is reported as a line, not as
		// a status, and an interrupted one is resumed by Ollama on the next attempt.
		const res = await post("/api/pull", { model: EMBED_MODEL });
		let done = false;
		for (const line of (await res.text()).split("\n")) {
			if (line.trim() === "") continue;
			const progress = JSON.parse(line) as { status?: string; error?: string };
			if (progress.error !== undefined) throw new Error(`downloading ${EMBED_MODEL} failed: ${progress.error}`);
			if (progress.status === "success") done = true;
		}
		if (!done) throw new Error(`downloading ${EMBED_MODEL} ended early`);
	} finally {
		downloading = false;
	}
	console.log(`embedding: ${EMBED_MODEL} downloaded`);
}

/** Row shape of the backlog select in {@link embedBacklog}; `id` is the entry's. */
interface PendingRow {
	seq: string;
	id: string;
	revision: number;
	title: string;
	summary: string | null;
	topic: string;
	tags: string[];
	data: Record<string, unknown>;
}

/** The string and number values in `value`, at any depth, in document order. */
function collectValues(value: unknown, into: string[]): void {
	if (typeof value === "string") into.push(value);
	else if (typeof value === "number") into.push(String(value));
	else if (Array.isArray(value)) for (const item of value) collectValues(item, into);
	else if (typeof value === "object" && value !== null) for (const item of Object.values(value)) collectValues(item, into);
}

/** What stands for an entry in the embedding space. */
function entryText(row: PendingRow): string {
	const parts = [row.title];
	if (row.summary !== null) parts.push(row.summary);
	parts.push(`topic: ${row.topic}`);
	if (row.tags.length > 0) parts.push(`tags: ${row.tags.join(", ")}`);
	collectValues(row.data, parts);
	return (DOCUMENT_PREFIX + parts.join("\n")).slice(0, MAX_TEXT_CHARS);
}

/**
 * Embeds up to {@link BATCH} of the revisions waiting for an embedding, newest first so a fresh
 * one does not wait behind a backlog; returns how many it found. The conditions are those of the
 * backlog index (migration 009), so revisions of types that are not embedded, and superseded ones,
 * are never visited. Revisions whose `seq` is in `rejected` are left out.
 */
async function embedBacklog(sql: SQL, rejected: Set<string>): Promise<number> {
	const rows: PendingRow[] = await sql`
		select seq, entry_id as id, revision, title, summary, topic, tags, data from entry_revisions
		where embedding is null and embed and current
			and seq <> all(${sql.array([...rejected], "TEXT")}::bigint[])
		order by seq desc
		limit ${BATCH}`;
	if (rows.length === 0) return 0;
	const embedRows = async (batch: PendingRow[]): Promise<void> => {
		const vectors = await embed(batch.map(entryText), BATCH_TIMEOUT_MS);
		const embedded = batch.map((row, i) => ({ seq: row.seq, embedding: vectors[i] }));
		// A revision superseded while it was being embedded no longer needs one.
		await sql`
			update entry_revisions e set embedding = v.embedding::vector
			from jsonb_to_recordset(${JSON.stringify(embedded)}::text::jsonb) as v (seq bigint, embedding text)
			where e.seq = v.seq and e.current`;
	};
	try {
		await embedRows(rows);
		return rows.length;
	} catch (err) {
		// 404: the model is gone; the worker downloads it again.
		if (!(err instanceof ServiceError) || err.status === 404) throw err;
	}
	// The service refused the batch. One at a time tells an input it cannot embed, which would
	// otherwise block everything behind it, from a service that embeds nothing right now.
	const refused: { row: PendingRow; err: ServiceError }[] = [];
	for (const row of rows) {
		try {
			await embedRows([row]);
		} catch (err) {
			if (!(err instanceof ServiceError)) throw err;
			refused.push({ row, err });
		}
	}
	const [first] = refused;
	if (first !== undefined && refused.length === rows.length && first.err.status !== 400) throw first.err;
	for (const { row, err } of refused) {
		rejected.add(row.seq);
		console.error(
			`embedding: revision ${row.revision} of entry ${row.id} cannot be embedded and stays out of semantic search until knowd restarts:`,
			err,
		);
	}
	return rows.length;
}

async function work(sql: SQL): Promise<never> {
	// Log positions of revisions the service refuses on their own. Kept in memory only: a restart tries them again.
	const rejected = new Set<string>();
	let retryMs = RETRY_MIN_MS;
	let failing = false;
	for (;;) {
		try {
			await ensureModel();
			for (;;) {
				// Renewed before the scan: a nudge that arrives during it must cause another one.
				wake = Promise.withResolvers<void>();
				while (queries > 0) await quiet.promise;
				const found = await embedBacklog(sql, rejected);
				if (failing) console.log("embedding: working again");
				failing = false;
				retryMs = RETRY_MIN_MS;
				if (found < BATCH) await wake.promise;
			}
		} catch (err) {
			// Once per outage; the retries that follow are silent.
			if (!failing) console.error("embedding: paused, retrying in the background:", err);
			failing = true;
			await Bun.sleep(retryMs);
			retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
		}
	}
}

/**
 * Starts the worker that gives every current revision of an embedded type its embedding: those
 * recorded from now on (see {@link nudgeEmbedding}) and those left without one by earlier runs or
 * failures. It never stops, and retries with backoff for as long as the embedding service or the
 * database is unavailable.
 */
export function startEmbedding(sql: SQL): void {
	void work(sql);
}
