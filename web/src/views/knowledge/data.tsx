/**
 * An entry's data laid out by its type's schema: fields in the schema's order under the schema's
 * titles, long text as prose, lists as lists, nested objects as nested fields and references as
 * links to the entries they name. Without the schema (not loaded, or a field it does not declare)
 * the values alone decide.
 */
import type { EntryDetail, EntryResult } from "@know/protocol";
import { type ReactNode, useMemo } from "react";
import { useType } from "../../data.ts";
import { fullTime } from "../../format.ts";
import { Problem } from "../../ui.tsx";
import { useNav } from "./place.ts";
import { entryLabel, useOutLinks } from "./queries.ts";

type Schema = Record<string, unknown>;

/** Text longer than this gets lines of its own. */
const LONG_TEXT = 90;
const URL_ONLY = /^https?:\/\/\S+$/;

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

/** Whether a value needs lines of its own: long or multi-line text, a list, or a nested object. */
function isBlock(value: unknown): boolean {
	if (typeof value === "string") return value.length > LONG_TEXT || value.includes("\n");
	if (Array.isArray(value)) return value.length > 0;
	return isRecord(value) && Object.keys(value).length > 0;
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

function Value({ value, schema, path, refs }: { value: unknown; schema: Schema | null; path: string; refs: Refs }): ReactNode {
	if (value === null || value === undefined) return <span className="knowledge-none">none</span>;
	if (typeof value === "string") {
		const id = value.toLowerCase();
		const type = refs.types.get(`${path}\n${id}`);
		if (type !== undefined) {
			const target = refs.entries.get(id);
			return (
				<span className="knowledge-ref">
					<a href={refs.href(id)}>{target ? entryLabel(target) : `${type} ${id.slice(0, 8)}`}</a>
					{target && <span className="hint">{type}</span>}
					{target?.retired && <span className="knowledge-retired">retired</span>}
				</span>
			);
		}
		if (URL_ONLY.test(value)) {
			return (
				<a href={value} target="_blank" rel="noreferrer">
					{value}
				</a>
			);
		}
		if (schema?.format === "date-time" && !Number.isNaN(Date.parse(value))) return <time dateTime={value}>{fullTime(value)}</time>;
		if (!isBlock(value)) return <>{value === "" ? <span className="knowledge-none">empty</span> : value}</>;
		return (
			<div className="knowledge-prose">
				{value.split(/\n{2,}/).map((paragraph, index) => (
					// Paragraphs have no identity but their place in the text.
					<p key={index}>{paragraph}</p>
				))}
			</div>
		);
	}
	if (typeof value === "boolean") return <>{value ? "yes" : "no"}</>;
	if (Array.isArray(value)) {
		if (value.length === 0) return <span className="knowledge-none">none</span>;
		const declared = schema?.items;
		const items = isRecord(declared) ? declared : null;
		return (
			<ul className="knowledge-items">
				{value.map((item: unknown, index) => (
					<li key={index}>
						<Value value={item} schema={items} path={path} refs={refs} />
					</li>
				))}
			</ul>
		);
	}
	if (isRecord(value)) {
		const fields = fieldsOf(value, schema, path);
		return fields.length === 0 ? <span className="knowledge-none">none</span> : <Fields fields={fields} refs={refs} />;
	}
	return <>{String(value)}</>;
}

function Fields({ fields, refs }: { fields: readonly Field[]; refs: Refs }): ReactNode {
	return (
		<dl className="knowledge-fields">
			{fields.map(field => (
				<div key={field.key} className={isBlock(field.value) ? "knowledge-field knowledge-block" : "knowledge-field"}>
					<dt title={field.hint ?? undefined}>{field.label}</dt>
					<dd>
						<Value value={field.value} schema={field.schema} path={field.path} refs={refs} />
					</dd>
				</div>
			))}
		</dl>
	);
}

/**
 * `facts`: every field in one list, for a pane. `document`: the short fields first as a table of
 * facts, then each long text, list or nested object as a section of its own, for a page.
 */
export function EntryData({ entry, layout }: { entry: EntryDetail; layout: "facts" | "document" }) {
	const nav = useNav();
	const type = useType(entry.type, entry.version);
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
	if (fields.length === 0) return <p className="note">This entry holds no data besides its title.</p>;
	const sections = layout === "document" ? fields.filter(field => isBlock(field.value)) : [];
	const facts = layout === "document" ? fields.filter(field => !isBlock(field.value)) : fields;
	return (
		<>
			{facts.length > 0 && <Fields fields={facts} refs={refs} />}
			{sections.map(field => (
				<section key={field.key} className="knowledge-section">
					<h2>{field.label}</h2>
					{field.hint !== null && <p className="hint">{field.hint}</p>}
					<Value value={field.value} schema={field.schema} path={field.path} refs={refs} />
				</section>
			))}
			{/* The data is still laid out, by its values alone; only the schema's titles and order are missing. An
			    entry of a linked instance may be of a type this one does not have, which is nothing to report. */}
			{entry.home === null && <Problem error={type.error} />}
		</>
	);
}

/** The data exactly as it is stored. */
export function RawData({ entry }: { entry: EntryDetail }) {
	return (
		<details className="knowledge-fold">
			<summary>Raw data</summary>
			<pre className="knowledge-json">{JSON.stringify(entry.data, null, 2)}</pre>
		</details>
	);
}
