// Layered layout of one function's control-flow graph, as plain numbers and SVG
// path data. Loops are the back edges of a depth-first walk; every other edge
// points down. Edges that skip ranks to the same block and are of the same kind
// share one trunk, so the many error and cleanup exits of a function stay legible.

import type { TirEdgeKind, TirFuncGraph } from "../types";

export const BLOCK_WIDTH = 152;
export const BLOCK_HEIGHT = 42;
const RANK_GAP = 40;
const RANK_PITCH = BLOCK_HEIGHT + RANK_GAP;
const BLOCK_SPACING = 26;
const TRUNK_SPACING = 12;
const PORT_SPACING = 13;
const LANE_SPACING = 12;
const CORNER = 9;

export interface LayoutNode {
  id: number;
  rank: number;
  /** Left edge. */
  x: number;
  /** Top edge. */
  y: number;
}

export interface LayoutEdge {
  from: number;
  to: number;
  kind: TirEdgeKind;
  /** Labels of the TIR edges drawn as this one, such as two union variants with one target. */
  labels: string[];
  back: boolean;
  path: string;
  labelX: number;
  labelY: number;
}

export interface TirLayout {
  nodes: LayoutNode[];
  edges: LayoutEdge[];
  x: number;
  y: number;
  width: number;
  height: number;
}

/** A block, or the point where a trunk crosses a rank. */
interface Vertex {
  block: number | null;
  rank: number;
  width: number;
  x: number;
  up: Link[];
  down: Link[];
}

interface Link {
  vertex: Vertex;
  weight: number;
}

interface Route {
  edge: LayoutEdge;
  /** From the source block down to the target block; just the two blocks for a back edge. */
  via: Vertex[];
  start: number;
  end: number;
  side: 1 | -1;
  lane: number;
}

/** How far along its first curve an edge's label sits; an invoke's error and cleanup exits leave side by side. */
const LABEL_AT: Record<TirEdgeKind, number> = { normal: 0.5, true: 0.5, false: 0.5, variant: 0.5, error: 0.34, cleanup: 0.68 };
/** The pull of links that must never move a block off the main path. */
const YIELD = 0.001;
const WEIGHT: Record<TirEdgeKind, number> = { normal: 4, true: 3, false: 2, variant: 2, error: YIELD, cleanup: YIELD };
const TRUNK_WEIGHT = 8;

export function layoutFunction(fn: Pick<TirFuncGraph, "entry_id" | "blocks" | "edges">): TirLayout {
  const vertices = new Map<number, Vertex>();
  for (const block of fn.blocks) {
    vertices.set(block.id, { block: block.id, rank: 0, width: BLOCK_WIDTH, x: 0, up: [], down: [] });
  }

  const edges = new Map<string, LayoutEdge>();
  const successors = new Map<number, LayoutEdge[]>();
  for (const { from_id: from, to_id: to, kind, label } of fn.edges) {
    if (!vertices.has(from) || !vertices.has(to)) continue;
    const key = `${from}:${to}:${kind}`;
    let edge = edges.get(key);
    if (!edge) {
      edge = { from, to, kind, labels: [], back: false, path: "", labelX: 0, labelY: 0 };
      edges.set(key, edge);
      const list = successors.get(from);
      if (list) list.push(edge);
      else successors.set(from, [edge]);
    }
    if (label && !edge.labels.includes(label)) edge.labels.push(label);
  }

  // Longest path from the entry over everything but back edges.
  const order = topologicalOrder([fn.entry_id, ...vertices.keys()], vertices, successors);
  let depth = 0;
  for (const id of order) {
    const { rank } = vertices.get(id)!;
    depth = Math.max(depth, rank);
    for (const edge of successors.get(id) ?? []) {
      if (!edge.back) vertices.get(edge.to)!.rank = Math.max(vertices.get(edge.to)!.rank, rank + 1);
    }
  }

  const ranks: Vertex[][] = Array.from({ length: depth + 1 }, () => []);
  for (const id of order) ranks[vertices.get(id)!.rank].push(vertices.get(id)!);

  const trunks = new Map<string, Vertex>();
  const routes: Route[] = [];
  for (const edge of edges.values()) {
    const source = vertices.get(edge.from)!;
    const target = vertices.get(edge.to)!;
    const via = [source];
    if (!edge.back) {
      for (let rank = source.rank + 1; rank < target.rank; rank++) {
        const key = `${edge.to}:${edge.kind}:${rank}`;
        let point = trunks.get(key);
        if (!point) {
          point = { block: null, rank, width: 0, x: 0, up: [], down: [] };
          trunks.set(key, point);
          ranks[rank].push(point);
        }
        via.push(point);
      }
    }
    via.push(target);
    if (!edge.back) {
      for (let i = 1; i < via.length; i++) link(via[i - 1], via[i], WEIGHT[edge.kind]);
    }
    routes.push({ edge, via, start: 0, end: 0, side: 1, lane: 0 });
  }

  orderRanks(ranks);
  positionRanks(ranks);
  assignLanes(routes, ranks);
  assignPorts(routes);

  const bounds = { left: Infinity, right: -Infinity };
  const include = (x: number) => {
    bounds.left = Math.min(bounds.left, x);
    bounds.right = Math.max(bounds.right, x);
  };
  const nodes: LayoutNode[] = [];
  for (const vertex of vertices.values()) {
    const x = vertex.x - BLOCK_WIDTH / 2;
    nodes.push({ id: vertex.block!, rank: vertex.rank, x, y: vertex.rank * RANK_PITCH });
    include(x);
    include(x + BLOCK_WIDTH);
  }
  let loops = 0;
  for (const route of routes) {
    if (route.edge.back) {
      drawLoop(route, loops++ % 3);
      include(route.lane);
    } else {
      drawForward(route);
      for (const vertex of route.via) include(vertex.x);
    }
  }
  if (nodes.length === 0) return { nodes, edges: [], x: 0, y: 0, width: 0, height: 0 };
  // Loops leave and enter through the rank gaps, including the ones around the outer ranks.
  const y = -RANK_GAP / 2;
  return {
    nodes,
    edges: routes.map((route) => route.edge),
    x: bounds.left,
    y,
    width: bounds.right - bounds.left,
    height: (depth + 1) * RANK_PITCH,
  };
}

/** Reverse postorder from each root in turn, marking edges to an open ancestor as back edges. */
function topologicalOrder(
  roots: number[],
  vertices: ReadonlyMap<number, Vertex>,
  successors: ReadonlyMap<number, LayoutEdge[]>,
): number[] {
  const open = new Set<number>();
  const done = new Set<number>();
  const postorder: number[] = [];
  for (const root of roots) {
    if (!vertices.has(root) || done.has(root)) continue;
    const stack = [{ id: root, next: 0 }];
    open.add(root);
    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      const edge = successors.get(frame.id)?.[frame.next++];
      if (!edge) {
        stack.pop();
        open.delete(frame.id);
        done.add(frame.id);
        postorder.push(frame.id);
      } else if (open.has(edge.to)) {
        edge.back = true;
      } else if (!done.has(edge.to)) {
        open.add(edge.to);
        stack.push({ id: edge.to, next: 0 });
      }
    }
  }
  return postorder.reverse();
}

function link(above: Vertex, below: Vertex, weight: number): void {
  const known = above.down.find((entry) => entry.vertex === below);
  // A trunk is one line however many edges join it.
  if (known) return;
  const pull = above.block === null && below.block === null ? TRUNK_WEIGHT : weight;
  above.down.push({ vertex: below, weight: pull });
  below.up.push({ vertex: above, weight: pull });
}

/** Barycenter sweeps: each rank is sorted by the mean position of its neighbours. */
function orderRanks(ranks: Vertex[][]): void {
  const position = new Map<Vertex, number>();
  const number = (rank: Vertex[]) => rank.forEach((vertex, index) => position.set(vertex, index));
  ranks.forEach(number);
  const sort = (rank: Vertex[], links: "up" | "down") => {
    const key = new Map<Vertex, number>();
    for (const vertex of rank) {
      let sum = 0;
      for (const { vertex: other } of vertex[links]) sum += position.get(other)!;
      key.set(vertex, vertex[links].length > 0 ? sum / vertex[links].length : position.get(vertex)!);
    }
    rank.sort((a, b) => key.get(a)! - key.get(b)!);
    number(rank);
  };
  for (let sweep = 0; sweep < 6; sweep++) {
    for (let i = 1; i < ranks.length; i++) sort(ranks[i], "up");
    for (let i = ranks.length - 2; i >= 0; i--) sort(ranks[i], "down");
  }
  for (let i = 1; i < ranks.length; i++) sort(ranks[i], "up");
}

function positionRanks(ranks: Vertex[][]): void {
  const gaps = ranks.map((rank) => rank.map((vertex, index) => (index === 0 ? 0 : separation(rank[index - 1], vertex))));
  ranks.forEach((rank, index) => {
    let x = 0;
    rank.forEach((vertex, i) => (vertex.x = x += gaps[index][i]));
    for (const vertex of rank) vertex.x -= x / 2;
  });
  // Only the strongest links pull, so error and cleanup exits never bend the main path.
  const settle = (index: number, side: "up" | "down") => {
    const rank = ranks[index];
    const wanted: number[] = [];
    const weights: number[] = [];
    for (const vertex of rank) {
      const strongest = Math.max(YIELD, ...vertex[side].map((entry) => entry.weight));
      const pulls = vertex[side].filter((entry) => entry.weight === strongest);
      wanted.push(pulls.length > 0 ? pulls.reduce((sum, entry) => sum + entry.vertex.x, 0) / pulls.length : vertex.x);
      weights.push(strongest);
    }
    spread(wanted, weights, gaps[index]).forEach((x, i) => (rank[i].x = x));
  };
  for (let sweep = 0; sweep < 6; sweep++) {
    for (let i = ranks.length - 2; i >= 0; i--) settle(i, "down");
    for (let i = 1; i < ranks.length; i++) settle(i, "up");
  }
}

function separation(left: Vertex, right: Vertex): number {
  const gap = left.block === null || right.block === null ? TRUNK_SPACING : BLOCK_SPACING;
  return (left.width + right.width) / 2 + gap;
}

/**
 * The positions closest to `wanted` (weighted least squares) that keep their
 * order and lie at least `gaps[i]` after their predecessor.
 */
function spread(wanted: number[], weights: number[], gaps: number[]): number[] {
  const runs: { sum: number; weight: number; count: number }[] = [];
  let offset = 0;
  const offsets = gaps.map((gap) => (offset += gap));
  wanted.forEach((x, i) => {
    let run = { sum: (x - offsets[i]) * weights[i], weight: weights[i], count: 1 };
    for (let last = runs.at(-1); last && last.sum / last.weight > run.sum / run.weight; last = runs.at(-1)) {
      run = { sum: last.sum + run.sum, weight: last.weight + run.weight, count: last.count + run.count };
      runs.pop();
    }
    runs.push(run);
  });
  const placed: number[] = [];
  for (const run of runs) {
    for (let i = 0; i < run.count; i++) placed.push(run.sum / run.weight + offsets[placed.length]);
  }
  return placed;
}

/** Gives each loop a vertical lane outside every block of the ranks it spans, short loops innermost. */
function assignLanes(routes: Route[], ranks: Vertex[][]): void {
  const extents = ranks.map((rank) => ({
    left: Math.min(...rank.map((vertex) => vertex.x - vertex.width / 2)),
    right: Math.max(...rank.map((vertex) => vertex.x + vertex.width / 2)),
  }));
  const taken: { side: number; top: number; bottom: number; index: number }[] = [];
  const loops = routes.filter((route) => route.edge.back);
  const length = ({ via }: Route) => via[0].rank - via[1].rank;
  for (const route of loops.sort((a, b) => length(a) - length(b))) {
    const [source, target] = route.via;
    const spanned = extents.slice(target.rank, source.rank + 1);
    const left = Math.min(...spanned.map((extent) => extent.left));
    const right = Math.max(...spanned.map((extent) => extent.right));
    route.side = right - Math.max(source.x, target.x) <= Math.min(source.x, target.x) - left ? 1 : -1;
    const clash = (index: number) =>
      taken.some(
        (lane) =>
          lane.side === route.side && lane.index === index && lane.top <= source.rank && target.rank <= lane.bottom,
      );
    let index = 0;
    while (clash(index)) index++;
    taken.push({ side: route.side, top: target.rank, bottom: source.rank, index });
    const distance = LANE_SPACING * (index + 1);
    route.lane = route.side === 1 ? right + distance : left - distance;
  }
}

/** Chooses where edges meet a block's top and bottom, each as nearly above its next point as fits. */
function assignPorts(routes: Route[]): void {
  interface Port {
    toward: number;
    assign: ((x: number) => void)[];
  }
  const sides = new Map<Vertex, { top: Map<string, Port>; bottom: Map<string, Port> }>();
  const add = (vertex: Vertex, side: "top" | "bottom", key: string, toward: number, assign: (x: number) => void) => {
    let ports = sides.get(vertex);
    if (!ports) sides.set(vertex, (ports = { top: new Map(), bottom: new Map() }));
    const port = ports[side].get(key);
    if (port) port.assign.push(assign);
    else ports[side].set(key, { toward, assign: [assign] });
  };
  for (const route of routes) {
    const { via, edge, lane } = route;
    const source = via[0];
    const target = via[via.length - 1];
    const next = edge.back ? lane : via[1].x;
    const previous = edge.back ? lane : via[via.length - 2].x;
    add(source, "bottom", `${edge.to}:${edge.kind}`, next, (x) => (route.start = x));
    // Edges of one trunk arrive together.
    const arrival = !edge.back && via.length > 2 ? edge.kind : `${edge.from}:${edge.kind}`;
    add(target, "top", arrival, previous, (x) => (route.end = x));
  }
  const reach = BLOCK_WIDTH / 2 - 12;
  for (const [vertex, { top, bottom }] of sides) {
    for (const side of [top, bottom]) {
      const ports = [...side.values()].sort((a, b) => a.toward - b.toward);
      const pitch = Math.min(PORT_SPACING, (2 * reach) / Math.max(1, ports.length - 1));
      const wanted = ports.map((port) => Math.max(-reach, Math.min(reach, port.toward - vertex.x)));
      const placed = spread(wanted, ports.map(() => 1), ports.map((_, i) => (i === 0 ? 0 : pitch)));
      // A crowded side can push its outermost ports past the corners.
      const shift = Math.max(0, -reach - placed[0]) - Math.max(0, placed[placed.length - 1] - reach);
      ports.forEach((port, i) => port.assign.forEach((assign) => assign(vertex.x + placed[i] + shift)));
    }
  }
}

const fixed = (value: number) => String(Math.round(value * 10) / 10);

function drawForward({ edge, via, start, end }: Route): void {
  let x = start;
  let y = via[0].rank * RANK_PITCH + BLOCK_HEIGHT;
  let path = `M${fixed(x)} ${fixed(y)}`;
  const curve = (toX: number, toY: number) => {
    const middle = fixed((y + toY) / 2);
    path += `C${fixed(x)} ${middle} ${fixed(toX)} ${middle} ${fixed(toX)} ${fixed(toY)}`;
    x = toX;
    y = toY;
  };
  for (const [index, vertex] of via.entries()) {
    if (index === 0) continue;
    const top = vertex.rank * RANK_PITCH;
    const nextX = index === via.length - 1 ? end : vertex.x;
    if (index === 1) {
      const t = LABEL_AT[edge.kind];
      edge.labelX = x + (nextX - x) * t * t * (3 - 2 * t);
      edge.labelY = y + (top - y) * t * (1.5 - 1.5 * t + t * t);
    }
    curve(nextX, top);
    if (index < via.length - 1) {
      y = top + BLOCK_HEIGHT;
      path += `V${fixed(y)}`;
    }
  }
  edge.path = path;
}

/** Out below the source, along its rank gap, up the lane and in above the target. */
function drawLoop({ edge, via, start, end, side, lane }: Route, stagger: number): void {
  const bottom = via[0].rank * RANK_PITCH + BLOCK_HEIGHT;
  const top = via[1].rank * RANK_PITCH;
  const out = bottom + CORNER + 3 + stagger * 2;
  const into = top - CORNER - 6 - stagger * 2;
  const r = CORNER;
  // The lane lies on `side` of both ports, so all four corners turn the same way.
  edge.path =
    `M${fixed(start)} ${fixed(bottom)}V${fixed(out - r)}Q${fixed(start)} ${fixed(out)} ${fixed(start + side * r)} ${fixed(out)}` +
    `H${fixed(lane - side * r)}Q${fixed(lane)} ${fixed(out)} ${fixed(lane)} ${fixed(out - r)}` +
    `V${fixed(into + r)}Q${fixed(lane)} ${fixed(into)} ${fixed(lane - side * r)} ${fixed(into)}` +
    `H${fixed(end + side * r)}Q${fixed(end)} ${fixed(into)} ${fixed(end)} ${fixed(into + r)}V${fixed(top)}`;
  edge.labelX = lane;
  edge.labelY = (bottom + top) / 2;
}
