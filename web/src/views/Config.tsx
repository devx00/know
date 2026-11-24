import { useAccessRequests } from "../data.ts";
import { placeHref, usePlace } from "../route.ts";
import { Access } from "./Access.tsx";
import { Branches } from "./Branches.tsx";
import { Groups } from "./Groups.tsx";
import { Scopes } from "./Scopes.tsx";
import { Types } from "./Types.tsx";

/** `title`: what the section is for, where its name does not say. */
const SECTIONS = [
	{ id: "access", label: "Access requests", title: "Requests to read an entry or a scope, to grant or deny" },
	{ id: "groups", label: "Groups", title: "Named sets of readers that scopes refer to" },
	{ id: "scopes", label: "Scopes", title: "Which scopes are open, and who was granted access to one" },
	{ id: "branches", label: "Branches", title: "Unmerged branches with knowledge written on them" },
	{ id: "types", label: "Types", title: "The entry types and their schemas" },
] as const;
type Section = (typeof SECTIONS)[number]["id"];

/** Everything that sets up how knowledge is shared rather than being knowledge: `#/config/<section>[/<item>]`. */
export function Config() {
	const { path } = usePlace();
	const pending = useAccessRequests("pending").data?.length ?? 0;
	// Without a section, or with one that does not exist: the one where something may be waiting for an answer.
	const section: Section = SECTIONS.find(known => known.id === path[0])?.id ?? "access";
	return (
		<div className="config">
			<nav className="subnav" aria-label="Configuration">
				{SECTIONS.map(({ id, label, title }) => (
					<a key={id} href={placeHref("config", [id])} title={title} aria-current={id === section ? "page" : undefined}>
						{label}
						{id === "access" && pending > 0 && (
							<span className="badge" title={`${pending} waiting for an answer`}>
								{pending}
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
		case "groups":
			return <Groups />;
		case "scopes":
			return <Scopes />;
		case "branches":
			return <Branches />;
		case "types":
			return <Types />;
	}
}
