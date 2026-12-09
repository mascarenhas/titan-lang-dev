// The editable project: files, preview mode, revision, per-example local
// persistence of user edits, dirty tracking, and Reset support.
import { compilerSources, hasDtsFiles, isCompilerSourcePath, isDtsPath, isPreviewMode, isTitanPath, projectProblem } from "../engine";
import type { BundleStorageProfile, ExampleDefinition, Files, PreviewMode, Project } from "../types";

export const ENTRY = "main.titan";
export const README = "README.md";
export const BINDINGS = "bindings.js";
export const BINDINGS_TEMPLATE = "export default function createBindings(host) {\n  return {};\n}\n";

const DRAFTS_KEY = "titan-playground-drafts-v1";
const LAST_KEY = "titan-playground-last-v1";
const LEGACY_KEY = "titan-playground-project";
const CUSTOM_SLOT = "custom";

// One revision sequence for the page's lifetime: the compiler Worker outlives
// project replacements, so every snapshot it sees must be newer than the last.
let lastRevision = 0;
const nextRevision = () => ++lastRevision;

export type Origin = { kind: "example"; slug: string } | { kind: "share" } | { kind: "saved" };

interface StoredDraft {
  files: Files;
  previewMode: PreviewMode;
  activeFile?: string;
  updatedAt: number;
}

interface DraftBook {
  v: 1;
  drafts: Record<string, StoredDraft>;
}

interface LegacySaved {
  v: 1;
  files: Files;
  previewMode: PreviewMode;
  origin?: Origin;
  changed?: boolean;
}

function isFiles(value: unknown): value is Files {
  return (
    typeof value === "object" &&
    value !== null &&
    Object.values(value).every((text) => typeof text === "string") &&
    projectProblem(value as Files) === null
  );
}

function isStoredDraft(value: unknown): value is StoredDraft {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<StoredDraft>;
  return isFiles(candidate.files) && isPreviewMode(candidate.previewMode);
}

function filesDifferFromBase(files: Files, previewMode: PreviewMode, baseFiles: Files, basePreviewMode: PreviewMode): boolean {
  if (previewMode !== basePreviewMode) return true;
  const keys = Object.keys(files);
  const baseKeys = Object.keys(baseFiles);
  if (keys.length !== baseKeys.length) return true;
  for (const key of keys) {
    if (!Object.hasOwn(baseFiles, key) || files[key] !== baseFiles[key]) return true;
  }
  return false;
}

function readDraftBook(): DraftBook {
  try {
    const raw = localStorage.getItem(DRAFTS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<DraftBook>;
      if (parsed?.v === 1 && parsed.drafts && typeof parsed.drafts === "object") {
        const drafts: Record<string, StoredDraft> = {};
        for (const [slot, entry] of Object.entries(parsed.drafts)) {
          if (isStoredDraft(entry)) drafts[slot] = entry;
        }
        return { v: 1, drafts };
      }
    }
    // One-time migration from the pre-v1 single-slot storage key.
    const legacyRaw = localStorage.getItem(LEGACY_KEY);
    if (legacyRaw) {
      const legacy = JSON.parse(legacyRaw) as Partial<LegacySaved>;
      localStorage.removeItem(LEGACY_KEY);
      if (legacy?.v === 1 && isFiles(legacy.files) && isPreviewMode(legacy.previewMode)) {
        const slot = legacy.origin?.kind === "example" && legacy.origin.slug ? legacy.origin.slug : CUSTOM_SLOT;
        const book: DraftBook = {
          v: 1,
          drafts: {
            [slot]: { files: legacy.files, previewMode: legacy.previewMode, updatedAt: Date.now() },
          },
        };
        writeDraftBook(book, slot);
        localStorage.setItem(LAST_KEY, slot);
        return book;
      }
    }
  } catch {
    // Storage may be disabled or unreadable; work in memory.
  }
  return { v: 1, drafts: {} };
}

function writeDraftBook(book: DraftBook, keepSlot?: string): void {
  try {
    localStorage.setItem(DRAFTS_KEY, JSON.stringify(book));
  } catch {
    // Storage quota hit: evict the oldest other draft once and retry.
    const candidates = Object.entries(book.drafts)
      .filter(([slot]) => slot !== keepSlot)
      .sort((a, b) => (a[1].updatedAt ?? 0) - (b[1].updatedAt ?? 0));
    while (candidates.length > 0) {
      const [oldest] = candidates.shift() as [string, StoredDraft];
      delete book.drafts[oldest];
      try {
        localStorage.setItem(DRAFTS_KEY, JSON.stringify(book));
        return;
      } catch {
        // Keep evicting until it fits or nothing else remains.
      }
    }
  }
}

function readLastSlot(): string | null {
  try {
    return localStorage.getItem(LAST_KEY);
  } catch {
    return null;
  }
}

function writeLastSlot(slot: string): void {
  try {
    localStorage.setItem(LAST_KEY, slot);
  } catch {
    // Ignore when storage is disabled.
  }
}

export class ProjectStore {
  files: Files;
  previewMode: PreviewMode;
  origin: Origin;
  /** Compiler snapshot identity, unique in this page; the compiler echoes it so late replies can be discarded. */
  revision = nextRevision();
  /** Runtime snapshot identity; advances on compiler edits, structural file changes, and `bindings.js` edits. */
  runtimeRevision = nextRevision();
  changed = false;
  /** Files whose text differs from the base example (or changed in a custom project). */
  readonly dirty = new Set<string>();
  /** Last opened project file tab for this workspace. */
  activeFile = ENTRY;

  private readonly baseFiles: Files | null;
  private readonly basePreviewMode: PreviewMode | null;
  private readonly baseBundleStorage: BundleStorageProfile | null;
  private saveTimer = 0;
  private savePending = false;
  private constructor(
    files: Files,
    previewMode: PreviewMode,
    origin: Origin,
    base: { files: Files; previewMode: PreviewMode; bundleStorage?: BundleStorageProfile } | null = null,
  ) {
    this.files = { ...files };
    this.previewMode = previewMode;
    this.origin = origin;
    this.baseFiles = base ? { ...base.files } : null;
    this.basePreviewMode = base ? base.previewMode : null;
    this.baseBundleStorage = base?.bundleStorage
      ? { ...base.bundleStorage, args: [...base.bundleStorage.args] }
      : null;
    this.recomputeDiff();
  }

  /** Opens an example, restoring any saved local edits for that slug. */
  static forExample(example: ExampleDefinition): ProjectStore {
    const book = readDraftBook();
    const draft = book.drafts[example.slug];
    if (draft) {
      const store = new ProjectStore(
        draft.files,
        draft.previewMode,
        { kind: "example", slug: example.slug },
        { files: example.files, previewMode: example.previewMode, bundleStorage: example.bundleStorage },
      );
      if (draft.activeFile && Object.hasOwn(store.files, draft.activeFile)) {
        store.activeFile = draft.activeFile;
      }
      // Clean up stale draft if it now equals the built-in example.
      if (!store.changed) {
        delete book.drafts[example.slug];
        writeDraftBook(book);
      }
      return store;
    }
    return new ProjectStore(
      example.files,
      example.previewMode,
      { kind: "example", slug: example.slug },
      { files: example.files, previewMode: example.previewMode, bundleStorage: example.bundleStorage },
    );
  }

  /** Discards saved edits for an example and returns its pristine files. */
  static resetExample(example: ExampleDefinition): ProjectStore {
    const book = readDraftBook();
    if (Object.hasOwn(book.drafts, example.slug)) {
      delete book.drafts[example.slug];
      writeDraftBook(book);
    }
    writeLastSlot(example.slug);
    return new ProjectStore(
      example.files,
      example.previewMode,
      { kind: "example", slug: example.slug },
      { files: example.files, previewMode: example.previewMode, bundleStorage: example.bundleStorage },
    );
  }

  static fromExample(example: ExampleDefinition): ProjectStore {
    return ProjectStore.forExample(example);
  }

  static fromShare(project: Project): ProjectStore {
    return new ProjectStore(project.files, project.previewMode, { kind: "share" });
  }

  /** Restores the last active example (with its draft) or custom project. */
  static restoreLast(examples: readonly ExampleDefinition[]): ProjectStore | null {
    const book = readDraftBook();
    const last = readLastSlot();
    if (last && last !== CUSTOM_SLOT) {
      const example = examples.find((candidate) => candidate.slug === last);
      if (example) return ProjectStore.forExample(example);
    }
    if (last === CUSTOM_SLOT && book.drafts[CUSTOM_SLOT]) {
      const draft = book.drafts[CUSTOM_SLOT];
      const store = new ProjectStore(draft.files, draft.previewMode, { kind: "saved" });
      store.changed = true;
      if (draft.activeFile && Object.hasOwn(store.files, draft.activeFile)) {
        store.activeFile = draft.activeFile;
      }
      return store;
    }
    return null;
  }

  /** Slugs of built-in examples that currently have saved edits in localStorage. */
  static modifiedSlugs(examples: readonly ExampleDefinition[]): Set<string> {
    const book = readDraftBook();
    const out = new Set<string>();
    for (const example of examples) {
      const draft = book.drafts[example.slug];
      if (draft && filesDifferFromBase(draft.files, draft.previewMode, example.files, example.previewMode)) {
        out.add(example.slug);
      }
    }
    return out;
  }

  /** Slot identifier in localStorage (`<slug>` for examples, `"custom"` for edited shares). */
  slotKey(): string {
    return this.origin.kind === "example" ? this.origin.slug : CUSTOM_SLOT;
  }

  /** Whether Reset can restore this project to a built-in example. */
  canReset(): boolean {
    return this.origin.kind === "example" && this.changed;
  }

  /** Records this workspace as the last active slot (skipped for unedited share links). */
  rememberLast(): void {
    if (this.origin.kind === "share" && !this.changed) return;
    writeLastSlot(this.slotKey());
  }

  /** Remembers the active editor file for this workspace without bumping compiler revision. */
  setActiveFile(path: string): void {
    if (!Object.hasOwn(this.files, path) || this.activeFile === path) return;
    this.activeFile = path;
    if (this.changed) this.scheduleSave();
  }
  /** Project files in display order: entry, README.md, other .titan modules, .d.ts declarations, bindings.js, then other files. */
  paths(): string[] {
    const rank = (path: string) =>
      path === ENTRY
        ? 0
        : path === README
          ? 1
          : isTitanPath(path)
            ? 2
            : isDtsPath(path)
              ? 3
              : path === BINDINGS
                ? 4
                : 5;
    return Object.keys(this.files).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  }

  /** Whether a run executes in the opaque preview frame rather than the console worker. */
  usesFrame(): boolean {
    return this.previewMode !== "console" || BINDINGS in this.files || hasDtsFiles(this.files);
  }

  project(): Project {
    return {
      v: 1,
      files: { ...this.files },
      previewMode: this.previewMode,
      ...(this.baseBundleStorage
        ? { bundleStorage: { ...this.baseBundleStorage, args: [...this.baseBundleStorage.args] } }
        : {}),
    };
  }

  /** The `.titan` and `.d.ts` sources the compiler needs. */
  compilerFiles(): Files {
    return compilerSources(this.files);
  }

  edit(path: string, text: string): void {
    if (this.files[path] === text) return;
    this.files[path] = text;
    if (!this.baseFiles) this.dirty.add(path);
    const affectsCompiler = isCompilerSourcePath(path);
    const affectsRuntime = affectsCompiler || path === BINDINGS;
    this.touch(true, affectsCompiler, affectsRuntime);
  }

  add(path: string, text: string): void {
    this.files[path] = text;
    if (!this.baseFiles) this.dirty.add(path);
    this.touch(false);
  }
  remove(path: string): void {
    delete this.files[path];
    if (this.activeFile === path) this.activeFile = ENTRY;
    if (!this.baseFiles) this.dirty.delete(path);
    this.touch(false);
  }

  rename(from: string, to: string): void {
    this.files[to] = this.files[from];
    delete this.files[from];
    if (this.activeFile === from) this.activeFile = to;
    if (!this.baseFiles) {
      this.dirty.delete(from);
      this.dirty.add(to);
    }
    this.touch(false);
  }
  private recomputeDiff(): void {
    if (!this.baseFiles || !this.basePreviewMode) return;
    this.dirty.clear();
    for (const [path, text] of Object.entries(this.files)) {
      if (!Object.hasOwn(this.baseFiles, path) || this.baseFiles[path] !== text) {
        this.dirty.add(path);
      }
    }
    this.changed = filesDifferFromBase(this.files, this.previewMode, this.baseFiles, this.basePreviewMode);
  }

  private touch(debounce: boolean, bumpCompiler = true, bumpRuntime = true): void {
    if (bumpCompiler) this.revision = nextRevision();
    if (bumpCompiler || bumpRuntime) this.runtimeRevision = nextRevision();
    if (this.baseFiles && this.basePreviewMode) {
      this.recomputeDiff();
    } else {
      if (this.origin.kind === "share") this.origin = { kind: "saved" };
      this.changed = true;
    }
    if (debounce) this.scheduleSave();
    else this.save();
  }

  private scheduleSave(): void {
    this.savePending = true;
    if (typeof window === "undefined") {
      this.save();
      return;
    }
    window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => {
      this.saveTimer = 0;
      if (this.savePending) this.save();
    }, 250);
  }

  /** Cancels any pending debounced save without writing to localStorage (used before Reset). */
  cancelSave(): void {
    if (this.saveTimer && typeof window !== "undefined") {
      window.clearTimeout(this.saveTimer);
      this.saveTimer = 0;
    }
    this.savePending = false;
  }

  /** Synchronously flushes any debounced draft write (call before switching projects or unloading). */
  flush(): void {
    if (this.saveTimer && typeof window !== "undefined") {
      window.clearTimeout(this.saveTimer);
      this.saveTimer = 0;
    }
    if (this.savePending) this.save();
  }
  save(): void {
    this.savePending = false;
    if (this.saveTimer && typeof window !== "undefined") {
      window.clearTimeout(this.saveTimer);
      this.saveTimer = 0;
    }
    const slot = this.slotKey();
    writeLastSlot(slot);
    const book = readDraftBook();
    if (this.baseFiles && !this.changed) {
      if (Object.hasOwn(book.drafts, slot)) {
        delete book.drafts[slot];
        writeDraftBook(book);
      }
      return;
    }
    book.drafts[slot] = {
      files: { ...this.files },
      previewMode: this.previewMode,
      activeFile: this.activeFile,
      updatedAt: Date.now(),
    };
    writeDraftBook(book, slot);
  }
}
