/**
 * Discovery and pairing as the page sends them, while knowd is building them: the requests of the
 * protocol's planned union and the fields pairing adds to existing requests. The shapes are the
 * protocol's; the requests are restated here rather than imported because the protocol is still
 * moving them between its planned union and `Request`, and the page sends the same thing either way.
 */
import type { DiscoveryMethod, DiscoverySettings, Found, Granted, HubInfo, InviteInfo, PairingSettings, PeerInfo, Principal } from "@know/protocol";

/** Which agents a method shows. */
type Agents = "none" | "listed" | "all";

export type PlannedInput =
	| { op: "discovery.settings" }
	| {
			op: "discovery.configure";
			method?: DiscoveryMethod;
			on?: boolean;
			instance?: boolean;
			people?: boolean;
			agents?: Agents;
			browse_mdns?: boolean;
			serves_hub?: boolean;
	  }
	| { op: "discovery.found"; via?: DiscoveryMethod; text?: string }
	| { op: "discovery.look"; instance: string; hints?: string[] }
	| { op: "hub.set"; peer: string; publish: boolean; query: boolean }
	| { op: "hub.introduce"; hub: string; instance: string; note?: string }
	| { op: "pairing.settings" }
	| { op: "pairing.configure"; requests?: PairingSettings["requests"]; confirm?: boolean; auto_grant?: Record<string, unknown> | null }
	/** An invite that also returns a pairing code. */
	| { op: "invite.create"; short: true; tier: "peer"; uses: number; valid_for: number }
	/** A pairing code redeemed at one instance. */
	| { op: "peer.connect"; code: string; instance: string }
	/** Accepting a request with the confirmation code the other side read out. */
	| { op: "contact.resolve"; id: string; accept: boolean; expires_in?: number; confirmation: string }
	| { op: "peer.accept"; peer: string; confirmation: string };

/** A pairing code is on the invite only where the daemon makes them. */
export type CodedInvite = InviteInfo & { code?: string | null };
/** The digits both people compare are on the request only where the daemon derives them. */
export type Confirmable<T> = T & { confirmation?: string | null };

export interface PlannedOutput {
	"discovery.settings": DiscoverySettings;
	"discovery.configure": DiscoverySettings;
	"discovery.found": Found[];
	"discovery.look": Found;
	"hub.set": HubInfo[];
	"hub.introduce": { asked: boolean };
	"pairing.settings": PairingSettings;
	"pairing.configure": PairingSettings;
	"invite.create": { invite: CodedInvite; url: string };
	"peer.connect": Confirmable<{ peer: PeerInfo; principal: Principal | null; accepted: boolean; granted: Granted | null }>;
	"contact.resolve": unknown;
	"peer.accept": unknown;
}
