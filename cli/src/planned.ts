/**
 * Requests of discovery and pairing whose shapes are agreed (`PlannedRequest` and the notes beside
 * it in @know/protocol) but are not part of `Request` yet, and the fields the same notes add to
 * requests that do exist. They are sent as written there; a knowd that does not answer one refuses
 * it, and that is said plainly, since nothing but a newer daemon helps.
 */
import type { ContactRequest, InviteInfo, PeerInfo, PlannedRequest, PlannedResults, Results } from "@know/protocol";
import type { Client } from "./client.ts";
import type { RequestOf } from "./commands/shared.ts";

const DISCOVERY = "discovery and pairing beyond what `know discovery` and `know contacts` do";
const CODES = "pairing codes and confirmation codes";

/**
 * A knowd that does not know the op answers with the discriminator of its request union listing
 * every op it has; one that knows the op but not the field this request rests on refuses the
 * request's shape. `fields`: this request is refused for its shape alone when the field is missing.
 */
async function send(knowd: Client, req: { op: string }, what: string, fields = false): Promise<unknown> {
	try {
		return await knowd.send(req);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		if (!/Invalid discriminator value|unknown op/i.test(message) && !(fields && /Invalid input/i.test(message))) throw err;
		throw new Error(`knowd at ${knowd.url} does not answer \`${req.op}\` as this command needs yet: ${what} is not built there. Nothing was changed.`);
	}
}

export function planned<R extends PlannedRequest>(knowd: Client, req: R): Promise<PlannedResults[R["op"]]> {
	return send(knowd, req, DISCOVERY) as Promise<PlannedResults[R["op"]]>;
}

/** `code`: the pairing code of an invite made with `short`, as `ABCD-EFGH`. */
export type IssuedInvite = Omit<Results["invite.create"], "invite"> & { invite: InviteInfo & { code?: string | null } };

/** `confirmation`: the six digits both sides compare, when the instances are not linked by an invite. */
export type Connected = Results["peer.connect"] & { confirmation?: string | null };
export type ConfirmedRequest = ContactRequest & { confirmation?: string | null };

export function createInvite(knowd: Client, req: RequestOf<"invite.create"> & { short?: true }): Promise<IssuedInvite> {
	// A knowd without pairing codes ignores `short` rather than refusing, and returns no code.
	return knowd.send(req) as Promise<IssuedInvite>;
}

/** Opens a URL, or redeems a pairing code with the instance it was made on. */
export function connectPeer(
	knowd: Client,
	req: RequestOf<"peer.connect"> | (Omit<RequestOf<"peer.connect">, "url"> & { code: string; instance: string }),
): Promise<Connected> {
	return "code" in req ? (send(knowd, req, CODES, true) as Promise<Connected>) : (knowd.send(req) as Promise<Connected>);
}

export function listContacts(knowd: Client, req: RequestOf<"contact.list">): Promise<ConfirmedRequest[]> {
	return knowd.send(req) as Promise<ConfirmedRequest[]>;
}

export function resolveContact(knowd: Client, req: RequestOf<"contact.resolve"> & { confirmation?: string }): Promise<ConfirmedRequest> {
	return knowd.send(req) as Promise<ConfirmedRequest>;
}

export function acceptPeer(knowd: Client, req: RequestOf<"peer.accept"> & { confirmation?: string }): Promise<PeerInfo> {
	return knowd.send(req) as Promise<PeerInfo>;
}

/**
 * Whether requests to contact one agent are accepted without a person. `listed` is said in full by
 * this op, so the caller passes what the principal is listed as now, to leave that as it is.
 */
export function setAutoAccept(knowd: Client, principal: string, listed: boolean | null, auto_accept: boolean): Promise<Results["discovery.set"]> {
	const req = { op: "discovery.set", principal, listed, auto_accept };
	return send(knowd, req, "accepting contact without a person", true) as Promise<Results["discovery.set"]>;
}
