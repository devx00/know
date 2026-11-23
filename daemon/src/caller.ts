import type { Principal } from "@know/protocol";

/** The identified client behind a request. */
export interface Caller {
	/** Owns subscriptions, channel memberships and their cursors; never pushed its own writes. */
	session: string;
	/** Authors entries, messages, upvotes and assessments; "one each" and "not your own" rules compare it. */
	principal: Principal;
}
