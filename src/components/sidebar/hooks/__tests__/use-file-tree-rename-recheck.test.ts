// #838 A rename writes a file only over the text it read. One that changed meanwhile is left as
// it is and reported in `skippedFiles` — the renamed note too. None of those was rewritten, but
// the disk may now differ from what an open tab shows, and the tab on the renamed note's new path
// may never hear the change. After the rename each such file is brought into its clean tabs where
// the disk differs; a tab with unsaved edits keeps them.
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const disk = vi.hoisted(() => new Map<string, string>());

vi.mock("../../../../ipc/invoke", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../../ipc/invoke")>()),
  readFile: vi.fn(async (path: string) => disk.get(path) ?? ""),
  renameFileWithLinks: vi.fn(),
  renameNamespace: vi.fn(),
  updateFileIndex: vi.fn(async () => undefined),
}));

import type { EditorTab } from "../../../../stores/editor/editor";

import { renameFileWithLinks } from "../../../../ipc/invoke";
import { useEditorStore } from "../../../../stores/editor/editor";
import { useFileStore } from "../../../../stores/file/file";
import { useFileTreeRename } from "../use-file-tree-rename";

const OLD = "/vault/old.md";
const NEW = "/vault/new.md";
const REF = "/vault/r.md";

function tab(id: string, filePath: string, isDirty = false): EditorTab {
  return { contextId: "", filePath, id, isDirty, isPinned: false, title: id };
}

beforeEach(() => {
  disk.clear();
  vi.mocked(renameFileWithLinks).mockReset();
  useFileStore.setState({
    fileTree: [{ isDir: false, name: "old.md", path: OLD }],
    openFiles: new Map([
      [OLD, "see [[old]]"],
      [REF, "x [[old]]"],
    ]),
    rootPath: "/vault",
  });
  useEditorStore.setState({
    activeTabId: null,
    sourceEditedTabs: [],
    sourceModeTabs: [],
    staleContentTabs: [],
    tabs: [tab("note", OLD), tab("ref", REF)],
  });
});

async function rename(skippedFiles: string[]): Promise<void> {
  vi.mocked(renameFileWithLinks).mockResolvedValue({
    moved: [],
    skippedFiles,
    updatedFiles: [],
  });
  const { result } = renderHook(() => useFileTreeRename({ current: null }));
  await act(() => result.current.handleConfirmRename(OLD, "new.md"));
}

describe("files a rename left (#838)", () => {
  it("brings the renamed note's change into its tab on the new path", async () => {
    // What fails this: following only `updatedFiles` — the tab keeps the old text.
    disk.set(NEW, "see [[old]] edited");
    await rename([NEW]);
    expect(useFileStore.getState().openFiles.get(NEW)).toBe(
      "see [[old]] edited",
    );
  });

  it("brings a left referrer's change into its clean tab", async () => {
    // What fails this: following the renamed note alone.
    disk.set(NEW, "see [[old]]");
    disk.set(REF, "x [[old]] edited");
    await rename([REF]);
    expect(useFileStore.getState().openFiles.get(REF)).toBe("x [[old]] edited");
  });

  it("leaves a tab with unsaved edits as it is", async () => {
    // What fails this: following the disk without asking whether the tab is clean.
    useEditorStore.setState({
      tabs: [tab("note", OLD, true), tab("ref", REF)],
    });
    disk.set(NEW, "see [[old]] edited");
    await rename([NEW]);
    expect(useFileStore.getState().openFiles.get(NEW)).toBe("see [[old]]");
  });

  it("does not touch a tab whose file did not change", async () => {
    // What fails this: following the disk even when it is what the tab shows — the clean
    // background tab is marked stale for nothing.
    disk.set(NEW, "see [[old]]");
    disk.set(REF, "x [[old]]");
    await rename([REF]);
    expect(useEditorStore.getState().staleContentTabs).toEqual([]);
  });
});
