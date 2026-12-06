// §69 Plugin public API — type-only re-export barrel (single source of truth).
// Generated into examples/plugins/plugin-api.d.ts via `npm run types:plugin`.
// Type-only: verbatimModuleSyntax requires `export type`.
export type {
  AIAPI,
  AICompleteOptions,
  AIModel,
  // §394 — `ctx.codeBlocks` for both tiers (spec 0073 §4): the API, a renderer's signature and its
  // input, what it returns, and `setSource`'s refusal.
  CodeBlockInfo,
  CodeBlockRefusal,
  CodeBlockRefusalCode,
  CodeBlockRenderer,
  CodeBlocksAPI,
  CommandRegisterOptions,
  CommandsAPI,
  Disposable,
  EditorAPI,
  EditorInsertOptions,
  EditorRefusal,
  EditorRefusalCode,
  EditorSelection,
  EventsAPI,
  ExtensionContext,
  // §395 — what a plugin puts on a file tree row, in both tiers (spec 0074 §4).
  FileDecoration,
  FileDecorationPaletteColor,
  FileDecorationUpdate,
  FileMenuTarget,
  FilesAPI,
  // §393 — `ctx.index` for both tiers (spec 0072 §4) and its rows.
  IndexAPI,
  IndexBacklink,
  IndexLink,
  IndexLinkType,
  IndexOptions,
  IndexSearchMatch,
  IndexSearchOptions,
  IndexSearchResult,
  IndexTag,
  IndexTask,
  IndexTaskOptions,
  InputBoxOptions,
  NetworkAPI,
  PluginCapability,
  PluginEventName,
  PluginFetchInit,
  PluginFetchResponse,
  // §260 Phase 6 — the sandboxed tier's payload for `file:open`/`file:save`; the only way
  // that tier learns a path at all. `PluginFileDelete` / `PluginFileRename` (§395) are built from it.
  PluginFileDelete,
  PluginFileEvent,
  PluginFileRename,
  PluginFileViewerContext,
  PluginFileViewerEdit,
  PluginFileViewerOptions,
  PluginManifest,
  PluginProseMirror,
  PluginSettingField,
  PluginSettingsTabOptions,
  PluginSettingValue,
  PluginSidebarPanelOptions,
  PluginTrust,
  // §385 — `ctx.prompts` for both tiers (spec 0061 §4). No capability gates it. These three,
  // plus `InputBoxOptions` at its own alphabetical place above, are the names an author
  // imports to type a `ctx.prompts` call.
  PromptsAPI,
  QuickPickItem,
  QuickPickOptions,
  RenderedAction,
  RenderedContent,
  // §260 Phase 6 — the SANDBOXED tier's context and surfaces. Published because that tier
  // is the default one: without `SandboxContext` an author writing `activate(ctx)` for a
  // sandboxed plugin has no type to name, which is how the reference port was blocked.
  SandboxContext,
  SandboxEditorAPI,
  SandboxFileDecorationUpdate,
  SandboxFileMenuTarget,
  SandboxFileOptions,
  SandboxFilesAPI,
  SandboxSettingsAPI,
  SandboxUIAPI,
  StatusBarItem,
  StorageAPI,
  TiptapExtensionDef,
  // §260 (스펙 0050) — the TRUSTED tier's per-surface factory context. Same argument as
  // SandboxContext above: without it an author writing a tiptapExtensions factory has no
  // type to name, and the reference plugin had to spell the shape out by hand.
  TiptapPluginContext,
  UIAPI,
  VaultChange,
} from "./types";
