// Pure provider discovery, Titan lexical import scanning, and browser target
// source selection. Mirrors `titan-compiler/source_selection.lua`,
// `titan-compiler/lexer.lua`, and `titan-compiler/parser.lua` without needing
// a running Wasm compiler.

import type { Diagnostic, Files, ProfileKey, ProviderId } from '../types.ts';

const SOURCE_LABELS: Record<string, true> = {
  windows: true, darwin: true, linux: true, browser: true, native: true,
};

// Titan reserved keywords that cannot stand as the local variable name in
// `local NAME = import STRINGLIT` (`titan-compiler/lexer.lua`).
const KEYWORDS: Record<string, true> = {
  and: true, as: true, break: true, case: true, catch: true, const: true, defer: true, do: true, else: true,
  elseif: true, end: true, false: true, finally: true, for: true, foreign: true, function: true, goto: true,
  if: true, import: true, in: true, interface: true, is: true, local: true, nil: true, not: true, or: true,
  owned: true, raise: true, record: true, repeat: true, return: true, then: true, true: true, type: true,
  union: true, until: true, when: true, while: true,
};

export interface ClassifiedSource {
  logical: string;
  label: string | null;
}

/**
 * Mirrors `titan-compiler/source_selection.lua`'s `classify(basename)`:
 * returns `{ logical, label }` for valid `.titan` basenames, or `null` for
 * non-`.titan` files and mis-cased / stacked target labels.
 */
export function classifySourceFilename(basename: string): ClassifiedSource | null {
  if (!basename.endsWith('.titan')) return null;
  const stem = basename.slice(0, -'.titan'.length);
  const dot = stem.lastIndexOf('.');
  if (dot <= 0) return { logical: basename, label: null };
  const base = stem.slice(0, dot);
  const rawLabel = stem.slice(dot + 1);
  const lowerLabel = rawLabel.toLowerCase();
  if (!Object.hasOwn(SOURCE_LABELS, lowerLabel)) return { logical: basename, label: null };
  if (rawLabel !== lowerLabel) return null;
  const prevDot = base.lastIndexOf('.');
  if (prevDot > 0 && Object.hasOwn(SOURCE_LABELS, base.slice(prevDot + 1).toLowerCase())) return null;
  return { logical: `${base}.titan`, label: lowerLabel };
}

export interface SelectedTitanFile {
  path: string;
  text: string;
}

/**
 * Selects the `.titan` files active on target `browser`, mirroring
 * `titan-compiler/source_selection.lua`: excludes native/OS-only variants and
 * prefers `<dir>/<stem>.browser.titan` over `<dir>/<stem>.titan`.
 * Returns a map from logical `.titan` path to `{ path, text }`.
 */
export function browserSelectedTitanFiles(files: Files): Record<string, SelectedTitanFile> {
  const selected: Record<string, SelectedTitanFile & { isBrowser: boolean }> = Object.create(null);
  for (const [path, text] of Object.entries(files)) {
    const slash = path.lastIndexOf('/');
    const dir = slash === -1 ? '' : path.slice(0, slash + 1);
    const basename = slash === -1 ? path : path.slice(slash + 1);
    const classified = classifySourceFilename(basename);
    if (!classified) continue;
    if (classified.label !== null && classified.label !== 'browser') continue;
    const logicalPath = dir + classified.logical;
    const isBrowser = classified.label === 'browser';
    const existing = selected[logicalPath];
    if (!existing || (isBrowser && !existing.isBrowser)) {
      selected[logicalPath] = { path, text, isBrowser };
    }
  }
  const out: Record<string, { path: string; text: string }> = Object.create(null);
  for (const [logicalPath, entry] of Object.entries(selected)) {
    out[logicalPath] = { path: entry.path, text: entry.text };
  }
  return out;
}

/**
 * Addendum A2 / B6.4 / `playground.lua:98-113,168-176`: checks EVERY project filename
 * sent to `titanc.wasm` (including empty-sentinel non-compiler files like
 * `cui.notes` or `gpu/asset.txt`). Returns the first matching local path (bytewise
 * sorted) whose leading component before `/` or `.` equals `pkg`, or `null` if none.
 */
export function detectLocalProviderShadow(files: Files, pkg: ProviderId): string | null {
  let first: string | null = null;
  for (const path of Object.keys(files)) {
    const match = /^[^/.]+/.exec(path);
    if (match && match[0] === pkg && (first === null || path < first)) first = path;
  }
  return first;
}

/** Returns true when any project file's leading component shadows the `'cui'` provider. */
export function detectLocalCuiShadow(files: Files): boolean {
  return detectLocalProviderShadow(files, 'cui') !== null;
}

/** Returns true when any project file's leading component shadows the `'gpu'` provider. */
export function detectLocalGpuShadow(files: Files): boolean {
  return detectLocalProviderShadow(files, 'gpu') !== null;
}

export interface ScannedImport {
  name: string;
  sourceRequired: boolean;
}

function isHexDigit(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

/** Matches an opening long bracket `[=*[` at `pos`, returning `=` count or `-1`. */
function matchLongOpen(src: string, pos: number): number {
  if (src.charCodeAt(pos) !== 91) return -1; // '['
  let i = pos + 1;
  while (i < src.length && src.charCodeAt(i) === 61) i++; // '='
  if (i < src.length && src.charCodeAt(i) === 91) return i - pos - 1;
  return -1;
}

/** Reads a long string starting at `pos` with `eq` equals signs; returns `{ value, next }` or `null` if unclosed. */
function readLongString(src: string, pos: number, eq: number): { value: string; next: number } | null {
  let start = pos + eq + 2;
  if (start < src.length) {
    const c0 = src.charCodeAt(start);
    const c1 = src.charCodeAt(start + 1);
    // Mirror `titan-compiler/lexer.lua:52-63`: linebreak matches `\n\r`, `\r\n`, `\n`, or `\r`.
    if ((c0 === 10 && c1 === 13) || (c0 === 13 && c1 === 10)) start += 2;
    else if (c0 === 10 || c0 === 13) start += 1;
  }
  const closer = `]${'='.repeat(eq)}]`;
  const end = src.indexOf(closer, start);
  if (end === -1) return null;
  return { value: src.slice(start, end), next: end + closer.length };
}

/** Reads and decodes a Titan short string (`'...'` or `"..."`), mirroring `titan-compiler/lexer.lua:81-148`. */
function readShortString(src: string, pos: number): { value: string; next: number } | null {
  const quote = src.charCodeAt(pos);
  let i = pos + 1;
  let out = '';
  while (i < src.length) {
    const ch = src.charCodeAt(i);
    if (ch === quote) return { value: out, next: i + 1 };
    if (ch === 10 || ch === 13) return null; // unclosed short string
    if (ch !== 92) { // not '\'
      out += src[i++];
      continue;
    }
    i++;
    if (i >= src.length) return null;
    const esc = src.charCodeAt(i);
    if (esc === 97) { out += '\x07'; i++; } // \a
    else if (esc === 98) { out += '\b'; i++; } // \b
    else if (esc === 102) { out += '\f'; i++; } // \f
    else if (esc === 110) { out += '\n'; i++; } // \n
    else if (esc === 114) { out += '\r'; i++; } // \r
    else if (esc === 116) { out += '\t'; i++; } // \t
    else if (esc === 118) { out += '\v'; i++; } // \v
    else if (esc === 92 || esc === 39 || esc === 34) { out += src[i++]; }
    else if (esc === 13) { out += '\n'; i += src.charCodeAt(i + 1) === 10 ? 2 : 1; }
    else if (esc === 10) { out += '\n'; i += src.charCodeAt(i + 1) === 13 ? 2 : 1; }
    else if (esc === 122) { // \z skips following whitespace
      i++;
      while (i < src.length && (src.charCodeAt(i) === 32 || (src.charCodeAt(i) >= 9 && src.charCodeAt(i) <= 13))) i++;
    } else if (esc === 120) { // \xHH
      if (i + 2 >= src.length || !isHexDigit(src.charCodeAt(i + 1)) || !isHexDigit(src.charCodeAt(i + 2))) return null;
      out += String.fromCharCode(parseInt(src.slice(i + 1, i + 3), 16));
      i += 3;
    } else if (esc === 117) { // \u{H+}
      if (src.charCodeAt(i + 1) !== 123) return null;
      const close = src.indexOf('}', i + 2);
      if (close === -1 || close === i + 2) return null;
      const hex = src.slice(i + 2, close);
      if (!/^[0-9a-fA-F]+$/.test(hex)) return null;
      const cp = parseInt(hex, 16);
      if (!Number.isSafeInteger(cp) || cp > 0x10ffff) return null;
      out += String.fromCodePoint(cp);
      i = close + 1;
    } else if (esc >= 48 && esc <= 57) { // decimal \d{1,3} <= 255
      let end = i + 1;
      if (end < src.length && src.charCodeAt(end) >= 48 && src.charCodeAt(end) <= 57) end++;
      if (end < src.length && src.charCodeAt(end) >= 48 && src.charCodeAt(end) <= 57) end++;
      const val = parseInt(src.slice(i, end), 10);
      if (val > 255) return null;
      out += String.fromCharCode(val);
      i = end;
    } else {
      return null;
    }
  }
  return null;
}

type Token =
  | { kind: 'word'; text: string }
  | { kind: 'string'; value: string }
  | { kind: 'sym'; text: string };

const MAX_IMPORT_CACHE_ENTRIES = 256;
const importScanCache = new Map<string, readonly ScannedImport[]>();

/**
 * Single-pass $O(n)$ Titan lexical import scanner matching `parser.scan_imports`
 * (`titan-compiler/parser.lua:81-139`): recognizes `local NAME = import STRINGLIT`
 * and `local NAME = import ( STRINGLIT )`, properly stepping over comments,
 * strings, numbers, and `foreign import`. Results are cached per source string (`P4C-7`).
 */
export function scanTitanImports(source: string): ScannedImport[] {
  const cached = importScanCache.get(source);
  if (cached) {
    // Refresh LRU recency.
    importScanCache.delete(source);
    importScanCache.set(source, cached);
    return cached.map(imp => ({ ...imp }));
  }
  const tokens: Token[] = [];
  let i = 0;
  const n = source.length;
  // Skip optional Unix shebang on line 1.
  if (source.startsWith('#!')) {
    const nl = source.indexOf('\n');
    i = nl === -1 ? n : nl + 1;
  }
  while (i < n) {
    const ch = source.charCodeAt(i);
    if (ch === 32 || (ch >= 9 && ch <= 13)) {
      i++;
      continue;
    }
    // Comments: `--[=[...]=]` or `--...`
    if (ch === 45 && source.charCodeAt(i + 1) === 45) {
      const eq = matchLongOpen(source, i + 2);
      if (eq >= 0) {
        const closed = readLongString(source, i + 2, eq);
        if (!closed) break;
        i = closed.next;
      } else {
        const nl = source.indexOf('\n', i + 2);
        i = nl === -1 ? n : nl + 1;
      }
      continue;
    }
    // Short strings
    if (ch === 34 || ch === 39) {
      const str = readShortString(source, i);
      if (!str) break;
      tokens.push({ kind: 'string', value: str.value });
      i = str.next;
      continue;
    }
    // Long strings `[=[...]=]`
    if (ch === 91) {
      const eq = matchLongOpen(source, i);
      if (eq >= 0) {
        const str = readLongString(source, i, eq);
        if (!str) break;
        tokens.push({ kind: 'string', value: str.value });
        i = str.next;
        continue;
      }
      tokens.push({ kind: 'sym', text: '[' });
      i++;
      continue;
    }
    if ((ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch === 95) {
      const start = i++;
      while (i < n) {
        const c = source.charCodeAt(i);
        if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95) i++;
        else break;
      }
      tokens.push({ kind: 'word', text: source.slice(start, i) });
      continue;
    }
    // Numbers (step over hex/float exponents so `0x1e` doesn't split into ident)
    if ((ch >= 48 && ch <= 57) || (ch === 46 && source.charCodeAt(i + 1) >= 48 && source.charCodeAt(i + 1) <= 57)) {
      if (ch === 48 && (source.charCodeAt(i + 1) === 120 || source.charCodeAt(i + 1) === 88)) {
        i += 2;
        while (i < n && (isHexDigit(source.charCodeAt(i)) || source.charCodeAt(i) === 46)) i++;
        if (i < n && (source.charCodeAt(i) === 112 || source.charCodeAt(i) === 80)) {
          i++;
          if (i < n && (source.charCodeAt(i) === 43 || source.charCodeAt(i) === 45)) i++;
          while (i < n && source.charCodeAt(i) >= 48 && source.charCodeAt(i) <= 57) i++;
        }
      } else {
        while (i < n && ((source.charCodeAt(i) >= 48 && source.charCodeAt(i) <= 57) || source.charCodeAt(i) === 46)) i++;
        if (i < n && (source.charCodeAt(i) === 101 || source.charCodeAt(i) === 69)) {
          i++;
          if (i < n && (source.charCodeAt(i) === 43 || source.charCodeAt(i) === 45)) i++;
          while (i < n && source.charCodeAt(i) >= 48 && source.charCodeAt(i) <= 57) i++;
        }
      }
      tokens.push({ kind: 'sym', text: '0' });
      continue;
    }
    // Multi-char symbols (`==`, `~=`, `<=`, `>=`, `..`, `...`, `::`, `//`, `<<`, `>>`, `<|`, `|>`)
    const next = source.charCodeAt(i + 1);
    if ((ch === 61 && next === 61) || (ch === 126 && next === 61) || (ch === 60 && next === 61) ||
        (ch === 62 && next === 61) || (ch === 47 && next === 47) || (ch === 60 && next === 60) ||
        (ch === 62 && next === 62) || (ch === 58 && next === 58) || (ch === 60 && next === 124) ||
        (ch === 124 && next === 62)) {
      tokens.push({ kind: 'sym', text: source.slice(i, i + 2) });
      i += 2;
      continue;
    }
    if (ch === 46 && next === 46) {
      const len = source.charCodeAt(i + 2) === 46 ? 3 : 2;
      tokens.push({ kind: 'sym', text: source.slice(i, i + len) });
      i += len;
      continue;
    }
    tokens.push({ kind: 'sym', text: source[i++] });
  }

  const imports: ScannedImport[] = [];
  for (let t = 0; t < tokens.length; t++) {
    const t0 = tokens[t];
    if (t0.kind !== 'word' || t0.text !== 'local') continue;
    const t1 = tokens[t + 1];
    const t2 = tokens[t + 2];
    const t3 = tokens[t + 3];
    if (!t1 || t1.kind !== 'word' || Object.hasOwn(KEYWORDS, t1.text)) continue;
    if (!t2 || t2.kind !== 'sym' || t2.text !== '=') continue;
    if (!t3 || t3.kind !== 'word' || t3.text !== 'import') continue;
    const t4 = tokens[t + 4];
    if (!t4) continue;
    let raw: string | null = null;
    if (t4.kind === 'string') {
      raw = t4.value;
      t += 4;
    } else if (t4.kind === 'sym' && t4.text === '(') {
      const t5 = tokens[t + 5];
      const t6 = tokens[t + 6];
      if (t5 && t5.kind === 'string' && t6 && t6.kind === 'sym' && t6.text === ')') {
        raw = t5.value;
        t += 6;
      }
    }
    if (raw !== null) {
      const sourceRequired = raw.endsWith('.titan');
      const name = sourceRequired ? raw.slice(0, -'.titan'.length) : raw;
      imports.push({ name, sourceRequired });
    }
  }
  if (importScanCache.size >= MAX_IMPORT_CACHE_ENTRIES) {
    const oldest = importScanCache.keys().next().value;
    if (oldest !== undefined) importScanCache.delete(oldest);
  }
  importScanCache.set(source, imports.map(imp => Object.freeze({ ...imp })));
  return imports;
}

const analysisProfileCache = new WeakMap<Files, { keys: string[]; values: string[]; profile: ProfileKey }>();
const buildProfileCache = new WeakMap<Files, { keys: string[]; values: string[]; profile: ProfileKey }>();

function cachedProfileFor(
  cache: WeakMap<Files, { keys: string[]; values: string[]; profile: ProfileKey }>,
  files: Files,
  compute: (files: Files) => ProfileKey,
): ProfileKey {
  const keys = Object.keys(files);
  const cached = cache.get(files);
  if (cached && cached.keys.length === keys.length) {
    let same = true;
    for (let i = 0; i < keys.length; i++) {
      if (cached.keys[i] !== keys[i] || cached.values[i] !== files[keys[i]]) {
        same = false;
        break;
      }
    }
    if (same) return cached.profile;
  }
  const profile = compute(files);
  cache.set(files, { keys, values: keys.map(k => files[k]), profile });
  return profile;
}

/**
 * Resolves the exact selected source files belonging to emitted unit `stem`
 * following `doc/implementation/folder-modules.md:8-15,47-68` (`P4C-7`):
 * 1. If the folder main `<stem>/<base>.titan` (selected for target `browser`)
 *    exists, the unit is a folder module containing that main plus all immediate
 *    selected sibling `.titan` files directly under `<stem>/`.
 * 2. Otherwise, if the flat file `<stem>.titan` exists, the unit contains ONLY
 *    that flat file (never pulling in unrelated files under `<stem>/`).
 */
function selectedFilesForEmittedStem(
  stem: string,
  active: Record<string, SelectedTitanFile>,
): SelectedTitanFile[] {
  const slash = stem.lastIndexOf('/');
  const base = slash >= 0 ? stem.slice(slash + 1) : stem;
  const folderMain = `${stem}/${base}.titan`;
  if (Object.hasOwn(active, folderMain)) {
    const prefix = `${stem}/`;
    const out: SelectedTitanFile[] = [active[folderMain]];
    for (const [logicalPath, entry] of Object.entries(active)) {
      if (logicalPath === folderMain) continue;
      if (logicalPath.startsWith(prefix) && !logicalPath.slice(prefix.length).includes('/')) {
        out.push(entry);
      }
    }
    return out;
  }
  const flatLogical = `${stem}.titan`;
  if (Object.hasOwn(active, flatLogical)) return [active[flatLogical]];
  return [];
}

/**
 * Returns the browser-selected `.titan` files reachable from `main` via local
 * module imports (falling back to all browser-selected files when `main` is absent).
 */
function reachableSelectedTitanFiles(files: Files): SelectedTitanFile[] {
  const active = browserSelectedTitanFiles(files);
  const root = selectedFilesForEmittedStem('main', active);
  if (root.length === 0) return Object.values(active);
  const seenPaths = new Set<string>();
  const queue: SelectedTitanFile[] = [];
  const enqueue = (entries: readonly SelectedTitanFile[]) => {
    for (const entry of entries) {
      if (!seenPaths.has(entry.path)) {
        seenPaths.add(entry.path);
        queue.push(entry);
      }
    }
  };
  enqueue(root);
  for (let i = 0; i < queue.length; i++) {
    const entry = queue[i];
    for (const imp of scanTitanImports(entry.text)) {
      const stem = imp.name.replace(/\./g, '/');
      if (!stem) continue;
      enqueue(selectedFilesForEmittedStem(stem, active));
    }
  }
  return queue;
}

function classifyEntriesProfile(entries: readonly SelectedTitanFile[], files: Files): ProfileKey {
  const cuiShadow = detectLocalCuiShadow(files);
  const gpuShadow = detectLocalGpuShadow(files);
  let importsCui = false;
  let importsGpu = false;
  let importsGpuCui = false;
  for (const entry of entries) {
    for (const imp of scanTitanImports(entry.text)) {
      if (imp.sourceRequired) continue;
      if (imp.name === 'cui' || imp.name.startsWith('cui.')) importsCui = true;
      else if (imp.name === 'gpu.cui' || imp.name.startsWith('gpu.cui.')) {
        importsGpu = true;
        importsGpuCui = true;
      } else if (imp.name === 'gpu' || imp.name.startsWith('gpu.')) {
        importsGpu = true;
      }
    }
  }
  const wantGpu = !gpuShadow && importsGpu;
  const wantCui = !cuiShadow && (importsCui || (wantGpu && importsGpuCui));
  if (wantCui && wantGpu) return 'cui+gpu';
  if (wantCui) return 'cui';
  if (wantGpu) return 'gpu';
  return 'base';
}

/**
 * Determines which compiler profile (`'base'`, `'cui'`, `'gpu'`, or `'cui+gpu'`)
 * analyzes `files` (`check`, `hover`, `complete`, `generate_dts`).
 * Local `cui` / `gpu` filenames (including sentinels per Addendum A2 / B6.4)
 * always win over the matching installed provider. `import "gpu.cui"` opens
 * `'cui+gpu'` unless a local `cui` shadow is present.
 */
export function analysisProfile(files: Files): ProfileKey {
  return cachedProfileFor(analysisProfileCache, files, snapshot =>
    classifyEntriesProfile(Object.values(browserSelectedTitanFiles(snapshot)), snapshot),
  );
}

/**
 * Determines the minimal compiler profile needed to emit and link `main`:
 * inspects only browser-selected `.titan` files reachable from `main`, so an
 * unreached file importing `gpu.cui` or `cui` never pulls `cui.a` into a
 * `gpu`-only or `base` program (`B6.4`).
 */
export function buildProfile(files: Files): ProfileKey {
  return cachedProfileFor(buildProfileCache, files, snapshot =>
    classifyEntriesProfile(reachableSelectedTitanFiles(snapshot), snapshot),
  );
}

/** Finds the best UTF-16 span for `import "gpu.cui"` inside `text` for diagnostics. */
function findImportSpan(path: string, text: string, target: string): { path: string; from: number; to: number } {
  const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`\\bimport\\s*(?:\\(\\s*(?:["']${escaped}["']|\\[=*\\[(?:\\r\\n|\\n\\r|\\r|\\n)?${escaped}\\]=*\\])\\s*\\)|(?:["']${escaped}["']|\\[=*\\[(?:\\r\\n|\\n\\r|\\r|\\n)?${escaped}\\]=*\\]))`);
  const match = pattern.exec(text);
  if (match) return { path, from: match.index, to: match.index + match[0].length };
  return { path, from: 0, to: Math.min(text.length, 1) };
}

/**
 * Detects B6.4 provider/shadow conflicts: importing `"gpu.cui"` (which links against
 * the installed `cui` provider) while a local project file shadows `"cui"`.
 */
export function detectProviderConflicts(files: Files, scope: 'all' | 'reached' = 'all'): Diagnostic[] {
  const cuiShadow = detectLocalProviderShadow(files, 'cui');
  if (!cuiShadow || detectLocalGpuShadow(files)) return [];
  const entries = scope === 'reached'
    ? reachableSelectedTitanFiles(files)
    : Object.values(browserSelectedTitanFiles(files));
  const diagnostics: Diagnostic[] = [];
  for (const entry of entries) {
    for (const imp of scanTitanImports(entry.text)) {
      if (!imp.sourceRequired && (imp.name === 'gpu.cui' || imp.name.startsWith('gpu.cui.'))) {
        diagnostics.push({
          severity: 'error',
          message: `cannot import "${imp.name}" while local project file "${cuiShadow}" shadows the "cui" provider; rename or remove "${cuiShadow}" to use "${imp.name}"`,
          at: findImportSpan(entry.path, entry.text, imp.name),
        });
        break;
      }
    }
  }
  return diagnostics;
}

/**
 * Computes whether the reached emitted units of a CUI build import `cui.web`
 * (which activates the optional `cui-hud.bindings.mjs` host contract).
 * Unreferenced project files and non-folder nested files never trigger HUD bindings (`P4C-7`).
 */
export function detectReachedCuiHud(files: Files, units: readonly string[]): boolean {
  const active = browserSelectedTitanFiles(files);
  for (const unit of units) {
    if (!unit.endsWith('.c')) continue;
    const stem = unit.slice(0, -2);
    for (const entry of selectedFilesForEmittedStem(stem, active)) {
      for (const imp of scanTitanImports(entry.text)) {
        if (!imp.sourceRequired && imp.name === 'cui.web') return true;
      }
    }
  }
  return false;
}

/**
 * Computes whether the reached emitted units of a GPU build actually import `gpu`
 * or `gpu.cui` (which activates `gpu-webgl.bindings.mjs`). Importing `gpu.math`
 * alone (or pure CPU helpers without `gpu` / `gpu.cui`) returns `false` so zero
 * WebGL2 reflection grants are attached (`B6.4`).
 */
export function detectReachedGpuWebgl(files: Files, units: readonly string[]): boolean {
  const active = browserSelectedTitanFiles(files);
  for (const unit of units) {
    if (!unit.endsWith('.c')) continue;
    const stem = unit.slice(0, -2);
    for (const entry of selectedFilesForEmittedStem(stem, active)) {
      for (const imp of scanTitanImports(entry.text)) {
        if (!imp.sourceRequired && (imp.name === 'gpu' || imp.name === 'gpu.cui')) return true;
      }
    }
  }
  return false;
}
