#!/usr/bin/env node
/**
 * Verification for the desktop TIR graph in the playground's Inspect tab.
 *
 * Modes:
 *   node scripts/tir-visualizer.check.mjs
 *     Runs the graph layout, dump tokenizer and optimizer view checks (no browser, no network).
 *   node scripts/tir-visualizer.check.mjs --assets <staged-dir> [--chrome <path>] [--shots <dir>]
 *     Also drives the built `dist/` in headless Chromium with the staged toolchain
 *     (Titan 0.7.2 or later) in place of the CDN: lazy loading, selection, zoom,
 *     source jumps, stale and error states, themes, widths and the compact layout.
 *     With Titan 0.7.3 or later it also switches between unoptimized and optimized TIR.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { copy } from "../src/playground/content/copy.ts";
import { appliedRewrites, matchBlock } from "../src/playground/ui/tir-compare.ts";
import { tirTokens } from "../src/playground/ui/tir-dump.ts";
import { BLOCK_HEIGHT, BLOCK_WIDTH, layoutFunction } from "../src/playground/ui/tir-layout.ts";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const { values: options } = parseArgs({
  options: { assets: { type: "string" }, chrome: { type: "string" }, shots: { type: "string" } },
});

// ---------------------------------------------------------------------------
// Layout

/** A function graph from `[from, to, kind?, label?]` edges, entered at block 1. */
function graph(count, edges) {
  return {
    entry_id: 1,
    blocks: Array.from({ length: count }, (_, i) => ({ id: i + 1 })),
    edges: edges.map(([from_id, to_id, kind = "normal", label = ""]) => ({ from_id, to_id, kind, label })),
  };
}

function checkLayout(name, fn) {
  const layout = layoutFunction(fn);
  assert.equal(layout.nodes.length, fn.blocks.length, `${name}: every block is placed`);
  const nodes = new Map(layout.nodes.map((node) => [node.id, node]));
  for (const [i, a] of layout.nodes.entries()) {
    assert(a.x >= layout.x - 0.1 && a.x + BLOCK_WIDTH <= layout.x + layout.width + 0.1, `${name}: b${a.id} is inside`);
    for (const b of layout.nodes.slice(i + 1)) {
      const apart = Math.abs(a.x - b.x) >= BLOCK_WIDTH || Math.abs(a.y - b.y) >= BLOCK_HEIGHT;
      assert(apart, `${name}: b${a.id} and b${b.id} do not overlap`);
    }
  }
  for (const edge of layout.edges) {
    assert.match(edge.path, /^M[-\d. MCVHQ]+$/, `${name}: finite path`);
    const down = nodes.get(edge.to).rank > nodes.get(edge.from).rank;
    assert.equal(down, !edge.back, `${name}: b${edge.from} -> b${edge.to} points down unless it is a loop`);
  }
  return { layout, nodes, loops: layout.edges.filter((edge) => edge.back).map((edge) => `${edge.from}>${edge.to}`) };
}

{
  // The short arm must not make the merge look like a loop.
  const merge = checkLayout("merge", graph(5, [[1, 2, "true", "T"], [1, 5, "false", "F"], [2, 3], [3, 4], [4, 5]]));
  assert.deepEqual(merge.loops, []);
  assert.equal(merge.nodes.get(5).rank, 4);
}
{
  const nested = checkLayout("loops", graph(6, [[1, 2], [2, 3, "true"], [3, 3, "true"], [3, 4, "false"], [4, 2], [2, 5, "false"], [5, 6]]));
  assert.deepEqual(nested.loops.sort(), ["3>3", "4>2"]);
}
{
  const { layout, nodes } = checkLayout(
    "calls",
    graph(8, [1, 2, 3, 4, 5].flatMap((id) => [[id, id + 1, "normal", "ok"], [id, 7, "error", "err"], [id, 8, "cleanup", "abdn"]])),
  );
  for (const id of [2, 3, 4, 5, 6]) {
    assert(Math.abs(nodes.get(id).x - nodes.get(1).x) < 1, "exits never bend the main path");
  }
  assert.equal(layout.edges.filter((edge) => edge.kind === "error").length, 5, "each error exit is its own edge");
}
{
  const { layout } = checkLayout("shared arms", graph(3, [[1, 2, "variant", "a"], [1, 2, "variant", "b"], [1, 3, "false", "else"], [1, 2, "false", "x"]]));
  assert.deepEqual(layout.edges.map((edge) => edge.labels), [["a", "b"], ["else"], ["x"]]);
}
checkLayout("single", graph(1, []));
checkLayout("unreachable", graph(4, [[1, 2], [3, 4], [4, 3]]));
{
  // Deep enough to overflow a recursive walk.
  const deep = layoutFunction(graph(20_000, Array.from({ length: 19_999 }, (_, i) => [i + 1, i + 2])));
  assert.equal(Math.max(...deep.nodes.map((node) => node.rank)), 19_999);
}
assert.equal(layoutFunction(graph(0, [])).nodes.length, 0);

// ---------------------------------------------------------------------------
// Dump tokens

{
  const dump = [
    "func main.f entry b1",
    'b1(%1:{ string : (integer, b2) }, %2:titan.io.File?):',
    '  %3:string = const "b9 %7 = \\"x\\"\\',
    'func fake entry b1"',
    "  invoke call.direct main.b3.g %1 h4 normal (%5:function (string): ()) -> b2(%5) error (%6:value) -> b3(%6)",
    "  %8:float = const -0x1.9p+1",
    "",
  ].join("\n");
  const tokens = tirTokens(dump);
  assert.equal(tokens.map(([, text]) => text).join(""), dump, "tokens lose nothing");
  const of = (kind) => tokens.filter(([k]) => k === kind).map(([, text]) => text);
  assert.deepEqual(of("type"), ["{ string : (integer, b2) }", "titan.io.File?", "string", "function (string): ()", "value", "float"]);
  assert.deepEqual(of("string"), ['"b9 %7 = \\"x\\"\\\nfunc fake entry b1"'], "a constant is one token, whatever it contains");
  assert.deepEqual(of("block"), ["b1", "b1", "b2", "b3"]);
  assert.deepEqual(of("keyword"), ["func", "entry", "const", "invoke", "call.direct", "normal", "error", "const"]);
  assert.deepEqual(of("number"), ["-0x1.9p+1"]);
  assert.deepEqual(of("slot"), ["h4"]);
}

// ---------------------------------------------------------------------------
// Before and after the optimizer

{
  const labels = copy.inspect.tir.rewrites;
  const stats = (counts) => Object.entries(counts).map(([name, count]) => ({ name, count }));
  assert.deepEqual(
    appliedRewrites(stats({ const_folded: 12, branches_folded: 0, calls_inlined: 4, allocations_removed: 3 }), labels),
    [[12, "folded"], [4, "inlined"], [3, "allocs removed"]],
  );
  assert.deepEqual(appliedRewrites(stats({ const_folded: 0, dead_removed: 0 }), labels), []);
  assert.deepEqual(appliedRewrites([], labels), []);
  assert.deepEqual(
    appliedRewrites(stats({ variadics_specialized_twice: 2, constructor: 1 }), labels),
    [[2, "variadics specialized twice"], [1, "constructor"]],
    "a kind this page does not know shows its own name",
  );
}
{
  const block = (id, line, term_kind = "jump") => ({ id, term_kind, span: line && { path: "main.titan", from: line * 10, to: line * 10 + 5, line, col: 1 } });
  const id = (from, blocks) => matchBlock(from, blocks)?.id;
  assert.equal(id(block(6, 9), [block(4, 9), block(6, 3)]), 4, "the source decides, not the number");
  assert.equal(id(block(6, 9), [block(1, 9), block(5, 9), block(12, 9)]), 5, "of several copies, the nearest number");
  assert.equal(id(block(6, 9), [block(6, 9, "ret"), block(7, 9)]), 7, "the terminator must be of the same kind");
  assert.equal(id(block(6, 9), [block(6, 3), block(2, 9, "ret")]), undefined, "a removed block has no match");
  assert.equal(id(block(6, null), [block(6, 3), block(5, null)]), 5, "code without a source matches only its like");
}
console.log("tir-visualizer: layout, dump and optimizer view checks passed");
if (!options.assets) process.exit(0);

// ---------------------------------------------------------------------------
// Browser

const { chromium } = await import("playwright-core");
const { mimeOf } = await import("./build-playground-assets.mjs");
const CDN = "https://cdn.titan-lang.dev/playground/";
const staged = path.resolve(options.assets);
const toolchain = JSON.parse(fs.readFileSync(path.join(staged, "playground-assets.json"), "utf8")).version;
/** Titan 0.7.2 has no optimizer to show. */
const optimizes = fs.readFileSync(path.join(staged, toolchain, "titanc.mjs"), "utf8").includes("inspect_tir_opt");
const dist = path.join(ROOT, "dist");
assert(fs.existsSync(path.join(dist, "play/index.html")), "build the site first (npm run build:site)");

const requested = [];
const site = http.createServer((request, response) => {
  const { pathname } = new URL(request.url, "http://localhost");
  requested.push(pathname);
  const file =
    pathname === "/play/playground-assets.json"
      ? path.join(staged, "playground-assets.json")
      : path.join(dist, pathname.endsWith("/") ? `${pathname}index.html` : pathname);
  if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return void response.writeHead(404).end();
  response.writeHead(200, {
    "Content-Type":
      { ".html": "text/html; charset=utf-8", ".css": "text/css", ".svg": "image/svg+xml" }[path.extname(file)] ?? mimeOf(file),
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Embedder-Policy": "require-corp",
  });
  response.end(fs.readFileSync(file));
});
await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${site.address().port}`;
const browser = await chromium.launch({
  executablePath: options.chrome ?? process.env.TITAN_CHROME,
  args: ["--disable-features=WebAssemblyTrapHandler", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"],
});

let checks = 0;
const failures = [];
function check(condition, message) {
  checks++;
  if (condition) return;
  failures.push(message);
  console.error(`  FAIL ${message}`);
}

/** Opens an example in a fresh profile, recording page problems and compiler requests. */
async function openPlayground(example, { width = 1280, height = 800, theme = "dark", patch } = {}) {
  const context = await browser.newContext({ viewport: { width, height } });
  await context.route(`${CDN}**`, async (route) => {
    const name = new URL(route.request().url()).pathname.replace("/playground/", "");
    const body = fs.readFileSync(path.join(staged, name));
    const headers = { "Access-Control-Allow-Origin": "*", "Cross-Origin-Resource-Policy": "cross-origin" };
    await route.fulfill({ body: patch?.(name, body) ?? body, contentType: mimeOf(name), headers });
  });
  await context.addInitScript((value) => {
    if (window !== top) return; // the sandboxed preview
    localStorage.setItem("cassini-theme", value);
    window.compilerRequests = [];
    const { postMessage } = Worker.prototype;
    Worker.prototype.postMessage = function (message, ...rest) {
      if (message?.op) window.compilerRequests.push(message.op);
      return postMessage.call(this, message, ...rest);
    };
  }, theme);
  const page = await context.newPage();
  const label = `${example} ${width}px ${theme}`;
  page.on("pageerror", (error) => check(false, `${label}: ${error}`));
  page.on("console", (message) => message.type() === "error" && check(false, `${label}: console ${message.text()}`));
  page.on("response", (response) => response.status() >= 400 && check(false, `${label}: ${response.status()} ${response.url()}`));
  await page.goto(`${origin}/play/?example=${example}`);
  await page.waitForFunction(() => /\d ms/.test(document.querySelector("[data-stage=check] small").textContent), null, { timeout: 120_000 });

  const ops = (op) => page.evaluate((name) => window.compilerRequests.filter((entry) => entry === name).length, op);
  const view = {
    page,
    ops,
    text: (selector) => page.$eval(selector, (element) => element.textContent),
    /** Runs `action`, waits for the lowering it starts, and for the result to be drawn. */
    async lowers(action) {
      const before = await ops("inspect_tir");
      await action();
      await page.waitForFunction((count) => window.compilerRequests.filter((op) => op === "inspect_tir").length > count, before);
      await view.settled();
    },
    async settled() {
      await page.waitForFunction(
        () => {
          const host = document.querySelector("[data-pg=inspect-tir]");
          return host.getAttribute("aria-busy") === "false" && host.querySelector(".pg-tir-block, [data-state=problem]");
        },
        null,
        { timeout: 120_000 },
      );
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    },
    inspect: () => view.lowers(() => page.click("[data-tab=inspect]")),
    module: (name) => view.lowers(() => page.selectOption(MODULE, name)),
    async pickFunction(name) {
      const value = await page.$$eval(`${FUNCTION} option`, (all, wanted) => all.find((o) => o.textContent.startsWith(`${wanted} ·`)).value, name);
      await page.selectOption(FUNCTION, value);
    },
    selected: () => page.$eval(".pg-tir-block[aria-selected=true]", (element) => element.dataset.block),
    /** The pressed optimizer choice, or null when there is none to make. */
    policy: () => page.$eval(POLICY, (group) => (group.checkVisibility() ? group.querySelector("[aria-pressed=true]").textContent : null)),
    optimize: (on) => view.lowers(() => page.click(`${POLICY} button:${on ? "last" : "first"}-child`)),
    /** Blocks and instructions of the shown function. */
    async size() {
      const option = await page.$eval(FUNCTION, (select) => select.selectedOptions[0].textContent);
      return /(\d+) blocks? · (\d+) inst/.exec(option).slice(1).map(Number);
    },
    scale: () => page.$eval(".pg-tir-canvas > g", (g) => Number(/scale\((.+)\)/.exec(g.getAttribute("transform"))[1])),
    source: () => view.text(".pg-tir-source"),
    cursor: async () => /Ln (\d+)/.exec(await view.text("[data-pg=editor-status]"))[1],
    openFile: () => view.text(".pg-file-tab[aria-selected=true]"),
    stale: () => page.$eval("[data-pg=inspect-stale]", (element) => element.offsetParent !== null),
    expanded: () => page.$eval("[data-pg=app]", (element) => element.dataset.inspectExpanded === "true"),
    /** Types at the top of the open file, leaving the edit unchecked. */
    async type(text) {
      await page.evaluate(() => document.querySelector(".cm-content").focus());
      await page.keyboard.press("Control+Home");
      await page.keyboard.type(text);
    },
    async deleteFirstLine() {
      await view.type("");
      await page.keyboard.press("Shift+ArrowDown");
      await page.keyboard.press("Delete");
    },
    /** Replaces the whole open file. */
    async rewrite(text) {
      await page.evaluate(() => document.querySelector(".cm-content").focus());
      await page.keyboard.press("Control+a");
      await page.keyboard.insertText(text);
    },
    /** Waits until the compiler has checked the last edit. */
    checked: () => page.waitForTimeout(500),
    async noOverflow() {
      const rows = ".pg-strip, .pg-pane-tabs, .pg-subtabs, .pg-tir-controls, .pg-tir-views, .pg-tir-rail-head, .pg-tir-homes, .pg-tir-telemetry, .pg-tir-rewrites, .pg-tir-status";
      const wide = await page.$$eval(rows, (all) => all.filter((e) => e.offsetParent && e.scrollWidth > e.clientWidth + 1).map((e) => e.className));
      check(wide.length === 0, `${label}: ${wide.join(", ")} overflows`);
    },
    async shot(name) {
      if (options.shots) await page.screenshot({ path: path.join(options.shots, `${name}.png`) });
    },
    close: () => context.close(),
  };
  return view;
}
const MODULE = ".pg-tir-select:not(.pg-tir-select--function)";
const FUNCTION = ".pg-tir-select--function";
const PHYSICAL = ".pg-tir-controls .pg-tir-toggle button:last-child";
const POLICY = ".pg-tir-views .pg-tir-toggle:last-child";
const REWRITES = ".pg-tir-rewrites";
const WHOLE_FUNCTION = ".pg-tir-rail .pg-tir-toggle button:last-child";
const chunkRequests = () => requested.filter((pathname) => pathname.includes("tir-visualizer")).length;
if (options.shots) fs.mkdirSync(options.shots, { recursive: true });

console.log("tir-visualizer: loading on demand");
{
  const view = await openPlayground("saturns-moons");
  const { page } = view;
  for (const tab of ["problems", "preview", "output"]) await page.click(`[data-tab=${tab}]`);
  await view.type("-- edit\n");
  await view.checked();
  check(chunkRequests() === 0 && (await view.ops("inspect_tir")) === 0, "nothing loads before Inspect");
  await view.inspect();
  check(chunkRequests() === 1, "Inspect loads the graph chunk");
  check((await view.ops("inspect_tir")) === 1 && (await view.ops("emit")) === 0, "the graph lowers once and emits nothing");
  await page.click("[data-tab=output]");
  await page.click("[data-tab=inspect]");
  await page.click("[data-inspect-view=units]");
  await page.waitForSelector("[data-pg=inspect-units] table");
  await view.type("-- edit\n");
  await view.checked();
  check((await view.ops("inspect_tir")) === 1, "reopening and the units view lower nothing");
  await view.lowers(() => page.click("[data-inspect-view=tir]"));
  check(!(await view.stale()), "returning to the graph after an edit refreshes it");
  await view.close();
}

console.log("tir-visualizer: graph, dump, keyboard and source");
{
  const view = await openPlayground("saturns-moons");
  const { page } = view;
  await view.inspect();
  await view.shot("saturns-moons-dark");
  check((await page.$eval(FUNCTION, (s) => s.selectedOptions[0].textContent)).startsWith("Probe:describe · 10 blocks"), "opens a legible function");
  check((await view.text(".pg-tir-homes")).startsWith("4 homes"), "semantic homes");
  await page.click(".pg-tir-block[data-block='6']");
  await page.click(PHYSICAL);
  check((await view.text(".pg-tir-homes")).startsWith(optimizes ? "10 homes" : "17 homes"), "physical homes");
  check((await view.selected()) === "6" && (await view.ops("inspect_tir")) === 1, "the phase keeps the block and lowers nothing");

  const block = await view.text(".pg-tir-dump");
  await page.click(WHOLE_FUNCTION);
  const whole = await view.text(".pg-tir-dump");
  check(block.startsWith("b6(") && whole.startsWith("func main.Probe.describe") && whole.includes(block), "block and function dumps");

  await page.dblclick(".pg-tir-block[data-block='8']");
  check((await view.source()) === `main.titan:${await view.cursor()}`, "double click shows the block's source");
  check((await page.$$(".pg-line-flash")).length > 0, "the source lines are pointed out");

  await page.focus(".pg-tir-canvas");
  await page.keyboard.press("Home");
  check((await view.selected()) === "1", "Home selects the entry");
  await page.keyboard.press("ArrowDown");
  const below = await view.selected();
  await page.keyboard.press("ArrowLeft");
  check(below !== "1" && (await view.selected()) !== below, "arrows move down and sideways");
  await page.keyboard.press("ArrowUp");
  check((await view.selected()) === "1", "arrows move up");

  await page.keyboard.press("0");
  const fitted = await view.scale();
  await page.keyboard.press("+");
  check((await view.scale()) > fitted, "+ zooms in");
  const canvas = await (await page.$(".pg-tir-canvas")).boundingBox();
  await page.mouse.move(canvas.x + 40, canvas.y + 40);
  await page.mouse.wheel(0, -400);
  await page.waitForFunction((s) => Number(/scale\((.+)\)/.exec(document.querySelector(".pg-tir-canvas > g").getAttribute("transform"))[1]) > s * 1.5, fitted);
  const place = () => page.$eval(".pg-tir-canvas > g", (g) => g.getAttribute("transform"));
  const before = await place();
  await page.mouse.down();
  await page.mouse.move(canvas.x + 120, canvas.y + 90, { steps: 4 });
  await page.mouse.up();
  check((await place()) !== before && (await view.selected()) === "1", "dragging pans without selecting");
  await page.click(".pg-tir-zoom button:last-child");
  check(Math.abs((await view.scale()) - fitted) < 0.001, "Fit restores the whole graph");
  await page.hover(".pg-tir-block[data-block='3']");
  check((await page.$$(".pg-tir-block.is-lit")).length >= 3, "hover lights the neighbours");

  await page.click("[data-pg=inspect-expand]");
  check(await view.expanded(), "Expand");
  await page.waitForFunction(() => document.querySelector(".pg-tir-canvas").clientWidth > 700);
  await page.waitForFunction((s) => Number(/scale\((.+)\)/.exec(document.querySelector(".pg-tir-canvas > g").getAttribute("transform"))[1]) > s, fitted);
  await page.click(".pg-tir-source");
  check(!(await view.expanded()), "a source jump uncovers the editor");

  await view.module("moons");
  await page.click(".pg-tir-source");
  check((await view.openFile()).includes("moons.titan"), "a source jump opens the other file");
  await page.$eval(MODULE, (select) => {
    for (const name of ["main", "moons", "main", "moons", "main"]) {
      select.value = name;
      select.dispatchEvent(new Event("change"));
    }
  });
  await page.waitForFunction(() => document.querySelector(".pg-tir-source").textContent.startsWith("main.titan"));
  await view.settled();
  check((await page.$eval(MODULE, (select) => select.value)) === "main", "the last of several quick choices wins");
  await view.close();
}

console.log("tir-visualizer: before and after the optimizer");
if (!optimizes) {
  const view = await openPlayground("saturns-moons");
  await view.inspect();
  check((await view.policy()) === null && (await view.page.$(REWRITES)) === null, "Titan 0.7.2 offers no optimizer choice");
  check(!(await view.text(".pg-tir-telemetry")).includes("opt "), "nor an optimizer stage");
  await view.close();
} else {
  for (const [example, module, name, theme] of [["saturns-moons", "main", "main", "dark"], ["gravity-assist-gpu", "scene", "Scene:render", "light"]]) {
    const view = await openPlayground(example, { theme });
    const { page } = view;
    await view.inspect();
    if (module !== "main") await view.module(module);
    check((await view.policy()) === "Optimized", `${example}: opens optimized`);
    await view.pickFunction(name);
    const after = await view.size();
    const telemetry = await view.text(".pg-tir-telemetry");
    check(/verify [\d.]+opt [\d.]+physical/.test(telemetry), `${example}: the optimizer is timed between verify and physical`);
    check(/^[1-9]/.test(await view.text(REWRITES)), `${example}: counts the rewrites`);
    await view.noOverflow();
    await view.shot(`${example}-optimized-${theme}`);
    const height = () => page.$eval(".pg-tir-canvas", (canvas) => canvas.clientHeight);
    const drawn = await height();

    await view.optimize(false);
    const before = await view.size();
    console.log(`  ${example} ${module}.${name}: ${before.join(" blocks, ")} instructions before, ${after.join(" blocks, ")} after`);
    check(before[1] > after[1], `${example}: the optimizer removes instructions`);
    check((await view.policy()) === "Unoptimized" && (await view.text(REWRITES)) === "optimizer off", `${example}: says that the optimizer is off`);
    check(!/opt [\d.]/.test(await view.text(".pg-tir-telemetry")), `${example}: and does not time it`);
    check((await page.$eval(MODULE, (select) => select.value)) === module, `${example}: keeps the module`);
    check(example !== "saturns-moons" || (await height()) === drawn, "switching keeps the size of the graph");
    await view.shot(`${example}-unoptimized-${theme}`);

    // The same source and terminator on both sides, whatever the number.
    await page.click(".pg-tir-zoom button:last-child");
    const place = async () => [await view.source(), await page.$eval(".pg-tir-block[aria-selected=true]", (block) => block.dataset.term)].join();
    const ids = await page.$$eval(".pg-tir-block", (all) => all.map((block) => block.dataset.block));
    await page.focus(".pg-tir-canvas");
    await page.click(`.pg-tir-block[data-block='${ids[Math.floor(ids.length / 2)]}']`, { force: true });
    const chosen = await place();
    await view.optimize(true);
    const kept = await place();
    check(kept === chosen, `${example}: the selection follows the block (${chosen} became ${kept})`);
    check((await view.size()).join() === after.join(), `${example}: switching back shows the same function again`);
    const lowered = await view.ops("inspect_tir");
    await page.click(PHYSICAL);
    await page.click(`${POLICY} button:last-child`);
    check((await view.policy()) === "Optimized" && (await view.ops("inspect_tir")) === lowered, `${example}: the phase is a separate choice, and choosing the shown side again lowers nothing`);

    if (example === "saturns-moons") {
      await page.$eval(POLICY, (group) => {
        for (const button of [...group.children, ...group.children, group.firstChild]) button.click();
      });
      await page.waitForFunction((selector) => document.querySelector(selector)?.textContent === "optimizer off", REWRITES);
      await view.settled();
      check((await view.policy()) === "Unoptimized", "the last of several quick choices wins");
      await view.module("moons");
      check((await view.policy()) === "Unoptimized" && (await view.text(REWRITES)) === "optimizer off", "another module keeps the choice");
      await view.type('local bad: integer = "x"\n');
      await view.checked();
      await view.optimize(true);
      check((await view.text(".pg-tir-status")).includes("moons") || (await page.$(".pg-tir-block")) !== null, "switching works beside a broken module");
      await view.lowers(() => view.deleteFirstLine().then(() => page.click("[data-pg=inspect-refresh]")));
      check((await view.policy()) === "Optimized" && /[1-9]/.test(await view.text(REWRITES)), "and the choice survives the fix");
    }
    await view.close();
  }
}

console.log("tir-visualizer: edits and errors");
{
  const view = await openPlayground("saturns-moons");
  const { page } = view;
  await view.inspect();
  await view.pickFunction("main");
  await page.click(".pg-tir-block[data-block='2']");
  await view.type("-- edit\n");
  check(await view.stale(), "an edit marks the graph stale at once");
  await view.checked();
  check((await view.ops("inspect_tir")) === 1, "typing never replaces the graph");
  check(await page.evaluate(() => document.activeElement.classList.contains("cm-content")), "typing keeps the focus");
  await view.shot("stale-dark");
  await view.lowers(() => page.click("[data-pg=inspect-refresh]"));
  const option = await page.$eval(FUNCTION, (select) => select.selectedOptions[0].textContent);
  check(!(await view.stale()) && option.startsWith("main ·") && (await view.selected()) === "2", "Refresh keeps the function and block");

  await view.type('local bad: integer = "x"\n');
  await view.checked();
  check((await page.$(".pg-tir-block")) !== null, "the graph survives a broken edit");
  await view.lowers(() => page.click("[data-pg=inspect-refresh]"));
  check((await view.text(".pg-tir-status")).includes("main.titan:1:"), "a broken module shows its errors");
  check((await page.$eval(MODULE, (select) => select.selectedOptions[0].textContent)) === "main (error)", "the picker names it");
  await view.noOverflow();
  await view.shot("error-dark");
  await page.click(".pg-tir-status li button");
  check((await view.cursor()) === "1", "an error jumps to its source");
  await view.module("moons");
  check((await view.text(".pg-tir-telemetry")).includes("1 problem in another module"), "a healthy sibling still draws");
  check((await page.$$eval(`${MODULE} option`, (all) => all.map((o) => o.textContent).join())) === "main (error),moons", "the picker keeps the broken module");
  await view.module("main");
  await view.lowers(() => view.deleteFirstLine());
  check((await page.$(".pg-tir-block")) !== null && !(await view.stale()), "fixing the error brings the graph back");

  await view.lowers(async () => {
    await page.click("[data-pg=example-btn]");
    await page.click(".pg-gallery-pick:has-text('Generic')");
  });
  check((await page.$$eval(`${FUNCTION} option`, (all) => all.some((o) => o.textContent.startsWith("foldl ")))) && !(await view.stale()), "another example replaces the graph");
  await view.close();
}

{
  const view = await openPlayground("saturns-moons");
  const { page } = view;
  page.on("dialog", (dialog) => dialog.accept());
  const modules = () => page.$$eval(`${MODULE} option`, (all) => all.map((option) => option.textContent).join());
  await view.inspect();
  await view.module("moons");
  await page.click("[data-pg=drawer-toggle]");
  await page.hover("[data-pg=project-tree] li:has-text('moons.titan')");
  await page.click("[aria-label='Delete moons.titan']");
  await view.checked();
  await view.lowers(() => page.click("[data-pg=inspect-refresh]"));
  await page.waitForFunction((selector) => document.querySelector(selector).value === "main", MODULE);
  await view.settled();
  const status = await view.text(".pg-tir-status");
  check(status.startsWith("main has errors") && !status.includes("unknown project module"), "deleting the chosen module falls back to main's own errors");
  check((await modules()) === "main (error)", "the picker drops the deleted module");
  await view.lowers(() => view.rewrite("function main(_args: {string}): integer\n  return 0\nend\n"));
  check((await page.$(".pg-tir-block")) !== null && (await modules()) === "main", "fixing main then brings its graph back");

  await page.click(".pg-tir-block");
  await view.rewrite("-- comments only\n");
  await view.checked();
  await view.lowers(() => page.click("[data-pg=inspect-refresh]"));
  check((await view.text(".pg-tir-status")) === "main has no functions to draw.", "a module without functions says so");
  check((await view.text(".pg-tir-dump")) === "" && (await view.text(".pg-tir-homes")) === "", "and leaves no dump or homes behind");
  check(await page.$eval(".pg-tir-source", (pill) => pill.hidden), "nor a source to jump to");
  check(!(await page.$eval(".pg-tir-rail", (rail) => rail.outerHTML)).includes("undefined"), "nor an undefined block label");
  await view.shot("no-functions-dark");
  await view.lowers(() => view.rewrite("function main(_args: {string}): integer\n  return 1\nend\n"));
  check((await page.$(".pg-tir-block")) !== null, "typing a function brings the graph back");
  await view.close();
}

console.log("tir-visualizer: running programs, cache clearing and older toolchains");
{
  const view = await openPlayground("huygens-lander");
  const { page } = view;
  await page.click("[data-pg=run]");
  await page.waitForFunction(() => /running/.test(document.querySelector("[data-pg=status-chip]").textContent), null, { timeout: 120_000 });
  await view.inspect();
  await page.click("[data-pg=inspect-expand]");
  await page.keyboard.press("Escape");
  const running = () => page.$eval("[data-pg=status-chip]", (chip) => /running/.test(chip.textContent));
  check(!(await view.expanded()) && (await running()), "the first Escape collapses Inspect and the program runs on");
  await page.keyboard.press("Escape");
  check(!(await running()), "the next Escape stops the program");
  await view.close();
}
{
  const view = await openPlayground("todo-cui");
  const { page } = view;
  await view.inspect();
  await page.click("[data-pg=pipeline]");
  await page.evaluate((selector) => {
    const select = document.querySelector(selector);
    select.value = "view";
    select.dispatchEvent(new Event("change"));
    document.querySelector("[data-pg=clear-cache]").click();
  }, MODULE);
  await page.waitForFunction(() => document.querySelector(".pg-tir-source").textContent.startsWith("view.titan"), null, { timeout: 120_000 });
  await view.settled();
  check((await page.$(".pg-tir-block")) !== null, "clearing the cache during a request does not lose the graph");
  await view.close();
}
{
  const rename = (name, body) => name.endsWith("/titanc.mjs") && Buffer.from(body.toString("latin1").replaceAll("inspect_tir", "inspect_old"), "latin1");
  const view = await openPlayground("saturns-moons", { patch: (name, body) => rename(name, body) || undefined });
  await view.inspect();
  check((await view.text(".pg-tir-status")).includes("needs Titan 0.7.2"), "an older toolchain is explained");
  await view.page.click("[data-inspect-view=units]");
  await view.page.waitForSelector("[data-pg=inspect-units] table");
  await view.close();
}

console.log("tir-visualizer: example classes and themes");
for (const [example, theme, modules] of [
  ["saturns-moons", "light", ["moons"]],
  ["gravity-assist", "dark", ["dom", "three"]],
  ["todo-cui", "light", ["store"]],
  ["gravity-assist-gpu", "dark", ["scene"]],
]) {
  const view = await openPlayground(example, { theme });
  await view.inspect();
  await view.noOverflow();
  for (const name of modules) {
    await view.module(name);
    check((await view.page.$(".pg-tir-block")) !== null, `${example}: ${name} draws`);
    if (name === "dom") {
      await view.page.click(".pg-tir-source");
      await view.page.waitForFunction(() => document.querySelector(".pg-file-tab[aria-selected=true]").textContent.includes("dom.browser.titan"));
    }
  }
  await view.shot(`${example}-${theme}`);
  await view.close();
}

console.log("tir-visualizer: widths");
for (const [width, theme] of [1280, 1024, 900, 761].flatMap((width) => [[width, "dark"], [width, "light"]])) {
  const view = await openPlayground("saturns-moons", { width, theme });
  await view.inspect();
  check(await view.page.$eval(".pg-tir-views", (group) => new Set([...group.children].filter((e) => e.offsetParent).map((e) => e.offsetTop)).size === 1), `${width}px: the toggles share a row`);
  await view.pickFunction("main");
  await view.page.click(PHYSICAL);
  await view.type("-- edit\n");
  check(await view.stale(), `${width}px: the stale badge shows`);
  await view.noOverflow();
  await view.shot(`width-${width}-${theme}`);
  if (width === 1280) {
    await view.page.click("[data-pg=inspect-expand]");
    await view.page.waitForFunction(() => document.querySelector(".pg-tir-canvas").clientWidth > 700);
    await view.noOverflow();
    await view.shot(`expanded-${theme}`);
  }
  await view.close();
}
{
  const before = chunkRequests();
  const view = await openPlayground("saturns-moons", { width: 390, height: 844 });
  const { page } = view;
  await page.click("[data-pg=more]");
  await page.click("[data-more=inspect]");
  await page.waitForSelector("[data-pg=inspect-units] table");
  await view.checked();
  check(chunkRequests() === before && (await view.ops("inspect_tir")) === 0, "the compact layout never loads or computes the graph");
  check(await page.$$eval(".pg-inspect .pg-desk-only", (all) => all.every((e) => e.offsetParent === null)), "nor shows its controls");
  await view.noOverflow();
  await view.shot("compact-390");
  await view.lowers(() => page.setViewportSize({ width: 1280, height: 800 }));
  await page.click("[data-pg=inspect-expand]");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForFunction(() => document.querySelector("[data-pg=app]").dataset.inspectExpanded === "false");
  await view.close();
}

await browser.close();
site.close();
console.log(`tir-visualizer: ${checks} browser checks, ${failures.length} failed`);
process.exit(failures.length > 0 ? 1 : 0);
