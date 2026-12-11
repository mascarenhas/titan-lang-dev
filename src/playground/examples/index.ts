import type { ExampleDefinition } from "../types";

import saturnsMoonsMain from "./language/saturns-moons/main.titan?raw";
import saturnsMoonsMoons from "./language/saturns-moons/moons.titan?raw";
import saturnsMoonsReadme from "./language/saturns-moons/README.md?raw";
import optionsAndMapsMain from "./language/options-and-maps/main.titan?raw";
import optionsAndMapsReadme from "./language/options-and-maps/README.md?raw";
import genericsMain from "./language/generics/main.titan?raw";
import genericsReadme from "./language/generics/README.md?raw";

import errorsAndTracesMain from "./runtime/errors-and-traces/main.titan?raw";
import errorsAndTracesReadme from "./runtime/errors-and-traces/README.md?raw";
import tasksAndTimersMain from "./runtime/tasks-and-timers/main.titan?raw";
import tasksAndTimersReadme from "./runtime/tasks-and-timers/README.md?raw";
import jsonRoundtripMain from "./runtime/json-roundtrip/main.titan?raw";
import jsonRoundtripReadme from "./runtime/json-roundtrip/README.md?raw";

import miniReactMain from "./browser/mini-react/main.titan?raw";
import miniReactRuntime from "./browser/mini-react/react.titan?raw";
import miniReactStyles from "./browser/mini-react/styles.titan?raw";
import miniReactDomDts from "./browser/mini-react/dom.d.ts?raw";
import miniReactReadme from "./browser/mini-react/README.md?raw";

import huygensLanderMain from "./browser/huygens-lander/main.titan?raw";
import huygensLanderPhysics from "./browser/huygens-lander/physics.titan?raw";
import huygensLanderAssets from "./browser/huygens-lander/assets.titan?raw";
import huygensLanderRender from "./browser/huygens-lander/render.titan?raw";
import huygensLanderCanvasDts from "./browser/huygens-lander/canvas.d.ts?raw";
import huygensLanderReadme from "./browser/huygens-lander/README.md?raw";

import gravityAssistMain from "./browser/gravity-assist/main.titan?raw";
import gravityAssistOrbit from "./browser/gravity-assist/orbit.titan?raw";
import gravityAssistTextures from "./browser/gravity-assist/textures.titan?raw";
import gravityAssistScene from "./browser/gravity-assist/scene.titan?raw";
import gravityAssistHud from "./browser/gravity-assist/hud.titan?raw";
import gravityAssistDomDts from "./browser/gravity-assist/dom.d.ts?raw";
import gravityAssistThreeDts from "./browser/gravity-assist/three.d.ts?raw";
import gravityAssistReadme from "./browser/gravity-assist/README.md?raw";
import fetchJsonMain from "./browser/fetch-json/main.titan?raw";
import fetchJsonReadme from "./browser/fetch-json/README.md?raw";

import vfsSqliteMain from "./browser/vfs-sqlite/main.titan?raw";
import vfsSqliteStore from "./browser/vfs-sqlite/store.titan?raw";
import vfsSqliteReadme from "./browser/vfs-sqlite/README.md?raw";

import parallelThreadsMain from "./browser/parallel-threads/main.titan?raw";
import parallelThreadsKernel from "./browser/parallel-threads/kernel.titan?raw";
import parallelThreadsReadme from "./browser/parallel-threads/README.md?raw";

import virtualProcessesMain from "./browser/virtual-processes/main.titan?raw";
import virtualProcessesPipeline from "./browser/virtual-processes/pipeline.titan?raw";
import virtualProcessesReadme from "./browser/virtual-processes/README.md?raw";

import helloCuiMain from "./cui/hello-cui/main.titan?raw";
import helloCuiReadme from "./cui/hello-cui/README.md?raw";

import todoCuiMain from "./cui/todo-cui/main.titan?raw";
import todoCuiStore from "./cui/todo-cui/store.titan?raw";
import todoCuiWriter from "./cui/todo-cui/writer.titan?raw";
import todoCuiView from "./cui/todo-cui/view.titan?raw";
import todoCuiReadme from "./cui/todo-cui/README.md?raw";

import caffeineMain from "./cui/caffeine-instrument/main.titan?raw";
import caffeineModel from "./cui/caffeine-instrument/model.titan?raw";
import caffeineView from "./cui/caffeine-instrument/view.titan?raw";
import caffeineReadme from "./cui/caffeine-instrument/README.md?raw";

import asyncDashboardMain from "./cui/async-dashboard/main.titan?raw";
import asyncDashboardTelemetry from "./cui/async-dashboard/telemetry.titan?raw";
import asyncDashboardModel from "./cui/async-dashboard/model.titan?raw";
import asyncDashboardView from "./cui/async-dashboard/view.titan?raw";
import asyncDashboardReadme from "./cui/async-dashboard/README.md?raw";

import orbitalHudMain from "./cui/orbital-hud/main.titan?raw";
import orbitalHudOrbit from "./cui/orbital-hud/orbit.titan?raw";
import orbitalHudScene from "./cui/orbital-hud/scene.titan?raw";
import orbitalHudReadme from "./cui/orbital-hud/README.md?raw";

import workbenchMain from "./cui/workbench-studio/main.titan?raw";
import workbenchProject from "./cui/workbench-studio/project.titan?raw";
import workbenchAssistant from "./cui/workbench-studio/assistant.titan?raw";
import workbenchWorkspace from "./cui/workbench-studio/workspace.titan?raw";
import workbenchView from "./cui/workbench-studio/view.titan?raw";
import workbenchReadme from "./cui/workbench-studio/README.md?raw";

import gravityGpuMain from "./gpu/gravity-assist-gpu/main.titan?raw";
import gravityGpuOrbit from "./gpu/gravity-assist-gpu/orbit.titan?raw";
import gravityGpuTextures from "./gpu/gravity-assist-gpu/textures.titan?raw";
import gravityGpuScene from "./gpu/gravity-assist-gpu/scene.titan?raw";
import gravityGpuHud from "./gpu/gravity-assist-gpu/hud.titan?raw";
import gravityGpuReadme from "./gpu/gravity-assist-gpu/README.md?raw";
import arcaneMain from "./gpu/arcane-library/main.titan?raw";
import arcaneReadme from "./gpu/arcane-library/README.md?raw";
import arcaneAtlas from "./gpu/arcane-library/dungeon/atlas.titan?raw";
import arcaneAtlasData from "./gpu/arcane-library/dungeon/atlas_data.titan?raw";
import arcaneExplorer from "./gpu/arcane-library/dungeon/explorer.titan?raw";
import arcaneInflate from "./gpu/arcane-library/dungeon/inflate.titan?raw";
import arcaneLevel from "./gpu/arcane-library/dungeon/level.titan?raw";
import arcaneMap from "./gpu/arcane-library/dungeon/map.titan?raw";
import arcaneRenderer from "./gpu/arcane-library/dungeon/renderer.titan?raw";
import arcaneSight from "./gpu/arcane-library/dungeon/sight.titan?raw";
/**
 * Curated Playground gallery. The first entry (`saturns-moons`) is the default project.
 * Every source file is imported verbatim with `?raw` so the browser UI and Node CI
 * compile and test the exact same authored files.
 */
export const examples: readonly ExampleDefinition[] = [
  {
    slug: "saturns-moons",
    title: "Saturn’s moons",
    category: "Language",
    summary: "Multi-module records, tagged unions with case, methods, and named calls.",
    bookLink: "/book/tour/",
    previewMode: "console",
    files: {
      "main.titan": saturnsMoonsMain,
      "README.md": saturnsMoonsReadme,
      "moons.titan": saturnsMoonsMoons,
    },
  },
  {
    slug: "options-and-maps",
    title: "Options & maps",
    category: "Language",
    summary: "Option types (T?), nil-preserving locals (local x?), and typed Maps over telemetry.",
    bookLink: "/book/arrays-maps/",
    previewMode: "console",
    files: {
      "main.titan": optionsAndMapsMain,
      "README.md": optionsAndMapsReadme,
    },
  },
  {
    slug: "generics",
    title: "Generics & interfaces",
    category: "Language",
    summary: "Parametric Pair<|T, U|>, type-argument inference, and structural Interface constraints.",
    bookLink: "/book/generics/",
    previewMode: "console",
    files: {
      "main.titan": genericsMain,
      "README.md": genericsReadme,
    },
  },
  {
    slug: "errors-and-traces",
    title: "Errors & traces",
    category: "Runtime",
    summary: "Typed error records, LIFO defer cleanup, catch recovery, and clickable stack frames.",
    bookLink: "/book/error-handling/",
    previewMode: "console",
    files: {
      "main.titan": errorsAndTracesMain,
      "README.md": errorsAndTracesReadme,
    },
  },
  {
    slug: "tasks-and-timers",
    title: "Tasks & timers",
    category: "Runtime",
    summary: "Cooperative async Tasks, bounded channels, timer.ticker, all_three, and cancellation.",
    bookLink: "/book/async-io/",
    previewMode: "console",
    files: {
      "main.titan": tasksAndTimersMain,
      "README.md": tasksAndTimersReadme,
    },
  },
  {
    slug: "json-roundtrip",
    title: "JSON round-trip",
    category: "Runtime",
    summary: "Records and tagged unions encoded to JSON, decoded via titan.reflect, and validated.",
    bookLink: "/book/standard-library-json/",
    previewMode: "console",
    files: {
      "main.titan": jsonRoundtripMain,
      "README.md": jsonRoundtripReadme,
    },
  },
  {
    slug: "mini-react",
    title: "Mini-React",
    category: "Browser",
    summary: "Virtual DOM diffing, useState and useEffect hooks, themed styles, and typed dom.d.ts bindings with zero custom JavaScript.",
    bookLink: "/book/functions/#named-calls",
    previewMode: "dom",
    files: {
      "main.titan": miniReactMain,
      "README.md": miniReactReadme,
      "react.titan": miniReactRuntime,
      "styles.titan": miniReactStyles,
      "dom.d.ts": miniReactDomDts,
    },
  },
  {
    slug: "huygens-lander",
    title: "Huygens Landing on Titan",
    category: "Browser",
    summary: "Pixel-art 2D descent over Titan’s tholin haze, methane lakes, and water-ice pads — typed canvas.d.ts bindings and direct RGBA surface uploads.",
    bookLink: "/book/standard-library-browser/",
    previewMode: "canvas2d",
    files: {
      "main.titan": huygensLanderMain,
      "README.md": huygensLanderReadme,
      "physics.titan": huygensLanderPhysics,
      "assets.titan": huygensLanderAssets,
      "render.titan": huygensLanderRender,
      "canvas.d.ts": huygensLanderCanvasDts,
    },
  },
  {
    slug: "gravity-assist",
    title: "3D Gravity Assist Simulator",
    category: "Browser",
    summary: "Restricted three-body Saturn + Titan 3D slingshot in Three.js — Velocity Verlet physics driven directly through three.d.ts and dom.d.ts.",
    bookLink: "/book/standard-library-browser/",
    previewMode: "three",
    files: {
      "main.titan": gravityAssistMain,
      "README.md": gravityAssistReadme,
      "orbit.titan": gravityAssistOrbit,
      "textures.titan": gravityAssistTextures,
      "scene.titan": gravityAssistScene,
      "hud.titan": gravityAssistHud,
      "dom.d.ts": gravityAssistDomDts,
      "three.d.ts": gravityAssistThreeDts,
    },
  },
  {
    slug: "fetch-json",
    title: "Fetch & JSON",
    category: "Browser",
    summary: "Streaming http.get over browser fetch, decoding /play/data/moons.json into typed records.",
    bookLink: "/book/standard-library-http/#on-the-browser",
    previewMode: "console",
    files: {
      "main.titan": fetchJsonMain,
      "README.md": fetchJsonReadme,
    },
  },
  {
    slug: "vfs-sqlite",
    title: "VFS & SQLite",
    category: "Browser",
    summary: "Ephemeral in-memory VFS files paired with embedded SQLite transactions, rollback, Blobs, and Row:fill.",
    bookLink: "/book/standard-library-sqlite3/",
    previewMode: "console",
    files: {
      "main.titan": vfsSqliteMain,
      "README.md": vfsSqliteReadme,
      "store.titan": vfsSqliteStore,
    },
  },
  {
    slug: "parallel-threads",
    title: "Web Worker Threads",
    category: "Browser",
    summary: "True Web Worker parallelism via thread.map, packed numeric arrays, monotonic wall timing, and cooperative cancellation.",
    bookLink: "/book/standard-library-thread/",
    previewMode: "console",
    files: {
      "main.titan": parallelThreadsMain,
      "README.md": parallelThreadsReadme,
      "kernel.titan": parallelThreadsKernel,
    },
  },
  {
    slug: "virtual-processes",
    title: "Virtual Processes",
    category: "Browser",
    summary: "Piped stdin/stdout/stderr child Workers via os.spawn, cooperative signals, and bounded host admission.",
    bookLink: "/book/standard-library-os/",
    previewMode: "console",
    files: {
      "main.titan": virtualProcessesMain,
      "README.md": virtualProcessesReadme,
      "pipeline.titan": virtualProcessesPipeline,
    },
  },
  {
    slug: "hello-cui",
    title: "Hello, CUI",
    category: "CUI",
    summary: "Immediate-mode window, switch, and click counter — header-free cui.* modules compiled to WebGL2 / Canvas 2D.",
    bookLink: "https://cui.titan-lang.dev/docs/tutorials/first-window/",
    bookLabel: "Read in titan-cui docs",
    previewMode: "cui",
    providers: ["cui"],
    files: {
      "main.titan": helloCuiMain,
      "README.md": helloCuiReadme,
    },
  },
  {
    slug: "todo-cui",
    title: "Todo + SQLite",
    category: "CUI",
    summary: "Async SQLite writer Task, backpressure alerts, confirm dialog, and light/dark theme toggle — ephemeral in preview, OPFS-persistent in exported ZIP.",
    bookLink: "https://cui.titan-lang.dev/docs/how-to/persist-with-sqlite/",
    bookLabel: "Read in titan-cui docs",
    previewMode: "cui",
    providers: ["cui"],
    bundleStorage: {
      mountPath: "/data",
      directory: "todo-cui",
      args: ["--db", "/data/todo.sqlite3"],
    },
    files: {
      "main.titan": todoCuiMain,
      "README.md": todoCuiReadme,
      "store.titan": todoCuiStore,
      "writer.titan": todoCuiWriter,
      "view.titan": todoCuiView,
    },
  },
  {
    slug: "caffeine-instrument",
    title: "Caffeine Instrument",
    category: "CUI",
    summary: "Pharmacokinetic caffeine simulator with draggable cup events, bedtime cutoff display, and zero-allocation dot-matrix chart and event-track drawing.",
    bookLink: "https://cui.titan-lang.dev/docs/reference/cui-instruments/",
    bookLabel: "Read in titan-cui docs",
    previewMode: "cui",
    providers: ["cui"],
    files: {
      "main.titan": caffeineMain,
      "README.md": caffeineReadme,
      "model.titan": caffeineModel,
      "view.titan": caffeineView,
    },
  },
  {
    slug: "async-dashboard",
    title: "Async Telemetry Dashboard",
    category: "CUI",
    summary: "Seeded two-Task JSON channel pipeline, live sparkline KPIs, sortable service table, and Ctrl/⌘+K command palette.",
    bookLink: "https://cui.titan-lang.dev/docs/tutorials/build-a-dashboard/",
    bookLabel: "Read in titan-cui docs",
    previewMode: "cui",
    providers: ["cui"],
    files: {
      "main.titan": asyncDashboardMain,
      "README.md": asyncDashboardReadme,
      "telemetry.titan": asyncDashboardTelemetry,
      "model.titan": asyncDashboardModel,
      "view.titan": asyncDashboardView,
    },
  },
  {
    slug: "orbital-hud",
    title: "Orbital HUD",
    category: "CUI",
    summary: "Interactive two-body Kepler solver with custom DrawList painting, split layout, time warp, and frame-paced animation.",
    bookLink: "https://cui.titan-lang.dev/docs/tutorials/custom-drawing/",
    bookLabel: "Read in titan-cui docs",
    previewMode: "cui",
    providers: ["cui"],
    files: {
      "main.titan": orbitalHudMain,
      "README.md": orbitalHudReadme,
      "orbit.titan": orbitalHudOrbit,
      "scene.titan": orbitalHudScene,
    },
  },
  {
    slug: "workbench-studio",
    title: "Workbench Studio",
    category: "CUI",
    summary: "Draggable project tree, Titan/Lua syntax-highlighted code & diff editor, build log, scripted AI assistant, and kanban board.",
    bookLink: "https://cui.titan-lang.dev/docs/how-to/use-generated-components/",
    bookLabel: "Read in titan-cui docs",
    previewMode: "cui",
    providers: ["cui"],
    files: {
      "main.titan": workbenchMain,
      "README.md": workbenchReadme,
      "project.titan": workbenchProject,
      "assistant.titan": workbenchAssistant,
      "workspace.titan": workbenchWorkspace,
      "view.titan": workbenchView,
    },
  },
  {
    slug: "gravity-assist-gpu",
    title: "3D Gravity Assist (GPU)",
    category: "CUI",
    summary: "Same orbital physics as Gravity Assist rendered via portable titan-gpu 3D WebGL2 + titan-cui HUD — one Titan source for native OpenGL and browser.",
    bookLink: "https://gpu.titan-lang.dev/docs/tutorials/first-viewport/",
    bookLabel: "Read in titan-gpu docs",
    previewMode: "cui",
    providers: ["cui", "gpu"],
    files: {
      "main.titan": gravityGpuMain,
      "README.md": gravityGpuReadme,
      "orbit.titan": gravityGpuOrbit,
      "textures.titan": gravityGpuTextures,
      "scene.titan": gravityGpuScene,
      "hud.titan": gravityGpuHud,
    },
  },
  {
    slug: "arcane-library",
    title: "Arcane Library (GPU)",
    category: "CUI",
    summary: "Zoomable 24×24 isometric dungeon & arcane library with dynamic 2D sightline shadows, flickering torchlight, wall cutaway, and click-to-walk character.",
    bookLink: "https://gpu.titan-lang.dev/docs/how-to/isometric-lighting/",
    bookLabel: "Read in titan-gpu docs",
    previewMode: "cui",
    providers: ["cui", "gpu"],
    files: {
      "main.titan": arcaneMain,
      "README.md": arcaneReadme,
      "dungeon/atlas.titan": arcaneAtlas,
      "dungeon/atlas_data.titan": arcaneAtlasData,
      "dungeon/explorer.titan": arcaneExplorer,
      "dungeon/inflate.titan": arcaneInflate,
      "dungeon/level.titan": arcaneLevel,
      "dungeon/map.titan": arcaneMap,
      "dungeon/renderer.titan": arcaneRenderer,
      "dungeon/sight.titan": arcaneSight,
    },
  },
];

export function findExample(slug: string): ExampleDefinition | undefined {
  return examples.find((entry) => entry.slug === slug);
}
