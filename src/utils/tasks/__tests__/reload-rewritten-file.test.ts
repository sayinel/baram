// #838 A file Rust rewrote follows the disk in its open tabs only by the surfaces that hold each
// tab when the text arrives, and from a read no newer text overtook.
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

import { useEditorStore } from "../../../stores/editor/editor";
import { useFileStore } from "../../../stores/file/file";
import { patchEditorContent } from "../../editor/patch-editor-content";
import { markContentLoaded } from "../../editor/programmatic-update";
import { logger } from "../../logger";
import { reloadRewrittenFile } from "../sync-open-surfaces";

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
