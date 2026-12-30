// #838 A file Rust rewrote, or a rename left, follows the disk in its open tabs only by the surfaces
// that hold each tab when the text arrives, from a read no newer text overtook, and — for a tab with
// unsaved edits the disk moved under — by holding its saves and asking.
import type { EditorView } from "@tiptap/pm/view";

import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * What the next read returns; `during` runs once inside it, after the text was taken. With `held`
 * set, a read waits until the test answers it from that list instead.
 */
const disk = vi.hoisted(() => ({
  during: null as (() => void) | null,
  held: null as ((text: string) => void)[] | null,
  reads: 0,
  text: "",
}));

vi.mock("../../../ipc/invoke", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../ipc/invoke")>()),
  readFile: vi.fn(async () => {
    disk.reads += 1;
    const held = disk.held;
    if (held) return new Promise<string>((answer) => held.push(answer));
    const text = disk.text;
    const during = disk.during;
    disk.during = null;
    during?.();
    return text;
  }),
}));
vi.mock("../../editor/patch-editor-content", () => ({
  patchEditorContent: vi.fn(() => true),
}));

import { shouldDeferSave } from "../../../hooks/use-auto-save";
import { useEditorStore } from "../../../stores/editor/editor";
import { useFileStore } from "../../../stores/file/file";
import { useUIStore } from "../../../stores/ui/ui";
import { patchEditorContent } from "../../editor/patch-editor-content";
import { markContentLoaded } from "../../editor/programmatic-update";
import { logger } from "../../logger";
import {
  followDiskIfChanged,
  reloadRewrittenFile,
} from "../sync-open-surfaces";

const PATH = "/vault/n.md";

function tab(isDirty = false): void {
  useEditorStore.setState({
    activeTabId: "t1",
    tabs: [{ filePath: PATH, id: "t1", isDirty, type: "file" }],
  } as never);
}

/** The shared editor holds t1, and its patch throws. */
function aSurfaceThatThrows(): void {
  useEditorStore.setState({
    documentSurfaceAccess: {
      editor: { isDestroyed: false, view: {} as EditorView },
      editorStateCache: new Map(),
      isKeepaliveComplete: () => true,
      keepaliveEditor: () => null,
    },
  } as never);
  markContentLoaded("t1");
  vi.mocked(patchEditorContent).mockImplementationOnce(() => {
    throw new Error("transaction failed");
  });
}

beforeEach(() => {
  disk.during = null;
  disk.held = null;
  disk.reads = 0;
  disk.text = "";
  useEditorStore.setState({
    documentSurfaceAccess: null,
    sourceBufferAccess: null,
    sourceEditedTabs: [],
    sourceModeTabs: [],
    staleContentTabs: [],
  } as never);
  useFileStore.setState({
    diskTexts: new Map([[PATH, "old"]]),
    fileMtimes: new Map([[PATH, { canReloadMtime: 0, lastSaveMtime: 1000 }]]),
    openFiles: new Map([[PATH, "old"]]),
  });
  useUIStore.setState({ conflictModal: null, conflictsWaiting: [] });
  vi.spyOn(logger, "warn").mockImplementation(() => {});
});

describe("reloadRewrittenFile", () => {
  // What fails this: the archive helper's `syncOpenSurfacesAfterFileRewrite`, which passes a
  // source-mode tab by — its buffer keeps the old text over the new cache, and its next save
  // writes it back.
  it("gives a clean source-mode tab's buffer the new text", async () => {
    tab();
    const setSourceBuffer = vi.fn();
    useEditorStore.setState({
      sourceBufferAccess: { getSourceBuffer: () => "old", setSourceBuffer },
      sourceModeTabs: ["t1"],
    } as never);
    disk.text = "new";
    await reloadRewrittenFile(PATH);
    expect(setSourceBuffer).toHaveBeenCalledWith("t1", "new");
  });

  // What fails this: installing a read whatever came in while it ran (the older text lands over
  // the newer), or standing down instead of reading again (the newest text never lands).
  it("reads again when a newer text came in during the read", async () => {
    tab();
    disk.text = "older read";
    disk.during = () => {
      useFileStore.getState().setFileContent(PATH, "newer");
      disk.text = "newest";
    };
    await reloadRewrittenFile(PATH);
    expect(useFileStore.getState().openFiles.get(PATH)).toBe("newest");
  });

  // What fails this: handing the read back across an `await` before applying it — both reads pass
  // the check in the same turn, and the one that started first lands last.
  it("lets the newer of two reads that end in one turn land last", async () => {
    tab();
    const held: ((text: string) => void)[] = [];
    disk.held = held;
    const first = reloadRewrittenFile(PATH);
    const second = reloadRewrittenFile(PATH);
    await vi.waitFor(() => expect(held).toHaveLength(2));
    held[1]("newest");
    held[0]("older");
    // The older read finds the newest text in place, and reads the disk again.
    await vi.waitFor(() => expect(held).toHaveLength(3));
    held[2]("newest");
    await Promise.all([first, second]);
    expect(useFileStore.getState().openFiles.get(PATH)).toBe("newest");
  });

  // What fails this: reading without end, or installing the last read of a file that keeps
  // changing.
  it("leaves a file that keeps changing to the watcher", async () => {
    tab();
    disk.text = "read";
    const change = (): void => {
      useFileStore.getState().setFileContent(PATH, `changed ${disk.reads}`);
      disk.during = change;
    };
    disk.during = change;
    await reloadRewrittenFile(PATH);
    expect(disk.reads).toBe(3);
    expect(useFileStore.getState().openFiles.get(PATH)).toBe("changed 3");
  });

  // What fails this: applying outside the error boundary — the tag panel would report a rename the
  // backend committed as failed, and the archive would skip its report.
  it("logs a surface that fails to take the text instead of throwing", async () => {
    tab();
    aSurfaceThatThrows();
    disk.text = "new";
    await expect(reloadRewrittenFile(PATH)).resolves.toBeUndefined();
  });
});

describe("followDiskIfChanged", () => {
  // What fails this: installing a read whatever came in while it ran, or standing down.
  it("reads again when a newer text came in during the read", async () => {
    tab();
    disk.text = "older read";
    disk.during = () => {
      useFileStore.getState().noteDiskText(PATH, "saved");
      disk.text = "newest";
    };
    await followDiskIfChanged(PATH);
    expect(useFileStore.getState().openFiles.get(PATH)).toBe("newest");
  });

  // What fails this: leaving a tab with unsaved edits as it is and nothing more — no watcher event
  // raised the guard, so its next auto-save writes over the change.
  it("holds the saves of an unsaved tab the disk moved under, and asks", async () => {
    tab(true);
    disk.text = "changed outside";
    await followDiskIfChanged(PATH);
    expect(shouldDeferSave(useFileStore.getState().getFileMtime(PATH))).toBe(
      true,
    );
    expect(useUIStore.getState().conflictModal?.filePath).toBe(PATH);
    expect(useFileStore.getState().openFiles.get(PATH)).toBe("old");
  });

  // What fails this: standing down when leaving the dirty tab put its edits in `openFiles` during
  // the read — the change is never asked about.
  it("still asks when leaving the unsaved tab changed its cache during the read", async () => {
    tab(true);
    disk.text = "changed outside";
    disk.during = () =>
      useFileStore.getState().setFileContent(PATH, "typed, not saved");
    await followDiskIfChanged(PATH);
    expect(useUIStore.getState().conflictModal?.filePath).toBe(PATH);
  });

  // What fails this: the "disk is what the tab shows" shortcut ahead of the unsaved judgement — a
  // write the tab never took (an embed's, which `openFiles` records) slips past the guard.
  it("asks for an unsaved tab even when its cache already holds the disk text", async () => {
    tab(true);
    useFileStore.getState().setFileContent(PATH, "changed outside");
    disk.text = "changed outside";
    await followDiskIfChanged(PATH);
    expect(useUIStore.getState().conflictModal?.filePath).toBe(PATH);
  });

  // What fails this: judging the disk against the tab's text — a background tab's cache holds its
  // unsaved edits, so the disk always reads as moved.
  it("asks nothing when the disk is the text the app last knew", async () => {
    tab(true);
    useFileStore.getState().setFileContent(PATH, "typed, not saved");
    disk.text = "old";
    await followDiskIfChanged(PATH);
    expect(useUIStore.getState().conflictModal).toBeNull();
  });

  // What fails this: asking with nothing to judge by.
  it("asks nothing when the app has no disk text for the file", async () => {
    tab(true);
    useFileStore.setState({ diskTexts: new Map() });
    disk.text = "changed outside";
    await followDiskIfChanged(PATH);
    expect(useUIStore.getState().conflictModal).toBeNull();
  });

  // What fails this: raising the guard again over one the watcher raised — lowered to just past the
  // last save, the conflict would be asked about an older change.
  it("keeps a guard already raised", async () => {
    tab(true);
    useFileStore.setState({
      fileMtimes: new Map([
        [PATH, { canReloadMtime: 5000, lastSaveMtime: 1000 }],
      ]),
    });
    disk.text = "changed outside";
    await followDiskIfChanged(PATH);
    expect(useFileStore.getState().getFileMtime(PATH)?.canReloadMtime).toBe(
      5000,
    );
    expect(useUIStore.getState().conflictModal?.externalMtime).toBe(5000);
  });

  // What fails this: applying outside the error boundary — the rename's loop over the files it
  // left stops there, and the links are never refreshed.
  it("logs a surface that fails to take the text instead of throwing", async () => {
    tab();
    aSurfaceThatThrows();
    disk.text = "new";
    await expect(followDiskIfChanged(PATH)).resolves.toBeUndefined();
  });
});
