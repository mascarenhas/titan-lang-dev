#!/usr/bin/env node
/**
 * Dynamically discovers and synchronizes the 6 curated CUI showcase examples
 * from a `titan-cui` checkout into `src/playground/examples/cui/<slug>/`.
 *
 * Usage:
 *   node scripts/sync-cui-examples.mjs --cui-dir <path> [--force]
 *   node scripts/sync-cui-examples.mjs --check --cui-dir <path>
 *
 * Environment fallback: `TITAN_CUI_DIR` when `--cui-dir` is omitted.
 *
 * Discovery policy (`P4D-10`, editable playground READMEs):
 *   - Walks `<cui-dir>/examples/<slug>/` dynamically for each curated slug.
 *   - Syncs eligible browser-target `.titan` sources AND the required root
 *     `README.md` (`relPrefix === "" && entry.name === "README.md"`).
 *   - Explicitly accounts for excluded upstream paths:
 *       * `<slug>/tests/**` (example test suites)
 *       * `orbital-hud/hud_main.browser.titan` (separate custom-WebGL2 HUD entry, Q3)
 *       * non-browser target variants (`*.native|linux|darwin|windows.titan`)
 *     (`examples/web/**` lives outside `<slug>/` and is not synced.)
 *   - Fails closed on symlinks, mis-cased/stacked target labels, missing root
 *     `README.md`, or any other unexpected non-`.titan` file inside `<slug>/`
 *     so new upstream files are never silently dropped.
 *   - `--check` compares normalized POSIX relative paths and exact bytes with
 *     zero missing files, zero extra files, and zero diffs (no durable hashes).
 *   - Write mode refuses to overwrite uncommitted local changes in
 *     `src/playground/examples/cui/` unless `--force` is passed.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const CUI_EXAMPLE_SLUGS = Object.freeze([
  "hello-cui",
  "todo-cui",
  "caffeine-instrument",
  "async-dashboard",
  "orbital-hud",
  "workbench-studio",
]);

const NON_BROWSER_LABELS = new Set(["native", "linux", "darwin", "windows"]);
const ALL_TARGET_LABELS = new Set(["browser", ...NON_BROWSER_LABELS]);
const EXCLUDED_FILES = new Set(["orbital-hud/hud_main.browser.titan"]);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_DEST_DIR = path.join(ROOT, "src/playground/examples/cui");

function fail(message) {
  throw new Error(message);
}

function classifyTitanFilename(basename) {
  if (!basename.endsWith(".titan")) return null;
  const stem = basename.slice(0, -".titan".length);
  const dot = stem.lastIndexOf(".");
  if (dot <= 0) return { logical: basename, label: null };
  const base = stem.slice(0, dot);
  const rawLabel = stem.slice(dot + 1);
  const lower = rawLabel.toLowerCase();
  if (!ALL_TARGET_LABELS.has(lower)) return { logical: basename, label: null };
  if (rawLabel !== lower) fail(`mis-cased target label in source '${basename}'`);
  const prevDot = base.lastIndexOf(".");
  if (prevDot > 0 && ALL_TARGET_LABELS.has(base.slice(prevDot + 1).toLowerCase())) {
    fail(`stacked target labels in source '${basename}'`);
  }
  return { logical: `${base}.titan`, label: lower };
}

/** Dynamically discovers all eligible browser-target `.titan` sources and required root `README.md` under `<cuiDir>/examples/<slug>/`. */
export function discoverUpstreamExamples(cuiDir) {
  const examplesRoot = path.join(path.resolve(cuiDir), "examples");
  if (!fs.statSync(examplesRoot, { throwIfNoEntry: false })?.isDirectory()) {
    fail(`missing upstream examples directory: ${examplesRoot}`);
  }

  const files = new Map();
  const excluded = [];

  for (const slug of CUI_EXAMPLE_SLUGS) {
    const slugRoot = path.join(examplesRoot, slug);
    if (!fs.statSync(slugRoot, { throwIfNoEntry: false })?.isDirectory()) {
      fail(`missing curated upstream example directory: ${slugRoot}`);
    }
    let hasEntry = false;
    let hasReadme = false;

    const walk = (absDir, relPrefix) => {
      const entries = fs.readdirSync(absDir, { withFileTypes: true })
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const entry of entries) {
        const abs = path.join(absDir, entry.name);
        const relInsideSlug = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        const rel = `${slug}/${relInsideSlug}`;

        if (entry.isSymbolicLink()) {
          fail(`unexpected symlink in upstream example: ${rel}`);
        }
        if (entry.isDirectory()) {
          if (relPrefix === "" && entry.name === "tests") {
            excluded.push(`${rel}/`);
            continue;
          }
          walk(abs, relInsideSlug);
          continue;
        }
        if (!entry.isFile()) {
          fail(`unexpected non-file entry in upstream example: ${rel}`);
        }
        if (EXCLUDED_FILES.has(rel)) {
          excluded.push(rel);
          continue;
        }
        if (relPrefix === "" && entry.name === "README.md") {
          hasReadme = true;
          files.set(rel, fs.readFileSync(abs));
          continue;
        }
        const classified = classifyTitanFilename(entry.name);
        if (!classified) {
          fail(`unexpected non-.titan file in upstream example (account for or remove it): ${rel}`);
        }
        if (classified.label !== null && NON_BROWSER_LABELS.has(classified.label)) {
          excluded.push(rel);
          continue;
        }
        if (relPrefix === "" && classified.logical === "main.titan") {
          hasEntry = true;
        }
        files.set(rel, fs.readFileSync(abs));
      }
    };

    walk(slugRoot, "");
    if (!hasEntry) {
      fail(`upstream example '${slug}' is missing main.titan (or main.browser.titan)`);
    }
    if (!hasReadme) {
      fail(`upstream example '${slug}' is missing root README.md`);
    }
  }

  return { files, excluded };
}

/** Walks all existing files in `destDir`, returning normalized POSIX paths -> Buffers. */
export function discoverLocalExamples(destDir) {
  const files = new Map();
  if (!fs.existsSync(destDir)) return files;

  const walk = (absDir, relPrefix) => {
    const entries = fs.readdirSync(absDir, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const abs = path.join(absDir, entry.name);
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        fail(`unexpected symlink in local destination: ${rel}`);
      }
      if (entry.isDirectory()) {
        walk(abs, rel);
      } else if (entry.isFile()) {
        files.set(rel, fs.readFileSync(abs));
      } else {
        fail(`unexpected non-file entry in local destination: ${rel}`);
      }
    }
  };

  walk(destDir, "");
  return files;
}

/** Compares upstream and local file maps by normalized POSIX path and exact bytes. */
export function diffExampleMaps(upstream, local) {
  const missing = [];
  const extra = [];
  const changed = [];

  for (const [rel, upBytes] of upstream) {
    const localBytes = local.get(rel);
    if (!localBytes) missing.push(rel);
    else if (Buffer.compare(upBytes, localBytes) !== 0) changed.push(rel);
  }
  for (const rel of local.keys()) {
    if (!upstream.has(rel)) extra.push(rel);
  }

  missing.sort();
  extra.sort();
  changed.sort();
  return { missing, extra, changed, ok: missing.length === 0 && extra.length === 0 && changed.length === 0 };
}

function dirtyLocalDestEntries(destDir) {
  const relDest = path.relative(ROOT, destDir).split(path.sep).join("/");
  if (!relDest.startsWith("..") && !path.isAbsolute(relDest)) {
    const git = spawnSync("git", ["-C", ROOT, "status", "--porcelain", "--", relDest], { encoding: "utf8" });
    if (git.status === 0) {
      const lines = git.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      return lines;
    }
  }
  // Outside a git repo: treat any populated local tree as dirty unless --force.
  const local = discoverLocalExamples(destDir);
  return local.size > 0 ? [...local.keys()] : [];
}

function pruneEmptyDirs(absDir, stopDir) {
  if (!fs.existsSync(absDir)) return;
  for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
    if (entry.isDirectory()) pruneEmptyDirs(path.join(absDir, entry.name), stopDir);
  }
  if (absDir !== stopDir && fs.readdirSync(absDir).length === 0) {
    fs.rmdirSync(absDir);
  }
}

export function syncCuiExamples({ cuiDir, destDir = DEFAULT_DEST_DIR, check = false, force = false }) {
  if (!cuiDir) fail("missing --cui-dir <path> (or TITAN_CUI_DIR)");
  const { files: upstream, excluded } = discoverUpstreamExamples(cuiDir);
  const local = discoverLocalExamples(destDir);
  const diff = diffExampleMaps(upstream, local);

  if (check) {
    return { mode: "check", upstreamCount: upstream.size, excluded, diff };
  }

  if (diff.ok) {
    return { mode: "write", upstreamCount: upstream.size, excluded, diff, unchanged: true };
  }

  if (!force) {
    const dirty = dirtyLocalDestEntries(destDir);
    if (dirty.length > 0) {
      fail(
        `refusing to overwrite uncommitted local changes in ${path.relative(ROOT, destDir) || destDir} ` +
        `without --force:\n  ${dirty.join("\n  ")}`,
      );
    }
  }

  fs.mkdirSync(destDir, { recursive: true });
  for (const rel of diff.extra) {
    fs.rmSync(path.join(destDir, ...rel.split("/")), { force: true });
  }
  for (const [rel, bytes] of upstream) {
    const outPath = path.join(destDir, ...rel.split("/"));
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, bytes);
  }
  pruneEmptyDirs(destDir, destDir);

  const verified = diffExampleMaps(upstream, discoverLocalExamples(destDir));
  if (!verified.ok) {
    fail(`post-sync verification failed: ${JSON.stringify(verified)}`);
  }
  return { mode: "write", upstreamCount: upstream.size, excluded, diff, unchanged: false };
}

function main() {
  const { values } = parseArgs({
    options: {
      "cui-dir": { type: "string" },
      "dest-dir": { type: "string" },
      check: { type: "boolean", default: false },
      force: { type: "boolean", default: false },
    },
  });
  const cuiDir = values["cui-dir"] || process.env.TITAN_CUI_DIR || "";
  const destDir = values["dest-dir"] ? path.resolve(values["dest-dir"]) : DEFAULT_DEST_DIR;
  const result = syncCuiExamples({ cuiDir, destDir, check: values.check, force: values.force });

  if (result.mode === "check") {
    if (!result.diff.ok) {
      console.error("[sync-cui-examples] DRIFT DETECTED between upstream titan-cui and site examples:");
      for (const rel of result.diff.missing) console.error(`  missing: ${rel}`);
      for (const rel of result.diff.extra) console.error(`  extra:   ${rel}`);
      for (const rel of result.diff.changed) console.error(`  changed: ${rel}`);
      process.exit(1);
    }
    console.log(
      `[sync-cui-examples] OK: ${result.upstreamCount} files across ${CUI_EXAMPLE_SLUGS.length} examples match upstream ` +
      `(${result.excluded.length} excluded paths accounted for).`,
    );
    return;
  }

  if (result.unchanged) {
    console.log(`[sync-cui-examples] Up to date (${result.upstreamCount} files).`);
  } else {
    console.log(
      `[sync-cui-examples] Synced ${result.upstreamCount} files ` +
      `(+${result.diff.missing.length} added, ~${result.diff.changed.length} updated, -${result.diff.extra.length} removed; ` +
      `${result.excluded.length} excluded paths accounted for).`,
    );
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(`[sync-cui-examples] ERROR: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
