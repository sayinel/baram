// issue 594 — a referrer the backend rewrote follows the disk only where that
// costs no unsaved work: a dirty or source-edited tab keeps its document and
// its `openFiles` snapshot; clean surfaces are patched in place (the editor
// that actually holds the tab) or flagged to reload.
import type { EditorView } from "@tiptap/pm/view";

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../editor/patch-editor-content", () => ({
  patchEditorContent: vi.fn(() => true),
}));

import { useEditorStore } from "../../../stores/editor/editor";
import { useFileStore } from "../../../stores/file/file";
import { patchEditorContent } from "../../editor/patch-editor-content";
import {
  markContentLoaded,
  setTabLoading,
} from "../../editor/programmatic-update";
import { logger } from "../../logger";
import { syncCleanSurfacesAfterReferrerRewrite } from "../sync-open-surfaces";

const PATH = "/vault/ref.md";
const sharedView = { id: "shared" } as unknown as EditorView;
const pooledView = { id: "pooled" } as unknown as EditorView;
const setFileContent = vi.fn();
const markContentStale = vi.fn();

function tabs(...list: { dirty?: boolean; id: string; path?: string }[]): void {
  useEditorStore.setState({
    activeTabId: "t1",
    tabs: list.map((t) => ({
      filePath: t.path ?? PATH,
      id: t.id,
      isDirty: t.dirty ?? false,
      type: "file",
    })),
  } as never);
}

beforeEach(() => {
  vi.mocked(patchEditorContent).mockClear();
  markContentLoaded("t1");
  setFileContent.mockReset();
  markContentStale.mockReset();
  useEditorStore.setState({
    sourceBufferAccess: null,
    documentSurfaceAccess: {
      editor: { isDestroyed: false, view: sharedView },
      editorStateCache: new Map(),
      isKeepaliveComplete: () => true,
      keepaliveEditor: (tabId: string) =>
        tabId === "t9" ? { isDestroyed: false, view: pooledView } : null,
    },
    markContentStale,
    sourceEditedTabs: [],
    sourceModeTabs: [],
  } as never);
  useFileStore.setState({ setFileContent } as never);
});

describe("syncCleanSurfacesAfterReferrerRewrite", () => {
  it("patches the editor that holds the installed tab and records the text", () => {
    tabs({ id: "t1" });
    expect(syncCleanSurfacesAfterReferrerRewrite(PATH, "new")).toBe(true);
    expect(setFileContent).toHaveBeenCalledWith(PATH, "new");
    expect(patchEditorContent).toHaveBeenCalledWith(sharedView, "new");
    expect(markContentStale).not.toHaveBeenCalled();
  });

  it("patches a keep-alive editor's own view, not the shared one", () => {
    tabs({ id: "t9" });
    markContentLoaded("t9");
    syncCleanSurfacesAfterReferrerRewrite(PATH, "new");
    expect(patchEditorContent).toHaveBeenCalledWith(pooledView, "new");
  });

  // #838 What fails this: patching a pooled editor whatever its load — the blocks still to come
  // are appended after the new text.
  it("flags a keep-alive tab whose editor is still being filled", () => {
    tabs({ id: "t9" });
    const access = useEditorStore.getState().documentSurfaceAccess;
    useEditorStore.setState({
      documentSurfaceAccess: { ...access, isKeepaliveComplete: () => false },
    } as never);
    syncCleanSurfacesAfterReferrerRewrite(PATH, "new");
    expect(patchEditorContent).not.toHaveBeenCalled();
    expect(markContentStale).toHaveBeenCalledWith("t9");
  });

  it("flags a clean background tab to reload instead of touching the shared view", () => {
    tabs({ id: "t2" });
    syncCleanSurfacesAfterReferrerRewrite(PATH, "new");
    expect(patchEditorContent).not.toHaveBeenCalled();
    expect(markContentStale).toHaveBeenCalledWith("t2");
    expect(setFileContent).toHaveBeenCalledWith(PATH, "new");
  });

  // §39 What fails this: asking only the name. A source-mode return during a parse names the tab
  // before the load's first blocks replace the document, and a patch under that load has the rest
  // of the load appended behind it.
  it("flags a named tab whose document is still being filled", () => {
    tabs({ id: "t1" });
    setTabLoading("t1", true);
    try {
      syncCleanSurfacesAfterReferrerRewrite(PATH, "new");
    } finally {
      setTabLoading("t1", false);
    }
    expect(patchEditorContent).not.toHaveBeenCalled();
    expect(markContentStale).toHaveBeenCalledWith("t1");
  });

  it("leaves EVERYTHING alone when a tab of the file holds unsaved work", () => {
    const warns = vi.spyOn(logger, "warn").mockImplementation(() => {});
    tabs({ id: "t1", dirty: true }, { id: "t2" });
    expect(syncCleanSurfacesAfterReferrerRewrite(PATH, "new")).toBe(false);
    expect(setFileContent).not.toHaveBeenCalled();
    expect(patchEditorContent).not.toHaveBeenCalled();
    expect(markContentStale).not.toHaveBeenCalled();
    warns.mockRestore();
  });

  it("treats a source-edited tab as unsaved work too", () => {
    const warns = vi.spyOn(logger, "warn").mockImplementation(() => {});
    tabs({ id: "t1" });
    useEditorStore.setState({ sourceEditedTabs: ["t1"] } as never);
    expect(syncCleanSurfacesAfterReferrerRewrite(PATH, "new")).toBe(false);
    expect(setFileContent).not.toHaveBeenCalled();
    warns.mockRestore();
  });

  it("gives a clean source-mode tab's buffer the new text", () => {
    const setSourceBuffer = vi.fn();
    tabs({ id: "t1" });
    useEditorStore.setState({
      sourceBufferAccess: { getSourceBuffer: () => "old", setSourceBuffer },
      sourceModeTabs: ["t1"],
    } as never);
    expect(syncCleanSurfacesAfterReferrerRewrite(PATH, "new")).toBe(true);
    expect(setSourceBuffer).toHaveBeenCalledWith("t1", "new");
    expect(patchEditorContent).not.toHaveBeenCalled();
    expect(setFileContent).toHaveBeenCalledWith(PATH, "new");
  });

  it("ignores tabs of other files", () => {
    tabs({ id: "t1" }, { id: "t2", path: "/vault/other.md", dirty: true });
    expect(syncCleanSurfacesAfterReferrerRewrite(PATH, "new")).toBe(true);
    expect(setFileContent).toHaveBeenCalledWith(PATH, "new");
    expect(patchEditorContent).toHaveBeenCalledTimes(1);
  });

  // §3.5 (#798) 호출부는 `openFiles` 를 본 뒤 파일을 읽는다. 그 읽기 사이 탭이 닫혔으면 원문을 되살리지 않는다 —
  // 어떤 닫기로도 내려가지 않고, watcher 가 그 파일을 열린 것으로 본다.
  // 이것을 실패시키는 것: sync-open-surfaces.ts 의 `tabs.length > 0` 관문을 빼면 원문이 다시 들어간다.
  it("does not record the text of a file no tab shows", () => {
    tabs({ id: "t2", path: "/vault/other.md" });
    expect(syncCleanSurfacesAfterReferrerRewrite(PATH, "new")).toBe(true);
    expect(setFileContent).not.toHaveBeenCalled();
  });
});
