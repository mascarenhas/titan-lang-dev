// Inspect: on wide layouts the project's SSA TIR graphs, and everywhere the
// ABI 3 TLB\1 IR unit sizes and provider links emitted by titanc, plus the
// linked image's real Wasm section sizes.
import { copy } from "../content/copy";
import type { Build, Emit, EngineRequestError, Span, TirInspection, TirSpan } from "../types";
import { el, part } from "./dom";
import { formatBytes, formatMiB } from "./format";
import type { TirVisualizer } from "./tir-visualizer";

const SECTION_COLORS = [
  "var(--pg-seg-compile)",
  "var(--pg-seg-check)",
  "var(--pg-seg-run)",
  "var(--pg-seg-link)",
  "var(--syntax-special)",
  "var(--accent-sage-dim)",
  "var(--ink-faint)",
];

type InspectView = "tir" | "units";

export interface InspectHooks {
  download(): void;
  /** Narrow layouts have only the units view. */
  compact(): boolean;
  revision(): number;
  /** Lowers `module` of the current project; null while the compiler is still loading. */
  inspectTir(module: string | undefined, optimize: boolean): Promise<{ revision: number; result: TirInspection } | null>;
  openSpan(span: TirSpan): void;
  locate(at: Span): TirSpan;
  hasFile(path: string): boolean;
  viewChanged(): void;
}

export interface InspectController {
  showEmit(emit: Emit | null): void;
  showBuild(build: Build | null): void;
  /** Labels the shown graph or emit summary, and the Wasm image, as coming from an earlier revision. */
  setStale(emit: boolean, build: boolean): void;
  view(): InspectView;
  /** Brings the graph to the current revision; call only while it is on screen. */
  refreshTir(): void;
  /** Like `refreshTir`, but leaves a graph that is already shown for the user to refresh. */
  replaceMissingTir(): void;
  /** Drops the graph and the chosen module of a project that is being replaced. */
  clearTir(): void;
}

/** What the visualizer shows, and the revision it was lowered from. */
interface ShownTir {
  revision: number;
  module: string;
  /** The choice it was requested with, even if the toolchain cannot optimize. */
  optimize: boolean;
  graph: boolean;
}

export function createInspect(root: HTMLElement, hooks: InspectHooks): InspectController {
  const hint = part(root, "inspect-hint");
  const empty = part(root, "inspect-empty");
  const unitsEl = part(root, "inspect-units");
  const wasm = part(root, "inspect-wasm");
  const stale = part(root, "inspect-stale");
  const refresh = part<HTMLButtonElement>(root, "inspect-refresh");
  const tirHost = part(root, "inspect-tir");
  let chosenView: InspectView = "tir";
  let emitStale = false;
  let buildStale = false;
  let emit: Emit | null = null;

  let visualizer: TirVisualizer | null = null;
  let module: string | undefined;
  let optimize = true;
  let shown: ShownTir | null = null;
  let request: { revision: number; optimize: boolean } | null = null;

  const view = (): InspectView => (hooks.compact() ? "units" : chosenView);

  function renderStale() {
    const tirStale = shown !== null && shown.graph && shown.revision !== hooks.revision();
    stale.hidden = view() === "tir" ? !tirStale : !emitStale || emit === null;
    refresh.toggleAttribute("data-stale", tirStale);
  }

  async function loadTir() {
    const current = { revision: hooks.revision(), optimize };
    request = current;
    try {
      if (!visualizer) {
        // A separate chunk: first load and narrow layouts never pay for the graph.
        const { createTirVisualizer } = await import("./tir-visualizer");
        visualizer ??= createTirVisualizer(tirHost, {
          selectModule(name) {
            module = name;
            void loadTir();
          },
          selectOptimize(next) {
            if (next === optimize) return;
            optimize = next;
            void loadTir();
          },
          openSpan: hooks.openSpan,
          locate: hooks.locate,
          hasFile: hooks.hasFile,
        });
      }
      // The layout may have become narrow, or a newer request may have started, meanwhile.
      if (request !== current || view() !== "tir") return;
      visualizer.setBusy(true);
      const answer = await hooks.inspectTir(module, current.optimize);
      // Without an answer the compiler is still loading; its first check asks again.
      if (request !== current || !answer) return;
      const { revision, result } = answer;
      if (module !== undefined && result.module_name === "") {
        // The chosen module was deleted or renamed; go back to the default one, which names no module.
        module = undefined;
        return void loadTir();
      }
      const graph = result.tlb !== null && result.semantic.length > 0;
      shown = { revision, module: result.module_name, optimize: current.optimize, graph };
      visualizer.show(result);
    } catch (error) {
      if (request !== current) return;
      const { code, diagnostics, message } = error as EngineRequestError;
      if (code === "stale") {
        // Clearing the cache interrupts a request without an edit; an edit brings another check.
        if (current.revision === hooks.revision()) return void loadTir();
        const wanted = shown?.graph && (module ?? shown.module) === shown.module && optimize === shown.optimize;
        if (wanted) visualizer?.setBusy(false);
        else shown = null;
        return;
      }
      shown = null;
      if (visualizer) visualizer.fail(diagnostics ? copy.inspect.tir.failed(module ?? "main") : message, diagnostics);
      else tirHost.replaceChildren(el("p", { class: "pg-tir-first", role: "alert" }, copy.inspect.tirUnavailable(message)));
    } finally {
      if (request === current) request = null;
      renderStale();
    }
  }

  for (const button of root.querySelectorAll<HTMLElement>("[data-inspect-view]")) {
    button.addEventListener("click", () => {
      chosenView = button.dataset.inspectView as InspectView;
      root.dataset.view = chosenView;
      for (const other of root.querySelectorAll<HTMLElement>("[data-inspect-view]")) {
        other.setAttribute("aria-selected", String(other === button));
      }
      renderStale();
      hooks.viewChanged();
    });
  }
  refresh.addEventListener("click", () => void loadTir());

  return {
    view,
    refreshTir() {
      const revision = hooks.revision();
      if (shown?.revision !== revision && request?.revision !== revision) void loadTir();
    },
    replaceMissingTir() {
      if (!shown?.graph) this.refreshTir();
    },
    clearTir() {
      request = null;
      module = undefined;
      shown = null;
      visualizer?.clear();
      visualizer?.setBusy(true);
      renderStale();
    },
    showEmit(next) {
      emit = next;
      root.toggleAttribute("data-empty", next === null);
      empty.hidden = next !== null;
      if (!next) {
        hint.textContent = "";
        unitsEl.replaceChildren();
        return;
      }
      const rows = [
        ...next.units.map((u) => ({ name: u.name, kind: "unit", bytes: u.payload.byteLength })),
        ...(next.launcher.name
          ? [{ name: next.launcher.name, kind: copy.inspect.entry, bytes: next.launcher.payload.byteLength }]
          : []),
      ];
      const total = rows.reduce((sum, row) => sum + row.bytes, 0);
      hint.textContent = `${copy.inspect.lines(String(rows.length))} · ${formatBytes(total)}`;
      const children: Node[] = [
        el(
          "table",
          { class: "pg-sizetable" },
          el(
            "tbody",
            {},
            ...rows.map((row) =>
              el(
                "tr",
                {},
                el("td", {}, el("i", { style: "background:var(--pg-seg-compile)" })),
                el("td", {}, el("code", {}, row.name), row.kind !== "unit" ? ` · ${row.kind}` : ""),
                el("td", { class: "pg-num" }, formatBytes(row.bytes)),
                el("td", { class: "pg-pct" }, `${((100 * row.bytes) / Math.max(total, 1)).toFixed(1)}%`),
              ),
            ),
          ),
        ),
      ];
      if (next.providers.length > 0) {
        children.push(
          el(
            "div",
            { class: "pg-files-row" },
            ...next.providers.map((p) => el("span", {}, `${p.name} `, el("b", {}, p.archiveSha256.slice(0, 8)))),
          ),
        );
      }
      unitsEl.replaceChildren(...children);
    },
    showBuild(build) {
      if (!build) {
        wasm.replaceChildren(el("p", { class: "pg-muted" }, copy.inspect.wasmEmpty));
        return;
      }
      const total = build.sections.reduce((sum, section) => sum + section.bytes, 0);
      const sections = [...build.sections].sort((a, b) => b.bytes - a.bytes);
      const color = (index: number) => SECTION_COLORS[Math.min(index, SECTION_COLORS.length - 1)];
      const image = build.image;
      const files: [string, number][] = [
        ["app.mjs", new TextEncoder().encode(image.mjs).byteLength],
        ["app.wasm", image.wasm.byteLength],
        ["app.wasm.trace.gz", image.trace.byteLength],
        ["app.wasm.map", new TextEncoder().encode(image.map).byteLength],
      ];
      const download = el("button", { type: "button", class: "pg-link-button" }, copy.inspect.downloadBundle);
      download.addEventListener("click", () => hooks.download());
      wasm.replaceChildren(
        el(
          "div",
          { class: "pg-wasm-head" },
          el("h3", {}, copy.inspect.wasmTitle),
          el("span", { class: "pg-wasm-total" }, copy.inspect.wasmTotal(formatMiB(image.wasm.byteLength, 2))),
          el("span", { class: "pg-stale", "data-pg": "wasm-stale", hidden: !buildStale }, copy.inspect.stale),
        ),
        el(
          "div",
          { class: "pg-sizebar", role: "img", "aria-label": copy.inspect.wasmTitle },
          ...sections.map((section, index) =>
            el("span", { style: `flex:${section.bytes};background:${color(index)}`, title: section.name }),
          ),
        ),
        el(
          "table",
          { class: "pg-sizetable" },
          el(
            "tbody",
            {},
            ...sections.map((section, index) =>
              el(
                "tr",
                {},
                el("td", {}, el("i", { style: `background:${color(index)}` })),
                el("td", {}, el("code", {}, section.name)),
                el("td", { class: "pg-num" }, formatBytes(section.bytes)),
                el("td", { class: "pg-pct" }, `${((100 * section.bytes) / Math.max(total, 1)).toFixed(1)}%`),
              ),
            ),
          ),
        ),
        el(
          "div",
          { class: "pg-files-row" },
          ...files.map(([name, bytes]) => el("span", {}, `${name} `, el("b", {}, formatBytes(bytes)))),
          el("span", { class: "pg-spacer" }),
          download,
        ),
      );
    },
    setStale(nextEmitStale, nextBuildStale) {
      emitStale = nextEmitStale;
      buildStale = nextBuildStale;
      renderStale();
      const badge = wasm.querySelector<HTMLElement>("[data-pg=wasm-stale]");
      if (badge) badge.hidden = !buildStale;
    },
  };
}
