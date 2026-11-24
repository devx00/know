/**
 * What a type's schema says about identity and references, and what an entry's data holds for
 * them: the `key` fields and the `x-know-ref` fields of `type.define`. Pure; the store checks the
 * results against the database.
 */
import { ANY_TYPE, TypeName, type TypeRef } from "@know/protocol";
import { KnowError } from "./store.ts";

const REF = "x-know-ref";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY_TYPES = ["string", "integer", "number", "boolean"];

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether a schema node admits only strings, or null for a reference that may be absent. */
function holdsStrings(node: Record<string, unknown>): boolean {
	const { type } = node;
	if (type === "string") return true;
	return Array.isArray(type) && type.includes("string") && type.every(t => t === "string" || t === "null");
}

function countRefKeywords(node: unknown): number {
	if (Array.isArray(node)) {
		let count = 0;
		for (const item of node) count += countRefKeywords(item);
		return count;
	}
	if (!isRecord(node)) return 0;
	let count = Object.hasOwn(node, REF) ? 1 : 0;
	for (const value of Object.values(node)) count += countRefKeywords(value);
	return count;
}

function collectRefs(node: unknown, path: string[], many: boolean, into: TypeRef[]): void {
	if (!isRecord(node)) return;
	if (Object.hasOwn(node, REF)) {
		const field = path.join(".");
		if (path.length === 0 || !holdsStrings(node)) {
			throw new KnowError(
				`\`${REF}\` at ${field || "the schema root"} is not on a string: put it on a property of type "string", or on the \`items\` of an array of strings`,
			);
		}
		const dotted = path.find(name => name.includes("."));
		if (dotted !== undefined) {
			throw new KnowError(
				`the reference field ${JSON.stringify(field)} lies under the property ${JSON.stringify(dotted)}; reference fields are named by dot-separated path, so rename the property without a dot`,
			);
		}
		const type = node[REF] === ANY_TYPE ? { success: true as const, data: ANY_TYPE } : TypeName.safeParse(node[REF]);
		if (!type.success) {
			throw new KnowError(`\`${REF}\` at ${field} must be the name of a type, e.g. "inventory.device", or "${ANY_TYPE}" for an entry of any type`);
		}
		into.push({ field, type: type.data, many });
		return;
	}
	if (isRecord(node.properties)) {
		for (const [name, child] of Object.entries(node.properties)) collectRefs(child, [...path, name], many, into);
	}
	if (node.items !== undefined) collectRefs(node.items, path, true, into);
}

/** The reference fields a schema declares; throws for an `x-know-ref` that would not be followed. */
export function schemaRefs(schema: Record<string, unknown>): TypeRef[] {
	const refs: TypeRef[] = [];
	collectRefs(schema, [], false, refs);
	const written = countRefKeywords(schema);
	if (written !== refs.length) {
		throw new KnowError(
			`the schema has \`${REF}\` in ${written} places, but only ${refs.length} of them can be followed: it works on string properties and string array items reached through \`properties\` and \`items\`, not under \`$defs\`, \`anyOf\`, \`oneOf\` and the like. Move or remove the others`,
		);
	}
	return refs;
}

/** Throws unless every key field is a required scalar top-level property of the schema. */
export function checkKey(schema: Record<string, unknown>, key: string[]): void {
	if (new Set(key).size !== key.length) throw new KnowError("`key` names a field twice; list each key field once");
	const required: unknown[] = Array.isArray(schema.required) ? schema.required : [];
	const properties = isRecord(schema.properties) ? schema.properties : {};
	for (const field of key) {
		const property = properties[field];
		const scalar = isRecord(property) && typeof property.type === "string" && KEY_TYPES.includes(property.type);
		if (!scalar || !required.includes(field)) {
			throw new KnowError(
				`key field \`${field}\` must be a top-level property of the schema with type string, integer, number or boolean, and be listed in \`required\``,
			);
		}
	}
}

/** `serial="X1", slot=2`: a key as an error message shows it. */
export function describeKey(fields: string[], values: unknown[]): string {
	return fields.map((field, i) => `${field}=${JSON.stringify(values[i])}`).join(", ");
}

/** Whether two type versions identify their entries by the same fields, in the same order. */
export function sameKey(a: string[] | null, b: string[] | null): boolean {
	return JSON.stringify(a) === JSON.stringify(b);
}

/** A reference found in an entry's data. */
export interface DataLink {
	/** The reference field's path, as in {@link TypeRef.field}. */
	field: string;
	/** The id the data holds, lowercase. */
	target: string;
	/** The type the referenced entry must have. */
	type: string;
}

/** The values at `path` below `value`, descending into arrays at every level. Absent and null are skipped. */
function valuesAt(value: unknown, path: string[], into: unknown[]): void {
	if (Array.isArray(value)) {
		for (const item of value) valuesAt(item, path, into);
		return;
	}
	const [name, ...rest] = path;
	if (name === undefined) {
		if (value !== null && value !== undefined) into.push(value);
	} else if (isRecord(value)) {
		valuesAt(value[name], rest, into);
	}
}

/**
 * The references `data` holds in the fields `refs` declares, each (field, target) once. Throws a
 * {@link KnowError} starting with `where` for a value that is not an entry id.
 */
export function dataLinks(refs: TypeRef[], data: Record<string, unknown>, where: string): DataLink[] {
	const links = new Map<string, DataLink>();
	for (const ref of refs) {
		const values: unknown[] = [];
		valuesAt(data, ref.field.split("."), values);
		for (const value of values) {
			if (typeof value !== "string" || !UUID.test(value)) {
				const what = ref.type === ANY_TYPE ? "an entry" : `a ${ref.type} entry`;
				throw new KnowError(
					`${where}data.${ref.field} must hold the id of ${what}, not ${JSON.stringify(value).slice(0, 80)}; query for the entry and use its id`,
				);
			}
			const target = value.toLowerCase();
			links.set(`${ref.field}\n${target}`, { field: ref.field, target, type: ref.type });
		}
	}
	return [...links.values()];
}
