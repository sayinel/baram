// IPC 타입 정의 — ipc-registry.json과 동기화 유지 필수

/** §312 아카이브로 옮길 줄 하나 — 인덱스의 `TaskEntry`에서 그대로 뽑는다. */
export interface ArchiveItem {
  expectedRaw: string;
  line: number;
  path: string;
}

/**
 * §312 아카이브 실행 회계. 넷을 합치지 않는 이유는 §309 배치와 같다 — `stale`은 정상
 * 경합이고 `failed`는 사고다.
 */
export interface ArchiveOutcome {
  /** 실제로 옮겨진 줄 수 */
  archived: number;
  /**
   * #838 아카이브에 붙였지만 원본에서 지우지 못한 줄 — 원본이 그 사이 바뀌었거나 다시 쓰지 못해
   * 이제 두 파일에 있다. 잃은 줄은 없다.
   */
  duplicated: number;
  /** I/O 실패로 옮기지 못한 줄 */
  failed: number;
  /**
   * 다시 읽을 파일 전부 — 이번에 쓴 원본 · 대상과, 쓰려다 그 사이 바뀐 것을 본 원본 · 대상.
   * 호출자가 이만큼만 다시 읽는다.
   */
  paths: string[];
  /** 자격 미달로 그냥 둔 줄 — 경과일 미달, `✅` 없음, 들여쓴 항목, 이미 제자리 */
  skipped: number;
  /** 그 사이 파일이 바뀌어 건너뛴 줄 */
  stale: number;
}

// §3.2 Index types
export interface BacklinkEntry {
  blockId?: string; // ^blockId for block refs/embeds
  context: string;
  line: number;
  linkType?: string; // "wikilink" | "blockRef" | "blockEmbed"
  sourcePath: string;
  targetPath: string;
}

export interface ContextInfo {
  addedAt: number;
  alias?: string;
  color: string;
  contextType: ContextType;
  id: string;
  label: string;
  path: string;
  vaultType?: VaultType;
}

// §80 Context types
export type ContextType = "file" | "folder" | "vault";

export interface CustomExportItem {
  command: string;
  extension: string;
  name: string;
  showInMenu: boolean;
}

export interface DiffChange {
  content: string;
  type: "delete" | "equal" | "insert";
}

export interface DiffHunk {
  changes: DiffChange[];
  newCount: number;
  newStart: number;
  oldCount: number;
  oldStart: number;
}

export interface DiffResult {
  hunks: DiffHunk[];
  stats: DiffStats;
}

export interface DiffStats {
  additions: number;
  deletions: number;
  unchanged: number;
}

// §3.2 Export types
export type ExportFormat = "html" | "pdf";

/** §5.12 — what `read_export_image` gives for one local image (src-tauri/src/export/html_images.rs). */
export interface ExportImage {
  dataUri: string;
  /** The bytes are the original file, not a thumbnail-cache rendition of it. */
  original: boolean;
}

export interface ExportOptions {
  includeYaml?: boolean;
  theme?: string;
}

// Event payloads
export interface FileChangedPayload {
  kind: "created" | "deleted" | "modified";
  path: string;
}

// §3.2 File System types
export interface FileEntry {
  isDir: boolean;
  modifiedAt: number;
  name: string;
  path: string;
  size: number;
}

export interface GitAheadBehind {
  ahead: number;
  behind: number;
}

export interface GitBranchInfo {
  is_current: boolean;
  is_remote: boolean;
  name: string;
}

// §57b Git types
export interface GitChange {
  path: string;
  staged: boolean;
  /** "modified" | "added" | "deleted" | "renamed" | "untracked" */
  status: string;
}

export interface GitDiffHunk {
  header: string;
  lines: GitDiffLine[];
}

export interface GitDiffLine {
  content: string;
  new_lineno: null | number;
  old_lineno: null | number;
  /** "+" | "-" | " " */
  origin: string;
}

export interface GitFileDiff {
  hunks: GitDiffHunk[];
  is_binary: boolean;
  path: string;
}

// §67 Git Advanced types
export interface GitLogEntry {
  author: string;
  author_email: string;
  message: string;
  oid: string;
  parent_count: number;
  short_oid: string;
  timestamp: number;
}

export interface GitRemoteInfo {
  name: string;
  url: string;
}

export interface GitStashEntry {
  index: number;
  message: string;
  oid: string;
}

export interface GitStatusInfo {
  branch: string;
  changes: GitChange[];
  is_repo: boolean;
  repo_root: null | string;
}

export interface IndexStats {
  duration: number;
  filesIndexed: number;
  linksFound: number;
}

/**
 * §393 What `sync_index_paths` answers for one batch: the contexts whose reads may have changed
 * (announced as `vault:changed`), and whether the link index changed (the backlinks panel and the
 * graph re-read). `linksChanged` is true when some change in the batch altered a live index (a
 * note whose links or tags differ, a link target newly registered, a removal that took
 * something) or found no live index for a holding context; it implies `contexts` is not empty —
 * Rust `SyncAnswer`. §34 `notes` · `treeChanged` are for a reader of the notes' text: the batch's
 * notes as the watcher spelled them, and whether notes may have come or gone unnamed (a folder
 * renamed or moved, a removal). Rust's doc states exactly when.
 */
export interface IndexSyncAnswer {
  contexts: string[];
  linksChanged: boolean;
  notes: string[];
  treeChanged: boolean;
}

/**
 * issue 824 What `rescan_index` answers: `IndexSyncAnswer` for what the rebuilds changed, and
 * `retry` when a rebuild failed in a way that may pass, for the batcher to ask again. Rust
 * `RescanAnswer`.
 */
export interface IndexRescanAnswer extends IndexSyncAnswer {
  retry: boolean;
}

/** §393 One path the file watcher reported, and whether every event for it in the batch was `file:changed`. */
export interface IndexSyncPath {
  changedOnly: boolean;
  path: string;
}

export interface IndexUpdatedPayload {
  duration: number;
  filesIndexed: number;
}

// §3.2 Config types
export type JsonValue =
  boolean | JsonValue[] | null | number | string | { [key: string]: JsonValue };

export interface LinkGraph {
  edges: Array<{ crossVault?: boolean; from: string; to: string }>;
  nodes: string[];
}

export interface LLMCompleteInput {
  // §backlog #1 — no apiKey: the backend reads the provider key from the OS keyring.
  baseUrl?: string;
  maxTokens?: number;
  model: string;
  privacyMode?: boolean;
  prompt: string;
  provider?: string;
  requestId: string;
  systemPrompt?: string;
}

export interface LLMDonePayload {
  requestId: string;
  totalTokens: number;
}

export interface LLMErrorPayload {
  error: string;
  requestId: string;
}

// §6.3 Multi-turn message type
export interface LLMMessage {
  content: string;
  role: "assistant" | "system" | "user";
}

export interface LLMTokenPayload {
  requestId: string;
  token: string;
}

/** §3.6 A merge for the merge view — from `merge_texts` (src-tauri/src/snapshot/merge.rs), or from
 *  `mergeWithoutBase`, whose lines are each side's text split at "\n". */
export interface MergeResult {
  /** Whether the merge view ends the text with `lineEnding` once more. */
  finalNewline: boolean;
  /** What the merge view joins the chosen lines with. */
  lineEnding: "\n" | "\r\n";
  segments: MergeSegment[];
}

export type MergeSegment =
  | { base: string[]; external: string[]; kind: "conflict"; local: string[] }
  | { base: string[]; external: string[]; kind: "external" }
  | { base: string[]; kind: "local"; local: string[] }
  | { kind: "unchanged"; lines: string[] };

// §6.3 LLM types
export interface ModelInfo {
  id: string;
  name: string;
}

// §61 Namespace rename result. `Err` from the command means nothing changed on
// disk; what fails after the move is reported here (issue 594).
export interface NamespaceRenameResult {
  filesMoved: number;
  /** false: the files moved, but the link index under the root was not
   *  rebuilt (dropped after a failed rebuild, or the context was removed
   *  meanwhile). Backlinks read empty until the next build. */
  indexRebuilt: boolean;
  /** Referring files whose rewrite was attempted and failed; they still
   *  spell the old directory. */
  skippedFiles: string[];
  /** Files outside the moved directory that could not be read, so whether
   *  they refer to it was never checked. They MAY still spell the old
   *  directory. */
  uncheckedFiles: string[];
  updatedFiles: string[];
}

/** A binary asset (e.g. rasterized Mermaid PNG) sent alongside a Pandoc
 *  export. `data` is raw bytes as a number array (no base64 dependency). */
export interface PandocAsset {
  /** Raw file bytes */
  data: number[];
  /** File name written next to the Pandoc input, e.g. "mermaid-0.png" */
  name: string;
}

/**
 * issue 545 — an image the document refers to by a RELATIVE path, which the
 * backend resolves against the document's directory and stages as an asset
 * under `name` only if the canonical file lies inside a registered context.
 */
export interface PandocImageRequest {
  /** Asset name the markdown already refers to, e.g. "image-0.png" */
  name: string;
  /** The destination as written in the document (relative, may be percent-encoded) */
  source: string;
}

// §55 Pandoc Extended Export types
export type PandocFormat = "docx" | "epub" | "latex" | "rst";

export interface PandocInfo {
  available: boolean;
  path: string;
  version: string;
}

// §69 — this file used to declare its own `RegistryEntry`, `RegistryIndex`,
// `PluginManifest`, `EngineRequirement` and `TiptapExtensionDef`, all imported by nobody:
// `plugin-invoke.ts` and the plugin code have always taken them from
// `src/plugins/types.ts`. Removed rather than updated alongside the optional `engines`,
// because a second copy left behind is worse than no copy — the next person to relax a
// registry field would have had two plausible declarations and no way to tell which one
// runs. They had ALREADY drifted: this `PluginManifest` never gained `trust`, the field
// §260's whole tier model turns on.
//
// `knip.json` ignores `src/ipc/**`, so nothing was ever going to report any of it. That
// ignore rule is the reason five dead types accumulated here; it deserves its own pass.

// §5.10 PDF export options (headless Chrome backend)
export interface PdfOptions {
  landscape?: boolean;
  marginBottom?: number;
  marginLeft?: number;
  marginRight?: number;
  marginTop?: number; // inches
  paperSize?: "a4" | "letter";
  printBackground?: boolean;
  scale?: number;
}

// §82 Native "Open Recent" submenu payload (frontend → update_recent_menu)
export interface RecentMenuEntry {
  enabled?: boolean; // default true; false for non-clickable group headers
  id?: string; // present for kind:"item"; "recent_folder:<path>" | "recent_file:<path>" | "recent_clear"
  kind: "item" | "separator";
  label?: string; // present for kind:"item"
}

// §33 Rename result (file rename, block ID rename). `Err` from the command
// means nothing changed on disk; what fails after the point of no return is
// reported here (issue 594).
/** §33 A file a rename moved besides the one it was asked to rename. */
export interface MovedFile {
  from: string;
  to: string;
}

export interface RenameResult {
  /** Every file the rename moved besides the one it was asked to rename — a
   *  PDF's highlight note and sidecar — so what the app holds for each (an
   *  open tab, the tree, cached content) can follow it: a tab left on the
   *  old path would write the file back there on its next save. Empty for a
   *  block ID rename. */
  moved: MovedFile[];
  /** Files the rename cannot vouch for — each MAY still spell the old name:
   *  a referrer that could not be read, written or resolved, or that changed
   *  after it was read (#838, left as it is); one the index
   *  named that holds nothing to rename now (issue 668). For a file rename
   *  only (issue 678): a file holding links (wikilinks, block references)
   *  that cannot spell the new file name — it is in `updatedFiles` too when
   *  its other links were rewritten — and the renamed note itself under its
   *  NEW path. For both renames (issue 619): a referrer holding a path link
   *  or path reference that is ambiguous — a root holding the referrer, or a
   *  second note folding to the same path where case is kept, reads it as
   *  another note (for a file rename, the respelled text too) — left as
   *  written. For a file rename, also a link behind the vault's own alias
   *  when another vault carries that alias too; a note holding a markdown
   *  link, image or link definition (`[t](x)`, `![a](x)`, `[id]: x`) the
   *  move leaves pointing at the old name, which is never rewritten; and,
   *  for a PDF, a highlight sidecar or highlight note that could not follow
   *  it, under its old path. A block ID rename lists referrers only. */
  skippedFiles: string[];
  /** Files rewritten on disk; a clean open surface of each follows the disk. */
  updatedFiles: string[];
}

export interface RenameTagResult {
  filesModified: number;
  occurrencesReplaced: number;
  /**
   * #838 Files that held the old name but were left as they were: they changed after they were
   * read, or the write failed. They still use it.
   */
  skippedFiles: string[];
  /** #838 Files that could not be read (or whose path is not UTF-8): not looked at. */
  uncheckedFiles: string[];
  /** #838 The files rewritten — the panel brings exactly these into their open tabs. */
  updatedFiles: string[];
}

/** §86 Flat merged settings: global → vault → (future) frontmatter. */
export interface ResolvedSettings {
  aiContextScope?: string;
  aiModel?: string;
  aiPrivacyMode?: boolean;
  dailyNotesFolder?: string;
  defaultNewFileLocation?: string;
  enableMermaid?: boolean;
  enableWikilink?: boolean;
  extensionsDisabled?: string[];
  extensionsEnabled?: string[];
  gitAutoFetchInterval?: number;
  gitAutoPushOnCommit?: boolean;
  markdownSerializationRules?: Record<string, unknown>;
  skillsFolder?: string;
  snapshotIntervalMinutes?: number;
  snapshotMaxCount?: number;
  themeOverride?: string;
}

// §3.2 Search types
export interface SearchOptions {
  caseSensitive?: boolean;
  excludeGlob?: string;
  includeGlob?: string;
  maxResults?: number;
  regex?: boolean;
  wholeWord?: boolean;
}

/**
 * §5.11 Which matches `replaceSearchMatches` replaces: every one, or the one that starts at a
 * 1-based line and 1-based byte column — where `searchFiles` listed one (`SearchResult`).
 */
export type SearchReplaceTarget =
  { column: number; kind: "one"; line: number } | { kind: "all" };

export interface SearchResult {
  column: number;
  filePath: string;
  line: number;
  snippet: string;
}
export interface SnapshotEntry {
  files: SnapshotFileEntry[];
  id: string;
  label: null | string;
  timestamp: string; // ISO 8601
  totalSizeBytes: number;
  type: "auto" | "manual";
}

// §71 Snapshot types
export interface SnapshotFileEntry {
  checksum: string;
  path: string;
  sizeBytes: number;
}

// §350 System font enumeration
export interface SystemFont {
  hasKorean: boolean;
  monospaced: boolean;
  name: string;
  weights: number[];
}

// §56m Tag types
export interface TagEntry {
  count: number;
  tag: string;
}

export interface TaskEntry {
  cancelled: null | string;
  created: null | string;
  done: null | string;
  due: null | string;
  indent: number;
  line: number;
  links: string[];
  path: string;
  priority: number;
  /** 줄 원문 — §305 낙관적 잠금의 비교 기준 */
  raw: string;
  recurrence: null | string;
  scheduled: null | string;
  start: null | string;
  state: TaskState;
  tags: string[];
  text: string;
  /**
   * §18.18 M4 `⏱` 값 그대로 — `1h27m` 또는 `1h27m@2026-08-31T14:03`.
   * 해석은 `utils/tasks/task-timer.ts`가 한다(Rust는 경계만 안다).
   */
  timer: null | string;
}

// §304 Task types
//
// §18.18 M4 widened this from `todo | done`. `doing` and `cancelled` are not
// GFM — a viewer that does not know them shows `[/]` and `[-]` as text rather
// than a checkbox, which the design accepted as the price of having them.
//
// ‼️ Neither new state is a kind of "done". Anything asking "is this finished"
// must test `=== "done"`, never `!== "todo"`, or a cancelled task starts
// counting as completed work.
export type TaskState = "cancelled" | "doing" | "done" | "todo";

/** The marker each state is written as, and read back from. */
export const TASK_STATE_MARKER: Record<TaskState, string> = {
  cancelled: "-",
  doing: "/",
  done: "x",
  todo: " ",
};

// §34 Unlinked Mentions
export interface UnlinkedMention {
  context: string;
  line: number;
  matchText: string;
  sourcePath: string;
}

export interface VaultConfig {
  ai?: { contextScope?: string; model?: string; privacyMode?: boolean };
  appearance?: { theme?: string };
  crossVaultHints?: Record<string, { lastKnownPath: string }>;
  editor?: {
    dailyNotesFolder?: string;
    defaultNewFileLocation?: string;
    skillsFolder?: string;
  };
  extensions?: { disabled?: string[]; enabled?: string[] };
  fileTree?: {
    sortOrder?: string;
  };
  git?: { autoFetchInterval?: number; autoPushOnCommit?: boolean };
  markdown?: {
    enableMermaid?: boolean;
    enableWikilink?: boolean;
    serializationRules?: Record<string, unknown>;
  };
  snapshot?: { intervalMinutes?: number; maxCount?: number };
  vault?: { alias: string; type: string };
  workLog?: {
    enabled?: boolean;
    fileNameFormat?: string;
    folder?: string;
    template?: string;
  };
  zettelkasten?: { favorites?: string[] };
}

export type VaultType = "general" | "journal" | "zettelkasten";
