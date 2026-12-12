import type { FileEntry } from "../../../stores/file/file";
import type { FileTreeContextValue } from "../FileTreeContext";

import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

// FileTree.tsx (and its hooks) pull in a few Tauri plugin bindings that are
// only invoked from click/menu handlers we never trigger below; stub them so
// importing the real component doesn't require a live Tauri runtime.
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({
  writeText: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn().mockResolvedValue(undefined),
  revealItemInDir: vi.fn().mockResolvedValue(undefined),
}));

import { useEditorStore } from "../../../stores/editor/editor";
import { useFileStore } from "../../../stores/file/file";
import { EMPTY_GIT_BADGE_INDEX } from "../../../stores/system/git-badges";
import { FileTree } from "../FileTree";
import { FileTreeContext } from "../FileTreeContext";
import { FileTreeNode } from "../FileTreeNode";

const ctx: FileTreeContextValue = {
  creatingEntry: null,
  dragOverPath: null,
  dragSourcePaths: [],
  expandedDirs: new Set<string>(["/r/docs"]),
  focusedPath: "/r/docs",
  gitBadges: EMPTY_GIT_BADGE_INDEX,
  renamingPath: null,
  selectedPaths: new Set<string>(["/r/docs"]),
};

const noop = (): void => {};

function renderNode(
  entry: FileEntry,
  ctxOverride: Partial<FileTreeContextValue> = {},
): void {
  render(
    <FileTreeContext value={{ ...ctx, ...ctxOverride }}>
      <FileTreeNode
        depth={0}
        entry={entry}
        onCancelCreate={noop}
        onCancelRename={noop}
        onConfirmCreate={noop}
        onConfirmRename={noop}
        onContextMenu={noop}
        onDirClick={noop}
        onFileClick={noop}
        onStartRename={noop}
      />
    </FileTreeContext>,
  );
}

describe("FileTreeNode accessibility", () => {
  it("폴더 행은 role=treeitem + aria-expanded를 가진다", () => {
    const dir: FileEntry = {
      name: "docs",
      path: "/r/docs",
      isDir: true,
      children: [],
    };
    renderNode(dir);
    const item = screen.getByText("docs").closest('[role="treeitem"]')!;
    expect(item).not.toBeNull();
    expect(item.getAttribute("aria-expanded")).toBe("true");
  });

  it("선택된 행은 aria-selected=true", () => {
    const file: FileEntry = { name: "a.md", path: "/r/docs", isDir: false };
    renderNode(file, { selectedPaths: new Set(["/r/docs"]) });
    const item = screen.getByText("a.md").closest('[role="treeitem"]')!;
    expect(item.getAttribute("aria-selected")).toBe("true");
  });

  it("focused 행은 tabindex=0, 나머지는 -1 (roving)", () => {
    const file: FileEntry = { name: "a.md", path: "/r/docs", isDir: false };
    renderNode(file, { focusedPath: "/r/docs" });
    const item = screen.getByText("a.md").closest('[role="treeitem"]')!;
    expect(item.getAttribute("tabindex")).toBe("0");
  });

  it("focus 안 된 행은 tabindex=-1", () => {
    const file: FileEntry = { name: "a.md", path: "/r/other.md", isDir: false };
    renderNode(file, { focusedPath: "/r/docs" });
    const item = screen.getByText("a.md").closest('[role="treeitem"]')!;
    expect(item.getAttribute("tabindex")).toBe("-1");
  });
});

// Regression guard: tab-sync (active tab change from a wikilink click, Quick
// Switcher, journal, git file-open, app-restore, ...) must only update the
// roving-tabindex `focusedPath` STATE, never steal real DOM focus into the
// sidebar. Only actual keyboard navigation (ArrowDown/Up/Left/Right) may move
// DOM focus. See FileTree.tsx `shouldStealFocusRef`.
describe("FileTree focus-steal on tab-sync vs. keyboard nav (§4.4)", () => {
  beforeEach(() => {
    useFileStore.setState({
      rootPath: "/r",
      fileTree: [
        { name: "a.md", path: "/r/a.md", isDir: false },
        { name: "b.md", path: "/r/b.md", isDir: false },
      ],
      expandedDirs: new Set<string>(),
      tagFilter: null,
      loadError: null,
    });
    useEditorStore.setState({
      tabs: [
        {
          id: "t1",
          filePath: "/r/a.md",
          title: "a.md",
          isDirty: false,
          isPinned: false,
          contextId: "",
        },
        {
          id: "t2",
          filePath: "/r/b.md",
          title: "b.md",
          isDirty: false,
          isPinned: false,
          contextId: "",
        },
      ],
      activeTabId: "t1",
    });
  });

  it("tab-sync으로 인한 focusedPath 변경은 DOM 포커스를 훔치지 않는다", () => {
    render(<FileTree />);

    // Mount itself already ran the tab-sync effect for the initial active
    // tab (t1 -> /r/a.md) -- that must not have stolen focus either.
    const rowA = screen.getByText("a.md").closest('[role="treeitem"]')!;
    expect(document.activeElement).not.toBe(rowA);

    // Simulate switching the active tab from somewhere OTHER than the tree
    // (wikilink click, Quick Switcher, journal, git file-open, ...).
    act(() => {
      useEditorStore.setState({ activeTabId: "t2" });
    });

    const rowB = screen.getByText("b.md").closest('[role="treeitem"]')!;
    expect(document.activeElement).not.toBe(rowB);
    expect(document.activeElement).not.toBe(rowA);
  });

  it("ArrowDown 키보드 내비게이션은 새로 focus된 행에 실제 DOM 포커스를 준다", () => {
    render(<FileTree />);
    const tree = screen.getByRole("tree", { name: "File tree" });

    fireEvent.keyDown(tree, { key: "ArrowDown" });

    const rowB = screen.getByText("b.md").closest('[role="treeitem"]')!;
    expect(document.activeElement).toBe(rowB);
  });

  // Pins: after an arrow key that moves nothing, an unrelated tab-sync puts DOM focus on neither row.
  // Two mechanisms keep this, and each is enough alone: the keyboard hook does not call `onFocusMove`
  // for a key that moves nothing, so nothing arms `shouldStealFocusRef`; and the tab-sync effect sets
  // that ref to false before it sets `focusedPath`. Of three mutations of FileTree.tsx run against
  // this test (2026-12-11) — the tab-sync effect's reset removed, the tree's keydown handler arming
  // the ref on every Arrow key, and both at once — only both at once make it fail, at the
  // `not.toBe(rowA)` after the tab-sync. The arming alone fails "a click after an arrow key that
  // moved nothing leaves DOM focus on the tree" instead.
  it("경계에서 포커스 이동 없는 키보드 동작 이후 tab-sync가 발생해도 DOM 포커스를 훔치지 않는다", () => {
    // Start on the LAST visible row (b.md): ArrowDown there moves nothing,
    // so focusedPath stays "/r/b.md" and nothing is armed.
    useEditorStore.setState({ activeTabId: "t2" });
    render(<FileTree />);
    const tree = screen.getByRole("tree", { name: "File tree" });

    fireEvent.keyDown(tree, { key: "ArrowDown" });

    const rowB = screen.getByText("b.md").closest('[role="treeitem"]')!;
    expect(document.activeElement).not.toBe(rowB);

    // Unrelated tab-sync (wikilink click, Quick Switcher, journal, ...)
    // switches the active tab back to a.md, so focusedPath becomes
    // "/r/a.md". DOM focus must land on neither row.
    act(() => {
      useEditorStore.setState({ activeTabId: "t1" });
    });

    const rowA = screen.getByText("a.md").closest('[role="treeitem"]')!;
    expect(document.activeElement).not.toBe(rowA);
    expect(document.activeElement).not.toBe(rowB);
  });

  it("a click after an arrow key that moved nothing leaves DOM focus on the tree", () => {
    // The clicked row is a folder: `handleDirClick` changes no tab, so the tab-sync effect, which clears
    // `shouldStealFocusRef`, does not run between the click and the focus effect.
    useFileStore.setState({
      fileTree: [
        { children: [], isDir: true, name: "docs", path: "/r/docs" },
        { name: "a.md", path: "/r/a.md", isDir: false },
        { name: "b.md", path: "/r/b.md", isDir: false },
      ],
    });
    useEditorStore.setState({ activeTabId: "t2" }); // b.md, the last row
    render(<FileTree />);
    const tree = screen.getByRole("tree", { name: "File tree" });

    fireEvent.keyDown(tree, { key: "ArrowDown" });
    fireEvent.click(screen.getByText("docs").closest('[role="treeitem"]')!);

    expect(document.activeElement).toBe(document.querySelector(".file-tree"));
  });
});
