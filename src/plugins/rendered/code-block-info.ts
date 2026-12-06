// §394 spec 0073 §4 · plan 0125 P13 · P29 — the `CodeBlockInfo` a render or an action carries: the
// note of the editor that HOLDS the block, read when the render starts — never the active tab's,
// which a background keep-alive editor's block, or the shared editor's in the moment after a tab
// switch, does not belong to. Which editor holds which tab's document is the map issue 594
// publishes for the block-ID rename landing (`documentSurfaceAccess` with `loadedTabId`), read
// here the other way round: a keep-alive editor holds its own tab's document while it lives, and
// the shared editor holds the document of the tab last installed in it (`markContentLoaded`) —
// unless that tab has a keep-alive editor of its own (the shared editor then holds a background
// document no record names), or the active tab is still loading into it (a cold load installs its
// first chunks and announces the tab only once the last chunk is in, `load-tab-content.ts`). In
// both cases no note is named. The path goes through the one translation sandboxed file events use
// (`locateInContext`). `heldSurface` reads the same map for a block token: the tab a write into a
// clicked block must still find active (spec 0081 D6).

import type { CodeBlockInfo, PluginTrust } from "../types";
import type { Editor } from "@tiptap/core";

import { useEditorStore } from "../../stores/editor/editor";
import { loadedTabId } from "../../utils/editor/programmatic-update";
import { locateInContext } from "../locate-in-context";

/**
 * §394 spec 0081 D6 — what holds a clicked block's editor: the tab whose document it holds, or the
 * quick-capture dialog's editor, which no tab holds.
 */
export type BlockSurface = { kind: "capture" } | { kind: "tab"; tabId: string };

/**
 * `lang`'s block in the note `editor` holds, as `tier` is allowed to see it — or `null` while
 * `editor` holds a document no tab can be named for (the view then waits, D7).
 */
export function codeBlockInfo(
  editor: Editor,
  lang: string,
  tier: PluginTrust,
): CodeBlockInfo | null {
  const filePath = heldFilePath(editor);
  if (filePath === undefined) return null;
  if (filePath === "") return { context: null, lang, path: null };
  const located = locateInContext(filePath);
  return {
    context: located?.context ?? null,
    lang,
    path: tier === "trusted" ? filePath : (located?.path ?? null),
  };
}

/**
 * What holds `editor`'s document: the quick-capture dialog's editor (`captureDropAccess`); a
 * keep-alive editor's own tab; or, for the shared editor, the loaded tab — as `heldFilePath` walks
 * it but naming the tab rather than its file. `null` for any other editor (a test's, or any editor
 * before `useTabSwitching` publishes the map), and for the shared editor while no tab is loaded or
 * the loaded tab lives in a keep-alive editor.
 */
export function heldSurface(editor: Editor): BlockSurface | null {
  const {
    captureDropAccess,
    documentSurfaceAccess: access,
    tabs,
  } = useEditorStore.getState();
  if (captureDropAccess?.editor === editor) return { kind: "capture" };
  if (access === null) return null;
  const pooled = tabs.find((tab) => access.keepaliveEditor(tab.id) === editor);
  if (pooled !== undefined) return { kind: "tab", tabId: pooled.id };
  if (access.editor !== editor) return null;
  const loaded = loadedTabId();
  if (loaded === null || access.keepaliveEditor(loaded) !== null) return null;
  return { kind: "tab", tabId: loaded };
}

/**
 * The editor holding `tabId`'s document: its keep-alive editor, else the shared one — or `null`
 * before `useTabSwitching` publishes the map. The shared editor is the answer only while `tabId`
 * is the loaded tab, so call this after `editorSurfaceBlocked()` has passed for the active tab:
 * its fourth check is `loadedTabId() === activeTabId`.
 */
export function editorOfTab(tabId: string): Editor | null {
  const { documentSurfaceAccess: access } = useEditorStore.getState();
  if (access === null) return null;
  return access.keepaliveEditor(tabId) ?? access.editor;
}

/**
 * The `filePath` of the tab whose document `editor` holds — `""` for an unsaved note, and for an
 * editor that is no tab's surface (the quick-capture dialog's, a test's — or any editor before
 * `useTabSwitching` publishes the map); `undefined` for the shared editor while no tab is named
 * (`loadedTabId` is `null`: before the first install, once a tab is left or closed, while the next
 * tab loads, and during a large source-mode return) and while the named tab lives in a keep-alive
 * editor.
 */
function heldFilePath(editor: Editor): string | undefined {
  const { documentSurfaceAccess: access, tabs } = useEditorStore.getState();
  if (access === null) return "";
  const pooled = tabs.find((tab) => access.keepaliveEditor(tab.id) === editor);
  if (pooled !== undefined) return pooled.filePath;
  if (access.editor !== editor) return "";
  const loaded = loadedTabId();
  if (loaded === null || access.keepaliveEditor(loaded) !== null)
    return undefined;
  return tabs.find((tab) => tab.id === loaded)?.filePath;
}
