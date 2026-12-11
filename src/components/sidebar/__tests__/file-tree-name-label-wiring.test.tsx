// §4.3 — the real file tree hands its rows to the name label controller, and takes it back while a menu or
// the move modal is open. jsdom has no layout, so the clip check is replaced by one that always says "cut".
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

import { useEditorStore } from "../../../stores/editor/editor";
import { useFileStore } from "../../../stores/file/file";
import { SHOW_DELAY_MS } from "../../tooltip-core";
import { FileTree } from "../FileTree";

const row = (): HTMLElement =>
  document.querySelector('[data-tree-path="/r/a-very-long-name.md"]')!;

let moves = 0;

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
