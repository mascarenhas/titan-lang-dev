#!/usr/bin/env node
/**
 * Dynamically discovers and synchronizes curated `titan-gpu` showcase examples
 * from a `titan-gpu` checkout into `src/playground/examples/gpu/<slug>/`.
 *
 * Usage:
 *   node scripts/sync-gpu-examples.mjs --gpu-dir <path> [--force]
 *   node scripts/sync-gpu-examples.mjs --check --gpu-dir <path>
 *
 * Environment fallback: `TITAN_GPU_DIR` when `--gpu-dir` is omitted.
 *
 * Discovery policy:
 *   - Maps each curated upstream directory (`examples/<upstream>/`) to its
 *     playground example directory (`src/playground/examples/gpu/<slug>/`),
 *     keeping the original Three.js `gravity-assist` untouched (`G10-D10`).
 *   - Syncs eligible browser-target `.titan` sources AND the required root
 *     `README.md`.
 *   - Explicitly accounts for excluded upstream paths:
 *       * `<upstream>/tests/**`
 *       * `gravity-assist/{host.html,host.mjs,verify-gravity.mjs}`
 *       * non-browser target variants (`*.native|linux|darwin|windows.titan`)
 *   - Fails closed on symlinks, mis-cased/stacked target labels, missing root
 *     `README.md`, missing `main.titan`, or any unexpected non-`.titan` file.
 *   - `--check` compares normalized POSIX relative paths and exact bytes with
 *     zero missing files, zero extra files, and zero diffs.
 *   - Write mode refuses to overwrite uncommitted local changes unless `--force`.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const GPU_EXAMPLES = Object.freeze([
  Object.freeze({ upstream: "gravity-assist", slug: "gravity-assist-gpu", sourceSubdir: "" }),
  Object.freeze({ upstream: "arcane-library", slug: "arcane-library", sourceSubdir: "src" }),
]);

const NON_BROWSER_LABELS = new Set(["native", "linux", "darwin", "windows"]);
const ALL_TARGET_LABELS = new Set(["browser", ...NON_BROWSER_LABELS]);
const EXCLUDED_DIRS = new Set([
  "arcane-library/assets",
  "arcane-library/tools",
  "arcane-library/web",
]);
const EXCLUDED_FILES = new Set([
  "gravity-assist/host.html",
  "gravity-assist/host.mjs",
  "gravity-assist/verify-gravity.mjs",
  "arcane-library/build-browser.sh",
  "arcane-library/build-native.sh",
  "arcane-library/lint.sh",
]);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_DEST_DIR = path.join(ROOT, "src/playground/examples/gpu");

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

/** Dynamically discovers eligible browser `.titan` sources + root `README.md` under `<gpuDir>/examples/`. */
export function discoverUpstreamExamples(gpuDir) {
  const examplesRoot = path.join(path.resolve(gpuDir), "examples");
  if (!fs.statSync(examplesRoot, { throwIfNoEntry: false })?.isDirectory()) {
    fail(`missing upstream examples directory: ${examplesRoot}`);
  }

  const files = new Map();
  const excluded = [];

  for (const { upstream, slug, sourceSubdir } of GPU_EXAMPLES) {
    const slugRoot = path.join(examplesRoot, upstream);
    if (!fs.statSync(slugRoot, { throwIfNoEntry: false })?.isDirectory()) {
      fail(`missing curated upstream example directory: ${slugRoot}`);
    }
    let hasEntry = false;
    let hasReadme = false;

    const srcPrefix = sourceSubdir ? `${sourceSubdir}/` : "";
    const walk = (absDir, relPrefix) => {
      const entries = fs.readdirSync(absDir, { withFileTypes: true })
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const entry of entries) {
        const abs = path.join(absDir, entry.name);
        const relInsideSlug = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        const upstreamRel = `${upstream}/${relInsideSlug}`;

        if (entry.isSymbolicLink()) {
          fail(`unexpected symlink in upstream example: ${upstreamRel}`);
        }
        if (entry.isDirectory()) {
          if ((relPrefix === "" && entry.name === "tests") || EXCLUDED_DIRS.has(upstreamRel)) {
            excluded.push(`${upstreamRel}/`);
            continue;
          }
          walk(abs, relInsideSlug);
          continue;
        }
        if (!entry.isFile()) {
          fail(`unexpected non-file entry in upstream example: ${upstreamRel}`);
        }
        if (EXCLUDED_FILES.has(upstreamRel)) {
          excluded.push(upstreamRel);
          continue;
        }
        if (relPrefix === "" && entry.name === "README.md") {
          hasReadme = true;
          files.set(`${slug}/README.md`, fs.readFileSync(abs));
          continue;
        }
        if (srcPrefix && !relInsideSlug.startsWith(srcPrefix)) {
          fail(`unexpected file outside '${sourceSubdir}/' in upstream example: ${upstreamRel}`);
        }
        const destInsideSlug = srcPrefix ? relInsideSlug.slice(srcPrefix.length) : relInsideSlug;
        const destRel = `${slug}/${destInsideSlug}`;
        const classified = classifyTitanFilename(entry.name);
        if (!classified) {
          fail(`unexpected non-.titan file in upstream example (account for or remove it): ${upstreamRel}`);
        }
        if (classified.label !== null && NON_BROWSER_LABELS.has(classified.label)) {
          excluded.push(upstreamRel);
          continue;
        }
        if (destInsideSlug === "main.titan" || (destInsideSlug.indexOf("/") === -1 && classified.logical === "main.titan")) {
          hasEntry = true;
        }
        files.set(destRel, fs.readFileSync(abs));
      }
    };

    walk(slugRoot, "");
    if (!hasEntry) {
      fail(`upstream example '${upstream}' is missing main.titan (or main.browser.titan)`);
    }
    if (!hasReadme) {
      fail(`upstream example '${upstream}' is missing root README.md`);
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
      return git.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    }
  }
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

export function syncGpuExamples({ gpuDir, destDir = DEFAULT_DEST_DIR, check = false, force = false }) {
  if (!gpuDir) fail("missing --gpu-dir <path> (or TITAN_GPU_DIR)");
  const { files: upstream, excluded } = discoverUpstreamExamples(gpuDir);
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
      "gpu-dir": { type: "string" },
      "dest-dir": { type: "string" },
      check: { type: "boolean", default: false },
      force: { type: "boolean", default: false },
    },
  });
  const gpuDir = values["gpu-dir"] || process.env.TITAN_GPU_DIR || "";
  const destDir = values["dest-dir"] ? path.resolve(values["dest-dir"]) : DEFAULT_DEST_DIR;
  const result = syncGpuExamples({ gpuDir, destDir, check: values.check, force: values.force });

  if (result.mode === "check") {
    if (!result.diff.ok) {
      console.error("[sync-gpu-examples] DRIFT DETECTED between upstream titan-gpu and site examples:");
      for (const rel of result.diff.missing) console.error(`  missing: ${rel}`);
      for (const rel of result.diff.extra) console.error(`  extra:   ${rel}`);
      for (const rel of result.diff.changed) console.error(`  changed: ${rel}`);
      process.exit(1);
    }
    console.log(
      `[sync-gpu-examples] OK: ${result.upstreamCount} files across ${GPU_EXAMPLES.length} example(s) match upstream ` +
      `(${result.excluded.length} excluded paths accounted for).`,
    );
    return;
  }

  if (result.unchanged) {
    console.log(`[sync-gpu-examples] Up to date (${result.upstreamCount} files).`);
  } else {
    console.log(
      `[sync-gpu-examples] Synced ${result.upstreamCount} files ` +
      `(+${result.diff.missing.length} added, ~${result.diff.changed.length} updated, -${result.diff.extra.length} removed; ` +
      `${result.excluded.length} excluded paths accounted for).`,
    );
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(`[sync-gpu-examples] ERROR: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
