// §4.3 — the real file tree hands its rows to the name label controller, and takes it back while a menu or
// the move modal is open. jsdom has no layout, so the clip check is replaced by one that always says "cut".
import type { FileEntry } from "../../../stores/file/file";

import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({
  writeText: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn().mockResolvedValue(undefined),
  revealItemInDir: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../../utils/text-clipped", () => ({ isTextClipped: () => true }));

import {
  __resetFileDecorations,
  applyDecorations,
} from "../../../plugins/file-decorations/file-decoration-store";
import { useEditorStore } from "../../../stores/editor/editor";
import { useFileStore } from "../../../stores/file/file";
import { SHOW_DELAY_MS } from "../../tooltip-core";
import { FileTree } from "../FileTree";

const row = (): HTMLElement =>
  document.querySelector('[data-tree-path="/r/a-very-long-name.md"]')!;
const rowAt = (path: string): HTMLElement =>
  document.querySelector(`[data-tree-path="${path}"]`)!;

let moves = 0;

/** A folder with no children under `/r`: a click on its row needs no IPC. */
function folder(name: string): FileEntry {
  return { children: [], isDir: true, name, path: `/r/${name}` };
}

/** Two rows: a folder, then the file the other tests use as the last row. */
function folderThenFile(): void {
  useFileStore.setState({
    fileTree: [
      folder("a-very-long-folder"),
      {
        isDir: false,
        name: "a-very-long-name.md",
        path: "/r/a-very-long-name.md",
      },
    ],
  });
}

/**
 * A pointer arriving on `el` the way the engine delivers it. The first `pointermove` only records where the
 * pointer is, which the controller needs after every (re)attach; `pointerover` and `pointermove` then come at
 * a position the pointer has not been at.
 */
function hover(el: HTMLElement): void {
  fireEvent.pointerMove(el, { clientX: ++moves, clientY: 10 });
  const at = { clientX: ++moves, clientY: 10 };
  fireEvent.pointerOver(el, at);
  fireEvent.pointerMove(el, at);
}

describe("FileTree name labels (§4.3)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useFileStore.setState({
      rootPath: "/r",
      fileTree: [
        {
          name: "a-very-long-name.md",
          path: "/r/a-very-long-name.md",
          isDir: false,
        },
      ],
      expandedDirs: new Set<string>(),
      tagFilter: null,
      loadError: null,
    });
    useEditorStore.setState({ tabs: [], activeTabId: null });
  });

  afterEach(() => {
    vi.useRealTimers();
    __resetFileDecorations();
  });

  it("labels a row of the real tree", () => {
    render(<FileTree />);
    hover(row());
    act(() => {
      vi.advanceTimersByTime(SHOW_DELAY_MS);
    });
    expect(screen.getByRole("tooltip").textContent).toBe("a-very-long-name.md");
    expect(row().hasAttribute("aria-label")).toBe(false);
  });

  it("shows no label while the context menu is open, and labels again once it closes", () => {
    render(<FileTree />);
    fireEvent.contextMenu(row());
    expect(document.querySelector(".file-tree-context-menu")).not.toBeNull();
    hover(row());
    act(() => {
      vi.advanceTimersByTime(SHOW_DELAY_MS);
    });
    expect(screen.queryByRole("tooltip")).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(document.querySelector(".file-tree-context-menu")).toBeNull();
    hover(row());
    act(() => {
      vi.advanceTimersByTime(SHOW_DELAY_MS);
    });
    expect(screen.getByRole("tooltip").textContent).toBe("a-very-long-name.md");
  });

  it("shows no label while the move dialog is open, and labels again once it closes", () => {
    render(<FileTree />);
    fireEvent.contextMenu(row());
    fireEvent.click(screen.getByText("Move to…"));
    expect(document.querySelector(".move-modal")).not.toBeNull();
    hover(row());
    act(() => {
      vi.advanceTimersByTime(SHOW_DELAY_MS);
    });
    expect(screen.queryByRole("tooltip")).toBeNull();
    fireEvent.keyDown(screen.getByPlaceholderText("Filter folders…"), {
      key: "Escape",
    });
    expect(document.querySelector(".move-modal")).toBeNull();
    hover(row());
    act(() => {
      vi.advanceTimersByTime(SHOW_DELAY_MS);
    });
    expect(screen.getByRole("tooltip").textContent).toBe("a-very-long-name.md");
  });

  it("keeps the label away after a click until the pointer visits another row", () => {
    useFileStore.setState({
      fileTree: [folder("a-very-long-folder"), folder("another-long-folder")],
    });
    render(<FileTree />);
    const pressed = rowAt("/r/a-very-long-folder");
    hover(pressed);
    act(() => {
      vi.advanceTimersByTime(SHOW_DELAY_MS);
    });
    expect(screen.getByRole("tooltip").textContent).toBe("a-very-long-folder");
    fireEvent.pointerDown(pressed);
    act(() => {
      pressed.focus(); // the press's own focus on a row with a tabindex
    });
    act(() => {
      vi.runOnlyPendingTimers();
    });
    fireEvent.click(pressed);
    // `handleDirClick` moves focus to the tree container: the focus this test is about.
    expect(document.activeElement).toBe(document.querySelector(".file-tree"));
    fireEvent.pointerMove(pressed, { clientX: ++moves, clientY: 10 });
    act(() => {
      vi.advanceTimersByTime(SHOW_DELAY_MS);
    });
    expect(screen.queryByRole("tooltip")).toBeNull();
    hover(rowAt("/r/another-long-folder"));
    act(() => {
      vi.advanceTimersByTime(SHOW_DELAY_MS);
    });
    expect(screen.getByRole("tooltip").textContent).toBe("another-long-folder");
  });

  it("a click brings no label after an arrow key that moved nothing", () => {
    folderThenFile();
    // The file's tab is active, so the file, the last row, is the focused row.
    useEditorStore.setState({
      activeTabId: "t1",
      tabs: [
        {
          contextId: "",
          filePath: "/r/a-very-long-name.md",
          id: "t1",
          isDirty: false,
          isPinned: false,
          title: "a-very-long-name.md",
        },
      ],
    });
    render(<FileTree />);
    fireEvent.keyDown(document.querySelector(".file-tree")!, {
      key: "ArrowDown",
    });
    // A folder row: its click changes no tab, so the tab-sync effect does not run.
    const clicked = rowAt("/r/a-very-long-folder");
    fireEvent.pointerDown(clicked);
    act(() => {
      clicked.focus(); // the press's own focus on a row with a tabindex
    });
    act(() => {
      vi.runOnlyPendingTimers();
    });
    fireEvent.click(clicked);
    act(() => {
      vi.advanceTimersByTime(SHOW_DELAY_MS);
    });
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("an arrow key that moves the focused row labels the row it lands on", () => {
    folderThenFile();
    render(<FileTree />);
    fireEvent.keyDown(document.querySelector(".file-tree")!, {
      key: "ArrowDown",
    });
    expect(document.activeElement).toBe(rowAt("/r/a-very-long-folder"));
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(row());
    act(() => {
      vi.advanceTimersByTime(SHOW_DELAY_MS);
    });
    expect(screen.getByRole("tooltip").textContent).toBe("a-very-long-name.md");
  });

  it("labels a filter result of the real tree with its name and path", () => {
    useFileStore.setState({
      fileTree: [
        {
          children: [
            {
              isDir: false,
              name: "deep-long-name.md",
              path: "/r/notes/deep-long-name.md",
            },
          ],
          isDir: true,
          name: "notes",
          path: "/r/notes",
        },
        {
          isDir: false,
          name: "root-long-name.md",
          path: "/r/root-long-name.md",
        },
      ],
    });
    render(<FileTree />);
    fireEvent.change(document.querySelector(".file-tree-search-input")!, {
      target: { value: "long-name" },
    });
    const result = (name: string): HTMLElement =>
      [...document.querySelectorAll(".file-tree-results .file-tree-name")]
        .find((n) => n.firstChild?.textContent === name)!
        .closest<HTMLElement>(".file-tree-item")!;
    hover(result("deep-long-name.md"));
    act(() => {
      vi.advanceTimersByTime(SHOW_DELAY_MS);
    });
    expect(screen.getByRole("tooltip").textContent).toBe(
      "deep-long-name.md\nnotes/deep-long-name.md",
    );
    // At the vault root the path is the name: one line.
    hover(result("root-long-name.md"));
    act(() => {
      vi.advanceTimersByTime(SHOW_DELAY_MS);
    });
    expect(screen.getByRole("tooltip").textContent).toBe("root-long-name.md");
  });

  it("puts a plugin's line under the name on a row of the real tree", () => {
    expect(
      applyDecorations("tree-badges", "Tree Badges", [
        {
          decoration: { badge: "1", tooltip: "1 open task" },
          where: { absolute: "/r/a-very-long-name.md" },
        },
      ]),
    ).toBeNull();
    render(<FileTree />);
    hover(row());
    act(() => {
      vi.advanceTimersByTime(SHOW_DELAY_MS);
    });
    expect(screen.getByRole("tooltip").textContent).toBe(
      "a-very-long-name.md\nTree Badges: 1 open task",
    );
    // The line reaches the label as data, not as a native tooltip on the row.
    expect(
      row().querySelector(".file-tree-row-body")!.hasAttribute("title"),
    ).toBe(false);
  });

  it("takes the label away when the tree unmounts", () => {
    const { unmount } = render(<FileTree />);
    hover(row());
    act(() => {
      vi.advanceTimersByTime(SHOW_DELAY_MS);
    });
    expect(screen.getByRole("tooltip")).not.toBeNull();
    unmount();
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("labels the tree that comes back after a load error", () => {
    useFileStore.setState({
      loadError: { kind: "permission-denied", path: "/r" },
    });
    render(<FileTree />);
    expect(document.querySelector(".file-tree")).toBeNull();
    act(() => {
      useFileStore.setState({ loadError: null });
    });
    expect(document.querySelector(".file-tree")).not.toBeNull();
    hover(row());
    act(() => {
      vi.advanceTimersByTime(SHOW_DELAY_MS);
    });
    expect(screen.getByRole("tooltip").textContent).toBe("a-very-long-name.md");
  });

  it("labels the tree that comes back after a load error replaces a tree that was labeled", () => {
    render(<FileTree />);
    hover(row());
    act(() => {
      vi.advanceTimersByTime(SHOW_DELAY_MS);
    });
    expect(screen.getByRole("tooltip")).not.toBeNull();
    fireEvent.pointerLeave(document.querySelector(".file-tree")!);
    act(() => {
      useFileStore.setState({
        loadError: { kind: "permission-denied", path: "/r" },
      });
    });
    expect(document.querySelector(".file-tree")).toBeNull();
    act(() => {
      useFileStore.setState({ loadError: null });
    });
    hover(row());
    act(() => {
      vi.advanceTimersByTime(SHOW_DELAY_MS);
    });
    expect(screen.getByRole("tooltip").textContent).toBe("a-very-long-name.md");
  });
});
