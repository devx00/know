/** The entry types and their schemas: `#/config/types[/<name>][?v=<version>]`. */
import { Anchor, Card, Code, Group, NavLink, SimpleGrid, Stack, Text, Title } from "@mantine/core";
import { Fragment } from "react";
import { useType, useTypes } from "../data.ts";
import { fullTime } from "../format.ts";
import { placeHref, typeHref, usePlace } from "../route.ts";
import { Part } from "./config/parts.tsx";
import { Fact } from "./people/parts.tsx";
import { QueryState } from "./tasks/parts.tsx";

export function Types() {
	const { path, params } = usePlace();
	const type = path[1] ?? null;
	const asked = Number(params.get("v"));
	/** Null for the latest. */
	const version = type !== null && Number.isInteger(asked) && asked > 0 ? asked : null;
	const types = useTypes();
	const list = types.data ?? [];
	return (
		<Part title="Types" intro="What an entry of each type records, and the JSON Schema it is checked against.">
			<SimpleGrid cols={{ base: 1, sm: 2 }} spacing="md">
				<Stack gap={2}>
					<Stack gap={2}>
						<QueryState query={types} empty={list.length === 0 && "No entry types are defined yet."} />
						{list.map(summary => (
							<NavLink
								key={summary.name}
								component="a"
								href={typeHref(summary.name)}
								active={summary.name === type}
								aria-current={summary.name === type || undefined}
								label={
									<Group gap="xs" justify="space-between" wrap="nowrap">
										<Text size="sm" fw={600} ff="monospace">
											{summary.name}
										</Text>
										<Text size="xs" c="dimmed">
											v{summary.version}
										</Text>
									</Group>
								}
								description={summary.description}
							/>
						))}
					</Stack>
				</Stack>
				<Stack gap="sm">
					{type === null ? (
						<Text size="sm" c="dimmed">
							Select a type to see its JSON Schema.
						</Text>
					) : (
						<TypePane name={type} version={version} latest={list.find(summary => summary.name === type)?.version ?? 0} />
					)}
				</Stack>
			</SimpleGrid>
		</Part>
	);
}

/** `latest`: the type's newest version as far as the list knows, 0 while it does not. */
function TypePane({ name, version, latest }: { name: string; version: number | null; latest: number }) {
	const definition = useType(name, version);
	const type = definition.data;
	return (
		<Card withBorder padding="md">
			<Stack gap="sm">
				<Anchor href={placeHref("config", ["types"])} size="sm">
					All types
				</Anchor>
				<QueryState query={definition} />
				{type && (
					<>
						<Title order={3} size="h4" ff="monospace">
							{type.name}
						</Title>
						<Text size="sm">{type.description}</Text>
						<Fact label="Version">
							<Group gap="xs">
								{Array.from({ length: Math.max(latest, type.version) }, (_, index) => index + 1).map(v =>
									v === type.version ? (
										<Text key={v} size="sm" fw={700} component="span">
											v{v}
										</Text>
									) : (
										<Anchor key={v} href={typeHref(name, v)} size="sm">
											v{v}
										</Anchor>
									),
								)}
							</Group>
						</Fact>
						<Fact label="Defined">{fullTime(type.created_at)}</Fact>
						<Fact label="Key">
							{type.key === null ? (
								"none: every recording is a separate entry"
							) : (
								<>
									<Text component="span" ff="monospace" inherit>
										{type.key.join(", ")}
									</Text>{" "}
									(at most one live entry per value)
								</>
							)}
						</Fact>
						<Fact label="Semantic search">{type.embed ? "entries are embedded" : "off: entries are not embedded"}</Fact>
						<Fact label="Notifications">
							{type.notify ? "new entries and revisions are pushed to subscribers" : "off: new entries and revisions are not pushed"}
						</Fact>
						<Fact label="Entries">
							<Anchor href={placeHref("knowledge", [], { type: name })} size="sm">
								Entries of this type
							</Anchor>
						</Fact>
						<Title order={4} size="h6">
							Reference fields
						</Title>
						{type.refs.length === 0 ? (
							<Text size="sm" c="dimmed">
								No field of this type refers to another entry.
							</Text>
						) : (
							<Stack gap="xs">
								{type.refs.map(ref => (
									<Fragment key={ref.field}>
										<Fact label={ref.field}>
											{ref.type === "*" ? (
												ref.many ? (
													"entries of any type"
												) : (
													"any entry"
												)
											) : (
												<>
													{ref.many ? "entries of " : "an entry of "}
													<Anchor href={typeHref(ref.type)} size="sm" ff="monospace">
														{ref.type}
													</Anchor>
												</>
											)}
										</Fact>
									</Fragment>
								))}
							</Stack>
						)}
						<Title order={4} size="h6">
							JSON Schema
						</Title>
						<Code block>{JSON.stringify(type.schema, null, 2)}</Code>
					</>
				)}
			</Stack>
		</Card>
	);
}
