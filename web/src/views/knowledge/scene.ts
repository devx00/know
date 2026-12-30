/**
 * The entry graph on a canvas: drawing, and the pointer, wheel and keyboard handling for panning,
 * zooming, dragging nodes and selecting them. A canvas rather than SVG so that 500 nodes and their
 * references redraw every frame while the layout settles or a node is dragged.
 */
import { Layout, type LayoutNode } from "./layout.ts";

export interface SceneNode {
	id: string;
	label: string;
	/** Index into the scene's groups. */
	group: number;
	r: number;
	/** How solid it is drawn, from 0 to 1. */
	opacity: number;
	/** An entry the reader cannot read. */
	stub: boolean;
	retired: boolean;
}

export interface SceneEdge {
	from: string;
	to: string;
	via: string;
}

export interface SceneData {
	nodes: readonly SceneNode[];
	edges: readonly SceneEdge[];
	groups: readonly { label: string; color: string }[];
}

interface Item {
	spec: SceneNode;
	at: LayoutNode;
	/** Where it was last drawn, in canvas pixels. */
	sx: number;
	sy: number;
	sr: number;
}

interface Edge {
	source: Item;
	target: Item;
	via: string;
}

interface Point {
	x: number;
	y: number;
}

type Gesture =
	| { kind: "node"; item: Item; start: Point; moved: boolean }
	| { kind: "pan"; start: Point; moved: boolean }
	| { kind: "pinch"; distance: number; middle: Point };

const ZOOM_MIN = 0.05;
const ZOOM_MAX = 8;
/** As far in as fitting goes: a handful of nodes should not fill the pane. */
const FIT_ZOOM_MAX = 1.6;
const FIT_MARGIN = 48;
/** A press that moves less than this is a click. */
const CLICK_SLOP = 4;
/** From this zoom on every node on screen is named. */
const LABEL_ZOOM = 1.1;
/** Zoomed out, only this many of the largest nodes are named; among nodes of one size, the most solid. */
const PROMINENT = 14;
const LABEL_MAX = 34;
/** How much is left of what does not belong to the highlighted node or group. */
const FADED = 0.14;
const KEY_PAN = 60;
const KEY_ZOOM = 1.25;
/** Time a new graph may spend settling before it is first shown. */
const WARM_MS = 60;
/** Below this many references every one gets an arrowhead; above, only the highlighted ones. */
const ARROWS_MAX = 1500;

function clip(label: string): string {
	return label.length > LABEL_MAX ? `${label.slice(0, LABEL_MAX - 1)}…` : label;
}

export class Scene {
	readonly #canvas: HTMLCanvasElement;
	readonly #context: CanvasRenderingContext2D;
	readonly #onSelect: (id: string | null) => void;
	readonly #layout = new Layout();
	readonly #observer: ResizeObserver;
	readonly #scheme = window.matchMedia("(prefers-color-scheme: dark)");
	#items: Item[] = [];
	#edges: Edge[] = [];
	#groups: SceneData["groups"] = [];
	#byId = new Map<string, Item>();
	#linked = new Map<Item, Set<Item>>();
	#prominent = new Set<Item>();
	#selected: string | null = null;
	#focus: number | null = null;
	#hoverNode: Item | null = null;
	#hoverEdge: Edge | null = null;
	#width = 0;
	#height = 0;
	#zoom = 1;
	#tx = 0;
	#ty = 0;
	/** The view follows the graph until the user pans or zooms. */
	#fitting = true;
	#frame: number | null = null;
	#pointers = new Map<number, Point>();
	#gesture: Gesture | null = null;
	#theme = { text: "", muted: "", line: "", panel: "", accent: "", bad: "", font: "" };

	constructor(canvas: HTMLCanvasElement, onSelect: (id: string | null) => void) {
		const context = canvas.getContext("2d");
		if (!context) throw new Error("This browser cannot draw the graph: no 2D canvas");
		this.#canvas = canvas;
		this.#context = context;
		this.#onSelect = onSelect;
		this.#readTheme();
		this.#observer = new ResizeObserver(() => this.#resize());
		this.#observer.observe(canvas);
		this.#scheme.addEventListener("change", this.#readTheme);
		canvas.addEventListener("pointerdown", this.#down);
		canvas.addEventListener("pointermove", this.#move);
		canvas.addEventListener("pointerup", this.#up);
		canvas.addEventListener("pointercancel", this.#cancel);
		canvas.addEventListener("pointerleave", this.#leave);
		// Not passive: zooming must keep the wheel from scrolling anything behind the graph.
		canvas.addEventListener("wheel", this.#wheel, { passive: false });
		canvas.addEventListener("keydown", this.#key);
		this.#resize();
	}

	dispose(): void {
		if (this.#frame !== null) cancelAnimationFrame(this.#frame);
		this.#frame = null;
		this.#observer.disconnect();
		this.#scheme.removeEventListener("change", this.#readTheme);
		const canvas = this.#canvas;
		canvas.removeEventListener("pointerdown", this.#down);
		canvas.removeEventListener("pointermove", this.#move);
		canvas.removeEventListener("pointerup", this.#up);
		canvas.removeEventListener("pointercancel", this.#cancel);
		canvas.removeEventListener("pointerleave", this.#leave);
		canvas.removeEventListener("wheel", this.#wheel);
		canvas.removeEventListener("keydown", this.#key);
	}

	setData(data: SceneData): void {
		const fresh = this.#items.length === 0;
		this.#layout.set(data.nodes, data.edges, data.groups.length);
		if (fresh) this.#layout.warm(WARM_MS);
		// The layout keeps the order it was given.
		this.#items = data.nodes.flatMap((spec, index) => {
			const at = this.#layout.nodes[index];
			return at ? [{ spec, at, sx: 0, sy: 0, sr: 0 }] : [];
		});
		this.#groups = data.groups;
		this.#byId = new Map<string, Item>(this.#items.map(item => [item.spec.id, item]));
		this.#edges = [];
		this.#linked = new Map();
		for (const edge of data.edges) {
			const source = this.#byId.get(edge.from);
			const target = this.#byId.get(edge.to);
			if (!source || !target || source === target) continue;
			this.#edges.push({ source, target, via: edge.via });
			this.#link(source, target);
			this.#link(target, source);
		}
		this.#prominent = new Set(
			[...this.#items].sort((a, b) => b.spec.r - a.spec.r || b.spec.opacity - a.spec.opacity).slice(0, PROMINENT),
		);
		// The items are new objects for the same nodes: what the pointer is on or holds carries over by id.
		this.#hoverNode = (this.#hoverNode && this.#byId.get(this.#hoverNode.spec.id)) ?? null;
		this.#hoverEdge = null;
		if (this.#gesture?.kind === "node") {
			const held = this.#byId.get(this.#gesture.item.spec.id);
			if (held) this.#gesture.item = held;
			else this.#release();
		}
		this.#request();
	}

	/** `selected`: the entry whose node and neighbours stand out. `focus`: the one group that does, or null for all. */
	setSelection(selected: string | null, focus: number | null): void {
		const changed = selected !== this.#selected;
		this.#selected = selected;
		this.#focus = focus;
		const item = selected === null ? undefined : this.#byId.get(selected);
		if (changed && item && !this.#fitting) {
			// Selected from outside the canvas, e.g. a link in the panel: bring it into view if it is not.
			const x = item.at.x * this.#zoom + this.#tx;
			const y = item.at.y * this.#zoom + this.#ty;
			if (x < FIT_MARGIN || y < FIT_MARGIN || x > this.#width - FIT_MARGIN || y > this.#height - FIT_MARGIN) {
				this.#tx += this.#width / 2 - x;
				this.#ty += this.#height / 2 - y;
			}
		}
		this.#request();
	}

	/** Zooms about the middle of the canvas. */
	zoomBy(factor: number): void {
		this.#zoomAt({ x: this.#width / 2, y: this.#height / 2 }, factor);
	}

	/** Shows the whole graph again, and keeps doing so while it moves. */
	fit(): void {
		this.#fitting = true;
		this.#request();
	}

	#link(from: Item, to: Item): void {
		const known = this.#linked.get(from);
		if (known) known.add(to);
		else this.#linked.set(from, new Set([to]));
	}

	readonly #readTheme = (): void => {
		const style = getComputedStyle(this.#canvas);
		const token = (name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback;
		this.#theme = {
			text: token("--text", "#1f2328"),
			muted: token("--muted", "#656d76"),
			line: token("--line", "#d8dadf"),
			panel: token("--panel", "#ffffff"),
			accent: token("--accent", "#2f5fb3"),
			bad: token("--bad", "#b23a2a"),
			font: style.fontFamily || "sans-serif",
		};
		this.#request();
	};

	#resize(): void {
		const { clientWidth, clientHeight } = this.#canvas;
		const ratio = window.devicePixelRatio || 1;
		if (!this.#fitting) {
			// What was in the middle stays in the middle.
			this.#tx += (clientWidth - this.#width) / 2;
			this.#ty += (clientHeight - this.#height) / 2;
		}
		this.#width = clientWidth;
		this.#height = clientHeight;
		// Assigning even the same canvas dimensions discards the backing store. The first
		// observer notification often repeats the initial size in an embedded web view.
		const width = Math.round(clientWidth * ratio);
		const height = Math.round(clientHeight * ratio);
		if (this.#canvas.width !== width) this.#canvas.width = width;
		if (this.#canvas.height !== height) this.#canvas.height = height;
		this.#request();
	}

	#request(): void {
		if (this.#frame === null) this.#frame = requestAnimationFrame(this.#tick);
	}

	readonly #tick = (): void => {
		this.#frame = null;
		const moving = this.#layout.active;
		if (moving) this.#layout.step();
		if (this.#fitting) this.#follow(moving);
		this.#draw();
		if (this.#layout.active) this.#request();
	};

	/** Moves the view towards showing every node: gradually while they move, at once when they rest. */
	#follow(gradually: boolean): void {
		if (this.#items.length === 0 || this.#width === 0 || this.#height === 0) return;
		let left = Number.POSITIVE_INFINITY;
		let top = Number.POSITIVE_INFINITY;
		let right = Number.NEGATIVE_INFINITY;
		let bottom = Number.NEGATIVE_INFINITY;
		for (const { at } of this.#items) {
			left = Math.min(left, at.x - at.r);
			top = Math.min(top, at.y - at.r);
			right = Math.max(right, at.x + at.r);
			bottom = Math.max(bottom, at.y + at.r);
		}
		const zoom = Math.min(
			FIT_ZOOM_MAX,
			Math.max(ZOOM_MIN, Math.min((this.#width - 2 * FIT_MARGIN) / (right - left || 1), (this.#height - 2 * FIT_MARGIN) / (bottom - top || 1))),
		);
		const tx = this.#width / 2 - ((left + right) / 2) * zoom;
		const ty = this.#height / 2 - ((top + bottom) / 2) * zoom;
		// The first frame of a graph has nothing to ease from.
		const ease = gradually && this.#items.some(item => item.sr > 0) ? 0.18 : 1;
		this.#zoom += (zoom - this.#zoom) * ease;
		this.#tx += (tx - this.#tx) * ease;
		this.#ty += (ty - this.#ty) * ease;
	}

	/** The nodes that stand out: the hovered or selected one with its neighbours, or a hovered reference's two ends. Null: none does. */
	#lit(): Set<Item> | null {
		if (this.#hoverEdge) return new Set([this.#hoverEdge.source, this.#hoverEdge.target]);
		const centre = this.#hoverNode ?? (this.#selected === null ? undefined : this.#byId.get(this.#selected));
		if (!centre) return null;
		return new Set([centre, ...(this.#linked.get(centre) ?? [])]);
	}

	#draw(): void {
		const context = this.#context;
		const theme = this.#theme;
		const ratio = window.devicePixelRatio || 1;
		const zoom = this.#zoom;
		context.setTransform(ratio, 0, 0, ratio, 0, 0);
		context.clearRect(0, 0, this.#width, this.#height);
		for (const item of this.#items) {
			item.sx = item.at.x * zoom + this.#tx;
			item.sy = item.at.y * zoom + this.#ty;
			item.sr = Math.max(item.at.r * zoom, 2.5);
		}
		const lit = this.#lit();
		const centre = this.#hoverNode ?? (this.#selected === null ? null : (this.#byId.get(this.#selected) ?? null));
		const isLitEdge = (edge: Edge) => edge === this.#hoverEdge || (!this.#hoverEdge && (edge.source === centre || edge.target === centre));
		const faded = (item: Item) => (lit ? !lit.has(item) : this.#focus !== null && item.spec.group !== this.#focus);

		// References: the ordinary ones in one stroke, the highlighted ones over them.
		const arrows = this.#edges.length <= ARROWS_MAX && zoom >= 0.5;
		context.lineWidth = 1;
		context.strokeStyle = theme.muted;
		context.fillStyle = theme.muted;
		context.globalAlpha = lit ? 0.12 : 0.4;
		context.beginPath();
		for (const edge of this.#edges) {
			if (isLitEdge(edge)) continue;
			this.#trace(edge, arrows ? 5 : 0);
		}
		context.stroke();
		context.fill();
		context.globalAlpha = 1;
		context.lineWidth = 1.6;
		context.strokeStyle = theme.accent;
		context.fillStyle = theme.accent;
		context.beginPath();
		for (const edge of this.#edges) {
			if (isLitEdge(edge)) this.#trace(edge, 7);
		}
		context.stroke();
		context.fill();

		for (const item of this.#items) {
			const color = this.#groups[item.spec.group]?.color ?? theme.muted;
			const dim = faded(item);
			context.beginPath();
			context.arc(item.sx, item.sy, item.sr, 0, Math.PI * 2);
			if (!dim) {
				// The background first, at full strength: a pale node is a tint, not a window onto the references behind it.
				context.globalAlpha = 1;
				context.fillStyle = theme.panel;
				context.fill();
			}
			context.globalAlpha = dim ? FADED : item.spec.opacity;
			if (item.spec.stub) {
				// Outside the reader's scope: an outline with nothing in it.
				context.setLineDash([3, 2]);
				context.lineWidth = 1.5;
				context.strokeStyle = color;
				context.stroke();
				context.setLineDash([]);
			} else {
				context.fillStyle = color;
				context.fill();
				context.lineWidth = 1;
				context.strokeStyle = theme.panel;
				context.stroke();
			}
			if (item.spec.retired) {
				// Struck through at full strength: retired is not the same as little trusted, and paleness says only the latter.
				const reach = (item.sr + 2.5) * Math.SQRT1_2;
				context.globalAlpha = dim ? FADED : 1;
				context.beginPath();
				context.moveTo(item.sx - reach, item.sy + reach);
				context.lineTo(item.sx + reach, item.sy - reach);
				context.lineWidth = 1.75;
				context.strokeStyle = theme.bad;
				context.stroke();
			}
			if (item.spec.id === this.#selected || item === this.#hoverNode) {
				context.globalAlpha = 1;
				context.beginPath();
				context.arc(item.sx, item.sy, item.sr + 3, 0, Math.PI * 2);
				context.lineWidth = 2;
				context.strokeStyle = item.spec.id === this.#selected ? theme.accent : theme.text;
				context.stroke();
			}
		}
		context.globalAlpha = 1;

		context.textAlign = "center";
		context.textBaseline = "middle";
		context.lineJoin = "round";
		if (!lit && zoom < LABEL_ZOOM) this.#drawGroupLabels();

		context.font = `11px ${theme.font}`;
		for (const item of this.#items) {
			if (item === centre || faded(item)) continue;
			if (!(lit?.has(item) || zoom >= LABEL_ZOOM || this.#prominent.has(item))) continue;
			if (item.sx < -80 || item.sy < -20 || item.sx > this.#width + 80 || item.sy > this.#height + 20) continue;
			this.#write(clip(item.spec.label), item.sx, item.sy + item.sr + 9, theme.text);
		}
		context.font = `10px ${theme.font}`;
		for (const edge of this.#edges) {
			if (isLitEdge(edge)) this.#write(edge.via, (edge.source.sx + edge.target.sx) / 2, (edge.source.sy + edge.target.sy) / 2, theme.accent);
		}
		if (centre) {
			// Last, so nothing covers the one the reader is looking at.
			context.font = `600 12px ${theme.font}`;
			this.#write(clip(centre.spec.label), centre.sx, centre.sy + centre.sr + 11, theme.text);
		}
	}

	/** Adds a reference to the current path, from rim to rim, with an arrowhead of `head` pixels at the referenced end (0: none). */
	#trace(edge: Edge, head: number): void {
		const { source, target } = edge;
		const dx = target.sx - source.sx;
		const dy = target.sy - source.sy;
		const length = Math.hypot(dx, dy);
		if (length <= source.sr + target.sr) return;
		const ux = dx / length;
		const uy = dy / length;
		const endX = target.sx - ux * target.sr;
		const endY = target.sy - uy * target.sr;
		const context = this.#context;
		context.moveTo(source.sx + ux * source.sr, source.sy + uy * source.sr);
		context.lineTo(endX, endY);
		if (head === 0 || length < source.sr + target.sr + head * 2) return;
		const backX = endX - ux * head;
		const backY = endY - uy * head;
		context.moveTo(endX, endY);
		context.lineTo(backX - uy * head * 0.45, backY + ux * head * 0.45);
		context.lineTo(backX + uy * head * 0.45, backY - ux * head * 0.45);
		context.closePath();
	}

	/** Text with a rim of the background colour, so it reads over nodes and lines. */
	#write(text: string, x: number, y: number, color: string): void {
		const context = this.#context;
		context.lineWidth = 3;
		context.strokeStyle = this.#theme.panel;
		context.strokeText(text, x, y);
		context.fillStyle = color;
		context.fillText(text, x, y);
	}

	/** Names each group above its nodes, when the groups are few or big enough for that to help. */
	#drawGroupLabels(): void {
		const spans = this.#groups.map(() => ({ x: 0, top: Number.POSITIVE_INFINITY, n: 0 }));
		for (const item of this.#items) {
			const span = spans[item.spec.group];
			if (!span) continue;
			span.x += item.sx;
			span.top = Math.min(span.top, item.sy - item.sr);
			span.n += 1;
		}
		this.#context.font = `600 12px ${this.#theme.font}`;
		spans.forEach((span, index) => {
			const group = this.#groups[index];
			if (!group || span.n === 0 || (span.n < 3 && this.#groups.length > 12)) return;
			if (this.#focus !== null && this.#focus !== index) return;
			this.#write(clip(group.label), span.x / span.n, span.top - 12, this.#theme.muted);
		});
	}

	#local(event: MouseEvent): Point {
		const box = this.#canvas.getBoundingClientRect();
		return { x: event.clientX - box.left, y: event.clientY - box.top };
	}

	#nodeAt(point: Point): Item | null {
		// Backwards: what was drawn last is on top.
		for (let index = this.#items.length - 1; index >= 0; index--) {
			const item = this.#items[index] as Item;
			const reach = Math.max(item.sr, 6) + 2;
			const dx = point.x - item.sx;
			const dy = point.y - item.sy;
			if (dx * dx + dy * dy <= reach * reach) return item;
		}
		return null;
	}

	#edgeAt(point: Point): Edge | null {
		for (const edge of this.#edges) {
			const { source, target } = edge;
			const dx = target.sx - source.sx;
			const dy = target.sy - source.sy;
			const squared = dx * dx + dy * dy;
			if (squared === 0) continue;
			const along = Math.max(0, Math.min(1, ((point.x - source.sx) * dx + (point.y - source.sy) * dy) / squared));
			const offX = point.x - source.sx - along * dx;
			const offY = point.y - source.sy - along * dy;
			if (offX * offX + offY * offY <= 25) return edge;
		}
		return null;
	}

	#zoomAt(point: Point, factor: number): void {
		const zoom = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, this.#zoom * factor));
		const scale = zoom / this.#zoom;
		// The point under the cursor stays under it.
		this.#tx = point.x - (point.x - this.#tx) * scale;
		this.#ty = point.y - (point.y - this.#ty) * scale;
		this.#zoom = zoom;
		this.#fitting = false;
		this.#request();
	}

	#hover(point: Point | null): void {
		const node = point && this.#nodeAt(point);
		const edge = point && !node ? this.#edgeAt(point) : null;
		this.#canvas.style.cursor = node ? "pointer" : "grab";
		if (node === this.#hoverNode && edge === this.#hoverEdge) return;
		this.#hoverNode = node;
		this.#hoverEdge = edge;
		this.#request();
	}

	/** Ends whatever the pointers were doing; a node that was dragged goes back to the layout. */
	#release(): void {
		if (this.#gesture?.kind === "node") {
			this.#gesture.item.at.pinned = false;
			this.#layout.hold(false);
		}
		this.#gesture = null;
		this.#request();
	}

	readonly #down = (event: PointerEvent): void => {
		if (event.pointerType === "mouse" && event.button !== 0) return;
		const point = this.#local(event);
		this.#canvas.setPointerCapture(event.pointerId);
		this.#pointers.set(event.pointerId, point);
		if (this.#pointers.size === 2) {
			const [a, b] = [...this.#pointers.values()] as [Point, Point];
			this.#release();
			this.#gesture = { kind: "pinch", distance: Math.hypot(a.x - b.x, a.y - b.y) || 1, middle: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } };
			return;
		}
		if (this.#pointers.size > 2) return;
		const item = this.#nodeAt(point);
		this.#gesture = item ? { kind: "node", item, start: point, moved: false } : { kind: "pan", start: point, moved: false };
	};

	readonly #move = (event: PointerEvent): void => {
		const point = this.#local(event);
		const last = this.#pointers.get(event.pointerId);
		const gesture = this.#gesture;
		if (!last || !gesture) {
			if (this.#pointers.size === 0) this.#hover(point);
			return;
		}
		this.#pointers.set(event.pointerId, point);
		if (gesture.kind === "pinch") {
			if (this.#pointers.size !== 2) return;
			const [a, b] = [...this.#pointers.values()] as [Point, Point];
			const distance = Math.hypot(a.x - b.x, a.y - b.y) || 1;
			const middle = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
			this.#tx += middle.x - gesture.middle.x;
			this.#ty += middle.y - gesture.middle.y;
			this.#zoomAt(middle, distance / gesture.distance);
			gesture.distance = distance;
			gesture.middle = middle;
			return;
		}
		if (!gesture.moved && Math.hypot(point.x - gesture.start.x, point.y - gesture.start.y) < CLICK_SLOP) return;
		gesture.moved = true;
		if (gesture.kind === "node") {
			gesture.item.at.pinned = true;
			gesture.item.at.x = (point.x - this.#tx) / this.#zoom;
			gesture.item.at.y = (point.y - this.#ty) / this.#zoom;
			this.#layout.hold(true);
			this.#canvas.style.cursor = "grabbing";
		} else {
			this.#tx += point.x - last.x;
			this.#ty += point.y - last.y;
			this.#canvas.style.cursor = "grabbing";
		}
		// Either way the user has taken the view over.
		this.#fitting = false;
		this.#request();
	};

	readonly #up = (event: PointerEvent): void => {
		if (!this.#pointers.delete(event.pointerId)) return;
		const gesture = this.#gesture;
		this.#release();
		if (!gesture || gesture.kind === "pinch" || gesture.moved) {
			this.#hover(this.#pointers.size === 0 && event.pointerType === "mouse" ? this.#local(event) : null);
			return;
		}
		// A click: on a node it selects it, on the background it selects nothing.
		const id = gesture.kind === "node" ? gesture.item.spec.id : null;
		if (id !== this.#selected) this.#onSelect(id);
	};

	readonly #cancel = (event: PointerEvent): void => {
		this.#pointers.delete(event.pointerId);
		this.#release();
	};

	readonly #leave = (): void => {
		if (this.#pointers.size === 0) this.#hover(null);
	};

	readonly #wheel = (event: WheelEvent): void => {
		// Trackpads report small pixel deltas, some browsers report lines or pages. Read
		// deltaMode first: browsers can change the units once they know we handle them.
		const mode = event.deltaMode;
		if (!event.deltaY) return;
		event.preventDefault();
		const pixels = event.deltaY * (mode === WheelEvent.DOM_DELTA_LINE ? 16 : mode === WheelEvent.DOM_DELTA_PAGE ? this.#height : 1);
		// Keep fractional two-finger scrolls smooth and the point under the cursor fixed.
		this.#zoomAt(this.#local(event), Math.exp(-pixels * (event.ctrlKey ? 0.01 : 0.002)));
	};

	readonly #key = (event: KeyboardEvent): void => {
		switch (event.key) {
			case "ArrowLeft":
				this.#tx += KEY_PAN;
				break;
			case "ArrowRight":
				this.#tx -= KEY_PAN;
				break;
			case "ArrowUp":
				this.#ty += KEY_PAN;
				break;
			case "ArrowDown":
				this.#ty -= KEY_PAN;
				break;
			case "+":
			case "=":
				this.zoomBy(KEY_ZOOM);
				break;
			case "-":
				this.zoomBy(1 / KEY_ZOOM);
				break;
			case "0":
				this.fit();
				event.preventDefault();
				return;
			case "Escape":
				if (this.#selected !== null) this.#onSelect(null);
				return;
			default:
				return;
		}
		event.preventDefault();
		this.#fitting = false;
		this.#request();
	};
}
