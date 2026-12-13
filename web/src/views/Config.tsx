import { useAccessRequests } from "../data.ts";
import { placeHref, usePlace } from "../route.ts";
import { Access } from "./Access.tsx";
import { Blocks } from "./Blocks.tsx";
import { Branches } from "./Branches.tsx";
import { Discovery } from "./Discovery.tsx";
import { Groups } from "./Groups.tsx";
import { Identity } from "./Identity.tsx";
import { Instances } from "./Instances.tsx";
import { usePersonStatus } from "./instances/queries.ts";
import { Pairing } from "./Pairing.tsx";
import { Proposals } from "./Proposals.tsx";
import { usePendingProposals } from "./proposals/queries.ts";
import { Scopes } from "./Scopes.tsx";
import { Types } from "./Types.tsx";

/** `title`: what the section is for, where its name does not say. */
const SECTIONS = [
	{ id: "access", label: "Access requests", title: "Requests to read an entry or a scope, to grant or deny" },
	{ id: "proposals", label: "Proposals", title: "Changes to entries that principals of linked instances proposed, to accept or reject" },
	{ id: "groups", label: "Groups", title: "Named sets of readers that scopes refer to" },
	{ id: "scopes", label: "Scopes", title: "Which scopes are open, and who was granted access to one" },
	{ id: "identity", label: "Identity", title: "Your person key: what makes you one person on all your instances" },
	{ id: "instances", label: "Instances", title: "This instance's id and address, its invites, and what linked instances have asked of it" },
	{ id: "discovery", label: "Discovery", title: "How this instance can be found and what it shows. Being found grants nothing" },
	{ id: "pairing", label: "Pairing", title: "How this instance takes requests to be linked, and linking by a short code" },
	{ id: "blocks", label: "Blocks", title: "The senders this instance refuses, which are listed on People" },
	{ id: "branches", label: "Branches", title: "Unmerged branches with knowledge written on them" },
	{ id: "types", label: "Types", title: "The entry types and their schemas" },
] as const;
type Section = (typeof SECTIONS)[number]["id"];

/** Everything that sets up how knowledge is shared rather than being knowledge: `#/config/<section>[/<item>]`. */
export function Config() {
	const { path } = usePlace();
	const offers = usePersonStatus();
	// Requests from other instances are answered on the People page, so no section here waits on them.
	const waiting: Partial<Record<Section, number>> = {
		access: useAccessRequests("pending").data?.length ?? 0,
		proposals: usePendingProposals(),
		identity: offers.error ? 0 : (offers.data?.offers.length ?? 0),
	};
	// The agents that linked instances may see were a part of Instances before Discovery held them.
	const named = path[0] === "instances" && path[1] === "discovery" ? "discovery" : path[0];
	// Without a section, or with one that does not exist: the one where something may be waiting for an answer.
	const section: Section = SECTIONS.find(known => known.id === named)?.id ?? "access";
	return (
		<div className="config">
			<nav className="subnav" aria-label="Configuration">
				{SECTIONS.map(({ id, label, title }) => (
					<a key={id} href={placeHref("config", [id])} title={title} aria-current={id === section ? "page" : undefined}>
						{label}
						{(waiting[id] ?? 0) > 0 && (
							<span className="badge" title={`${waiting[id]} waiting for an answer`}>
								{waiting[id]}
							</span>
						)}
					</a>
				))}
			</nav>
			<div className="config-body">
				<CurrentSection section={section} />
			</div>
		</div>
	);
}

function CurrentSection({ section }: { section: Section }) {
	switch (section) {
		case "access":
			return <Access />;
		case "proposals":
			return <Proposals />;
		case "groups":
			return <Groups />;
		case "scopes":
			return <Scopes />;
		case "identity":
			return <Identity />;
		case "instances":
			return <Instances />;
		case "discovery":
			return <Discovery />;
		case "pairing":
			return <Pairing />;
		case "blocks":
			return <Blocks />;
		case "branches":
			return <Branches />;
		case "types":
			return <Types />;
	}
}
