/**
 * Knowledge across linked instances. A search asks the person's other instances too, so that an
 * agent finds what they know without thinking about where it is; what it finds elsewhere stays
 * there, and is read, rated and revised there.
 *
 * Two things keep that from confusing an agent. Every entry held elsewhere is marked with its
 * instance wherever it is shown, so that it is never taken for one of this instance. And the
 * session remembers where each entry it was shown is held ({@link Homes}), so that the tools that
 * take an entry's id reach it there without the agent passing instance ids around.
 */
import type { EntryHead, EntryResult, InstanceAnswer, Message, Principal, Proposal, RequestInput } from "@know/protocol";
import type { Client } from "./client.ts";

/** What a federated search sends, without its op. */
export type SearchInput = Omit<Extract<RequestInput, { op: "entry.search" }>, "op">;

/** `limit` of `entry.search` when none is given. */
const DEFAULT_LIMIT = 20;
/** How an agent names this instance where it could name a linked one. */
export const HERE = "here";
/**
 * How far apart a proposal's making or answering and knowd's message about it are written at most:
 * knowd writes the message in the same request. Other messages of the same author in that moment
 * are told apart by what they carry.
 */
const NOTICE_WINDOW_MS = 10_000;

/** Where the entries a session was shown are held, and what the instances are called here. */
export class Homes {
	/** Entry id to the instance that holds it; null for this instance. */
	readonly #homes = new Map<string, string | null>();
	/** Instance id to the name this instance has for it. */
	readonly #names = new Map<string, string>();

	/**
	 * Remembers where `entries` are held. An entry seen here stays this instance's, whatever else
	 * shows the same id: a copy imported from elsewhere is what its id means here from then on.
	 */
	see(entries: Iterable<EntryHead>): void {
		for (const entry of entries) {
			if (entry.home === null) this.#homes.set(entry.id, null);
			else if (this.#homes.get(entry.id) !== null) this.#homes.set(entry.id, entry.home);
		}
	}

	/** Remembers that the entry `id` is held here, as after importing it. */
	local(id: string): void {
		this.#homes.set(id, null);
	}

	/** Remembers that the entry `id` is held by `instance`, named as a request names one, as after recording it there. */
	held(id: string, instance: string): void {
		if (this.#homes.get(id) !== null) this.#homes.set(id, instance);
	}

	named(instances: Iterable<{ id: string; name: string }>): void {
		for (const { id, name } of instances) this.#names.set(id, name);
	}

	/**
	 * What an instance is called here, given its id or what a request named it by: the name knowd
	 * has for the id, the start of an id that has none yet, and a name as it is.
	 */
	nameOf(instance: string): string {
		return this.#names.get(instance) ?? (/^[0-9a-f]{64}$/.test(instance) ? `${instance.slice(0, 12)}…` : instance);
	}

	/**
	 * The instance a request about the entry `id` is sent to: the one the agent named, else the one
	 * the entry was shown from. Undefined for this instance, which {@link HERE} names.
	 */
	instanceFor(id: string, named: string | undefined): string | undefined {
		if (named !== undefined) return named === HERE ? undefined : named;
		return this.#homes.get(id) ?? undefined;
	}

	/** Learns the names of the instances that hold `entries`, asking knowd when one is not known yet. */
	async learn(client: Client, entries: Iterable<EntryHead>): Promise<void> {
		const all = [...entries];
		this.see(all);
		if (all.every(entry => entry.home === null || this.#names.has(entry.home))) return;
		try {
			this.named(await client.request({ op: "peer.list" }));
		} catch {
			// Shown by the start of its id then.
		}
	}

	clear(): void {
		this.#homes.clear();
		this.#names.clear();
	}
}

/** `(1 + ln(1 + upvotes)) * (0.5 + confidence)`, as knowd ranks by it. */
function weight(entry: EntryResult): number {
	return (1 + Math.log(1 + entry.upvotes)) * (0.5 + entry.confidence);
}

/**
 * What this instance found and what the others found as one list, by the rule `entry.search`
 * merges by: what can be compared across instances decides, and text ranks, which cannot, take turns.
 */
export function merged(search: SearchInput, here: EntryResult[], elsewhere: EntryResult[]): EntryResult[] {
	const limit = search.limit ?? DEFAULT_LIMIT;
	if (search.order === undefined && search.semantic === undefined && search.text !== undefined) {
		const entries: EntryResult[] = [];
		for (let i = 0; entries.length < limit && (i < here.length || i < elsewhere.length); i++) {
			for (const entry of [here[i], elsewhere[i]]) if (entry !== undefined) entries.push(entry);
		}
		return entries.slice(0, limit);
	}
	const by: (entry: EntryResult) => number =
		search.order === "top"
			? weight
			: search.order === undefined && search.semantic !== undefined
				? entry => entry.similarity ?? -1
				: entry => Date.parse(entry.revised_at);
	return [...here, ...elsewhere].sort((a, b) => by(b) - by(a)).slice(0, limit);
}

/**
 * What the linked instances did with a search, as the line that ends its answer; empty when none
 * was asked. An instance that did not answer is named with why: its entries are simply missing
 * from the result, which the reader has to know.
 */
export function formatAnswers(instances: readonly InstanceAnswer[]): string {
	if (instances.length === 0) return "";
	const parts = instances.map(answer => {
		if (answer.status === "answered") return `${answer.name} answered (${answer.entries} ${answer.entries === 1 ? "entry" : "entries"})`;
		const why = answer.error === null ? "" : `: ${answer.error.replace(/\s+/g, " ").trim()}`;
		if (answer.status === "refused") return `${answer.name} refused${why}`;
		if (answer.status === "skipped") return `${answer.name} was not asked${why}`;
		return `${answer.name} did not answer (${answer.status})${why}`;
	});
	const missing = instances.some(answer => answer.status !== "answered");
	return `\n\nSearched this instance and ${instances.length} linked ${instances.length === 1 ? "instance" : "instances"}: ${parts.join("; ")}.${missing ? " What an instance that did not answer knows is missing above." : ""}`;
}

/** A proposal as the tools that work with proposals show it; `decide` says who may answer it, when that is the reader's concern. */
export function formatProposal(proposal: Proposal, decide: string | null): string {
	const { put } = proposal;
	const what =
		proposal.base_revision === null
			? `would record a new entry (id ${proposal.entry})`
			: `would revise entry ${proposal.entry}, written against its revision ${proposal.base_revision}`;
	const where = proposal.direction === "received" ? `made here by ${proposal.proposer.handle}` : `made on ${proposal.peer.name} by ${proposal.proposer.handle}`;
	const lines = [
		`proposal=${proposal.id} [${proposal.status}] ${where} at ${proposal.created_at}: ${what}`,
		`  type=${put.type} topic=${put.topic}${put.tags.length > 0 ? ` tags=${put.tags.join(",")}` : ""}${put.scope === null ? "" : ` scope=${put.scope.join(",")}`}`,
		`  title: ${put.title}`,
	];
	if (put.change !== null) lines.push(`  change: ${put.change}`);
	lines.push(`  data: ${JSON.stringify(put.data)}`);
	if (proposal.status !== "pending") {
		const who = proposal.resolved_by === null ? "" : ` by ${proposal.resolved_by.handle}`;
		const became = proposal.revision === null ? "" : `; it is revision ${proposal.revision} of the entry`;
		lines.push(`  ${proposal.status}${who}${proposal.resolved_at === null ? "" : ` at ${proposal.resolved_at}`}${became}${proposal.reason === null ? "" : `: ${proposal.reason}`}`);
	}
	if (decide !== null) lines.push(`  ${decide}`);
	return lines.join("\n");
}

/**
 * What a direct message from a principal of another instance means when it is knowd's notice
 * about a proposal: that one was made here for the reader to answer, or that one the reader made
 * there was answered. The message says so in words; this says what to do, from the proposal as it
 * stands. Null for any other message, and when knowd cannot be asked. `explained` holds the
 * proposals this was said of: knowd's notice comes first, and what its author writes about the
 * same proposal a moment later is conversation.
 */
export async function describeProposalNotice(client: Client, me: Principal | null, message: Message, explained: Set<string>): Promise<string | null> {
	const author = message.created_by;
	// A notice about a proposal is a plain message: one about a task, an access request or a shared entry is something else.
	if (me === null || author.home === null || message.task !== null || message.request !== null || message.entry !== null) return null;
	let sent: Proposal[];
	let received: Proposal[];
	try {
		[sent, received] = await Promise.all([
			client.request({ op: "proposal.list", direction: "sent", status: "all" }),
			client.request({ op: "proposal.list", direction: "received" }),
		]);
	} catch {
		return null;
	}
	const written = Date.parse(message.created_at);
	const near = (at: string | null): boolean => at !== null && Math.abs(Date.parse(at) - written) <= NOTICE_WINDOW_MS;
	const answered = sent.find(
		proposal =>
			!explained.has(`answer:${proposal.id}`) &&
			proposal.proposer.id === me.id &&
			proposal.resolved_by?.id === author.id &&
			near(proposal.resolved_at) &&
			message.body.includes(proposal.entry),
	);
	if (answered !== undefined) {
		explained.add(`answer:${answered.id}`);
		const { name } = answered.peer;
		if (answered.status === "accepted") {
			return `This answers proposal ${answered.id}, the write you made on ${name} with know_put: it was accepted and is revision ${answered.revision ?? "?"} of entry ${answered.entry} there now (know_get with id "${answered.entry}" and instance "${name}" shows it). Nothing more to do.`;
		}
		return `This answers proposal ${answered.id}, the write you made on ${name} with know_put: it was rejected, and nothing was recorded there. If the reason can be met, read the entry as it is now (know_get with instance "${name}") and put a corrected version; otherwise leave it.`;
	}
	const made = received.find(
		proposal => !explained.has(`made:${proposal.id}`) && proposal.proposer.id === author.id && near(proposal.created_at) && message.body.includes(proposal.id),
	);
	if (made === undefined) return null;
	explained.add(`made:${made.id}`);
	// knowd announces a proposal to whoever decides it: an agent is told only of one for an entry it first recorded.
	return `This announces proposal ${made.id}: ${author.handle} may only propose changes on this instance, and its write to entry ${made.entry}, which you first recorded, is held until it is answered; the entry is unchanged. It is yours to answer. know_proposals with op "list" shows what it would record (call know first if that tool is not loaded); read the entry as it is (know_get), judge the change as you would your own revision, then know_proposals with op "accept", or "reject" and a reason, and id "${made.id}".`;
}
