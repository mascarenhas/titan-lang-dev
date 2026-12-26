// The desktop TIR graph: one function's control flow as a pannable SVG, with the
// selected block's SSA dump beside it. Loaded only when the graph is first shown.
import { copy } from "../content/copy";
import type {
  Diagnostic,
  Span,
  TirBlockInfo,
  TirEdgeKind,
  TirFuncGraph,
  TirHomeCounts,
  TirInspection,
  TirSpan,
} from "../types";
import { el } from "./dom";
import { formatBytes } from "./format";
import { appliedRewrites, matchBlock } from "./tir-compare";
import { tirTokens } from "./tir-dump";
import { BLOCK_HEIGHT, BLOCK_WIDTH, layoutFunction, type LayoutEdge, type LayoutNode, type TirLayout } from "./tir-layout";

const text = copy.inspect.tir;
const EDGE_KINDS: TirEdgeKind[] = ["normal", "true", "false", "variant", "error", "cleanup"];
const HOME_KINDS: (keyof TirHomeCounts)[] = ["stable_local", "root_slot", "recovery_field", "cell", "tail", "foreign_auto"];
const MAX_SCALE = 2.5;
/** Below this scale a first view starts at the entry block instead of shrinking the whole graph. */
const LEGIBLE_SCALE = 0.75;
/** Block text is hidden below this scale; it could not be read. */
const FAR_SCALE = 0.4;
const VIEW_MARGIN = 14;
/** Keeps the lowest blocks clear of the legend and zoom controls. */
const VIEW_MARGIN_BOTTOM = 38;
/** Longer dumps (large constant tables) are shown without colours. */
const HIGHLIGHT_LIMIT = 150_000;
const SUMMARY_LENGTH = 23;
const LABEL_LENGTH = 24;

type Phase = "semantic" | "physical";
type DumpScope = "block" | "function";
type Policy = "unoptimized" | "optimized";

export interface TirVisualizerHooks {
  selectModule(name: string): void;
  selectOptimize(optimize: boolean): void;
  openSpan(span: TirSpan): void;
  locate(at: Span): TirSpan;
  hasFile(path: string): boolean;
}

export interface TirVisualizer {
  show(result: TirInspection): void;
  /** Marks a request in flight; the graph on screen, if any, stays readable. */
  setBusy(busy: boolean): void;
  fail(message: string, diagnostics?: readonly Diagnostic[]): void;
  clear(): void;
}

interface DrawnBlock {
  info: TirBlockInfo;
  node: LayoutNode;
  element: SVGGElement;
  edges: DrawnEdge[];
}

interface DrawnEdge {
  edge: LayoutEdge;
  element: SVGGElement;
}

function svg<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attributes: Record<string, string | number>,
  ...children: (Node | string)[]
): SVGElementTagNameMap[K] {
  const element = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, String(value));
  element.append(...children);
  return element;
}

function clip(value: string, length: number): string {
  return value.length > length ? `${value.slice(0, length - 1)}…` : value;
}

/** A function readable at a glance: the first of 6 to 32 blocks, else the one with the most blocks. */
export function defaultFunction(functions: readonly TirFuncGraph[]): TirFuncGraph | undefined {
  const named = functions.filter((fn) => fn.role !== "init");
  return (
    named.find((fn) => fn.blocks.length >= 6 && fn.blocks.length <= 32) ??
    named.reduce<TirFuncGraph | undefined>((best, fn) => (best && best.blocks.length >= fn.blocks.length ? best : fn), undefined) ??
    functions[0]
  );
}

export function createTirVisualizer(host: HTMLElement, hooks: TirVisualizerHooks): TirVisualizer {
  let result: TirInspection | null = null;
  let phase: Phase = "semantic";
  let scope: DumpScope = "block";
  let fn: TirFuncGraph | null = null;
  /** The function last shown in this module, found again after a phase change, an edit or an error. */
  let chosen: Pick<TirFuncGraph, "name" | "role"> | null = null;
  let layout: TirLayout | null = null;
  let selected: DrawnBlock | null = null;
  /** Modules this project has listed or been asked for, with their files; the compiler lists only those that check. */
  const known = new Map<string, readonly string[]>();
  const blocks = new Map<number, DrawnBlock>();
  let edges: DrawnEdge[] = [];
  let lit: SVGGElement[] = [];
  const size = { width: 0, height: 0 };
  /** `keep` is what resizing the pane preserves: the first view, the whole graph, or the user's own pan and zoom. */
  const view: { x: number; y: number; scale: number; keep: "frame" | "fit" | "place" } = { x: 0, y: 0, scale: 1, keep: "frame" };

  // -------------------------------------------------------------------------
  // Frame

  const modulePicker = el("select", { class: "pg-tir-select", "aria-label": text.module, title: text.module });
  const functionPicker = el("select", {
    class: "pg-tir-select pg-tir-select--function",
    "aria-label": text.function,
    title: text.function,
  });
  const phases = toggle<Phase>(text.phase, [["semantic", text.semantic], ["physical", text.physical]], (next) => {
    phase = next;
    phases.set(phase);
    if (result?.tlb) showFunction(sameFunction(), true);
  });

  // The current choice, which the graph on screen may not show yet.
  const policies = toggle<Policy>(text.optimizer, [["unoptimized", text.unoptimized], ["optimized", text.optimized]], (next) => {
    policies.set(next);
    hooks.selectOptimize(next === "optimized");
  });
  policies.set("optimized");
  policies.element.title = text.optimizer;
  policies.element.hidden = true;

  const scene = svg("g", {});
  const canvas = svg(
    "svg",
    { class: "pg-tir-canvas", tabindex: 0, role: "listbox", "aria-describedby": "pg-tir-keys" },
    svg("defs", {}, ...EDGE_KINDS.map(arrowhead)),
    scene,
  );
  const legend = el("div", { class: "pg-tir-legend", "aria-hidden": "true" });
  const scale = el("span", { class: "pg-tir-scale" });
  const zoom = el(
    "div",
    { class: "pg-tir-zoom", role: "group", "aria-label": text.zoom },
    button("−", text.zoomOut, () => zoomBy(1 / 1.25)),
    scale,
    button("+", text.zoomIn, () => zoomBy(1.25)),
    button(text.fit, text.fitHint, () => fitAll()),
  );
  const status = el("div", { class: "pg-tir-status" });

  const scopes = toggle<DumpScope>(text.dump, [["block", ""], ["function", text.function]], (next) => {
    scope = next;
    renderRail();
  });
  const source = el("button", { type: "button", class: "pg-tir-source" });
  const dump = el("pre", { class: "pg-tir-dump", tabindex: "0" });
  const homes = el("div", { class: "pg-tir-homes" });
  const telemetry = el("div", { class: "pg-tir-telemetry" });

  host.replaceChildren(
    el(
      "div",
      { class: "pg-tir-controls" },
      modulePicker,
      functionPicker,
      el("div", { class: "pg-tir-views" }, phases.element, policies.element),
    ),
    el(
      "div",
      { class: "pg-tir-body" },
      el(
        "div",
        { class: "pg-tir-stage" },
        canvas,
        legend,
        zoom,
        el("span", { class: "pg-sr-only", id: "pg-tir-keys" }, text.keys),
      ),
      el(
        "div",
        { class: "pg-tir-rail" },
        el("div", { class: "pg-tir-rail-head" }, scopes.element, el("span", { class: "pg-spacer" }), source),
        dump,
        homes,
      ),
      status,
    ),
    telemetry,
  );

  modulePicker.addEventListener("change", () => hooks.selectModule(modulePicker.value));
  functionPicker.addEventListener("change", () => {
    const next = result?.[phase][Number(functionPicker.value)];
    if (next) showFunction(next, false);
  });
  source.addEventListener("click", () => openSource());

  // -------------------------------------------------------------------------
  // Selection of module, function and block

  function sameFunction(): TirFuncGraph | undefined {
    return result?.[phase].find((candidate) => candidate.name === chosen?.name && candidate.role === chosen.role);
  }

  function renderModules(): void {
    const modules = new Map(result?.modules.map((module) => [module.name, module.paths]));
    const current = result?.module_name ?? "";
    for (const [name, paths] of modules) known.set(name, paths);
    if (current && !known.has(current)) known.set(current, []);
    const failing = result?.diagnostics.some((diagnostic) => diagnostic.severity === "error") ?? false;
    const names = [...known]
      .filter(([name, paths]) => modules.has(name) || name === current || (failing && paths.every(hooks.hasFile)))
      .map(([name]) => name)
      .sort();
    modulePicker.replaceChildren(
      ...names.map((name) =>
        el(
          "option",
          { value: name, title: known.get(name)?.join(", "), selected: name === current },
          modules.has(name) ? name : text.broken(name),
        ),
      ),
    );
    // A picker showing a module that is not the current one could never choose it.
    if (!current) modulePicker.selectedIndex = -1;
    modulePicker.disabled = names.length === 0;
  }

  /** `keptBlock` is the block to select, by default the one with the ID of the selected block. */
  function showFunction(
    next: TirFuncGraph | undefined,
    keepView: boolean,
    keptBlock = keepView && next && fn ? selected?.info.id : undefined,
  ): void {
    const functions = result?.[phase] ?? [];
    if (keptBlock === undefined) view.keep = "frame";
    fn = next ?? defaultFunction(functions) ?? null;
    chosen = fn;
    functionPicker.replaceChildren(
      ...functions.map((candidate, index) =>
        el(
          "option",
          { value: index, selected: candidate === fn },
          text.functionOption(candidate.name, candidate.blocks.length, candidate.inst_total),
        ),
      ),
    );
    functionPicker.disabled = functions.length === 0;
    drawGraph();
    select(fn && (blocks.get(keptBlock ?? fn.entry_id) ?? blocks.get(fn.entry_id) ?? null));
    renderView();
    renderHomes();
  }

  function select(block: DrawnBlock | null): void {
    if (selected) {
      selected.element.setAttribute("aria-selected", "false");
      for (const { element } of selected.edges) element.classList.remove("is-near");
    }
    selected = block;
    if (block) {
      block.element.setAttribute("aria-selected", "true");
      canvas.setAttribute("aria-activedescendant", block.element.id);
      for (const { element } of block.edges) element.classList.add("is-near");
    } else {
      canvas.removeAttribute("aria-activedescendant");
    }
    renderRail();
  }

  function openSource(): void {
    const span = scope === "function" ? fn?.span : (selected?.info.span ?? fn?.span);
    if (span) hooks.openSpan(span);
  }

  // -------------------------------------------------------------------------
  // Graph

  function drawGraph(): void {
    blocks.clear();
    edges = [];
    lit = [];
    selected = null;
    canvas.removeAttribute("data-lit");
    if (!fn) {
      layout = null;
      scene.replaceChildren();
      legend.replaceChildren();
      return;
    }
    layout = layoutFunction(fn);
    canvas.setAttribute("aria-label", text.graphLabel(fn.name, fn.blocks.length));
    const positions = new Map(layout.nodes.map((node) => [node.id, node]));
    for (const info of fn.blocks) {
      const node = positions.get(info.id)!;
      blocks.set(info.id, { info, node, element: drawBlock(info, node, info.id === fn.entry_id), edges: [] });
    }
    for (const edge of layout.edges) {
      const drawn = { edge, element: drawEdge(edge, edges.length) };
      edges.push(drawn);
      blocks.get(edge.from)!.edges.push(drawn);
      if (edge.to !== edge.from) blocks.get(edge.to)!.edges.push(drawn);
    }
    scene.replaceChildren(
      svg("g", { "aria-hidden": "true" }, ...edges.map(({ element }) => element)),
      svg("g", {}, ...[...blocks.values()].map(({ element }) => element)),
    );
    const kinds = new Set(layout.edges.map((edge) => edge.kind));
    legend.replaceChildren(
      ...EDGE_KINDS.filter((kind) => kinds.has(kind)).map((kind) => el("span", { "data-kind": kind }, text.edges[kind])),
    );
  }

  function drawBlock(info: TirBlockInfo, node: LayoutNode, entry: boolean): SVGGElement {
    const counts = [text.instructions(info.insts), info.params > 0 ? text.parametersShort(info.params) : ""];
    const badge = entry ? text.entry : info.scope_id > 0 ? `r${info.scope_id}` : "";
    const title = [
      `b${info.id}`,
      ...(badge ? [badge] : []),
      text.instructions(info.insts),
      ...(info.params > 0 ? [text.parameters(info.params)] : []),
      info.term_summary,
    ].join(" · ");
    return svg(
      "g",
      {
        class: "pg-tir-block",
        id: `pg-tir-b${info.id}`,
        role: "option",
        "aria-selected": "false",
        "aria-label": title,
        "data-block": info.id,
        "data-term": info.term_kind,
        transform: `translate(${node.x} ${node.y})`,
      },
      svg("title", {}, title),
      svg("rect", { class: "pg-tir-card", width: BLOCK_WIDTH, height: BLOCK_HEIGHT, rx: 5 }),
      svg("rect", { class: "pg-tir-term", x: 4, y: 7, width: 2.5, height: BLOCK_HEIGHT - 14, rx: 1.25 }),
      svg(
        "text",
        { x: 13, y: 17 },
        svg("tspan", { class: "pg-tir-id" }, `b${info.id}`),
        svg("tspan", { class: "pg-tir-count", dx: 6 }, counts.filter(Boolean).join(" · ")),
      ),
      svg("text", { class: "pg-tir-badge", x: BLOCK_WIDTH - 9, y: 17, "text-anchor": "end" }, badge),
      svg("text", { class: "pg-tir-summary", x: 13, y: 33 }, clip(info.term_summary, SUMMARY_LENGTH)),
    );
  }

  function drawEdge(edge: LayoutEdge, index: number): SVGGElement {
    // `ok` on every call would only repeat what the line already says.
    const labels = edge.labels.filter((label) => label !== "ok").join(", ");
    const element = svg(
      "g",
      { class: "pg-tir-edge", "data-edge": index, "data-kind": edge.kind },
      svg("title", {}, [`b${edge.from} → b${edge.to}`, text.edges[edge.kind], ...edge.labels].join(" · ")),
      svg("path", { class: "pg-tir-hit", d: edge.path }),
      svg("path", { class: "pg-tir-line", d: edge.path, "marker-end": `url(#pg-tir-arrow-${edge.kind})` }),
    );
    if (edge.back) element.setAttribute("data-back", "");
    if (labels) {
      element.append(
        svg("text", { x: edge.labelX, y: edge.labelY + 3, "text-anchor": "middle" }, clip(labels, LABEL_LENGTH)),
      );
    }
    return element;
  }

  /** Emphasises a hovered block with its edges and neighbours, or an edge with its ends. */
  function light(target: Element | null): void {
    for (const element of lit) element.classList.remove("is-lit");
    lit = [];
    const block = blocks.get(Number(target?.getAttribute("data-block")));
    const edge = edges[Number(target?.getAttribute("data-edge") ?? -1)];
    const near = block ? block.edges : edge ? [edge] : [];
    if (block) lit.push(block.element);
    for (const { edge: line, element } of near) {
      lit.push(element, blocks.get(line.from)!.element, blocks.get(line.to)!.element);
    }
    for (const element of lit) element.classList.add("is-lit");
    canvas.toggleAttribute("data-lit", lit.length > 0);
  }

  // -------------------------------------------------------------------------
  // Pan, zoom and keyboard

  function applyView(): void {
    scene.setAttribute("transform", `translate(${view.x} ${view.y}) scale(${view.scale})`);
    canvas.toggleAttribute("data-far", view.scale < FAR_SCALE);
    scale.textContent = `${Math.max(1, Math.round(view.scale * 100))}%`;
  }

  function renderView(): void {
    if (view.keep === "frame") frame();
    else if (view.keep === "fit") fit();
    else applyView();
  }

  function fitAll(): void {
    view.keep = "fit";
    fit();
  }

  function fitScale(): number {
    if (!layout) return 1;
    const width = (size.width - 2 * VIEW_MARGIN) / layout.width;
    const height = (size.height - VIEW_MARGIN - VIEW_MARGIN_BOTTOM) / layout.height;
    return Math.max(0.001, Math.min(width, height, 1));
  }

  function fit(): void {
    if (!layout || size.width === 0) return;
    view.scale = fitScale();
    view.x = size.width / 2 - (layout.x + layout.width / 2) * view.scale;
    view.y = (size.height + VIEW_MARGIN - VIEW_MARGIN_BOTTOM) / 2 - (layout.y + layout.height / 2) * view.scale;
    applyView();
  }

  /** The first view of a function: all of it when legible, else the selected block at a readable size. */
  function frame(): void {
    if (!layout || size.width === 0) return;
    fit();
    if (view.scale >= LEGIBLE_SCALE || !selected) return;
    view.scale = Math.min(1, Math.max(LEGIBLE_SCALE, (size.width - 2 * VIEW_MARGIN) / layout.width));
    view.x = size.width / 2 - (selected.node.x + BLOCK_WIDTH / 2) * view.scale;
    view.y = VIEW_MARGIN - selected.node.y * view.scale;
    if (selected.node.rank > 0) view.y += size.height / 3;
    applyView();
  }

  function zoomBy(factor: number, x = size.width / 2, y = size.height / 2): void {
    if (!layout) return;
    const next = Math.min(MAX_SCALE, Math.max(Math.min(0.1, fitScale()), view.scale * factor));
    const ratio = next / view.scale;
    view.x = x - (x - view.x) * ratio;
    view.y = y - (y - view.y) * ratio;
    view.scale = next;
    view.keep = "place";
    applyView();
  }

  function reveal({ node }: DrawnBlock): void {
    const left = view.x + node.x * view.scale;
    const top = view.y + node.y * view.scale;
    const right = left + BLOCK_WIDTH * view.scale;
    const bottom = top + BLOCK_HEIGHT * view.scale;
    const shiftX = left < VIEW_MARGIN ? VIEW_MARGIN - left : Math.min(0, size.width - VIEW_MARGIN - right);
    const shiftY = top < VIEW_MARGIN ? VIEW_MARGIN - top : Math.min(0, size.height - VIEW_MARGIN_BOTTOM - bottom);
    if (shiftX === 0 && shiftY === 0) return;
    view.x += shiftX;
    view.y += shiftY;
    view.keep = "place";
    applyView();
  }

  /** The block an arrow key leads to: along an edge vertically, within the rank horizontally. */
  function neighbour(from: DrawnBlock, key: string): DrawnBlock | undefined {
    const distance = (block: DrawnBlock) => Math.abs(block.node.x - from.node.x);
    const nearest = (candidates: DrawnBlock[]) =>
      candidates.reduce<DrawnBlock | undefined>(
        (best, block) => (best && distance(best) <= distance(block) ? best : block),
        undefined,
      );
    if (key === "ArrowLeft" || key === "ArrowRight") {
      const direction = key === "ArrowLeft" ? -1 : 1;
      return nearest(
        [...blocks.values()].filter(
          (block) => block.node.rank === from.node.rank && (block.node.x - from.node.x) * direction > 0,
        ),
      );
    }
    const down = key === "ArrowDown";
    const linked = from.edges
      .filter(({ edge }) => !edge.back && (down ? edge.from : edge.to) === from.info.id)
      .map(({ edge }) => blocks.get(down ? edge.to : edge.from)!);
    const closest = Math.min(...linked.map((block) => Math.abs(block.node.rank - from.node.rank)));
    return nearest(linked.filter((block) => Math.abs(block.node.rank - from.node.rank) === closest));
  }

  let drag: { x: number; y: number; moved: boolean } | null = null;
  let dragged = false;
  canvas.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    drag = { x: event.clientX, y: event.clientY, moved: false };
    dragged = false;
  });
  canvas.addEventListener("pointermove", (event) => {
    // The button may have been released outside before the drag began.
    if (event.buttons === 0) drag = null;
    if (!drag) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (!drag.moved) {
      if (Math.hypot(dx, dy) < 4) return;
      drag.moved = dragged = true;
      canvas.setPointerCapture(event.pointerId);
      canvas.setAttribute("data-dragging", "");
    }
    drag.x = event.clientX;
    drag.y = event.clientY;
    view.x += dx;
    view.y += dy;
    view.keep = "place";
    applyView();
  });
  for (const type of ["pointerup", "pointercancel"] as const) {
    canvas.addEventListener(type, () => {
      drag = null;
      canvas.removeAttribute("data-dragging");
    });
  }
  canvas.addEventListener("pointerover", (event) => {
    if (!drag) light((event.target as Element).closest("[data-block], [data-edge]"));
  });
  canvas.addEventListener("pointerleave", () => light(null));
  const blockAt = (event: MouseEvent) =>
    blocks.get(Number((event.target as Element).closest("[data-block]")?.getAttribute("data-block")));
  canvas.addEventListener("click", (event) => {
    const block = blockAt(event);
    if (dragged || !block) return;
    setScope("block");
    select(block);
  });
  canvas.addEventListener("dblclick", (event) => {
    if (blockAt(event)?.info.span) openSource();
  });
  canvas.addEventListener(
    "wheel",
    (event) => {
      event.preventDefault();
      const bounds = canvas.getBoundingClientRect();
      const pixels = event.deltaY * (event.deltaMode === WheelEvent.DOM_DELTA_PIXEL ? 1 : 16);
      zoomBy(Math.exp(-pixels * 0.0016), event.clientX - bounds.left, event.clientY - bounds.top);
    },
    { passive: false },
  );
  canvas.addEventListener("keydown", (event) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === "+" || event.key === "=") zoomBy(1.25);
    else if (event.key === "-") zoomBy(1 / 1.25);
    else if (event.key === "0") fitAll();
    else if (event.key === "Enter") openSource();
    else if (event.key === "Home" || event.key.startsWith("Arrow")) {
      const next = event.key === "Home" ? fn && blocks.get(fn.entry_id) : selected && neighbour(selected, event.key);
      if (next) {
        setScope("block");
        select(next);
        reveal(next);
      }
    } else return;
    event.preventDefault();
  });

  new ResizeObserver(([entry]) => {
    const { width, height } = entry.contentRect;
    if (width === 0 || height === 0) return;
    view.x += (width - size.width) / 2;
    view.y += (height - size.height) / 2;
    size.width = width;
    size.height = height;
    renderView();
  }).observe(canvas);

  // -------------------------------------------------------------------------
  // Detail rail and telemetry

  function setScope(next: DumpScope): void {
    scope = next;
    scopes.set(scope);
  }

  function renderRail(): void {
    const block = selected?.info;
    const blockLabel = text.block(block ? `b${block.id}` : "");
    scopes.set(scope);
    scopes.label("block", blockLabel);
    const code = scope === "function" ? (fn?.dump ?? "") : (block?.dump ?? "");
    if (code.length > HIGHLIGHT_LIMIT) {
      dump.textContent = code;
    } else {
      dump.replaceChildren(
        ...tirTokens(code).map(([kind, value]) => (kind ? el("span", { class: `pg-tir-${kind}-token` }, value) : value)),
      );
    }
    dump.scrollTo(0, 0);
    dump.setAttribute("aria-label", scope === "function" ? text.functionDump(fn?.name ?? "") : blockLabel);
    const span = scope === "function" ? fn?.span : (block?.span ?? fn?.span);
    source.hidden = !span;
    if (span) {
      source.textContent = `${span.path}:${span.line}`;
      source.title = span.from === undefined ? text.openGenerated : text.openSource;
    }
  }

  function renderHomes(): void {
    if (!fn) {
      homes.replaceChildren();
      return;
    }
    const counts = fn.homes;
    homes.replaceChildren(
      el("span", { class: "pg-tir-homes-total" }, text.homes(counts.total)),
      ...HOME_KINDS.filter((kind) => counts[kind] > 0).map((kind) =>
        el("span", { class: "pg-tir-home" }, `${kind} `, el("b", {}, String(counts[kind]))),
      ),
      el("span", { class: "pg-spacer" }),
      el("span", {}, `${text.regions(fn.regions)} · ${text.instructions(fn.inst_total)}`),
    );
  }

  function renderTelemetry(): void {
    if (!result?.tlb) {
      telemetry.replaceChildren();
      return;
    }
    const { timings, tlb, diagnostics, can_optimize, optimized, opt_ms, opt_stats } = result;
    const stages = { ...timings, opt_ms };
    const rewrites = appliedRewrites(opt_stats, text.rewrites);
    telemetry.replaceChildren(
      ...(["snapshot", "lower", "verify", ...(optimized ? ["opt" as const] : []), "physical", "llvm"] as const).map((stage) => {
        const ms = stages[`${stage}_ms`];
        const value = el("b", {}, ms < 10 ? ms.toFixed(1) : String(Math.round(ms)));
        return el("span", {}, `${text.stages[stage]} `, value, stage === "llvm" ? " ms" : "");
      }),
      el("span", { class: "pg-tir-telemetry-break", "aria-hidden": "true" }),
      el("span", {}, "TLB1 ", el("b", {}, formatBytes(tlb.bytes))),
      ...(["functions", "blocks", "values", "dwarf_nodes", "commands"] as const).map((name) =>
        el("span", {}, el("b", {}, tlb[name].toLocaleString("en")), ` ${text.tlb[name]}`),
      ),
      // The graph is good, but another module did not check.
      ...(diagnostics.length > 0 ? [el("span", { class: "pg-tir-elsewhere" }, text.elsewhere(diagnostics.length))] : []),
      // Present in both views, so that switching keeps the size of the graph.
      ...(can_optimize
        ? [
            el("span", { class: "pg-tir-telemetry-break", "aria-hidden": "true" }),
            el(
              "span",
              { class: "pg-tir-rewrites", title: text.rewritesHint },
              ...(rewrites.length > 0
                ? rewrites.map(([count, label]) => el("span", { class: "pg-tir-home" }, el("b", {}, count.toLocaleString("en")), ` ${label}`))
                : [optimized ? text.noRewrites : text.optimizerOff]),
            ),
          ]
        : []),
    );
  }

  /** Replaces the graph area with a message, or clears it. */
  function setStatus(state: "busy" | "refreshing" | "problem" | null, ...children: (Node | string)[]): void {
    status.hidden = state === null;
    status.dataset.state = state ?? "";
    status.replaceChildren(...children);
    host.toggleAttribute("data-covered", state === "busy" || state === "problem");
    host.setAttribute("aria-busy", String(state === "busy" || state === "refreshing"));
  }

  function showProblems(title: string, diagnostics: readonly Diagnostic[] = []): void {
    fn = null;
    drawGraph();
    select(null);
    functionPicker.replaceChildren();
    functionPicker.disabled = true;
    renderHomes();
    renderTelemetry();
    const rows = diagnostics.map((diagnostic) => {
      const span = diagnostic.at && hooks.locate(diagnostic.at);
      const message = el("span", { class: "pg-problem-msg" }, diagnostic.message);
      if (!span) return el("li", {}, message);
      const row = el(
        "button",
        { type: "button", title: text.openSource },
        message,
        el("span", { class: "pg-problem-loc" }, `${span.path}:${span.line}:${span.col}`),
      );
      row.addEventListener("click", () => hooks.openSpan(span));
      return el("li", {}, row);
    });
    setStatus("problem", el("p", { role: "status" }, title), ...(rows.length > 0 ? [el("ul", {}, ...rows)] : []));
  }

  return {
    show(next) {
      const before = result?.module_name === next.module_name && result.optimized !== next.optimized ? selected?.info : undefined;
      if (result?.module_name !== next.module_name) chosen = null;
      result = next;
      renderModules();
      policies.element.hidden = !next.can_optimize;
      if (!next.tlb) {
        const errors = next.diagnostics.filter((diagnostic) => diagnostic.severity === "error");
        showProblems(errors.length > 0 ? text.failed(next.module_name) : text.empty, errors);
        return;
      }
      if (next.semantic.length === 0) {
        showProblems(text.noFunctions(next.module_name));
        return;
      }
      setStatus(null);
      const same = sameFunction();
      if (before && same) {
        showFunction(same, true, matchBlock(before, same.blocks)?.id ?? same.entry_id);
        // The rewritten graph has another shape, so the user's own view may miss the block.
        if (view.keep === "place" && selected) reveal(selected);
      } else {
        showFunction(same, true);
      }
      renderTelemetry();
    },
    setBusy(busy) {
      if (!busy) {
        renderModules();
        if (fn) setStatus(null);
        return;
      }
      const spinner = el("span", { class: "pg-run-spinner", "aria-hidden": "true" });
      setStatus(fn ? "refreshing" : "busy", el("p", { role: "status" }, spinner, ` ${text.lowering}`));
    },
    fail(message, diagnostics = []) {
      if (result) result = { ...result, tlb: null, semantic: [], physical: [] };
      showProblems(message, diagnostics);
    },
    clear() {
      result = null;
      known.clear();
      fn = null;
      chosen = null;
      drawGraph();
      renderModules();
      functionPicker.replaceChildren();
      renderRail();
      renderHomes();
      renderTelemetry();
      setScope("block");
    },
  };
}

function button(label: string, title: string, action: () => void): HTMLButtonElement {
  const element = el("button", { type: "button", title, "aria-label": title }, label);
  element.addEventListener("click", action);
  return element;
}

/** Two joined buttons of which one is pressed. */
function toggle<T extends string>(label: string, choices: [T, string][], choose: (value: T) => void) {
  const buttons = choices.map(([value, name]) => {
    const element = el("button", { type: "button", "aria-pressed": String(value === choices[0][0]) }, name);
    element.addEventListener("click", () => choose(value));
    return [value, element] as const;
  });
  return {
    element: el("div", { class: "pg-tir-toggle", role: "group", "aria-label": label }, ...buttons.map(([, element]) => element)),
    set(value: T) {
      for (const [name, element] of buttons) element.setAttribute("aria-pressed", String(name === value));
    },
    label(value: T, name: string) {
      for (const [candidate, element] of buttons) if (candidate === value) element.textContent = name;
    },
  };
}

function arrowhead(kind: TirEdgeKind): SVGMarkerElement {
  return svg(
    "marker",
    {
      id: `pg-tir-arrow-${kind}`,
      class: "pg-tir-arrow",
      "data-kind": kind,
      viewBox: "0 0 8 8",
      refX: 7.5,
      refY: 4,
      markerWidth: 7,
      markerHeight: 7,
      markerUnits: "userSpaceOnUse",
      orient: "auto",
    },
    svg("path", { d: "M0 0.8L8 4L0 7.2z" }),
  );
}
