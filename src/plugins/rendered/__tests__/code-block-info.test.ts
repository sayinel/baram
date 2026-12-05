// §394 spec 0073 §4 · plan 0125 P13 · P29 — what a renderer is told about its block: the note of
// the editor that HOLDS the block, not the active tab's, through the same translation sandboxed
// file events use (`locateInContext`).
import type { Editor } from "@tiptap/core";

import { afterEach, describe, expect, it } from "vitest";

import { useContextStore } from "../../../stores/context/context";
import { useEditorStore } from "../../../stores/editor/editor";
import {
  forgetLoadedTab,
  markContentLoaded,
  setTabLoading,
} from "../../../utils/editor/programmatic-update";
import { codeBlockInfo, editorOfTab, heldSurface } from "../code-block-info";

/** Stand-ins: `codeBlockInfo` tells editors apart by identity only. */
const shared = {} as Editor;
const pooled = {} as Editor;

/**
 * Tabs t1 (active) and t2; the shared editor holds t1 (`loadedTabId`), and `pooled` is t2's
 * keep-alive editor — the shape `useTabSwitching` publishes as `documentSurfaceAccess`.
 */
function holding(t1: string, t2 = "/vaults/a/other.md"): void {
  useEditorStore.setState({
    activeTabId: "t1",
    tabs: [
      {
        contextId: "",
        filePath: t1,
        id: "t1",
        isDirty: false,
        isPinned: false,
        title: "1",
      },
      {
        contextId: "",
        filePath: t2,
        id: "t2",
        isDirty: false,
        isPinned: false,
        title: "2",
      },
    ],
  } as never);
  useEditorStore.getState().registerDocumentSurfaceAccess({
    editor: shared,
    editorStateCache: new Map(),
    isKeepaliveComplete: () => true,
    keepaliveEditor: (tabId) => (tabId === "t2" ? pooled : null),
  });
  markContentLoaded("t1");
}

afterEach(() => {
  useEditorStore.getState().registerDocumentSurfaceAccess(null);
  useEditorStore.getState().registerCaptureDropAccess(null);
  useEditorStore.setState({ activeTabId: null, tabs: [] } as never);
  useContextStore.setState({ contexts: [] } as never);
});

describe("codeBlockInfo", () => {
  /** What fails this: an absolute path for the sandboxed tier (the tier is never told a root), or
   *  a relative one for the trusted tier (spec 0072 D6). */
  it("gives the sandboxed tier a root-relative path and the trusted tier the absolute one", () => {
    useContextStore.setState({
      contexts: [{ contextType: "vault", id: "v1", path: "/vaults/a" }],
    } as never);
    holding("/vaults/a/notes/x.md");
    expect(codeBlockInfo(shared, "chart", "sandboxed")).toEqual({
      context: "v1",
      lang: "chart",
      path: "notes/x.md",
    });
    expect(codeBlockInfo(shared, "chart", "trusted")).toEqual({
      context: "v1",
      lang: "chart",
      path: "/vaults/a/notes/x.md",
    });
  });

  /** §4 — no context: the sandboxed path is null (no root to be relative to), the trusted one stays. */
  it("has no context for a note in none, and nothing for an unsaved note", () => {
    holding("/elsewhere/y.md");
    expect(codeBlockInfo(shared, "chart", "sandboxed")).toEqual({
      context: null,
      lang: "chart",
      path: null,
    });
    expect(codeBlockInfo(shared, "chart", "trusted")).toEqual({
      context: null,
      lang: "chart",
      path: "/elsewhere/y.md",
    });
    holding("");
    expect(codeBlockInfo(shared, "chart", "trusted")).toEqual({
      context: null,
      lang: "chart",
      path: null,
    });
  });

  /** A note opened as a single-file context (§89) IS its context: the sandboxed path is `""`, the
   *  spelling the file and index calls' path gate takes for it (`locateInContext`). What fails
   *  this: folding it to `null`, which would tell the renderer its note has no path. */
  it('gives a note that is its own file context the sandboxed path ""', () => {
    useContextStore.setState({
      contexts: [{ contextType: "file", id: "f1", path: "/elsewhere/one.md" }],
    } as never);
    holding("/elsewhere/one.md");
    expect(codeBlockInfo(shared, "chart", "sandboxed")).toEqual({
      context: "f1",
      lang: "chart",
      path: "",
    });
    expect(codeBlockInfo(shared, "chart", "trusted")).toEqual({
      context: "f1",
      lang: "chart",
      path: "/elsewhere/one.md",
    });
  });

  /** P29 — the note is the HOLDING editor's. What fails this: reading the active tab (t1) — the
   *  background keep-alive editor's block would be told t1's note and cached under it. */
  it("tells a background keep-alive editor its own tab's note", () => {
    holding("/vaults/a/one.md", "/vaults/a/two.md");
    expect(codeBlockInfo(pooled, "chart", "trusted")?.path).toBe(
      "/vaults/a/two.md",
    );
    expect(codeBlockInfo(shared, "chart", "trusted")?.path).toBe(
      "/vaults/a/one.md",
    );
  });

  /** P29 — while a keep-alive tab is the one installed, the shared editor holds a background
   *  document no record names: no info, so the view waits (`null`). What fails this: trusting
   *  `loadedTabId` for the shared editor without the keep-alive check — it would be told t2's note.
   *  The pair: an editor that is no tab's surface (the quick-capture dialog's) holds an unsaved note. */
  it("names nothing for the shared editor behind a keep-alive tab, and an unsaved note elsewhere", () => {
    holding("/vaults/a/one.md", "/vaults/a/two.md");
    markContentLoaded("t2");
    expect(codeBlockInfo(shared, "chart", "trusted")).toBeNull();
    expect(codeBlockInfo({} as Editor, "chart", "trusted")).toEqual({
      context: null,
      lang: "chart",
      path: null,
    });
  });

  /** P29 §39 — the switch takes the name off the tab it leaves, so while the next tab loads no tab
   *  is named, which is the `loaded === null` answer. What fails this: answering from the active
   *  tab instead of the name. The pair: the install names the tab and the answer comes back. */
  it("names nothing for the shared editor while the active tab loads into it", () => {
    holding("/vaults/a/one.md", "/vaults/a/two.md");
    useEditorStore.setState({ activeTabId: "t2" } as never);
    useEditorStore.getState().registerDocumentSurfaceAccess({
      editor: shared,
      editorStateCache: new Map(),
      isKeepaliveComplete: () => true,
      keepaliveEditor: () => null,
    });
    forgetLoadedTab("t1");
    setTabLoading("t2", true);
    expect(codeBlockInfo(shared, "chart", "trusted")).toBeNull();
    setTabLoading("t2", false);
    markContentLoaded("t2");
    expect(codeBlockInfo(shared, "chart", "trusted")?.path).toBe(
      "/vaults/a/two.md",
    );
  });
});

describe("heldSurface", () => {
  /** §394 spec 0081 D6 — the tab a block token is bound to. What fails this: reading `loadedTabId`
   *  without asking whether the editor is the shared one — any editor would then be t1's. */
  it("names the tab the shared editor holds — and none while no tab is loaded, its tab is pooled, or for another editor", () => {
    holding("/vaults/a/x.md");
    expect(heldSurface(shared)).toEqual({ kind: "tab", tabId: "t1" });
    expect(heldSurface({} as Editor)).toBeNull();
    markContentLoaded("t2"); // t2 lives in `pooled`
    expect(heldSurface(shared)).toBeNull();
    forgetLoadedTab("t2");
    expect(heldSurface(shared)).toBeNull();
    useEditorStore.getState().registerDocumentSurfaceAccess(null);
    expect(heldSurface(shared)).toBeNull();
  });

  /** What fails this: `toEqual` on the stand-ins passes swapped, so identity is asserted with
   *  `toBe`; a `heldSurface` that ignores the keep-alive map or the capture access gives null. */
  it("names a keep-alive editor's own tab and the quick-capture editor, and which editor holds a tab", () => {
    holding("/vaults/a/x.md");
    expect(heldSurface(pooled)).toEqual({ kind: "tab", tabId: "t2" });
    const capture = {} as Editor;
    useEditorStore.getState().registerCaptureDropAccess({ editor: capture });
    expect(heldSurface(capture)).toEqual({ kind: "capture" });
    expect(editorOfTab("t1")).toBe(shared); // `toBe`: both stand-ins are `{}`, so `toEqual` passes swapped
    expect(editorOfTab("t2")).toBe(pooled);
    useEditorStore.getState().registerCaptureDropAccess(null);
    useEditorStore.getState().registerDocumentSurfaceAccess(null);
    expect(heldSurface(capture)).toBeNull();
    expect(editorOfTab("t1")).toBeNull();
  });
});
