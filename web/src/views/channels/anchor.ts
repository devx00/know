/**
 * Which message a conversation holds its place by. The chain puts the reader back by a message and
 * an offset into it, so what this decides is where "back" is: adopt a message the view is not on
 * and the offset is measured against something elsewhere in the conversation, which puts the reader
 * a screen from where they were reading. A module of its own, like the other pure parts of the
 * views, so that it can be exercised on rows alone and type-checked with the tests that do.
 */

/** A message as a layout rendered it: where it stood in the flow and how tall it was. */
export interface Rendered {
	id: string;
	offsetTop: number;
	height: number;
}
/** What a choice came to: the message to hold by, and whether the view is on it or it is the one already held. */
export interface Held {
	id: string;
	adopted: boolean;
}
/**
 * Which message the top of the view is on, chosen from the rows of a render as they stand in the
 * layout the caller measured them in. A row is adopted only when the view is **on** it: the top of
 * the view is inside it, or the row is the next one down and begins inside the view, which is the
 * gap above a message — a day divider or the space between two messages belongs to the message it
 * is leading to, the first one that begins in the view, and holding it keeps a reader standing in
 * that gap exactly where they are. Nothing else can be adopted. When the view is on nothing the
 * rows describe — a snapshot taken around a band the view has since left — the answer is the
 * message already held, marked as not adopted so the caller knows to look again with rows from
 * where the reader is; and if that message is gone from the rows too, there is nothing to hold by.
 * The answer is a **message id**: an item's key is not one, since the day divider at the top is
 * keyed by the first loaded message of that day and a run by its first message, both of which
 * change the moment older messages arrive.
 */
export const chooseHeld = (rows: readonly Rendered[], top: number, clientHeight: number, prior: string | null): Held | null => {
	// Found by halving: the rows are in document order, so the first one that has not ended above
	// the view is the only one the view can be on.
	let low = 0;
	let high = rows.length - 1;
	let below = -1;
	while (low <= high) {
		const middle = (low + high) >> 1;
		const row = rows[middle];
		if (!row) break;
		if (row.offsetTop + row.height > top) {
			below = middle;
			high = middle - 1;
		} else low = middle + 1;
	}
	const row = below === -1 ? undefined : rows[below];
	if (row !== undefined && (row.offsetTop <= top || row.offsetTop < top + clientHeight)) return { id: row.id, adopted: true };
	return prior !== null && rows.some(each => each.id === prior) ? { id: prior, adopted: false } : null;
};
