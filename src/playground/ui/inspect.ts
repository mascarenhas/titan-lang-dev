// Inspect: ABI 3 TLB\1 IR unit sizes and provider links emitted by titanc,
// plus the linked image's real Wasm section sizes.
import { copy } from "../content/copy";
import type { Build, Emit } from "../types";
import { el, part } from "./dom";
import { formatBytes, formatMiB } from "./format";

const SECTION_COLORS = [
  "var(--pg-seg-compile)",
  "var(--pg-seg-check)",
  "var(--pg-seg-run)",
  "var(--pg-seg-link)",
  "var(--syntax-special)",
  "var(--accent-sage-dim)",
  "var(--ink-faint)",
];

export interface InspectHooks {
  revealSource(path: string, line: number): void;
  download(): void;
}

export interface InspectController {
  showEmit(emit: Emit | null): void;
  showBuild(build: Build | null): void;
  /** Labels the shown emit summary and Wasm image as coming from an earlier revision. */
  setStale(emit: boolean, build: boolean): void;
}

export function createInspect(root: HTMLElement, hooks: InspectHooks): InspectController {
  const hint = part(root, "inspect-hint");
  const empty = part(root, "inspect-empty");
  const unitsEl = part(root, "inspect-units");
  const wasm = part(root, "inspect-wasm");
  const staleEmit = part(root, "inspect-stale");
  let buildStale = false;
  let emit: Emit | null = null;

  return {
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
    setStale(emitStale, nextBuildStale) {
      staleEmit.hidden = !emitStale || emit === null;
      buildStale = nextBuildStale;
      const badge = wasm.querySelector<HTMLElement>("[data-pg=wasm-stale]");
      if (badge) badge.hidden = !buildStale;
    },
  };
}
