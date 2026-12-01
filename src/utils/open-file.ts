// §89 Open a file by absolute path — shared by the file-op hook, the "+" menu,
// and recent-item reopening. Throws on failure so callers can self-heal; a refused
// context switch (§81) resolves "refused" instead, since nothing is broken.
import type { ContextInfo } from "../ipc/types";

import { readFile } from "../ipc/fs";
import { switchContext } from "../services/vault-context-loader";
import { useContextStore } from "../stores/context/context";
import {
  contextSwitchNeeded,
  isFileTab,
  useEditorStore,
} from "../stores/editor/editor";
import { useFileStore } from "../stores/file/file";
import { dropPendingScroll } from "./editor/pending-scroll";
import { isBinaryViewerFile } from "./file-type";
import { basename } from "./path-utils";

/**
 * Open `filePath` in a tab, or select the tab already showing it.
 *
 * Resolves "opened" when the file is on screen, and "refused" when it would have
 * meant switching to a context and that switch was refused (§333: the approval
 * dialog was declined, or the root no longer resolves). `switchContext` has told
 * the user why, so a refusal is not a failure: nothing is read, nothing is shown,
 * a scroll target set up for this open is dropped, and callers must not treat it
 * as "not found". Any other failure throws.
 */
export async function openFileByPath(
  filePath: string,
): Promise<"opened" | "refused"> {
  const { tabs } = useEditorStore.getState();
  const existing = tabs.find((t) => t.filePath === filePath);
  if (existing) {
    // §81 Switch first and wait for it, so `setActiveTab` finds the seat already
    // there instead of starting its own switch that nobody waits for — and, when
    // the switch was refused, select nothing: `setActiveTab` would start the
    // same switch again and the same approval dialog with it.
    if (
      isFileTab(existing) &&
      contextSwitchNeeded(existing.contextId) &&
      !(await switchForOpen(existing.contextId))
    ) {
      dropPendingScroll(filePath);
      return "refused";
    }
    useEditorStore.getState().setActiveTab(existing.id);
    return "opened";
  }

  // §89 Ensure a context exists (vault/folder for internal, FileContext for
  // external) BEFORE readFile so the Rust check_vault guard passes.
  const contextsBefore = useContextStore.getState().contexts;
  const context = await useContextStore.getState().ensureFileContext(filePath);

  let content: string;
  if (context.contextType === "file") {
    // issue 779: read BEFORE switching. Rust reads the file because `ensureFileContext`
    // registered it (`check_vault` asks the registered contexts, not the active one),
    // and switching to a FileContext asks Rust nothing: it only empties the tree. A
    // read that failed after the switch left the screen on a context that opens
    // nothing, the previous tree gone from behind the tab still showing.
    content = await readForOpen(filePath, context, contextsBefore);
    // §89 A standalone external file gets its own FileContext. Make it the active
    // context so the sidebar (which follows the active context's rootPath) hides
    // for the single-file focus view; clicking a Vault Tab reactivates that vault
    // and restores its file tree.
    await switchContext(context.id);
  } else {
    // §81 A file that lives in a vault or folder resolves to that context here, and
    // the app switches to it by the rule a selected tab follows
    // (`contextSwitchNeeded`) — not at all for the context already on screen. Before,
    // it never switched: a file of another vault opened as the active tab in front of
    // the previous vault's tree. Switching BEFORE the read also lets a context the
    // launch skipped (§334, not approved yet) ask for approval first.
    if (contextSwitchNeeded(context.id) && !(await switchForOpen(context.id))) {
      // Refused: reading now would hit a root Rust refuses — or, for a context
      // nested in the one on screen, succeed through the parent and show the
      // refused context's tab in front of the parent's tree.
      dropPendingScroll(filePath);
      return "refused";
    }
    content = await readForOpen(filePath, context, contextsBefore);
  }
  const fileName = basename(filePath);

  useFileStore.getState().setFileContent(filePath, content);
  useEditorStore.getState().openTab({
    contextId: context.id,
    id: crypto.randomUUID(),
    filePath,
    title: fileName,
    isDirty: false,
    isPinned: false,
  });
  // §81 Recording it as the last/recent file is not this opener's job: the recorder
  // (`stores/editor/last-opened-file.ts`) follows the active tab, whoever opened it.
  return "opened";
}

/**
 * Read `filePath` for its tab. PDFs/images are binary — never read through the UTF-8
 * IPC; viewers load them via the asset: protocol. Cache "" so tab switching treats the
 * tab as loaded.
 *
 * A read that throws takes back the context this open registered for the file while no
 * tab holds it: left in place it is a context tab that opens nothing. "Registered by this
 * open" means none of `before` was it — by id, or, for a FileContext, by path:
 * `ensureFileContext` asks Rust again for a FileContext the store already holds and takes
 * the id Rust answers with, which can be another id for the same context. It registers
 * only FileContexts — a vault or folder it returns was there already — so a vault or
 * folder never goes.
 */
async function readForOpen(
  filePath: string,
  context: ContextInfo,
  before: readonly ContextInfo[],
): Promise<string> {
  if (isBinaryViewerFile(filePath)) return "";
  try {
    return await readFile(filePath);
  } catch (err) {
    const registeredHere = !before.some(
      (c) =>
        c.id === context.id ||
        (c.contextType === "file" && c.path === context.path),
    );
    const held = useEditorStore
      .getState()
      .tabs.some((t) => t.contextId === context.id);
    if (registeredHere && !held) {
      await useContextStore.getState().removeContext(context.id);
    }
    throw err;
  }
}

/**
 * §81 Switch to `contextId` for an open, and say whether the seat got there. A
 * refused switch returns normally with the seat put back (§333), so the rule is
 * asked again. A context no longer in the store is not a refusal — `switchContext`
 * ignores it, as `setActiveTab` always has, and the open goes ahead.
 *
 * ‼️ A tree that fails to load is not a refusal either. `_loadContextFileTree`
 * reports it (toast, load error) and rethrows with the seat already moved — the
 * state a tab-bar click leaves — and one unreadable subfolder is enough to fail
 * the whole recursive listing. The file can still be read, so the open goes on.
 * Only that throw is taken: the seat on the context and the load error naming its
 * root. Any other throw is passed on — not known to be reported, nor the seat to
 * have moved.
 */
async function switchForOpen(contextId: string): Promise<boolean> {
  try {
    await switchContext(contextId);
  } catch (err) {
    if (!treeLoadFailed(contextId)) throw err;
  }
  return (
    !contextSwitchNeeded(contextId) ||
    !useContextStore.getState().contexts.some((c) => c.id === contextId)
  );
}

/** The switch to `contextId` reached its tree load, and that load failed. */
function treeLoadFailed(contextId: string): boolean {
  const { activeContextId, contexts } = useContextStore.getState();
  const ctx = contexts.find((c) => c.id === contextId);
  return (
    !!ctx &&
    activeContextId === contextId &&
    useFileStore.getState().loadError?.path === ctx.path
  );
}
