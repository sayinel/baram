// §56m The tag panel, through the real IPC wrapper: what rows it lists and what a rename sends.
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Every command the panel and the persisted stores it imports send goes through `invoke`.
const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("../../../utils/editor/patch-editor-content", () => ({
  patchEditorContent: vi.fn(() => true),
}));

import type { Editor } from "@tiptap/react";

import { EditorContext } from "../../../contexts/editor-context";
import { useEditorStore } from "../../../stores/editor/editor";
import { useFileStore } from "../../../stores/file/file";
import { patchEditorContent } from "../../../utils/editor/patch-editor-content";
import { markContentLoaded } from "../../../utils/editor/programmatic-update";
import { TagPanel } from "../TagPanel";

/** Index rows as `get_vault_tags` lists a front-matter `"#solo"` beside the body's `solo`. */
const ROWS = [
  { count: 2, tag: "solo" },
  { count: 1, tag: "#solo" },
];

/** A rename that rewrote one file and left none. */
const RENAMED = {
  filesModified: 1,
  occurrencesReplaced: 1,
  skippedFiles: [] as string[],
  uncheckedFiles: [] as string[],
  updatedFiles: [] as string[],
};

/** Open the rename box on `#solo` and confirm `focus`. */
async function renameSoloToFocus(): Promise<void> {
  fireEvent.contextMenu(await screen.findByTitle("#solo (3)"));
  fireEvent.click(screen.getByText("Rename tag..."));
  const input = screen.getByDisplayValue("solo");
  fireEvent.change(input, { target: { value: "focus" } });
  fireEvent.keyDown(input, { key: "Enter" });
}

describe("TagPanel (§56m)", () => {
  beforeEach(() => {
    invoke.mockReset();
    invoke.mockImplementation((command: string) => {
      if (command === "get_vault_tags") return Promise.resolve(ROWS);
      if (command === "rename_tag") return Promise.resolve(RENAMED);
      return Promise.resolve(null);
    });
    useFileStore.setState({ rootPath: "/vault" });
  });

  // What turns this red: listing the rows as the index spells them — a second row `##solo`.
  it("lists a #-spelled front-matter tag and the body's tag as one row", async () => {
    render(<TagPanel />);
    expect(await screen.findByTitle("#solo (3)")).toBeTruthy();
    expect(screen.queryByTitle("##solo (1)")).toBeNull();
  });

  // What turns this red: stripping one `#` from the filter — `##so` looked for `#so`.
  it("filters by the typed name without its leading #s", async () => {
    render(<TagPanel />);
    await screen.findByTitle("#solo (3)");
    fireEvent.change(screen.getByPlaceholderText("Filter tags..."), {
      target: { value: "##so" },
    });
    expect(screen.queryByTitle("#solo (3)")).not.toBeNull();
  });

  // What turns this red: renaming to a name a body tag cannot spell — `rename_tag` would
  // write `#my tag` into every note, which reads back as the tag `my`.
  it("refuses a new name a body tag could not spell, and keeps the box open", async () => {
    render(<TagPanel />);
    fireEvent.contextMenu(await screen.findByTitle("#solo (3)"));
    fireEvent.click(screen.getByText("Rename tag..."));
    const input = screen.getByDisplayValue("solo");
    fireEvent.change(input, { target: { value: "my tag" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await Promise.resolve();
    expect(screen.getByDisplayValue("my tag")).toBeTruthy();
    expect(invoke).not.toHaveBeenCalledWith("rename_tag", expect.anything());
  });

  // What turns this red: stripping one `#` from the new name — `##focus` became `#focus`,
  // which the rename writes into the body as `##focus`, not a tag.
  it("renames to the typed name without its leading #s", async () => {
    render(<TagPanel />);
    fireEvent.contextMenu(await screen.findByTitle("#solo (3)"));
    fireEvent.click(screen.getByText("Rename tag..."));
    const input = screen.getByDisplayValue("solo");
    fireEvent.change(input, { target: { value: "##focus" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("rename_tag", {
        newTag: "focus",
        oldTag: "solo",
        rootPath: "/vault",
      }),
    );
  });

  // #838 What turns this red: dropping either sentence — a rename that left a file, or could
  // not read one, would say it renamed everything.
  it("says how many files the rename left and could not read", async () => {
    invoke.mockImplementation((command: string) => {
      if (command === "get_vault_tags") return Promise.resolve(ROWS);
      if (command === "rename_tag") {
        return Promise.resolve({
          ...RENAMED,
          skippedFiles: ["/vault/a.md", "/vault/b.md"],
          uncheckedFiles: ["/vault/c.md"],
        });
      }
      return Promise.resolve(null);
    });
    render(<TagPanel />);
    await renameSoloToFocus();
    expect(
      await screen.findByText(
        /Renamed #solo to #focus in 1 file\(s\), 1 occurrence\(s\)\./,
      ),
    ).toBeTruthy();
    const notice = screen.getByText(/Renamed #solo/).textContent ?? "";
    expect(notice).toContain("2 file(s) changed during the rename");
    expect(notice).toContain("1 file(s) could not be read");
  });

  // #838 What turns this red: leaving the clean tab of a rewritten file as it was, or bringing
  // disk text into a tab with unsaved edits.
  it("brings only rewritten files into their tabs, and never over unsaved edits", async () => {
    invoke.mockImplementation((command: string) => {
      if (command === "get_vault_tags") return Promise.resolve(ROWS);
      if (command === "rename_tag") {
        return Promise.resolve({
          ...RENAMED,
          updatedFiles: ["/vault/a.md", "/vault/b.md"],
        });
      }
      if (command === "read_file") return Promise.resolve("#focus 디스크\n");
      return Promise.resolve(null);
    });
    const tab = { contextId: "c1", isPinned: false, title: "t", type: "file" };
    useEditorStore.setState({
      activeTabId: null,
      sourceEditedTabs: [],
      sourceModeTabs: [],
      tabs: [
        { ...tab, filePath: "/vault/a.md", id: "t1", isDirty: false },
        { ...tab, filePath: "/vault/b.md", id: "t2", isDirty: true },
      ] as never,
    });
    useFileStore.getState().setFileContent("/vault/a.md", "#solo 옛 글\n");
    useFileStore.getState().setFileContent("/vault/b.md", "#solo 쓰던 글\n");
    render(<TagPanel />);
    await renameSoloToFocus();

    await waitFor(() =>
      expect(useFileStore.getState().openFiles.get("/vault/a.md")).toBe(
        "#focus 디스크\n",
      ),
    );
    expect(useFileStore.getState().openFiles.get("/vault/b.md")).toBe(
      "#solo 쓰던 글\n",
    );
  });

  // #838 What turns this red: patching the editor the panel held when the rename began — a large
  // note's keep-alive editor gets the text of the tab the user switched to meanwhile.
  it("patches the editor that holds the tab when the text arrives", async () => {
    invoke.mockImplementation((command: string) => {
      if (command === "get_vault_tags") return Promise.resolve(ROWS);
      if (command === "rename_tag") {
        return Promise.resolve({ ...RENAMED, updatedFiles: ["/vault/a.md"] });
      }
      if (command === "read_file") return Promise.resolve("#focus 디스크\n");
      return Promise.resolve(null);
    });
    const shared = { isDestroyed: false, view: { id: "shared" } };
    const pooled = { isDestroyed: false, view: { id: "large note" } };
    useEditorStore.setState({
      activeTabId: "t1",
      documentSurfaceAccess: {
        editor: shared,
        editorStateCache: new Map(),
        isKeepaliveComplete: () => true,
        keepaliveEditor: () => null,
      },
      sourceBufferAccess: null,
      sourceEditedTabs: [],
      sourceModeTabs: [],
      tabs: [
        {
          contextId: "c1",
          filePath: "/vault/a.md",
          id: "t1",
          isDirty: false,
          isPinned: false,
          title: "a",
          type: "file",
        },
      ],
    } as never);
    markContentLoaded("t1");
    useFileStore.getState().setFileContent("/vault/a.md", "#solo 옛 글\n");
    vi.mocked(patchEditorContent).mockClear();
    render(
      <EditorContext value={pooled as unknown as Editor}>
        <TagPanel />
      </EditorContext>,
    );
    await renameSoloToFocus();

    await waitFor(() =>
      expect(patchEditorContent).toHaveBeenCalledWith(
        shared.view,
        "#focus 디스크\n",
      ),
    );
    expect(patchEditorContent).not.toHaveBeenCalledWith(
      pooled.view,
      expect.anything(),
    );
  });
});
