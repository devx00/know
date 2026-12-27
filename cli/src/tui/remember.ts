/**
 * What the TUI remembers between runs: the page it was on and whatever a view asks to keep, such
 * as the knowledge filters.
 *
 * The web UI keeps its place in the address bar, and until now the TUI kept nothing: every run
 * opened on Knowledge with the filters cleared, so narrowing a search was work to be done again
 * after every quit. It is kept beside the configuration, in `~/.know/tui.json` (`KNOW_HOME` moves
 * it, as it moves everything else), because it is one person's own and machine-local: nothing here
 * belongs in a project's `.know/` or in anything that is committed.
 *
 * It is written on quit only, and a file that cannot be read or written is ignored: the program
 * runs with nothing remembered rather than refusing to start over a cache.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { globalDir } from "@know/config";

export interface Remembered {
	/** The page it was on, as a view id; whatever is unknown now is ignored. */
	view?: string;
	/** The Tern navigation rail, also preserved when the text TUI writes this file. */
	sidebarCollapsed?: boolean;
	/** Per view, what that view asked to keep. Shapes are the views' own. */
	views?: Record<string, unknown>;
}

function file(): string {
	return join(globalDir(), "tui.json");
}

export function readRemembered(): Remembered {
	try {
		const parsed: unknown = JSON.parse(readFileSync(file(), "utf8"));
		return typeof parsed === "object" && parsed !== null ? (parsed as Remembered) : {};
	} catch {
		// Half-written or hand-edited: start with nothing rather than refusing to run.
		return {};
	}
}

export function writeRemembered(state: Remembered): void {
	try {
		mkdirSync(dirname(file()), { recursive: true });
		// Its own person's only, like the rest of what is kept there about them.
		writeFileSync(file(), `${JSON.stringify(state, null, "\t")}\n`, { mode: 0o600 });
	} catch {
		// A read-only home is not a reason to fail on the way out.
	}
}
