/**
 * Everything that sets up how knowledge is shared rather than being knowledge:
 * `#/config/<section>[/<item>]`. Mantine throughout, so it wears no `.legacy` wrapper and needs
 * no stylesheet of its own.
 */
import { Badge, ScrollArea, Stack, Tabs } from "@mantine/core";
import { useAccessRequests } from "../data.ts";
import { placeHref, usePlace } from "../route.ts";
import { Access } from "./Access.tsx";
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
	{ id: "branches", label: "Branches", title: "Unmerged branches with knowledge written on them" },
	{ id: "types", label: "Types", title: "The entry types and their schemas" },
] as const;
type Section = (typeof SECTIONS)[number]["id"];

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
		<Tabs value={section} keepMounted={false} h="100%" styles={{ root: { display: "flex", flexDirection: "column", minHeight: 0 } }}>
			{/* The tabs are links, so a section can be opened in another tab and a deep link still works. */}
			<Tabs.List aria-label="Configuration" style={{ flexWrap: "nowrap", overflowX: "auto" }}>
				{SECTIONS.map(({ id, label, title }) => (
					<Tabs.Tab
						key={id}
						value={id}
						renderRoot={props => <a href={placeHref("config", [id])} {...props} />}
						title={title}
						style={{ whiteSpace: "nowrap" }}
						rightSection={
							(waiting[id] ?? 0) > 0 ? (
								<Badge size="xs" circle title={`${waiting[id]} waiting for an answer`}>
									{waiting[id]}
								</Badge>
							) : undefined
						}
					>
						{label}
					</Tabs.Tab>
				))}
			</Tabs.List>
			<Tabs.Panel value={section} style={{ flex: 1, minHeight: 0 }}>
				<ScrollArea h="100%" type="auto" offsetScrollbars="y">
					<Stack gap="md" pt="md" pb="xl" maw={1100} miw={0}>
						<CurrentSection section={section} />
					</Stack>
				</ScrollArea>
			</Tabs.Panel>
		</Tabs>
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
		case "branches":
			return <Branches />;
		case "types":
			return <Types />;
	}
}
