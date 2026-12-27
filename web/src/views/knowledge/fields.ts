import type { EntryDetail } from "@know/protocol";
import { CODE_LINE } from "./snippets.ts";

/** The web and native readers give the same fields their own lines. */
const LONG_TEXT = 90;
export const URL_ONLY = /^https?:\/\/\S+$/;

export function isBlock(value: unknown): boolean {
	if (typeof value === "string") {
		return value.length > LONG_TEXT || value.includes("\n") ||
			(value.length >= CODE_LINE + 2 && value.lastIndexOf("`") - value.indexOf("`") > CODE_LINE);
	}
	if (Array.isArray(value)) return value.length > 0;
	return typeof value === "object" && value !== null && Object.keys(value).length > 0;
}

/** Short values and bare links are already shown as written, even in a list or nested object. */
function hasProse(value: unknown): boolean {
	if (typeof value === "string") return isBlock(value) && !URL_ONLY.test(value) && value.trim() !== "";
	if (Array.isArray(value)) return value.some(hasProse);
	if (typeof value === "object" && value !== null) {
		for (const field in value) if (hasProse((value as Record<string, unknown>)[field])) return true;
	}
	return false;
}

/** A local copy and its original can share both an id and a revision. */
export function entryTextKey(entry: EntryDetail): string {
	return `${entry.home ?? ""}:${entry.id}:${entry.revision}`;
}

export function hasEntryProse(entry: Pick<EntryDetail, "summary" | "data">): boolean {
	return !!entry.summary?.trim() || hasProse(entry.data);
}
