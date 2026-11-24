/**
 * A small force-directed layout for the entry graph: references pull their ends together, every
 * node pushes the others away, and nodes of a group drift to their group's centre, which is what
 * gives a graph without references its shape. Deterministic, so the same graph settles the same way.
 *
 * Repulsion is computed pair by pair. At the 500 nodes `entry.graph` returns at most that is about
 * 125,000 pairs a step, around a millisecond, so no spatial index is needed.
 */

export interface LayoutNode {
	id: string;
	x: number;
	y: number;
	vx: number;
	vy: number;
	/** Radius, in the layout's units. */
	r: number;
	group: number;
	/** Held where it is, e.g. while it is dragged. */
	pinned: boolean;
}

export interface LayoutLink {
	source: LayoutNode;
	target: LayoutNode;
}

/** What a node is laid out by. */
export interface NodeSpec {
	id: string;
	r: number;
	group: number;
}

const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));
/** The length a reference settles at, between the rims of its ends. */
const LINK_LENGTH = 46;
const REPULSION = 140;
/** How far apart nodes start out: about where repulsion and the pull inwards leave them, so a new layout does not burst. */
const SPACING = 26;
/** Beyond this distance nodes no longer push each other, so far groups do not drive each other off. */
const REPULSION_REACH = 420;
/** The gap kept between two nodes' rims. */
const PADDING = 3;
const CENTRE_PULL = 0.012;
/** How fast velocity dies: what is left of it after a step. */
const DRAG = 0.6;
const ALPHA_MIN = 0.002;
/** Cools from 1 to `ALPHA_MIN` in about 300 steps. */
const ALPHA_DECAY = 1 - ALPHA_MIN ** (1 / 300);
/** How lively the layout is kept while a node is dragged. */
const ALPHA_HELD = 0.3;

export class Layout {
	nodes: LayoutNode[] = [];
	links: LayoutLink[] = [];
	/** How far from settled the layout is: 1 fresh, 0 still. */
	alpha = 0;
	#held = false;
	#degree = new Map<LayoutNode, number>();
	#groups = 0;

	/** Whether another step would still move anything. */
	get active(): boolean {
		return this.nodes.length > 0 && (this.#held || this.alpha >= ALPHA_MIN);
	}

	/**
	 * Replaces the graph. A node that was already there stays where it is; a new one starts beside
	 * its group. The layout is stirred only as much as the change calls for.
	 */
	set(specs: readonly NodeSpec[], edges: readonly { from: string; to: string }[], groups: number): void {
		const known = new Map<string, LayoutNode>(this.nodes.map(node => [node.id, node]));
		const fresh = known.size === 0;
		// On a fresh layout each group gets a spot of its own on a spiral, far enough out for a group of average size.
		const spread = SPACING * (1 + 1.2 * Math.sqrt(specs.length / Math.max(groups, 1)));
		const centres = Array.from({ length: groups }, (_, group) => {
			const radius = spread * Math.sqrt(group);
			return { x: radius * Math.cos(group * GOLDEN_ANGLE), y: radius * Math.sin(group * GOLDEN_ANGLE), placed: 0 };
		});
		if (!fresh) {
			// Newcomers join their group where it is now.
			const sums = centres.map(() => ({ x: 0, y: 0, n: 0 }));
			for (const spec of specs) {
				const node = known.get(spec.id);
				const sum = sums[spec.group];
				if (!node || !sum) continue;
				sum.x += node.x;
				sum.y += node.y;
				sum.n += 1;
			}
			sums.forEach((sum, group) => {
				const centre = centres[group];
				if (!centre || sum.n === 0) return;
				centre.x = sum.x / sum.n;
				centre.y = sum.y / sum.n;
			});
		}
		let added = 0;
		let regrouped = 0;
		this.nodes = specs.map(spec => {
			const node = known.get(spec.id);
			if (node) {
				if (node.group !== spec.group) regrouped += 1;
				node.r = spec.r;
				node.group = spec.group;
				return node;
			}
			added += 1;
			const centre = centres[spec.group] ?? { x: 0, y: 0, placed: 0 };
			// A sunflower around the group's centre: evenly spread, never two in one place.
			const k = centre.placed++;
			const radius = SPACING * Math.sqrt(k + 0.5);
			return {
				id: spec.id,
				x: centre.x + radius * Math.cos(k * GOLDEN_ANGLE),
				y: centre.y + radius * Math.sin(k * GOLDEN_ANGLE),
				vx: 0,
				vy: 0,
				r: spec.r,
				group: spec.group,
				pinned: false,
			};
		});
		const byId = new Map<string, LayoutNode>(this.nodes.map(node => [node.id, node]));
		const before = new Set(this.links.map(link => `${link.source.id}\n${link.target.id}`));
		let rewired = 0;
		this.links = [];
		this.#degree = new Map();
		for (const edge of edges) {
			const source = byId.get(edge.from);
			const target = byId.get(edge.to);
			if (!source || !target || source === target) continue;
			this.links.push({ source, target });
			this.#degree.set(source, (this.#degree.get(source) ?? 0) + 1);
			this.#degree.set(target, (this.#degree.get(target) ?? 0) + 1);
			if (!before.delete(`${edge.from}\n${edge.to}`)) rewired += 1;
		}
		rewired += before.size;
		this.#groups = groups;
		if (fresh || regrouped > specs.length / 2) this.alpha = 1;
		else if (added + regrouped + rewired > 0) this.alpha = Math.max(this.alpha, 0.35);
	}

	/** Keeps the layout moving while a node is dragged, and lets it settle again afterwards. */
	hold(held: boolean): void {
		this.#held = held;
		if (held) this.alpha = Math.max(this.alpha, ALPHA_HELD);
	}

	/** One step of the simulation. */
	step(): void {
		const { nodes, links } = this;
		const alpha = this.alpha;
		const count = nodes.length;

		for (const { source, target } of links) {
			let dx = target.x + target.vx - source.x - source.vx;
			let dy = target.y + target.vy - source.y - source.vy;
			const distance = Math.hypot(dx, dy) || 0.01;
			const sourceDegree = this.#degree.get(source) ?? 1;
			const targetDegree = this.#degree.get(target) ?? 1;
			// A reference to a hub is one of many and pulls less; the lighter end moves more.
			const pull = ((distance - LINK_LENGTH - source.r - target.r) / distance) * alpha * (0.7 / Math.min(sourceDegree, targetDegree));
			dx *= pull;
			dy *= pull;
			const share = sourceDegree / (sourceDegree + targetDegree);
			target.vx -= dx * share;
			target.vy -= dy * share;
			source.vx += dx * (1 - share);
			source.vy += dy * (1 - share);
		}

		const reach = REPULSION_REACH * REPULSION_REACH;
		for (let i = 0; i < count; i++) {
			const a = nodes[i] as LayoutNode;
			for (let j = i + 1; j < count; j++) {
				const b = nodes[j] as LayoutNode;
				let dx = b.x - a.x;
				let dy = b.y - a.y;
				let squared = dx * dx + dy * dy;
				if (squared > reach) continue;
				if (squared < 0.01) {
					// Two nodes in one place have no direction to part in: give them one that depends only on which they are.
					dx = 0.1 * Math.cos(j * GOLDEN_ANGLE);
					dy = 0.1 * Math.sin(j * GOLDEN_ANGLE);
					squared = 0.01;
				}
				const push = (REPULSION * alpha) / Math.max(squared, 36);
				a.vx -= dx * push;
				a.vy -= dy * push;
				b.vx += dx * push;
				b.vy += dy * push;
				const gap = a.r + b.r + PADDING;
				if (squared < gap * gap) {
					// Overlap is undone whatever the temperature, or a settled layout would hide nodes behind each other.
					const distance = Math.sqrt(squared);
					const apart = ((gap - distance) / distance) * 0.5;
					a.vx -= dx * apart;
					a.vy -= dy * apart;
					b.vx += dx * apart;
					b.vy += dy * apart;
				}
			}
		}

		const centres = Array.from({ length: this.#groups }, () => ({ x: 0, y: 0, n: 0 }));
		for (const node of nodes) {
			const centre = centres[node.group];
			if (!centre) continue;
			centre.x += node.x;
			centre.y += node.y;
			centre.n += 1;
		}
		// Without references only the grouping holds anything together, so it pulls harder.
		const gather = (links.length === 0 ? 0.14 : 0.05) * alpha;
		for (const node of nodes) {
			const centre = centres[node.group];
			if (centre && centre.n > 1) {
				node.vx += (centre.x / centre.n - node.x) * gather;
				node.vy += (centre.y / centre.n - node.y) * gather;
			}
			node.vx -= node.x * CENTRE_PULL * alpha;
			node.vy -= node.y * CENTRE_PULL * alpha;
			if (node.pinned) {
				node.vx = 0;
				node.vy = 0;
				continue;
			}
			node.vx *= DRAG;
			node.vy *= DRAG;
			node.x += node.vx;
			node.y += node.vy;
		}

		this.alpha += ((this.#held ? ALPHA_HELD : 0) - this.alpha) * ALPHA_DECAY;
	}

	/** Steps until settled or until `budgetMs` is spent, so a new graph is first seen arranged rather than exploding. */
	warm(budgetMs: number): void {
		const until = performance.now() + budgetMs;
		while (this.active && !this.#held && performance.now() < until) this.step();
	}
}
