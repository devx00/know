/**
 * What happened lately across the three logs, merged by time: entry revisions, channel messages
 * and tasks by their latest change. The same things `watch` pushes as they happen, each as far as
 * the caller may read it.
 */
import type { Activity, Request } from "@know/protocol";
import type { SQL } from "bun";
import type { Caller } from "./caller.ts";
import { recentMessages } from "./channels.ts";
import { principalsMatching } from "./scopes.ts";
import { alternatives, selectEntries, type When } from "./store.ts";
import { recentTasks } from "./tasks.ts";

type Req<O extends Request["op"]> = Extract<Request, { op: O }>;
type Kind = Activity["kind"];

const KINDS: readonly Kind[] = ["entry", "message", "task"];

/** For reading one millisecond whole, however much a batch committed in it. */
const EVERYTHING = 2_147_483_647;

/**
 * The newest `limit` things before `before`, newest first. `at` has millisecond precision and is
 * what a caller pages with, so a page never ends inside a millisecond: it takes in everything
 * that happened in the one its last item is from, and may be longer than `limit` for it (a batch
 * of entries is recorded in a single instant). Passing the last `at` back as `before` therefore
 * neither repeats nor skips anything.
 */
export async function listActivity(sql: SQL, caller: Caller, req: Req<"activity.list">): Promise<Activity[]> {
	const reader = caller.principal;
	const { text, limit } = req;
	const scopes = alternatives(req.scope);
	const by = await principalsMatching(sql, req);
	const kinds = [...new Set(req.kinds ?? KINDS)];
	/** One kind's share of a stretch of the past, newest first. */
	const read = async (kind: Kind, when: When, most: number): Promise<Activity[]> => {
		switch (kind) {
			case "entry": {
				// Every revision of a type that notifies, like the log `watch` follows.
				const entries = await selectEntries(sql, {
					revisers: by,
					inScopes: scopes,
					text,
					revised: when,
					reader,
					readableOnly: true,
					order: "recent",
					limit: most,
				});
				return entries.flatMap(entry => (entry.restricted ? [] : [{ kind, at: entry.revised_at, entry }]));
			}
			case "message": {
				const messages = await recentMessages(sql, reader, { by, scopes, text, when, limit: most });
				return messages.map(message => ({ kind, at: message.created_at, message }));
			}
			case "task": {
				const tasks = await recentTasks(sql, reader, { by, scopes, text, when, limit: most });
				return tasks.map(task => ({ kind, at: task.updated_at, task }));
			}
		}
	};
	const all = async (when: When, most: number): Promise<Activity[]> => {
		const shares = await Promise.all(kinds.map(kind => read(kind, when, most)));
		return shares.flat().sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
	};

	// One more of each kind than asked for, to tell whether the page is all there is.
	const found = await all({ before: req.before }, limit + 1);
	const last = found[limit - 1];
	if (found.length <= limit || last === undefined) return found;
	// Each share supplied one extra item. If none of those can be in the boundary
	// millisecond, this page is already complete, including ties between kinds.
	if (found[limit]?.at !== last.at) return found.slice(0, limit);
	// More was found than fits. Of each kind, whatever is newer than the last item's millisecond is
	// among the found; that millisecond itself may have been cut by the limit, so it is read again.
	const newer = found.filter(item => item.at > last.at);
	return [...newer, ...(await all({ instant: last.at }, EVERYTHING))];
}
