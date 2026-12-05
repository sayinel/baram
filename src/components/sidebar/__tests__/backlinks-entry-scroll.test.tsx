// §30 · §313 — a backlink entry's click asks to scroll the note that HOLDS the link, so its destination
// must be a place in that note. A block reference's `blockId` names a block in the note being linked
// TO (the Rust extractor takes it from `((target#^id))`), so the entry goes to its line.
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

// `getConfig` · `setConfig` · `removeConfig` are the persisted stores' storage,
// read when the stores below are imported — before any `beforeEach` runs.
const ipc = vi.hoisted(() => ({
  getBacklinks: vi.fn(),
  getConfig: vi.fn().mockResolvedValue(null),
  getUnlinkedMentions: vi.fn(),
  readFile: vi.fn(),
  refreshIndex: vi.fn(),
  removeConfig: vi.fn().mockResolvedValue(undefined),
  setConfig: vi.fn().mockResolvedValue(undefined),
  updateFileIndex: vi.fn(),
  writeFile: vi.fn(),
}));
vi.mock("../../../ipc/invoke", () => ipc);

import { useEditorStore } from "../../../stores/editor/editor";
import { useLinkStore } from "../../../stores/editor/link";
import { useFileStore } from "../../../stores/file/file";
import { Backlinks } from "../Backlinks";

const VIEWED = "/r/note.md";
const REFERRER = "/r/src.md";

function tab(id: string, filePath: string) {
  return {
    contextId: "",
    filePath,
    id,
    isDirty: false,
    isPinned: false,
    title: filePath.slice(3),
  };
}

describe("§30 a backlink entry's scroll destination", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ipc.getUnlinkedMentions.mockResolvedValue([]);
    ipc.refreshIndex.mockResolvedValue(undefined);
    useLinkStore.getState().clear();
    useFileStore.setState({ rootPath: "/r" });
    // The referrer is already open, so the click only selects its tab — no file read.
    useEditorStore.setState({
      activeTabId: "viewed",
      tabs: [tab("viewed", VIEWED), tab("referrer", REFERRER)],
    });
    ipc.getBacklinks.mockResolvedValue([
      {
        context: "see the wiki link",
        line: 4,
        linkType: "wikilink",
        sourcePath: REFERRER,
        targetPath: VIEWED,
      },
      {
        blockId: "b1",
        context: "quoted block here",
        line: 12,
        linkType: "blockRef",
        sourcePath: REFERRER,
        targetPath: VIEWED,
      },
    ]);
  });

  /** What fails this: an entry that scrolls to its `blockId` — that block lives in the viewed note,
   *  so the referrer has no such block and the scroll gives up (or lands on an unrelated block that
   *  happens to share the id). The badge row below pins that the id is still shown. */
  it("sends a block reference's entry to the line that holds it", async () => {
    render(<Backlinks />);
    fireEvent.click(await screen.findByText("quoted block here"));
    const s = useLinkStore.getState();
    expect(s.pendingScrollPath).toBe(REFERRER);
    expect(s.pendingScrollLine).toBe(12);
    expect(s.pendingScrollBlockId).toBeNull();
    expect(useEditorStore.getState().activeTabId).toBe("referrer");
  });

  /** The pair: a wiki-link entry already went to its line, and still does. */
  it("sends a wiki-link entry to its line", async () => {
    render(<Backlinks />);
    fireEvent.click(await screen.findByText("see the wiki link"));
    const s = useLinkStore.getState();
    expect(s.pendingScrollPath).toBe(REFERRER);
    expect(s.pendingScrollLine).toBe(4);
    expect(s.pendingScrollBlockId).toBeNull();
  });

  /** The badge still names the referenced block of the viewed note — only the click changed. */
  it("still shows the referenced block's id on the entry", async () => {
    render(<Backlinks />);
    expect(await screen.findByText("^b1")).toBeTruthy();
  });
});
