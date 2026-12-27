/**
 * An entry's data laid out by its type's schema: fields in the schema's order under the schema's
 * titles, long text as prose, lists as lists, nested objects as nested fields and references as
 * links to the entries they name. Without the schema (not loaded, or a field it does not declare)
 * the values alone decide.
 */
import type { EntryDetail, EntryResult } from "@know/protocol";
import { Anchor, Badge, Box, Group, Spoiler, Stack, Text, Title } from "@mantine/core";
import { type ReactNode, useMemo, useState } from "react";
import { Prose } from "../../boundary.tsx";
import { useType } from "../../data.ts";
import { fullTime } from "../../format.ts";
import { MarkdownSource } from "../../markdown.tsx";
import { Fault } from "../tasks/parts.tsx";
import { entryTextKey, hasEntryProse, isBlock, URL_ONLY } from "./fields.ts";
import { useNav } from "./place.ts";
import { entryLabel, useOutLinks } from "./queries.ts";

type Schema = Record<string, unknown>;

/** How much of the stored data is shown before it has to be unfolded. */
const RAW_SHOWN = 140;

interface Field {
	key: string;
	/** Dot-separated from the root of the data, arrays being transparent: how reference fields are named. */
	path: string;
	label: string;
	/** The schema's description of the field. */
	hint: string | null;
	value: unknown;
	schema: Schema | null;
}

/** What the references in the data lead to. */
interface Refs {
	/** The type each reference of the shown revision must have, by `<field path>\n<entry id>`. */
	types: ReadonlyMap<string, string>;
	/** The referenced entries, as far as they are known. */
	entries: ReadonlyMap<string, EntryResult>;
	href(id: string): string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function labelOf(key: string, schema: Schema | null): string {
	const title = schema?.title;
	if (typeof title === "string" && title.trim() !== "") return title;
	const words = key
		.replace(/[_-]+/g, " ")
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.trim();
	return words === "" ? key : words.charAt(0).toUpperCase() + words.slice(1);
}

function fieldsOf(data: Record<string, unknown>, schema: Schema | null, path: string): Field[] {
	const declared = schema?.properties;
	const properties: Schema = isRecord(declared) ? declared : {};
	// The schema's order first: it is the order the type's author gave the fields.
	const keys = new Set([...Object.keys(properties).filter(key => Object.hasOwn(data, key)), ...Object.keys(data)]);
	return [...keys].map(key => {
		const node = properties[key];
		const child = isRecord(node) ? node : null;
		const description = child?.description;
		return {
			key,
			path: path === "" ? key : `${path}.${key}`,
			label: labelOf(key, child),
			hint: typeof description === "string" && description.trim() !== "" ? description : null,
			value: data[key],
			schema: child,
		};
	});
}

/** A value the entry does not carry, or carries empty. */
function None({ what }: { what: string }) {
	return (
		<Text span size="sm" c="dimmed" fs="italic">
			{what}
		</Text>
	);
}

function Value({ value, schema, path, refs }: { value: unknown; schema: Schema | null; path: string; refs: Refs }): ReactNode {
	if (value === null || value === undefined) return <None what="none" />;
	if (typeof value === "string") {
		const id = value.toLowerCase();
		const type = refs.types.get(`${path}\n${id}`);
		if (type !== undefined) {
			const target = refs.entries.get(id);
			return (
				<Group gap={6} align="baseline" wrap="wrap" display="inline-flex">
					<Anchor size="sm" href={refs.href(id)}>
						{target ? entryLabel(target) : `${type} ${id.slice(0, 8)}`}
					</Anchor>
					{target && (
						<Text size="xs" c="dimmed">
							{type}
						</Text>
					)}
					{target?.retired && (
						<Badge size="xs" variant="light" color="orange">
							retired
						</Badge>
					)}
				</Group>
			);
		}
		if (URL_ONLY.test(value)) {
			return (
				<Anchor size="sm" href={value} target="_blank" rel="noreferrer">
					{value}
				</Anchor>
			);
		}
		if (schema?.format === "date-time" && !Number.isNaN(Date.parse(value))) {
			return (
				<Text size="sm" component="time" dateTime={value}>
					{fullTime(value)}
				</Text>
			);
		}
		// A short field is a value, not prose: an underscore or a star in it is part of the value, so it is shown as written.
		if (!isBlock(value)) return value === "" ? <None what="empty" /> : <Text size="sm">{value}</Text>;
		return <Prose text={value} />;
	}
	if (typeof value === "boolean") return <Text size="sm">{value ? "yes" : "no"}</Text>;
	if (Array.isArray(value)) {
		if (value.length === 0) return <None what="none" />;
		const declared = schema?.items;
		const items = isRecord(declared) ? declared : null;
		return (
			<Stack gap={4} component="ul" style={{ listStyle: "disc", paddingLeft: "1.2em", margin: 0 }}>
				{value.map((item: unknown, index) => (
					// eslint-disable-next-line react/no-array-index-key -- a list's items have nothing else to be keyed by.
					<Box component="li" key={index}>
						<Value value={item} schema={items} path={path} refs={refs} />
					</Box>
				))}
			</Stack>
		);
	}
	if (isRecord(value)) {
		const fields = fieldsOf(value, schema, path);
		return fields.length === 0 ? <None what="none" /> : <Fields fields={fields} refs={refs} />;
	}
	return <Text size="sm">{String(value)}</Text>;
}

function Fields({ fields, refs }: { fields: readonly Field[]; refs: Refs }): ReactNode {
	return (
		<Stack gap="sm">
			{fields.map(field =>
				isBlock(field.value) ? (
					<Stack key={field.key} gap={6} mt="xs">
						<Title order={4} size="md" c="var(--mantine-color-anchor)" title={field.hint ?? undefined}>
							{field.label}
						</Title>
						<Value value={field.value} schema={field.schema} path={field.path} refs={refs} />
					</Stack>
				) : (
					<Group key={field.key} gap="sm" align="baseline" wrap="nowrap">
						<Text size="xs" c="dimmed" w={160} style={{ flexShrink: 0 }} title={field.hint ?? undefined}>
							{field.label}
						</Text>
						<Box miw={0}>
							<Value value={field.value} schema={field.schema} path={field.path} refs={refs} />
						</Box>
					</Group>
				),
			)}
		</Stack>
	);
}

/** The summary and fields share one switch without changing notes, history or other authors' assessments. */
export function useEntryText(entry: EntryDetail, layout: "facts" | "document") {
	const key = entryTextKey(entry);
	const [shown, setShown] = useState<string | null>(null);
	const source = shown === key;
	const hasText = useMemo(() => hasEntryProse(entry), [entry]);
	return {
		toggle: hasText && (
			<Anchor component="button" type="button" size="xs" onClick={() => setShown(source ? null : key)}>
				{source ? "Rendered" : "View source"}
			</Anchor>
		),
		summary: entry.summary !== null && (
			<MarkdownSource key={`summary:${key}`} value={source}>
				<Prose text={entry.summary} />
			</MarkdownSource>
		),
		fields: (
			<MarkdownSource key={`fields:${key}`} value={source}>
				<EntryData entry={entry} layout={layout} />
			</MarkdownSource>
		),
	};
}

/**
 * `facts`: every field in one list, for a pane. `document`: the short fields first as a table of
 * facts, then each long text, list or nested object as a section of its own, for a page.
 */
function EntryData({ entry, layout }: { entry: EntryDetail; layout: "facts" | "document" }) {
	const nav = useNav();
	const type = useType(entry.type, entry.version, entry.home);
	const linked = useOutLinks(entry.id, entry.home);
	const refs = useMemo<Refs>(
		() => ({
			types: new Map<string, string>(entry.links.map(link => [`${link.via}\n${link.id.toLowerCase()}`, link.type])),
			entries: new Map<string, EntryResult>(linked.data?.map(({ entry: target }) => [target.id.toLowerCase(), target])),
			href: nav.entry,
		}),
		[entry.links, linked.data, nav],
	);
	const fields = fieldsOf(entry.data, type.data?.schema ?? null, "");
	if (fields.length === 0) {
		return (
			<Text size="sm" c="dimmed">
				This entry holds no data besides its title.
			</Text>
		);
	}
	const sections = layout === "document" ? fields.filter(field => isBlock(field.value)) : [];
	const facts = layout === "document" ? fields.filter(field => !isBlock(field.value)) : fields;
	return (
		<Stack gap="md">
			{facts.length > 0 && <Fields fields={facts} refs={refs} />}
			{sections.map(field => (
				<Stack key={field.key} gap="xs" mt="xs">
					<Title order={3} size="lg" c="var(--mantine-color-anchor)">{field.label}</Title>
					{field.hint !== null && (
						<Text size="xs" c="dimmed">
							{field.hint}
						</Text>
					)}
					<Value value={field.value} schema={field.schema} path={field.path} refs={refs} />
				</Stack>
			))}
			{/* Values still render if the source schema is unavailable; never borrow a local schema. */}
			<Fault error={type.error} />
		</Stack>
	);
}

/** The data exactly as it is stored. */
export function RawData({ entry }: { entry: EntryDetail }) {
	return (
		<Spoiler maxHeight={RAW_SHOWN} showLabel="Raw data" hideLabel="Hide the raw data">
			<Text
				component="pre"
				size="xs"
				ff="monospace"
				p="xs"
				bg="var(--mantine-color-default-hover)"
				style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", borderRadius: "var(--mantine-radius-sm)" }}
			>
				{JSON.stringify(entry.data, null, 2)}
			</Text>
		</Spoiler>
	);
}
