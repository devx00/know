const CLOCK = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
const WEEKDAY = new Intl.DateTimeFormat(undefined, { weekday: "short" });
const DAY = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const DATE = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "short", day: "numeric" });
const LONG_DAY = new Intl.DateTimeFormat(undefined, { weekday: "long", month: "long", day: "numeric" });
const LONG_DATE = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "long", day: "numeric" });
const DAY_MS = 86_400_000;

function startOfDay(at: Date): number {
	return new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime();
}

/** How many calendar days ago `at` was; 0 is today. */
function daysAgo(at: Date): number {
	return Math.round((startOfDay(new Date()) - startOfDay(at)) / DAY_MS);
}

export function sameDay(a: string, b: string): boolean {
	return new Date(a).toDateString() === new Date(b).toDateString();
}

export function clock(iso: string): string {
	return CLOCK.format(new Date(iso));
}

/** As a conversation list shows it: the time today, then the weekday, the day, the date. */
export function listTime(iso: string): string {
	const at = new Date(iso);
	const ago = daysAgo(at);
	if (ago <= 0) return CLOCK.format(at);
	if (ago === 1) return "Yesterday";
	if (ago < 7) return WEEKDAY.format(at);
	return at.getFullYear() === new Date().getFullYear() ? DAY.format(at) : DATE.format(at);
}

/** What separates one day's messages from the next. */
export function dayLabel(iso: string): string {
	const at = new Date(iso);
	const ago = daysAgo(at);
	if (ago <= 0) return "Today";
	if (ago === 1) return "Yesterday";
	return at.getFullYear() === new Date().getFullYear() ? LONG_DAY.format(at) : LONG_DATE.format(at);
}
