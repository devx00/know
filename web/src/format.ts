const CLOCK = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
const DAY = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
const DATE = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "short", day: "numeric" });
const FULL = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" });

/** As short as stays unambiguous: the time today, the day this year, the date before that. */
export function shortTime(iso: string): string {
	const at = new Date(iso);
	const now = new Date();
	if (at.toDateString() === now.toDateString()) return CLOCK.format(at);
	return at.getFullYear() === now.getFullYear() ? DAY.format(at) : DATE.format(at);
}

export function fullTime(iso: string): string {
	return FULL.format(new Date(iso));
}

export function count(n: number, one: string, many = `${one}s`): string {
	return `${n} ${n === 1 ? one : many}`;
}

/** A commit hash as short as git shows it. */
export function shortCommit(commit: string): string {
	return commit.slice(0, 7);
}

/** Tags or selectors as typed in a form: separated by commas or spaces. */
export function splitTags(tags: string): string[] {
	return tags.split(/[\s,]+/).filter(tag => tag !== "");
}
