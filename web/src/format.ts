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

/** How long `since` lies before `now` (ms), in its two largest units: "under a minute", "12m", "3h 5m", "2d 4h". */
export function elapsed(since: string, now: number): string {
	const minutes = Math.max(0, Math.floor((now - new Date(since).getTime()) / 60_000));
	if (minutes < 1) return "under a minute";
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}h ${minutes % 60}m`;
	return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/** A commit hash as short as git shows it. */
export function shortCommit(commit: string): string {
	return commit.slice(0, 7);
}

/** Tags or selectors as typed in a form: separated by commas or spaces. */
export function splitTags(tags: string): string[] {
	return tags.split(/[\s,]+/).filter(tag => tag !== "");
}
