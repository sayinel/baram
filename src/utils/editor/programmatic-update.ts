/**
 * Original doc tracking for dirty detection.
 *
 * After updateState, ProseMirror's DOMObserver may create a slightly different
 * doc (e.g., image NodeViews normalize DOM). We store the original doc LAZILY:
 * mark a tab as "pending", then on the FIRST editor update event after loading,
 * capture the stabilized doc as the baseline. Subsequent updates compare against
 * this stable baseline.
 *
 * The first update is not always normalization, though — it can be a genuine
 * user edit (e.g. resizing a media block as the first action). shouldSkipDirty
 * disambiguates the two by serialized markdown so a real first edit still marks
 * dirty instead of being absorbed. See its doc comment.
 */
import type { Node } from "@tiptap/pm/model";
import type { EditorView } from "@tiptap/pm/view";

import { logger } from "../logger";

const originalDocs = new Map<string, Node>();
const pendingTabs = new Set<string>();
const loadingTabs = new Set<string>();

/**
 * Listeners notified after a tab's content is (re)loaded into the editor.
 *
 * Tab switches and source-mode swaps install content via a direct
 * `editor.view.updateState()`, which bypasses Tiptap's `update`/`selectionUpdate`
 * events AND reuses the same (stable-reference) shared editor. UI derived from
 * doc content — e.g. the status-bar word count — therefore has no editor event
 * to react to on a switch. Subscribing to this signal fills that gap.
 */
const contentLoadedListeners = new Set<(tabId: string) => void>();

/**
 * The tab whose document has finished installing in an editor, the shared one or a keep-alive one.
 * The name goes when the tab is left or closed, and when a large source-mode return starts filling
 * the document again (`use-source-mode.ts`).
 *
 * §260 Phase 4b security review (LOW) — a VALIDITY predicate, not a change counter. At the
 * start of a tab switch the store's `activeTabId` has already flipped to the incoming tab
 * while installation is still deferred (a `setTimeout` on the cache-hit path, a worker
 * round trip on the miss path, with `setTabLoading` only set inside the `.then()`). In that
 * window the editor still holds the OUTGOING tab's document, and nothing else says so. The
 * plugin editor surface compares this against `activeTabId` to refuse rather than answer
 * with another file's content.
 *
 * §39 What keeps it true. The switch clears it right after saving the tab it leaves
 * (`useTabSwitching`), so a tab that is not active is named only until that effect runs, and
 * the editor does hold that tab's document until then. A write of a whole document into an editor
 * does one of three things: it announces itself (`markContentLoaded`), it asks first whether the
 * editor holds the tab, and then replaces that tab's own document (`use-editor-effects.ts`,
 * `sync-open-surfaces.ts`), or it runs with no tab named (a load's first blocks, and the empty
 * document `useTabSwitching` installs when no tab is left).
 *
 * ‼️ Deliberately not used as a "did the document change?" signal: some of those reloads change the
 * document without coming through here (a `"fresh"` content refresh, the reload after a global
 * replace), which is why the plugin write guard compares document identity instead (`editor-ops.ts`).
 * This answers only "does the editor hold the active tab yet?".
 */
let lastLoadedTabId: null | string = null;

/**
 * Listeners told that a whole editor state was just installed into a view.
 * Installs of a new state — another document, a cached one, a reload — go
 * through `replaceEditorStateWithVim`, which calls
 * `notifyEditorStateInstalled`. Of the two `view.updateState` calls in `src`
 * outside tests, the other (open-tab-surface.ts) applies an edit to a tab on
 * its way out, ahead of the next tab's install. An install fires no Tiptap
 * event, so UI placed from the selection — the table toolbar — learns of it
 * here. Unlike the content-loaded signal this carries no tab and touches no
 * dirty baseline.
 */
const stateInstalledListeners = new Set<(view: EditorView) => void>();

/**
 * Called by `replaceEditorStateWithVim` right after it installs `view`'s state.
 * A listener that throws is logged and skipped: the install's callers carry on
 * after this returns — a tab switch still has `installContent` and
 * `finishLoad` to run.
 */
export function notifyEditorStateInstalled(view: EditorView): void {
  for (const fn of stateInstalledListeners) {
    try {
      fn(view);
    } catch (error) {
      logger.error("editor state install listener threw", error);
    }
  }
}

/** Subscribe to whole-state installs. Returns an unsubscribe function. */
export function subscribeEditorStateInstalled(
  fn: (view: EditorView) => void,
): () => void {
  stateInstalledListeners.add(fn);
  return () => {
    stateInstalledListeners.delete(fn);
  };
}

/** Subscribe to content-loaded notifications. Returns an unsubscribe function. */
export function subscribeContentLoaded(
  fn: (tabId: string) => void,
): () => void {
  contentLoadedListeners.add(fn);
  return () => {
    contentLoadedListeners.delete(fn);
  };
}

/**
 * Transaction meta key set by the table colwidth auto-init plugin
 * (createColResizePlugin). Transactions carrying this meta apply auto-measured
 * colwidths with `userResized: false` — load-time normalization that is never
 * serialized back to markdown — so they must never mark a tab dirty. The
 * auto-save update handler routes these to noteColwidthInit() instead of the
 * dirty path.
 */
export const COLWIDTH_AUTO_INIT_META = "colwidthAutoInit";

/**
 * Transaction meta key set when a freshly-created journal file is loaded and we
 * drop the caret onto an empty body paragraph below the date title (see
 * use-journal-initial-cursor.ts). Like the colwidth init, this is load-time
 * normalization — an empty trailing paragraph is never serialized back to
 * markdown — so it must never mark the tab dirty nor trigger an auto-save on
 * open. The auto-save update handler folds it into the dirty baseline.
 */
export const JOURNAL_CURSOR_INIT_META = "journalCursorInit";

/**
 * §313 Transaction meta key set by `patchEditorContent` — a programmatic sync that
 * brings the open document in line with what is ALREADY on disk (an in-app write the
 * user made from a panel, or a reload of the app's own write). It is not a user edit:
 * the file already says this, so marking the tab dirty would show an unsaved dot for a
 * change that is saved, and — with auto-save on — write the same bytes back.
 *
 * Folded into the dirty baseline the same way the colwidth/journal-caret inits are.
 */
export const CONTENT_SYNC_META = "contentSync";

/** Clean up when tab is closed */
export function clearOriginalDoc(tabId: string): void {
  originalDocs.delete(tabId);
  pendingTabs.delete(tabId);
  loadingTabs.delete(tabId);
  forgetLoadedTab(tabId);
}

/**
 * Whether an editor holds this tab's whole document now: installed, and not partway through a
 * progressive load, which holds only its first blocks. Ask this before reading the document as the
 * tab's or writing into it.
 */
export function editorHoldsWholeDocument(tabId: string): boolean {
  return !loadingTabs.has(tabId) && lastLoadedTabId === tabId;
}

/**
 * The editor no longer holds this tab's document, so `loadedTabId` must stop saying it does. Left
 * standing, a tab opened again under the same id reads as installed before its load has begun, and
 * saving it would write whatever the editor holds now (`""` once the last tab has closed).
 */
export function forgetLoadedTab(tabId: string): void {
  if (lastLoadedTabId === tabId) lastLoadedTabId = null;
}

/** Read the baseline doc (last saved/loaded). §3.6 The conflict merge's base is `diskTexts`, not this. */
export function getOriginalDoc(tabId: string): Node | undefined {
  return originalDocs.get(tabId);
}

export function isTabLoading(tabId: string): boolean {
  return loadingTabs.has(tabId);
}

/** The tab whose content the editor currently holds. See `lastLoadedTabId`. */
export function loadedTabId(): null | string {
  return lastLoadedTabId;
}

/**
 * Mark a tab as having just loaded content — the next update will capture the baseline.
 *
 * ‼️ LOAD-BEARING beyond dirty tracking (§260 Phase 4b). The plugin editor surface refuses
 * every read and write while `loadedTabId() !== activeTabId`, so any install path that
 * makes a tab active without calling this leaves that tab's editor API blocked — and any
 * early return in the tab-switch effect must therefore either mark, or be a state where
 * the content genuinely was not installed (which is the honest answer anyway).
 */
export function markContentLoaded(tabId: string): void {
  pendingTabs.add(tabId);
  lastLoadedTabId = tabId;
  // Called synchronously right after the content is installed into the editor,
  // so listeners read the freshly-loaded doc. See contentLoadedListeners.
  for (const fn of contentLoadedListeners) fn(tabId);
}

/**
 * Called when an auto-colwidth-init transaction fires (see createColResizePlugin
 * and COLWIDTH_AUTO_INIT_META). Auto-measured colwidth is load-time
 * normalization, not a user edit, so it must never mark the tab dirty.
 *
 * We fold it into the baseline: consume any pending capture and re-sync the
 * baseline to the current (colwidth-applied) doc, so later REAL edits still
 * compare correctly. This is what makes per-table colwidth dispatches safe — a
 * multi-table file emits one colwidth tx PER table, and folding each one into
 * the baseline prevents the 2nd+ table from being mistaken for a user edit.
 *
 * Ignored while the tab is still loading: the doc is partial then, and the full
 * baseline is captured at finishLoad time via markContentLoaded().
 */
export function noteColwidthInit(tabId: string, doc: Node): void {
  noteContentSync(tabId, doc);
}

/**
 * Fold a programmatic, already-persisted document change into the dirty baseline so it
 * never marks the tab dirty. Consumes any pending baseline capture, exactly as
 * `noteColwidthInit` does — the two differ only in what produced the transaction.
 *
 * Ignored while the tab is still loading: the doc is partial then, and the full
 * baseline is captured at finishLoad time via markContentLoaded().
 */
export function noteContentSync(tabId: string, doc: Node): void {
  if (loadingTabs.has(tabId)) return;
  pendingTabs.delete(tabId);
  originalDocs.set(tabId, doc);
}

/** Mark a tab as currently loading (progressive render in flight). While set,
 *  shouldSkipDirty() returns true so append transactions never mark dirty. */
export function setTabLoading(tabId: string, loading: boolean): void {
  if (loading) loadingTabs.add(tabId);
  else loadingTabs.delete(tabId);
}

/**
 * Called on every editor update event.
 * Returns true if this update should NOT mark dirty (either capturing baseline
 * or doc unchanged from baseline).
 *
 * `firstEdit` lets the caller distinguish DOM-stabilization noise from a genuine
 * first user edit on the pending-baseline update (see below). It is only
 * consulted once per load (when the pending capture fires), so `markdownEqual`
 * — which serializes the whole doc — never runs per-keystroke.
 */
export function shouldSkipDirty(
  tabId: string,
  currentDoc: Node,
  firstEdit?: {
    /** Doc before this transaction's steps (transaction.before). */
    beforeDoc: Node;
    /** True when the two docs serialize to identical markdown. */
    markdownEqual: (before: Node, after: Node) => boolean;
  },
): boolean {
  // Suppress dirty during progressive load
  if (loadingTabs.has(tabId)) return true;

  // First update after content load. This is normally DOMObserver
  // normalization (e.g. NodeView DOM tidy-ups) that we absorb as the baseline.
  // BUT a genuine user edit can also BE this first update — most visibly an
  // attr-only media resize/caption done as the first action, which leaves
  // content.size unchanged and so would otherwise be silently swallowed and
  // never mark dirty. Disambiguate by serialized markdown: if the edit changed
  // the markdown it is real → keep the pre-edit doc as the baseline and mark
  // dirty; if markdown is unchanged it is normalization noise → absorb it.
  if (pendingTabs.has(tabId)) {
    pendingTabs.delete(tabId);
    if (
      firstEdit &&
      !firstEdit.markdownEqual(firstEdit.beforeDoc, currentDoc)
    ) {
      originalDocs.set(tabId, firstEdit.beforeDoc);
      return false;
    }
    originalDocs.set(tabId, currentDoc);
    return true;
  }

  // Compare with stored baseline.
  // §perf-large-file C4: `Node.eq()` is a deep structural walk of the WHOLE
  // document, and this runs on EVERY keystroke (via the auto-save `update`
  // listener). On a ~21k-line doc that walk costs ~100ms+/keystroke — the
  // flag-independent typing-latency floor that block virtualization could never
  // touch (it is JS, not DOM layout). Guard it with an O(1) `content.size`
  // pre-check: a baseline of a different size is unequal without walking, and
  // since `eq()` implies equal size this stays behaviour-identical — it only
  // skips the walk in the common case (typing changes the total size).
  const original = originalDocs.get(tabId);
  if (
    original &&
    original.content.size === currentDoc.content.size &&
    original.eq(currentDoc)
  ) {
    return true;
  }

  return false;
}

/** Update the baseline doc (e.g., after save) */
export function updateOriginalDoc(tabId: string, doc: Node): void {
  originalDocs.set(tabId, doc);
}
