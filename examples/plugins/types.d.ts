export interface AIAPI {
    complete(prompt: string, opts?: AICompleteOptions): Promise<string>;
    listModels(): Promise<AIModel[]>;
    stream(prompt: string, opts: AICompleteOptions, onToken: (token: string) => void): Promise<void>;
}
export interface AICompleteOptions {
    maxTokens?: number;
    systemPrompt?: string;
}
export interface AIModel {
    id: string;
    name: string;
}
/** §394 The block a code block renderer draws (spec 0073 §4). */
export interface CodeBlockInfo {
    /** The registered context holding the note; `null` for an unsaved note or one in no context. */
    context: null | string;
    lang: string;
    /**
     * The note's path — sandboxed: `/`-relative to the context root (`null` without a context), and
     * `""` when the context is a single file (§89) — the note itself, as the path gate of the file and
     * index calls spells it (Rust `plugin_target_path` takes only `""` or `"."` against such a
     * context); trusted: absolute (spec 0072 D6). `null` for an unsaved note.
     */
    path: null | string;
}
/** §394 A refused `codeBlocks.setSource` rejects with this; its `code` says why (spec 0081 D9). */
export interface CodeBlockRefusal extends Error {
    code: CodeBlockRefusalCode;
}
/**
 * §394 Why `codeBlocks.setSource` refused (spec 0081 D9). Branch on this, not on the message: an
 * error with no `code` is not one of these refusals.
 *
 * - `"block-changed"` — the block changed after the click
 * - `"block-expired"` — the block's token is unknown or has ended — its action is over, it was
 *   used, the plugin unloaded, the plugin's 17th live token ended it, or it is another plugin's
 * - `"not-editable"` — the block's editor cannot be edited
 * - `"other-document"` — the block's note is not the active tab, or the note was loaded again
 *   after the click
 * - `"surface-blocked"` — the editor's document is not the active tab's content right now; the
 *   message gives the reason `ctx.editor` gives for its own `surface-blocked`
 */
export type CodeBlockRefusalCode = "block-changed" | "block-expired" | "not-editable" | "other-document" | "surface-blocked";
/**
 * §394 Draws one block: the fenced source in, HTML · SVG and CSS out — strings, never DOM, in both
 * tiers (spec 0073 D3). A trusted renderer runs on the app's thread: only an asynchronous one can be
 * timed out.
 */
export type CodeBlockRenderer = (source: string, info: CodeBlockInfo) => Promise<RenderedContent> | RenderedContent;
/**
 * §394 `ctx.codeBlocks` — the `codeblocks` capability opens it; the same in both tiers (spec 0073 §4).
 * Without the capability it is a proxy that throws.
 */
export interface CodeBlocksAPI {
    /**
     * Drop the cache of `lang` (every language this plugin draws when omitted) and draw its visible
     * blocks again; off-screen blocks draw when they come into view. Throws for an undeclared
     * language; does nothing for a declared one another plugin draws.
     */
    invalidate(lang?: string): void;
    /**
     * A click on an element with `data-action` inside your rendered output. While the handler's
     * promise is pending, `ctx.prompts` may open — for at most 30 s; in the sandboxed tier that clock,
     * the one a command runs on, stops while a prompt is open and starts again from 30 s when it
     * closes.
     *
     * The action carries the clicked block: `block` names it for {@link CodeBlocksAPI.setSource} (see
     * {@link RenderedAction.block} for when it ends) and `source` is its text at the click.
     */
    onAction(handler: (action: RenderedAction) => Promise<void> | void): Disposable;
    /**
     * Draw ```` ```lang ```` blocks. Only a language declared in `contributions.codeBlocks`; throws when
     * another plugin, loaded first, draws it. Register in `activate`.
     *
     * In the sandboxed tier the app binds a language when `activate` finishes and keeps it bound
     * until the plugin unloads. A language first registered after `activate` is not drawn;
     * registering a language that is already bound replaces its renderer, and its cached results
     * are dropped as in the trusted tier. `dispose()` only stops your renderer answering — a block
     * drawn after it shows an error (a cached result still shows), where in the trusted tier the
     * language falls back to plain code blocks.
     */
    register(lang: string, render: CodeBlockRenderer): Disposable;
    /**
     * §394 spec 0081 — replace the text of the block `block` names ({@link RenderedAction.block}). Its
     * language stays, and the write is one undo step. It works once, until its `block` ends (the
     * action ends, the plugin unloads, or the plugin's 17th live `block` evicts it —
     * {@link RenderedAction.block}), and only while the block's note is the active tab or the block
     * is in the quick capture window.
     *
     * A refusal rejects with a {@link CodeBlockRefusal}. In the sandboxed tier `source` is capped at
     * 65,536 UTF-16 code units; a longer `source`, a malformed `block`, more than four code block
     * requests in flight at once, or a timeout rejects with a plain error that has no `code`.
     *
     * `await` it inside the handler: a call that reaches the app after the action has ended is
     * `block-expired`.
     */
    setSource(block: string, source: string): Promise<void>;
}
export interface CommandRegisterOptions {
    paletteVisible?: boolean;
    title?: string;
}
export interface CommandsAPI {
    execute(id: string, ...args: unknown[]): Promise<unknown>;
    register(id: string, handler: (...args: unknown[]) => unknown, opts?: CommandRegisterOptions): Disposable;
}
/**
 * §382 — `community.json` as Rust hands it over: the community list, beside `index.json`
 * (spec 0058 contract C1). A 404 arrives as an empty list.
 *
 * ‼️ The top-level key is `communityPlugins`, never `plugins`: every tagged release with a
 * registry parser (v0.3.0–v0.7.5, the latest tagged release as of this writing) requires
 * `plugins`, so no build before §382 reads this file as an index (spec 0058 G7).
 * `droppedCount` is Rust's, as on `RegistryIndex`.
 */
export interface CommunityRegistryIndex {
    communityPlugins: RegistryEntry[];
    droppedCount?: number;
    updatedAt?: string;
}
export interface Disposable {
    dispose(): void;
}
/**
 * §388 spec 0067 — the editor surface, the same in both tiers. Markdown both ways, through
 * the app's own round-trip pipeline: `setMarkdown(await getMarkdown())` leaves the document
 * as it was. Every method is async: in the sandboxed tier each call is a mediated round trip,
 * and the trusted tier keeps the same contract so a plugin can move between them.
 *
 * Refusals of a call to a method reject with an `EditorRefusal` whose `code` says why (spec
 * §10). A write from an `editor:readonly` plugin is `not-permitted` in both tiers. A plugin
 * with no editor capability at all is refused differently per tier: the sandboxed tier
 * rejects each call with `not-permitted`, while the trusted tier throws a plain `Error`,
 * synchronously, when the plugin reads any member of `ctx.editor`. Other failures are plain
 * errors with no `code` — among them that trusted-tier `Error`, an exception from the markdown
 * parser (passed through as it is), and in the sandboxed tier a request the frame check
 * refuses (over its size cap, a malformed `replace`), one refused for too many requests in
 * flight, and one that times out.
 */
export interface EditorAPI {
    /** The whole document as markdown. Requires `editor` or `editor:readonly`. */
    getMarkdown(): Promise<string>;
    /**
     * The selection: ProseMirror positions, its text, and a `ref` to replace exactly this
     * range later. The text is plain, with no markdown syntax — marks, link targets and code
     * backticks are left out, and so is the syntax the editor reveals around the caret —
     * while the positions and the `ref` cover the whole range. No method returns the
     * selection's markdown; a plugin that needs markdown reads the whole document with
     * `getMarkdown()`. Requires `editor` or `editor:readonly`.
     */
    getSelection(): Promise<EditorSelection>;
    /**
     * §4.8 The document's PROSE — code blocks and frontmatter excluded, a wikilink's label
     * included; the number the status bar counts. Requires `editor` or `editor:readonly`.
     *
     * Use this, not `getMarkdown()`, for anything that measures or reads the text: counting
     * words, summarising, sending a document to a model. `getMarkdown()` is for round-tripping
     * — it hands back `#`, `|` and `**`, which a word count turns into words. The app's own
     * status bar counts what this returns, so a plugin that uses it agrees with the app instead
     * of contradicting it on screen.
     */
    getText(): Promise<string>;
    /**
     * Replace the selection (or `opts.replace`'s range) with parsed markdown, as its own undo
     * step. Requires `editor`.
     */
    insertMarkdown(markdown: string, opts?: EditorInsertOptions): Promise<void>;
    /**
     * Replace the selection (or `opts.replace`'s range) with plain text, as its own undo step.
     * Requires `editor`.
     */
    insertText(text: string, opts?: EditorInsertOptions): Promise<void>;
    /** Replace the whole document, as its own undo step. Requires `editor`. */
    setMarkdown(markdown: string): Promise<void>;
}
export interface EditorInsertOptions {
    /** A `ref` from `getSelection()`. Without it, the current selection. */
    replace?: string;
}
export interface EditorRefusal extends Error {
    code: EditorRefusalCode;
}
/**
 * §388 spec 0067 §10 — why an editor handler refused. Branch on this, not on the message:
 * a frame-validation refusal, a transport failure or a parser exception carries no code.
 */
export type EditorRefusalCode = "budget" | "cannot-insert-here" | "document-changed" | "no-editor" | "not-permitted" | "ref-other-document" | "ref-range-changed" | "ref-unknown" | "surface-blocked";
export interface EditorSelection {
    from: number;
    /** Opaque. Pass as `replace` to replace exactly this range (spec 0067 §7). */
    ref: string;
    text: string;
    to: number;
}
export interface EventsAPI {
    emit(event: string, ...args: unknown[]): void;
    /**
     * §393 In a registered context, a note (`.md`, `.markdown`) or any other file a link can point
     * at was created, changed (auto-save too), renamed or deleted — by Baram or another program —
     * and the link index already reflects it. A change that leaves a live index as it was may not
     * fire it (deleting a path the index never held, an empty folder appearing). Fires within
     * about two seconds of a change, even while files keep changing, and only for vaults the app
     * watches (the active one and any opened this session); never for hidden files or folders (a
     * name starting with `.`) or tool folders (`.git`, `.obsidian`, `.baram`, `node_modules`). Your
     * own `files.writeFile` in those vaults can fire it too: skip writes whose content
     * is unchanged, or the handler loops. Needs `files` or `files:readonly`, not `events`; without
     * either the subscription is accepted and never fires.
     */
    on(event: "vault:changed", handler: (change: VaultChange) => void): Disposable;
    /**
     * §395 Baram renamed or moved a file or folder (spec 0074 D11): its own rename, move, journal migration
     * or zettel promotion — never a change made outside Baram or by Baram's own git operations, which only
     * `vault:changed` reports. Absolute
     * paths; a folder is one notice, and what it held moved with it. Comes before the same change's
     * `vault:changed` (except in a vault registered through a symlink or another spelling of its folder).
     * Needs `files` or `files:readonly`, not `events`; without either the subscription is accepted and
     * never fires.
     */
    on(event: "file:rename", handler: (oldPath: string, newPath: string, isDir: boolean) => void): Disposable;
    /**
     * §395 Baram deleted (moved to the trash) a file or folder (spec 0074 D10): its own tree delete or zettel
     * inbox delete — never a change made outside Baram, and not what Baram's own git operations do to the
     * working tree, which only `vault:changed` reports. Absolute path; a folder is one notice and what it
     * held went with it. Comes before the same change's `vault:changed` (except in a vault registered
     * through a symlink or another spelling of its folder). Needs `files` or `files:readonly`, not `events`;
     * without either the subscription is accepted and never fires.
     */
    on(event: "file:delete", handler: (path: string, isDir: boolean) => void): Disposable;
    on(event: string, handler: (...args: unknown[]) => void): Disposable;
}
export interface ExtensionContext {
    ai: AIAPI;
    /**
     * §394 Needs `codeblocks` — see {@link CodeBlocksAPI}. `CodeBlockInfo.path` is absolute, or `null`
     * for an unsaved note.
     */
    codeBlocks: CodeBlocksAPI;
    commands: CommandsAPI;
    editor: EditorAPI;
    events: EventsAPI;
    files: FilesAPI;
    /** §393 Needs `files` or `files:readonly` — see {@link IndexAPI}. Paths are absolute. */
    index: IndexAPI;
    network: NetworkAPI;
    pluginId: string;
    pluginPath: string;
    /** §385 Host-drawn prompts (spec 0061). No capability — see {@link PromptsAPI}. */
    prompts: PromptsAPI;
    /** §260 Phase 4c — the user's answers to `contributions.settings`. Read-only. */
    settings: SettingsAPI;
    storage: StorageAPI;
    subscriptions: Disposable[];
    ui: UIAPI;
}
/**
 * §395 What a plugin puts on one file tree row (spec 0074 D4). Every field is optional, and a
 * decoration with none left after the limits below is the same as `null`: no decoration. The
 * colour reaches the badge and the icon, never the file name.
 */
export interface FileDecoration {
    /** One or two characters (grapheme clusters), at most 16 UTF-16 units: a chip at the row's right end, before the git dot. */
    badge?: string;
    /** The badge's and the icon's colour: a palette name, which follows the theme, or `#rrggbb`. */
    color?: `#${string}` | FileDecorationPaletteColor;
    /** Replaces the default file or folder icon: one character, or the name of an icon `defineFileIcon` defined. */
    icon?: {
        glyph: string;
    } | {
        svg: string;
    };
    /**
     * One line of at most 120 UTF-16 units — a longer one is cut and ends in `…`. The row's hover text
     * shows `{plugin name}: {tooltip}`.
     */
    tooltip?: string;
}
/** §395 The palette names (spec 0074 D5). Each is drawn with a theme colour, so it follows the theme. */
export type FileDecorationPaletteColor = "accent" | "blue" | "gray" | "green" | "orange" | "purple" | "red" | "yellow";
/** §395 One update for the trusted `UIAPI.setFileDecorations`: an absolute path, and its decoration or `null`. */
export interface FileDecorationUpdate {
    decoration: FileDecoration | null;
    path: string;
}
/**
 * §395 One item the file tree's right-click menu hands a trusted plugin's command (spec 0074 D16): the
 * absolute path as the tree has it, and whether it is a folder. The handler's first argument is an array of
 * these — every selected item, in the selection's order (click order for Cmd/Ctrl+click, tree order for a
 * Shift range), when the user right-clicked inside a selection of two or more, else the row clicked. Not
 * folded: a folder and a file inside it can both be there. Over 1,000 targets the menu disables the
 * plugin's items. The argument is absent when the command starts any other way (palette, shortcut, status
 * bar), and another plugin's `commands.execute` can pass anything — check it before use.
 */
export interface FileMenuTarget {
    isDir: boolean;
    path: string;
}
export interface FilesAPI {
    listDir(path: string): Promise<string[]>;
    readFile(path: string): Promise<string>;
    writeFile(path: string, content: string): Promise<void>;
}
/**
 * §393 Reads of one registered vault or folder: its links, tags, tasks and text (spec 0072 §4).
 * `files` or `files:readonly` opens it. Answers come from the files on disk — text not saved yet
 * is not in them. Paths follow the tier's file paths (sandboxed: `/`-relative to the context
 * root; trusted: absolute); lines count from 1; a field with no value is `null`, never left out.
 * Read again on `vault:changed`.
 */
export interface IndexAPI {
    /** Links to `path`, in (path, line) order, one per line. The note need not exist yet; a folder is refused. */
    backlinks(path: string, opts?: IndexOptions): Promise<IndexBacklink[]>;
    /** The links `path` holds, in line order. The note must exist. */
    links(path: string, opts?: IndexOptions): Promise<IndexLink[]>;
    /** The notes carrying `tag`, in path order. Every leading `#` is dropped; case is not compared. */
    notesWithTag(tag: string, opts?: IndexOptions): Promise<string[]>;
    /** Full-text search of the `.md` files. Stops after `limit` matches; two matches on one line are two rows. */
    search(query: string, opts?: IndexSearchOptions): Promise<IndexSearchResult>;
    /** The tags and how often each occurs, most frequent first, then by name. */
    tags(opts?: IndexOptions): Promise<IndexTag[]>;
    /** Tasks in (path, line) order, without the folders the app's task panel excludes. */
    tasks(opts?: IndexTaskOptions): Promise<IndexTask[]>;
}
/** §393 One link to a note (`IndexAPI.backlinks`). */
export interface IndexBacklink {
    /** The block a block reference or embed names; `null` for a wikilink. */
    blockId: null | string;
    line: number;
    /** The note that holds the link. */
    path: string;
    /** The text of the line the link is on, trimmed and cut at 200 bytes with `…`. */
    snippet: string;
    type: IndexLinkType;
}
/** §393 One link a note holds (`IndexAPI.links`). */
export interface IndexLink {
    blockId: null | string;
    line: number;
    /** Only when `resolution` is `"resolved"`: the file the link leads to — a non-note file too (`[[Paper.pdf]]`). */
    path: null | string;
    resolution: "otherVault" | "resolved" | "unresolved";
    /** The name inside the brackets, without alias, heading or display text: a block reference's or embed's target with its escapes undone (`%29` is `)`), a wikilink's as written. */
    target: string;
    type: IndexLinkType;
    /** Only when `resolution` is `"otherVault"`: the vault alias the link names. */
    vault: null | string;
}
/** §393 The grammar a link is written in: `[[…]]`, `((…#^id))`, `{{embed ((…#^id))}}`. */
export type IndexLinkType = "blockEmbed" | "blockRef" | "wikilink";
/** §393 Which context a read answers from. */
export interface IndexOptions {
    /**
     * A registered context id. Omitted — sandboxed: the active context. Trusted: a read that
     * takes a path (`backlinks`, `links`, `tasks` with `file`, `search` with `folder`) answers
     * from the innermost vault or folder holding that path, the others from the active context.
     */
    context?: string;
}
/** §393 One search match (`IndexSearchResult.items`). */
export interface IndexSearchMatch {
    line: number;
    path: string;
    /** The matched line, cut about 100 bytes either side of the match and to at most 300 of its characters, so a long match is cut too; a `…` marks each cut end (302 characters at most). */
    snippet: string;
}
/** §393 `IndexAPI.search` options. */
export interface IndexSearchOptions extends IndexOptions {
    caseSensitive?: boolean;
    /** Only this folder: the search starts there, so `docs` does not also search `docs-old`. */
    folder?: string;
    /** From 1 to 1000, default 200 — the number of matches, not of lines or files. */
    limit?: number;
    regex?: boolean;
    /** A word boundary (`\b`) at each end of the match, around the whole query (`\b(?:…)\b`): with `regex`, `a|b` finds the word `a` or the word `b`. */
    word?: boolean;
}
/** §393 What `IndexAPI.search` found, and whether it stopped at `limit` with more to find. */
export interface IndexSearchResult {
    items: IndexSearchMatch[];
    truncated: boolean;
}
/** §393 A tag and how many times it occurs — occurrences, not notes. */
export interface IndexTag {
    count: number;
    tag: string;
}
/** §393 One task (`IndexAPI.tasks`) — the fields of the `baram tasks` row. */
export interface IndexTask {
    cancelled: null | string;
    created: null | string;
    done: null | string;
    due: null | string;
    /** From 1, through front matter: the line an editor shows. */
    line: number;
    links: string[];
    path: string;
    priority: number;
    recurrence: null | string;
    scheduled: null | string;
    start: null | string;
    state: "cancelled" | "doing" | "done" | "todo";
    tags: string[];
    text: string;
}
/** §393 `IndexAPI.tasks` options. */
export interface IndexTaskOptions extends IndexOptions {
    /** Only this note's tasks. */
    file?: string;
    /** Default `"open"` — todo and doing. */
    status?: "all" | "cancelled" | "done" | "open";
}
/**
 * §385 An input box's options (spec 0061 §4). `title` and `placeholder` are shown, cut to 100
 * characters with "…"; either one over 4,096 characters refuses the call outright (§7). `value`
 * is the initial text, at most 1,000 characters (longer refuses the call) — a single-line
 * `<input>` renders none of the newlines it may contain (§7).
 */
export interface InputBoxOptions {
    placeholder?: string;
    title?: string;
    value?: string;
}
export interface InstalledPlugin {
    checksum: string;
    /**
     * §260 Phase 5 — what the user approved at install: the capabilities and trust shown,
     * and, since §382, the channel of the listing and (for a community one) who published
     * it — kept so a later version can be compared against what was actually agreed to
     * rather than against the manifest that shipped with it. Absent for records written
     * before Phase 5; channel and publisher absent for records written before §382.
     *
     * For a dev-folder plugin (§379): the record carries Rust's consent in a release build; a
     * dev build drops it even when the shared `plugin-dev.json` file has one, since choosing
     * the directory there is its own deliberate act (`devRowConsent` in `dev-plugins.ts` is
     * what enforces the drop — this field itself is just storage). A dev-folder consent never
     * carries channel or publisher — those describe a registry listing, and a dev folder is
     * neither.
     *
     * §382 — an update that asks NOTHING still re-records the listing's current claim (narrower
     * capabilities, the channel, the current login), rather than carrying the old record
     * forward unchanged; for a COMMUNITY listing it can never record a different `publisherId`,
     * since a changed id is exactly what would have made it ask (`usePluginActions.ts`'s
     * `handleUpdate`) — a first-party listing taking over an id records none, by design
     * (`claimedConsent` copies `publisher`/`publisherId` for a community channel only).
     */
    consent?: PluginConsent;
    enabled: boolean;
    installedAt: number;
    installPath: string;
    isDev?: boolean;
    manifest: PluginManifest;
    updatedAt: number;
}
export interface LoadedPlugin {
    context?: ExtensionContext;
    disposables: Disposable[];
    id: string;
    manifest: PluginManifest;
    module: PluginModule;
    /**
     * §260 3c-2a — async teardown the loader AWAITS on unload. `Disposable.dispose`
     * is sync-only, but sandbox teardown must complete before the next load or a
     * late `plugin_sandbox_deregister` revokes the new registration. Sandboxed
     * plugins only.
     */
    teardown?: () => Promise<void>;
}
export interface NetworkAPI {
    fetch(url: string, init?: PluginFetchInit): Promise<PluginFetchResponse>;
}
export type PluginCapability = "ai" | "codeblocks" | "commands" | "editor" | "editor:readonly" | "events" | "extensions" | "files" | "files:readonly" | "filetree" | "network" | "settings" | "sidebar" | "statusbar" | "storage" | "viewer";
/**
 * §260 Phase 5 — a snapshot of what the user approved, taken at the moment they
 * approved it. Compared against a later version's request by `plugin-consent.ts`.
 */
export interface PluginConsent {
    /** Exactly what was shown, so a later diff is against the displayed list. */
    capabilities: PluginCapability[];
    /**
     * §382 — the channel of the listing this was approved against. Absent for a dev-folder
     * consent and for every record written before §382 — and an absent channel is NOT read as
     * first-party: before the URL decision of 2026-08-04 an install could come from any
     * registry (spec 0058 §9.2).
     */
    channel?: RegistryChannel;
    /**
     * §394 — the code block languages approved with `codeblocks` (spec 0073 D4), sorted. Present only
     * when the approved manifest held `codeblocks`; absent on every record written before §394, and
     * absent means "accept the next manifest's languages", not "none".
     */
    codeBlocks?: string[];
    /**
     * §382 — the login shown as the publisher. Display only; `publisherId` decides. An update
     * that asks nothing still re-records this field's current value (a rename is not a change
     * of identity); for a COMMUNITY listing it never records a different `publisherId` either —
     * a changed id is exactly what would have made it ask instead. A first-party listing
     * taking over an id records neither field, by design (`claimedConsent` copies them for a
     * community channel only).
     */
    publisher?: string;
    /** §382 — the publisher's numeric GitHub id, which `consentGaps` compares. Never the login. */
    publisherId?: number;
    trust: PluginTrust;
}
/**
 * §260 declarative contribution surface: data in the manifest, read by the host. Every field
 * is serializable (crosses the plugin/host boundary as data).
 *
 * §391 spec 0070 — `menu` and `slash` each name one of `commands` by its `id` and show that
 * command's `title` unless they carry their own. No field declares a shortcut: while the plugin
 * is on, each command in `commands` is listed in Settings > Keybindings for the user to give a
 * key (a trusted plugin also needs the `commands` capability for that). A trusted plugin also
 * registers each declared command with `ctx.commands.register` under the same id.
 */
export interface PluginContributions {
    /**
     * §394 Fenced-code languages this plugin draws (spec 0073 D5), at most 10 — each registered with
     * `ctx.codeBlocks.register`. Needs the `codeblocks` capability, and the capability needs at least
     * one. `lang` matches `^[a-z0-9][a-z0-9-]{0,31}$` and is neither a language Baram draws itself
     * (`mermaid`, `query`, `svg`, `journal-…`) nor one its code blocks highlight (`js`, `python`, …).
     */
    codeBlocks?: Array<{
        lang: string;
    }>;
    /** At most 50 (spec 0070 D11). */
    commands?: Array<{
        id: string;
        palette?: boolean;
        title: string;
    }>;
    /**
     * §395 Items at the foot of the file tree's right-click menu on a file or folder row, at most 5 (spec
     * 0074 D16). Needs the `filetree` capability; either tier may declare them (a trusted plugin also needs
     * `commands`, as for `menu`). `command` names one of `commands`, and the item shows that command's
     * `title` unless it has a `title` of its own (1 to 64 characters). `when: "file"` shows the item only
     * when every target is a file, `"folder"` only when every target is a folder. The command's handler gets
     * the targets as its first argument — `FileMenuTarget[]` in the trusted tier, `SandboxFileMenuTarget[]`
     * in the sandboxed one.
     */
    fileMenu?: Array<{
        command: string;
        id: string;
        title?: string;
        when?: "file" | "folder";
    }>;
    /**
     * Items under the editor's right-click menu, at most 5. `when: "selection"` shows one only
     * while text is selected.
     */
    menu?: Array<{
        command: string;
        id: string;
        title?: string;
        when?: "selection";
    }>;
    /**
     * §394 A sandboxed plugin's sidebar panels (spec 0073 D14), at most 3 — each shows what
     * `ctx.ui.setPanel` sends it. Needs the `sidebar` capability; a trusted manifest declares none (that
     * tier mounts its own DOM with `ui.addSidebarPanel`). `id` follows the contribution id rule; `icon`,
     * when given, is one character (an emoji or a letter) of at most 16 UTF-16 units.
     */
    panels?: Array<{
        icon?: string;
        id: string;
        title: string;
    }>;
    settings?: PluginSettingField[];
    /** Items at the end of the slash menu, at most 10. */
    slash?: Array<{
        command: string;
        description?: string;
        id: string;
        title?: string;
    }>;
    statusBar?: Array<{
        command?: string;
        id: string;
        text: string;
        tooltip?: string;
    }>;
}
export type PluginEventName = "editor:ready" | "file:open" | "file:save";
export interface PluginFetchInit {
    body?: string;
    headers?: Record<string, string>;
    method?: string;
}
export interface PluginFetchResponse {
    body: string;
    headers: Record<string, string>;
    status: number;
}
/**
 * §395 What `file:delete` carries in the sandboxed tier (spec 0074 §4): where the entry was, and whether it
 * was a folder.
 */
export interface PluginFileDelete extends PluginFileEvent {
    isDir: boolean;
}
/**
 * §260 Phase 4a — what a sandboxed plugin is told when a file event fires. Carries a
 * VAULT-RELATIVE path and the context to resolve it against; no absolute path ever
 * crosses the sandbox boundary (see `SandboxFilesAPI`). Pass `context` straight back to
 * `files.*` so a vault switch between the event and the call cannot silently redirect
 * it to a same-named file in another vault.
 */
export interface PluginFileEvent {
    context: string;
    path: string;
}
/** §395 What `file:rename` carries in the sandboxed tier (spec 0074 §4). */
export interface PluginFileRename {
    from: PluginFileEvent;
    isDir: boolean;
    to: PluginFileEvent;
}
/**
 * What the host tells a file viewer when it mounts or updates. `assetUrl` is
 * the file served over the asset: protocol, already cache-busted with
 * `refreshKey` — a viewer that just needs to display the file never touches
 * the filesystem APIs.
 */
export interface PluginFileViewerContext {
    assetUrl: string;
    /**
     * §392 Present only on a mount where editing is allowed: the viewer registered as
     * `editable`, the file is text the host can write back (not markdown, HTML, a raster image or
     * a PDF), and the tab's text has loaded. Absent, the viewer only draws — as every viewer did
     * before §392.
     */
    edit?: PluginFileViewerEdit;
    filePath: string;
    /**
     * Bumped on every save / external reload — re-fetch the file when it changes. §392 An
     * editing mount is not sent an update for it: its own save would send its own change back.
     */
    refreshKey: number;
    /**
     * Shared editor zoom factor (0.5–2.0) driven by useZoom (Cmd+= / Cmd+- /
     * Cmd+0, Ctrl+wheel, pinch). The host container does NOT apply CSS zoom to
     * viewer content — scaling is the viewer's job, with this value.
     */
    zoomLevel: number;
}
/**
 * §392 What an editing mount gets in `ctx.edit`. The tab's source buffer owns the text; the
 * viewer shows it, changes it, and reports that it changed.
 */
export interface PluginFileViewerEdit {
    /**
     * The document changed. Cheap — nothing is serialized here: the host takes the text later,
     * through `getText`, when it needs it (a save, a tab switch, a zoom step). One function per
     * mount; once the mount is gone a call does nothing.
     */
    markChanged(): void;
    /** The tab this mount shows — the key for screen state (scroll, tool, zoom position) that should outlive a remount. */
    tabId: string;
    /** The tab's current text from its source buffer, unsaved changes included — not the file on disk. */
    text: string;
}
/**
 * A custom renderer for file extensions the core editor does not handle itself. Registered
 * via `ui.registerFileViewer` (capability "viewer"). For text files the host keeps its
 * preview ↔ source toggle: the viewer renders the preview side, CodeMirror the source side.
 * Binary safety (skipping UTF-8 reads, blocking saves) stays in the host.
 *
 * §392 A viewer registered as `editable` may also change the text of the file it shows. It
 * still writes nothing: it reports a change (`ctx.edit.markChanged()`) and hands its text
 * back when the host asks (`getText`). Saving, the unsaved mark, auto-save and conflict
 * handling stay the host's. Without `editable` a viewer only draws.
 */
export interface PluginFileViewerOptions {
    /**
     * §392 This viewer can change the file. Editing opens only on a mount that gets `ctx.edit`
     * (see there). Needs `getText` and the plugin's `files` capability — registration throws
     * without either.
     */
    editable?: boolean;
    /** Extensions without the leading dot, lowercase (e.g. ["png", "svg"]). */
    extensions: string[];
    /**
     * §392 Required when `editable`. The text of the document this element shows, NOW. Called
     * only when the viewer has reported a change the host has not taken yet; after a call it is
     * not called again until the next `markChanged`. A zoom step with an untaken change takes
     * it. Must be synchronous, fast and free of side effects, and must not measure layout: it
     * can run after the element has left the document (right before `onUnmount`). Throwing or
     * returning a non-string makes the host keep the last text it took, switch the tab to
     * source view, and tell the user.
     */
    getText?(el: HTMLElement): string;
    id: string;
    onMount(el: HTMLElement, ctx: PluginFileViewerContext): void;
    onUnmount?(el: HTMLElement): void;
    /**
     * Called when ctx changes (zoom / refresh) while mounted. §392 An editing mount gets it only
     * when something other than the viewer changed the text, or the zoom changed. Both carry the
     * current text in `ctx.edit.text` — skip the redraw when it equals your own serialization.
     */
    onUpdate?(el: HTMLElement, ctx: PluginFileViewerContext): void;
}
export interface PluginManifest {
    author: string;
    capabilities: PluginCapability[];
    contributions?: PluginContributions;
    dependencies?: string[];
    description: string;
    engines: {
        baram: string;
    };
    homepage?: string;
    icon?: string;
    id: string;
    keywords?: string[];
    license: string;
    main: string;
    name: string;
    repository?: string;
    tiptapExtensions?: TiptapExtensionDef[];
    trust: PluginTrust;
    version: string;
}
export interface PluginModule {
    [key: string]: unknown;
    activate?(context: ExtensionContext): Promise<void> | void;
    deactivate?(): Promise<void> | void;
}
/**
 * §260 Phase 4c — one declared settings field. The manifest asks the question; the user's
 * answer is host-owned (see `plugin-settings.ts`), and a plugin only ever READS it.
 *
 * §0054 added `description`, `min`/`max` and `options`. An earlier version of this comment
 * said "No range, pattern or enum in v1 — a plugin that needs a bounded value validates it
 * itself, which it must do anyway". The second half is still true and the constraints below
 * do NOT relieve a plugin of it: the persisted record is a config file the user can edit,
 * and `resolvePluginSettings` is the only thing between it and plugin code. What the first
 * half missed is that a bound the plugin keeps to itself is a bound the USER never sees —
 * Bullet Threading clamped `lineWidth` to 0.5–8 and silently returned its default for
 * anything else, so typing `100` changed nothing and explained nothing. These fields move
 * that knowledge to where it can be rendered.
 */
export interface PluginSettingField {
    default?: PluginSettingValue;
    /**
     * One line under the label. Author-written text in the app's own chrome, so it is
     * sanitised on the way out like `label` (§260 Phase 4a).
     */
    description?: string;
    key: string;
    label: string;
    /** `number` only — inclusive. A value outside [`min`, `max`] falls back like a type mismatch. */
    max?: number;
    /** `number` only — inclusive. */
    min?: number;
    /** `enum` only — the values this field may take. Required for `enum`, ignored otherwise. */
    options?: PluginSettingOption[];
    type: PluginSettingType;
}
/**
 * One choice in an `enum` field. `value` is what the plugin is told; `label` is what the
 * user picks, and is sanitised like every other author-written string in the settings pane.
 */
export interface PluginSettingOption {
    label: string;
    value: string;
}
export interface PluginSettingsTabOptions {
    id: string;
    onMount(el: HTMLElement): void;
    onUnmount?(el: HTMLElement): void;
    title: string;
}
export type PluginSettingType = (typeof SETTING_TYPES)[number];
/** What a resolved setting can be — one per `SETTING_TYPES` member. */
export type PluginSettingValue = boolean | number | string;
export interface PluginSidebarPanelOptions {
    icon?: string;
    id: string;
    onMount(el: HTMLElement): void;
    onUnmount?(el: HTMLElement): void;
    title: string;
}
export type PluginStatus = "disabled" | "enabled" | "installing" | "not-installed";
export type PluginTrust = "sandboxed" | "trusted";
/**
 * §385 Host-drawn prompts (spec 0061). Both tiers, no capability: what bounds them is WHEN they
 * may open — only while one of this plugin's commands, started by the user, is still running,
 * and only until the user types, clicks or drops something outside the prompt (dictation
 * counts as typing).
 *
 * Resolves `undefined` when the user cancels (Esc, a click outside, an app palette opening).
 * Rejects when the call is refused: outside that window, another prompt already open, focus
 * inside a frame, covered by another window, or a malformed/over-limit request —
 * `showQuickPick` requires 1–5,000 items with unique ids.
 *
 * A cancel, or a refusal because another window covers the prompt, ends the flow — later
 * prompts are refused until the user runs a command again. A pick, an entered value, or any
 * OTHER refusal (outside the window, already open, focus in a frame, a bad shape) does not.
 */
export interface PromptsAPI {
    /** Ask for a line of text; resolves with what was typed (`""` is an answer). */
    showInputBox(opts?: InputBoxOptions): Promise<string | undefined>;
    /** Show `items` to filter and pick from; resolves with the chosen item's `id`. 1–5,000 items, ids unique. */
    showQuickPick(items: QuickPickItem[], opts?: QuickPickOptions): Promise<string | undefined>;
}
/**
 * §385 One quick-pick row. `id` comes back (≤ 100 characters, unique — over-long or duplicate
 * refuses the call, never truncates). `label` and `description` are shown, cut to 200 characters
 * with "…"; either one over 4,096 characters refuses the call outright (spec 0061 §7).
 */
export interface QuickPickItem {
    description?: string;
    id: string;
    label: string;
}
/**
 * §385 A quick pick's options (spec 0061 §4). `title` and `placeholder` are shown, cut to 100
 * characters with "…"; either one over 4,096 characters refuses the call outright (§7).
 */
export interface QuickPickOptions {
    placeholder?: string;
    title?: string;
}
/**
 * §382 — which registry file a listing came from: `index.json` is Baram's own channel,
 * `community.json` the community one.
 *
 * LOCAL, like `demotedBecause` and `droppedCount`: `fetchRegistryIndex` stamps it by the file
 * it read, and nothing on the wire can set it — an entry has no way to call itself
 * first-party (spec 0058 §9.1).
 */
export type RegistryChannel = "community" | "first-party";
export interface RegistryEntry {
    author: string;
    capabilities: PluginCapability[];
    /** §382 — see `RegistryChannel`. Absent on an entry synthesised from a manifest. */
    channel?: RegistryChannel;
    checksum: string;
    /**
     * §260 Phase 6 — why `fetchRegistryIndex` stripped this entry's tier, when it did.
     *
     * NOT a registry field: it is set locally, never read off the wire, and exists so the
     * marketplace can explain the right remedy. `unknown-tier` and `unknown-capability` are set
     * by `normalizeIndex` (`registry-client.ts`): an `unknown-tier` entry really may predate the
     * trust model ("ask the author"); an `unknown-capability` entry usually means the registry
     * is NEWER than this build, where the remedy is the opposite direction ("update Baram").
     * Absent for a genuinely legacy entry, which carried no tier to begin with.
     *
     * §382 adds `community-trusted`, set by `applyCommunityRules` (`community-registry.ts`): a
     * community entry declaring full trust, which this build lists but will not install
     * (community plugins are sandboxed only until spec 0058's stage 3). The remedy is neither
     * the author's nor an app update's.
     */
    demotedBecause?: "community-trusted" | "unknown-capability" | "unknown-tier";
    description: string;
    downloads?: number;
    downloadUrl: string;
    /**
     * The minimum app version this entry declares — optional to READ, required to PUBLISH.
     *
     * Authors must still declare it (the plugin development guide), and
     * `scripts/validate-index.ts` refuses to publish an index without it. Optional here
     * because the alternative is worse in both directions: Rust's `RegistryEntry` drops an
     * entry it cannot deserialize, so a required field would make an omission delete the
     * plugin from the marketplace rather than report it — and `unmetBaramFloor` already
     * treats an absent floor as "no opinion" and installs, so nothing downstream wants the
     * strictness anyway. Be liberal in what you accept; be strict at the publish gate.
     *
     * ‼️ Not a fail-open: an omission DEFERS the floor check to `handleInstall`'s
     * post-download re-check against `result.manifest.engines`, where `PluginManifest.engines`
     * is still required. It costs a wasted download, not an unprotected install. (The update
     * path is the exception, and `handleUpdate` refuses an absent floor for that reason.)
     */
    engines?: {
        baram: string;
    };
    homepage?: string;
    icon?: string;
    id: string;
    keywords?: string[];
    /**
     * §360 — which marketplace this entry belongs to.
     *
     * Absent reads as `"plugin"` — every index published before §360 has no such field, and
     * this build must keep listing those entries exactly as it always has. NOT normalized to a
     * literal `"plugin"` by `fetchRegistryIndex`: callers read absence as legacy plugin
     * themselves, the same way `!entry.trust` is read directly rather than defaulted, so a
     * genuinely legacy entry stays distinguishable from one that arrived already stamped.
     *
     * `normalizeIndex` drops (not demotes) an entry whose `kind` is present but unrecognized —
     * there is no "legacy kind" to demote it to the way an unknown `trust` demotes to legacy,
     * and letting an unknown kind reach a consent screen this build cannot enforce is exactly
     * what `VALID_CAPABILITIES` already refuses for capabilities.
     */
    kind?: RegistryEntryKind;
    license: string;
    name: string;
    /**
     * Spec 0063 §5.1 — a theme entry's preview palette. The publish step (6b-2) extracts it
     * from the package's tokens with the same function the app uses. A value off the wire is
     * not trusted until `normalizeIndex` filters it through `registryPreviewPalettes` — after
     * normalization it is exactly this type. Absent on non-theme entries.
     *
     * Why this is shaped structurally instead of importing `PreviewPalettes`
     * (`../themes/theme-preview-palette`): this file also compiles under
     * `tsconfig.plugin-api.json` (`rootDir: src/plugins`, `npm run types:plugin:check`), and
     * that config fails with `TS6059` the moment a file outside `src/plugins` enters the
     * program from here — a type-only import as much as an inline `import(...).X` reference
     * (measured: both were tried, and both hit the same error). The `PreviewPalettes` that
     * `registryPreviewPalettes()` returns assigns straight into this wider shape (a
     * literal-key union is a subtype of `Record<string, string>`).
     */
    preview?: {
        readonly dark?: Readonly<Record<string, string>>;
        readonly light?: Readonly<Record<string, string>>;
    };
    /**
     * §382 — the GitHub login of whoever published a COMMUNITY entry, shown as `@publisher`.
     * Display only; `publisherId` is the identity. `applyCommunityRules` refuses an entry whose
     * value is not a GitHub login, so nothing else reaches the screen.
     */
    publisher?: string;
    /** §382 — the publisher's numeric GitHub user id. A login can be renamed or re-registered; this cannot. */
    publisherId?: number;
    /**
     * Where this listing's README lives, so the marketplace can show it BEFORE an install.
     *
     * Absent is legal and permanent: a plugin whose archive has no README, and every entry
     * published before this field existed.
     *
     * ‼️ NOT FETCHED FROM THE WEBVIEW. The CSP's `connect-src` does not list any registry
     * host, and it must not — the whole point of `plugin_fetch_registry` is that the registry
     * is reached through Rust. `fetchPluginReadme` passes this URL *and* the index URL it came
     * from, because the check that matters is "is this under the registry that listed it", and
     * an entry cannot answer that about itself.
     */
    readme?: string;
    /** §382 — the numeric id of the plugin's GitHub repository (community entries). */
    repoId?: number;
    repository?: string;
    trust?: PluginTrust;
    version: string;
}
/** The two marketplaces §360 knows about. Anything else predates or postdates this build. */
export type RegistryEntryKind = "plugin" | "theme";
/**
 * How many entries Rust discarded because it could not deserialize them.
 *
 * Produced by the app, never read off the wire (`RawRegistryIndex` has no such field), so a
 * registry cannot assert one. `registry-client.ts` reads it only to feed a dev-console
 * `logger.warn` (see that call site) — no UI shows it to the user. `src-tauri/src/logging`
 * installs an implementation behind the Rust-side `log::warn!`, so in a release build the
 * Rust log is where a drop is recorded and the dropped ids are named; this count is what a
 * frontend developer sees without one.
 */
export interface RegistryIndex {
    /**
     * §382 — why `community.json` contributed nothing this time, when it failed and no cached
     * copy was left to serve. Produced by `fetchRegistryIndex`; Rust's `RegistryIndex` has no
     * such field, so the wire cannot claim one.
     */
    communityError?: string;
    droppedCount?: number;
    plugins: RegistryEntry[];
    updatedAt?: string;
}
/** §394 A click on a `data-action` element of a rendered block (spec 0073 §4). */
export interface RenderedAction extends CodeBlockInfo {
    /** The clicked element's `data-action` value. */
    action: string;
    /**
     * §394 spec 0081 — opaque; names the clicked block for {@link CodeBlocksAPI.setSource}. It ends
     * when this action does (every handler has settled, or the time limit has passed), when a
     * `setSource` with it succeeds, or when the plugin unloads. A plugin holds at most 16 live
     * `block` values: a 17th ends the oldest.
     */
    block: string;
    /** The clicked block's text at the click. */
    source: string;
}
/**
 * §394 What a renderer returns; the host sanitizes it before drawing (spec 0073 D8 · D9).
 */
export interface RenderedContent {
    /**
     * Goes into this block's shadow root only. `url()` (also `data:`), URL-taking functions
     * (`image-set()` …), at-rules other than `@media` · `@supports` · `@keyframes` · `@container`,
     * `:host`-family selectors, and the text `</` (an export writes this CSS into a `<style>`, which
     * it would close) are refused. `</` in a comment can be refused too: most comments are dropped
     * first, but some are kept, a top-level `/*!` one among them. `!important` is removed. At most
     * 64 KiB.
     */
    css?: string;
    /**
     * HTML · SVG. Scripts, handlers, `style`, form inputs, media elements and remote URLs are removed;
     * images are `data:image/*`. At most 1 MiB.
     */
    html: string;
}
/**
 * What a sandboxed plugin's `activate` receives — the sandboxed tier's counterpart to
 * `ExtensionContext`.
 *
 * ‼️ Per-member notes go INSIDE the member's doc comment. `perfectionist` sorts these
 * members on every lint run, and a bare `//` block between two of them stays put while the
 * member it described moves away — which already happened once here, leaving the 3c-1
 * broker note sitting above `editor`. The same rule is written at the top of `protocol.ts`
 * for the same reason.
 *
 * §260 3c-1 — the BROKERED members (`files`, `network`, `storage`) are routed through
 * `broker` (= `plugin_call` in production) and exposed unconditionally: the Rust
 * authorizer, keyed on the Tauri-verified `window.label()`, is the real per-call capability
 * gate, so an op for an unregistered capability fails closed there rather than here. The
 * HOST-MEDIATED members (`ai`, `editor`, `ui`) are gated in the main realm instead, because
 * their policy or their subject lives there.
 *
 * §260 Phase 6 — declared HERE rather than beside the client runtime, so plugin authors can
 * name it: `public-api.ts` re-exports only from this module, and pulling it from
 * `sandbox-client.ts` would drag the internal transport/protocol declarations into the
 * published `examples/plugins` surface. Its siblings (`SandboxEditorAPI`, `SandboxUIAPI`,
 * …) were always here.
 */
export interface SandboxContext {
    /**
     * §260 3c-2c — host-mediated, NOT brokered in Rust: the model, provider and
     * privacy-mode decisions live in the main realm, and the request carries none of
     * them. The `ai` capability is checked host-side, which is enforcing because a
     * `plugin-*` window holds no `llm_*` ACL grant.
     */
    ai: AIAPI;
    /**
     * §394 — the same API as the trusted tier's (spec 0073 D3), with `CodeBlockInfo.path` relative to
     * the context root (see its doc for `null` and `""`). Without `codeblocks` every call throws.
     * Register in `activate`: the app draws only the languages registered before it finishes.
     */
    codeBlocks: CodeBlocksAPI;
    commands: {
        register(id: string, handler: (...args: unknown[]) => unknown): void;
    };
    /**
     * §260 Phase 4b — the document, mediated by the host (it lives in the main realm). A
     * read arrives as a STAGED payload pulled through the broker rather than in the response
     * frame; `getMarkdown` hides that round trip.
     */
    editor: EditorAPI;
    events: {
        emit(event: string, ...args: unknown[]): void;
        /** §393 See `EventsAPI.on("vault:changed")` — the same event, the same payload. */
        on(event: "vault:changed", handler: (change: VaultChange) => void): void;
        /**
         * §395 See `EventsAPI.on("file:rename")`. `from` and `to` are each relative to their own context — a
         * move between nested vaults names two. Not sent when either path is in no registered context.
         */
        on(event: "file:rename", handler: (rename: PluginFileRename) => void): void;
        /** §395 See `EventsAPI.on("file:delete")`. Not sent for a path in no registered context. */
        on(event: "file:delete", handler: (deletion: PluginFileDelete) => void): void;
        /**
         * §260 Phase 4a — overloaded so the file events' payload actually reaches plugin
         * code as `PluginFileEvent` (code review nit): with only the `unknown[]` signature an
         * author had to cast to learn the shape of the very thing this phase added.
         */
        on(event: "file:open" | "file:save", handler: (file: PluginFileEvent) => void): void;
        on(event: string, handler: (...args: unknown[]) => void): void;
    };
    files: SandboxFilesAPI;
    /**
     * §393 — brokered like `files`, and exposed unconditionally for the same reason: the Rust
     * authorizer admits the six index ops on `files` or `files:readonly`. Paths are relative to the
     * context root, as in `files`; pass `opts.context` from a `PluginFileEvent` or a `VaultChange`.
     */
    index: IndexAPI;
    network: NetworkAPI;
    /**
     * §385 — host-drawn prompts. The `PromptsAPI` contract (see its doc comment) plus two
     * refusals only this tier checks, before anything is sent: a string holding a lone surrogate,
     * and a request larger than the IPC frame limit (spec 0061 §4, §9).
     */
    prompts: PromptsAPI;
    /**
     * §260 Phase 4c — the values the user set for this plugin's declared fields. Read-only
     * and host-mediated: the record is the app's, and `settings:changed` (delivered without a
     * payload) is the signal to read it again.
     */
    settings: SandboxSettingsAPI;
    storage: StorageAPI;
    /**
     * §260 Phase 4a — data-only UI: the host renders on this plugin's behalf, so there is no DOM here
     * (that is the trusted tier's `UIAPI`); a panel's HTML and CSS are strings the host sanitizes (§394).
     * Host-mediated like `ai`, and gated there — attribution, sanitising and rate limiting cannot be
     * enforced in this realm.
     */
    ui: SandboxUIAPI;
}
/** @deprecated The same as `EditorAPI` since §388 — kept so existing type references compile. */
export type SandboxEditorAPI = EditorAPI;
/**
 * §395 One update for the sandboxed `SandboxUIAPI.setFileDecorations` (spec 0074 D7): `path` is names joined
 * by "/", at most 4,096 UTF-16 units — no leading "/", no empty, "." or ".." name, no "\"
 * (`""` is the context root itself, and the only path a single-file context takes); `context` is a
 * registered context id. Left out, it is the context the app shows when the call arrives. That can differ
 * from the one `ctx.files` reads without a context while the user switches vaults, and after the app
 * switches to a single-file context only `""` is accepted: a context-less call with another path is refused
 * whole.
 */
export interface SandboxFileDecorationUpdate {
    context?: string;
    decoration: FileDecoration | null;
    path: string;
}
/**
 * §395 One item the file tree's right-click menu hands a sandboxed plugin's command (spec 0074 D16): its
 * path relative to the registered context `context`, as a `PluginFileEvent` carries one, and whether it is
 * a folder. Chosen as `FileMenuTarget`s are; the menu disables the plugin's items when an item is in no
 * registered context. Absent when the command starts any other way; a trusted plugin's
 * `commands.execute` can pass anything that JSON carries — check it before use.
 */
export interface SandboxFileMenuTarget {
    context: string;
    isDir: boolean;
    path: string;
}
export interface SandboxFileOptions {
    /** Registered context id to resolve `path` against. Default: the active context. */
    context?: string;
}
/**
 * §260 Phase 4a — the sandboxed tier's file API.
 *
 * Same three operations as `FilesAPI`, but `path` is **relative to a context root the
 * plugin is never told**: the host discloses no absolute path, and Rust refuses one
 * (along with `..`) outright. `""` is the context root, so `listDir("")` enumerates the
 * vault without any bootstrap path.
 *
 * `opts.context` anchors the call to a specific registered context — use the `context`
 * from a `PluginFileEvent`. Omitted, it means whichever context is active *now*.
 */
export interface SandboxFilesAPI {
    listDir(path: string, opts?: SandboxFileOptions): Promise<string[]>;
    readFile(path: string, opts?: SandboxFileOptions): Promise<string>;
    writeFile(path: string, content: string, opts?: SandboxFileOptions): Promise<void>;
}
/**
 * §260 Phase 4c — the sandboxed tier's settings surface: read-only, and asynchronous
 * because the values live in the main realm.
 *
 * There is no `set`. A setting is the user's answer to a question this plugin's manifest
 * asked; a plugin that could write one could silently undo a choice the user made, with
 * nothing in the UI showing that it moved. Use `storage` for state of your own.
 */
export interface SandboxSettingsAPI {
    /**
     * Every field declared in `contributions.settings`, with its current value — always of
     * the declared type, and never a key the manifest does not declare. Requires the
     * `settings` capability.
     *
     * Subscribe to `"settings:changed"` through `events.on` to learn when to call this again;
     * that notification carries no values, so re-reading is how a plugin sees them.
     */
    getAll(): Promise<Record<string, PluginSettingValue>>;
}
/**
 * §260 Phase 4a — the sandboxed tier's UI surface: no DOM and no element handle. Everything here is
 * data the host renders on the plugin's behalf, which is why it can be offered to code the app does
 * not trust. §394 — a panel's content is HTML and CSS as strings, which the host sanitizes before it
 * draws them, as it does a code block renderer's result. Arbitrary-DOM panels and injected styles
 * remain trusted-tier only (see `UIAPI`).
 */
export interface SandboxUIAPI {
    /** §395 Remove every decoration this plugin set (spec 0074 D15); its icons stay defined. Needs `filetree`. */
    clearFileDecorations(): Promise<void>;
    /**
     * §395 Define or redefine icon `name` for `FileDecoration.icon.svg` (spec 0074 D6) — the same rules as
     * `UIAPI.defineFileIcon`. Needs `filetree`.
     */
    defineFileIcon(name: string, svg: string): Promise<void>;
    /**
     * §394 A click on an element with `data-action` inside panel `id`'s content: `handler` gets the
     * value. Only a panel declared in `contributions.panels`; throws for any other. While the handler's
     * promise is pending, `ctx.prompts` may open — for the 30 s a command runs on, which stops while a
     * prompt is open and starts again from 30 s when it closes. Several handlers may listen to one panel.
     */
    onPanelAction(id: string, handler: (action: string) => Promise<void> | void): Disposable;
    /**
     * §395 Set, or with `decoration: null` remove, this plugin's decoration of each path (spec 0074 D2 · D7).
     * Paths are relative to a context root, in the form `SandboxFileDecorationUpdate` describes.
     * The limits and the order of calls are `UIAPI.setFileDecorations`'s; a call this realm can tell is
     * malformed or too large to send is refused before it is sent. Needs `filetree`.
     */
    setFileDecorations(updates: SandboxFileDecorationUpdate[]): Promise<void>;
    /**
     * §394 Show `content` in panel `id`, one declared in `contributions.panels` (which needs `sidebar`).
     * Throws at once for an undeclared id and for content over a limit — 1 MiB of HTML or 64 KiB of CSS
     * in UTF-8, or a lone surrogate. The user approves every capability the manifest lists in one
     * answer, at install and again when an update adds one, so there is no install without `sidebar`.
     * The app withholds it only when the approval it recorded for the plugin does not cover it; then no
     * panel button appears and the app refuses each `setPanel` without throwing. The app keeps the last
     * content and draws it while the panel is shown, at most once every `PANEL_UPDATE_INTERVAL_MS`
     * milliseconds (the app's update interval); a call made while the previous one is on its way
     * replaces the content waiting to go, so the last call's content is the one sent last. What the
     * HTML and CSS may hold is a code block renderer's rule (`RenderedContent`).
     */
    setPanel(id: string, content: RenderedContent): void;
    /**
     * Update one status-bar item this plugin DECLARED in `contributions.statusBar`. The
     * host resolves `id` against that declaration, so a plugin can neither invent an item
     * nor touch another plugin's.
     */
    setStatusBarText(id: string, text: string): void;
    /**
     * Show a transient toast. The host prefixes the plugin's name — a plugin must not be
     * able to render a message that reads as the app speaking — caps the length, and
     * rate-limits it, because the app has a single toast slot a plugin could otherwise
     * hold against the app's own messages.
     */
    showNotification(message: string, type?: "error" | "info" | "warning"): void;
}
/**
 * §260 Phase 4c — the trusted tier's settings surface. Synchronous, because the store is
 * in this realm; otherwise identical to `SandboxSettingsAPI`, resolved by the same
 * function, so one plugin source can serve both tiers.
 *
 * Read-only for the same reason as the sandboxed tier: the value is the user's answer, not
 * the plugin's state. A trusted plugin can of course reach the store itself — this is the
 * portable spelling, not a boundary.
 */
export interface SettingsAPI {
    /**
     * Every field declared in `contributions.settings`, with its current value.
     *
     * Subscribe to `"settings:changed"` through `events.on` to learn when to call this again;
     * that notification carries no values, so re-reading is how a plugin sees them. Requires
     * only `settings` — not `events` — which is the same rule the sandboxed tier follows
     * (§0054).
     */
    getAll(): Record<string, PluginSettingValue>;
}
export interface StatusBarItem {
    dispose(): void;
    setText(text: string): void;
}
export interface StorageAPI {
    list(): Promise<string[]>;
    read(key: string): Promise<null | string>;
    remove(key: string): Promise<void>;
    write(key: string, value: string): Promise<void>;
}
/**
 * The app's own ProseMirror constructors, handed to every `tiptapExtensions` factory as
 * `ctx.pm`.
 *
 * A plugin ships as its own bundle, so importing `@tiptap/pm/view` inside one resolves to
 * a SECOND copy of prosemirror-view, and the two do not interoperate. The failure is
 * quiet where an author is most likely to test it: a `DecorationSet` from a second copy
 * renders fine when it is the only decoration source, and throws
 * `Cannot read properties of undefined (reading 'localsInner')` as soon as anything else
 * is decorating too — which the editor's own extensions always are. So identity is the
 * app's to give, exactly as `key` is.
 *
 * Shaped structurally rather than re-exported from `@tiptap/pm`, because this file is the
 * published plugin API and carries no imports an author would have to resolve. The values
 * are the real classes; what is written here is only as much of them as a contribution
 * needs, and `editor-surfaces.test.ts` pins the member set so a constructor added to the
 * host object cannot go unpublished.
 *
 * The implementation's own declaration of this name lives in `plugins/editor-surfaces.ts`
 * and names the real classes; the two are kept in step by that test, not by the compiler.
 */
export interface PluginProseMirror {
    Decoration: {
        inline: (from: number, to: number, attrs: Record<string, string>) => unknown;
        node: (from: number, to: number, attrs: Record<string, string>) => unknown;
        widget: (pos: number, toDOM: unknown, spec?: unknown) => unknown;
    };
    DecorationSet: {
        create: (doc: unknown, decorations: unknown[]) => unknown;
        empty: unknown;
    };
    Plugin: new (spec: unknown) => unknown;
    PluginKey: new (name?: string) => unknown;
}
export interface TiptapExtensionDef {
    exportName: string;
    name: string;
    /**
     * `"plugin"` 뿐이다. `node`/`mark` 는 SCHEMA 를 바꾸는데, 스키마는 그것을 쓰는 에디터를
     * 만들 때 고정되고, 닿아야 할 에디터도 하나가 아니다 — 큰 문서를 열 때마다 자기 스키마를 가진
     * keep-alive 에디터가 플러그인이 로드된 뒤에도 새로 생긴다. 스펙 0050 §3.2 의 재개 조건 참조.
     */
    type: "plugin";
}
/**
 * What a `tiptapExtensions` factory is handed — one per editor surface, so a plugin's
 * factory runs more than once and must not assume a single editor.
 *
 * Published for the same reason `SandboxContext` is: without it an author writing
 * `export const Threading = (ctx) => …` has no type to name.
 */
export interface TiptapPluginContext {
    /** The editor this contribution is being installed on. */
    editor: unknown;
    /**
     * The key this contribution MUST give its plugin — `new ctx.pm.Plugin({ key: ctx.key })`.
     * The app mints it so two plugins cannot collide and so unloading removes exactly this
     * plugin; a plugin built with any other key is refused.
     */
    key: unknown;
    pluginId: string;
    /** See {@link PluginProseMirror} — build everything ProseMirror from this. */
    pm: PluginProseMirror;
    /**
     * This plugin's settings as they were when it loaded. A settings change does not reload
     * the plugin, so this does not update; call `context.settings.getAll()` from the context
     * `activate` was given when the current value matters.
     */
    settings: Record<string, PluginSettingValue>;
}
export interface UIAPI {
    addSettingsTab(opts: PluginSettingsTabOptions): Disposable;
    addSidebarPanel(opts: PluginSidebarPanelOptions): Disposable;
    addStyle(css: string): Disposable;
    /** §395 Remove every decoration this plugin set (spec 0074 D15); its icons stay defined. Needs `filetree`. */
    clearFileDecorations(): Promise<void>;
    /**
     * §395 Define or redefine icon `name` for `FileDecoration.icon.svg` (spec 0074 D6). `name` is 1–64
     * of A–Z, a–z, 0–9, `_` and `-`; `svg` is at most 8 KiB of UTF-8 and must be one `<svg>` element once
     * Baram has sanitized it. Drawn as a one-colour mask in the decoration's colour, or the row's text colour when the decoration has none (D5); 64 icons a plugin.
     * Needs `filetree`. Up to 64 calls are taken at once, then one every 250 ms — a call beyond that waits.
     */
    defineFileIcon(name: string, svg: string): Promise<void>;
    registerFileViewer(opts: PluginFileViewerOptions): Disposable;
    /**
     * §395 Set, or with `decoration: null` remove, this plugin's decoration of each absolute `path`
     * (spec 0074 D2 · D4). At most 1,000 updates a call, 4,096 UTF-16 units a `path` and 20,000 decorated
     * paths a plugin; an update over a limit, or a malformed one, refuses the whole call and nothing is
     * applied (D14). Needs `filetree`. The three file tree methods of one plugin are
     * applied in the order called — eight decoration calls at once, then one every 250 ms; a call beyond
     * that waits and is not refused — so they may be called together. Baram does not keep decorations:
     * set them again in `activate`.
     */
    setFileDecorations(updates: FileDecorationUpdate[]): Promise<void>;
    showNotification(message: string, type?: "error" | "info" | "warning"): void;
    showStatusBarItem(text: string, align?: "left" | "right"): StatusBarItem;
}
/** §393 What `vault:changed` carries, the same in both tiers: the registered context whose files changed. */
export interface VaultChange {
    context: string;
}
/**
 * Capabilities that admit the `ui` surface. Shared by both tiers on purpose: the
 * trusted `showNotification` and `addStyle` need one of these, and the sandboxed tier
 * answers `ui` requests under the same rule (§260 Phase 4a). One list, so "may this
 * plugin use the `ui` surface?" cannot come to two different answers. (`filetree` also
 * opens the trusted `UIAPI` object, for its three file tree methods only — §395.) (§385 `prompts`
 * reach the screen without any of these — their bound is the prompt gate, spec 0061 D2.)
 */
export declare const UI_CAPABILITIES: readonly PluginCapability[];
/**
 * Capabilities that admit reading the document, and those that admit writing it.
 *
 * Same rule and same reason as `UI_CAPABILITIES` (§260 Phase 4b code review, M1): the
 * trusted tier hands out a read-only or read-write `EditorAPI` from these, and the
 * sandboxed tier gates its `editor` requests on them, so "may this plugin read the
 * document?" cannot come to two different answers in two files.
 */
export declare const EDITOR_READ_CAPABILITIES: readonly PluginCapability[];
export declare const EDITOR_WRITE_CAPABILITIES: readonly PluginCapability[];
/** Every `CodeBlockRefusalCode`, for the sandbox frame check and the docs. */
export declare const CODE_BLOCK_REFUSAL_CODES: readonly CodeBlockRefusalCode[];
/** Every `EditorRefusalCode`, for the sandbox frame check and the docs. */
export declare const EDITOR_REFUSAL_CODES: readonly EditorRefusalCode[];
/**
 * The types a settings field may declare (§260 Phase 4c).
 *
 * A `const` array rather than a bare union because three separate places need to branch on
 * the SAME set: the validator (is this `type` legal?), the form (which control to render),
 * and the resolver.
 *
 * ‼️ This comment used to end by arguing AGAINST the table below — the members were spelled
 * exactly as `typeof` returns them, the resolver compared against `typeof` directly, and a
 * friendlier name "would need a mapping table whose two halves could drift". That argument
 * held only while every member was a `typeof` name, and §0054 ended that: `enum` and `color`
 * are both carried as strings but need a different CONTROL and a different validity rule, so
 * the set the form branches on and the set `typeof` produces are no longer the same set.
 *
 * The drift it warned about is answered structurally rather than by avoidance:
 * `SETTING_VALUE_TYPES` is a `Record<PluginSettingType, …>`, so adding a member here without
 * giving it a primitive is a type error, not a silent hole.
 */
export declare const SETTING_TYPES: readonly ["boolean", "color", "enum", "number", "string"];
/**
 * Which primitive each declared type is CARRIED as — the resolver's `typeof` comparison.
 *
 * `color` and `enum` are both strings on the wire and in the store; what makes them their own
 * types is the control the form renders and the extra check the resolver applies (a character
 * allowlist, membership in `options`). Nothing outside `plugin-settings.ts` should compare a
 * value's `typeof` against a `PluginSettingType` directly — that is what this is for.
 */
export declare const SETTING_VALUE_TYPES: Record<PluginSettingType, "boolean" | "number" | "string">;
/** Human-readable descriptions for capabilities */
export declare const CAPABILITY_DESCRIPTIONS: Record<PluginCapability, string>;
