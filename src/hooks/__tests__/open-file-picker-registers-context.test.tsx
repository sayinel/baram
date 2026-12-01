// issue 779 — "Open File" (`useFileOperations().handleOpenFile`: the menu, Cmd+O, the
// home screen and the command palette; and the "+" menu's) must make sure a registered
// context covers the picked file before reading it. Rust's `check_vault` refuses a read
// no registered context covers, and the picker only records the file's approval; the
// registration comes from `add_context`. Before the fix the hook read straight after
// the picker: with nothing open, the dialog closed and nothing happened, the refusal in
// the log only.
//
// The fake below answers `read_file` the way `check_vault` does — refused unless a
// context `add_context` registered covers the path — so a read that skips the
// registration fails here as it does in the app. `add_context` refuses a path that does
// not exist, as `ContextManager::add` does.
import type { ContextInfo } from "../../ipc/types";

import { act, fireEvent, render, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const PICKED = "/elsewhere/note.md";
const registered: ContextInfo[] = [];
const disk = new Map<string, string>();
/** On disk, but `read_to_string` fails on it (not UTF-8). */
const unreadable = new Set<string>();
const reads: string[] = [];
let picked: null | string = PICKED;
let pickRefusal: null | string = null;

function covers(ctx: ContextInfo, path: string): boolean {
  return ctx.contextType === "file"
    ? ctx.path === path
    : path.startsWith(`${ctx.path}/`);
}

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (command: string, args?: Record<string, unknown>) => {
    switch (command) {
      case "add_context": {
        const info = args?.info as ContextInfo;
        if (!disk.has(info.path) && !unreadable.has(info.path))
          throw `Path does not exist: ${info.path}`;
        // Rust dedups by path and hands back the registration it already holds.
        const held = registered.find((c) => c.path === info.path);
        if (held) return held;
        registered.push(info);
        return info;
      }
      case "pick_approved_file":
        if (pickRefusal) throw pickRefusal;
        return picked;
      case "read_file": {
        const path = args?.path as string;
        reads.push(path);
        if (registered.length === 0)
          throw "Access denied: no vault, folder, or file context is open";
        if (!registered.some((c) => covers(c, path)))
          throw "Access denied: path is outside all registered contexts";
        if (unreadable.has(path))
          throw "Failed to read file: stream did not contain valid UTF-8";
        const text = disk.get(path);
        if (text === undefined) throw "Failed to read file: No such file";
        return text;
      }
      case "remove_context": {
        const at = registered.findIndex((c) => c.id === args?.contextId);
        if (at >= 0) registered.splice(at, 1);
        return undefined;
      }
      default:
        return undefined;
    }
  }),
}));

// The switch itself (tree, index, Rust's active root) is `switchContext`'s, tested
// with it; here it only moves the seat, as a completed switch leaves it — or, for an id
// in `refuseSwitchTo`, leaves the seat where it was, as a refused switch does (§333).
const switchContext = vi.hoisted(() => vi.fn());
const refuseSwitchTo = new Set<string>();
vi.mock("../../services/vault-context-loader", () => ({
  switchContext: async (id: string) => {
    switchContext(id);
    if (refuseSwitchTo.has(id)) return;
    const { useContextStore } = await import("../../stores/context/context");
    useContextStore.setState({ activeContextId: id });
  },
}));

import { ContextAddMenu } from "../../components/layout/ContextAddMenu";
import { useContextStore } from "../../stores/context/context";
import { useEditorStore } from "../../stores/editor/editor";
import { useFileStore } from "../../stores/file/file";
import { useSettingsStore } from "../../stores/settings/store";
import { useUIStore } from "../../stores/ui/ui";
import { useFileOperations } from "../use-file-operations";

const VAULT: ContextInfo = {
  addedAt: 0,
  color: "#000",
  contextType: "vault",
  id: "vault-1",
  label: "v",
  path: "/v",
};
const OTHER: ContextInfo = { ...VAULT, id: "vault-2", label: "w", path: "/w" };

function openFileFromMenu() {
  const ops = renderHook(() =>
    useFileOperations({
      editor: null,
      getSourceBuffer: () => "",
      sourceModeTabs: new Set(),
    }),
  );
  return act(async () => {
    await ops.result.current.handleOpenFile();
  });
}

async function openFileFromPlusMenu() {
  const onClose = vi.fn();
  const menu = render(
    <ContextAddMenu
      anchorRef={{ current: document.createElement("button") }}
      onClose={onClose}
    />,
  );
  await act(async () => {
    fireEvent.click(menu.getByText("Open File…"));
  });
  expect(onClose).toHaveBeenCalled();
}

function vaultsOpen(...contexts: ContextInfo[]) {
  registered.push(...contexts);
  useContextStore.setState({ activeContextId: contexts[0].id, contexts });
}

beforeEach(() => {
  registered.length = 0;
  disk.clear();
  disk.set(PICKED, "# picked\n");
  unreadable.clear();
  reads.length = 0;
  picked = PICKED;
  pickRefusal = null;
  switchContext.mockClear();
  refuseSwitchTo.clear();
  useContextStore.setState({ activeContextId: null, contexts: [] });
  useEditorStore.setState({ activeTabId: null, mruOrder: [], tabs: [] });
  useFileStore.setState({ openFiles: new Map() });
  useSettingsStore.setState({ locale: "en" });
  useUIStore.setState({ toast: null });
});

describe("issue 779 — Open File makes sure a context covers the picked file first", () => {
  it("with nothing open, opens the file under a context of its own", async () => {
    await openFileFromMenu();

    const { tabs } = useEditorStore.getState();
    expect(tabs.map((t) => t.filePath)).toEqual([PICKED]);
    const ctx = useContextStore
      .getState()
      .contexts.find((c) => c.id === tabs[0].contextId);
    expect(ctx).toMatchObject({ contextType: "file", path: PICKED });
    expect(useFileStore.getState().openFiles.get(PICKED)).toBe("# picked\n");
  });

  it("with a vault open, a file outside it opens under its own context", async () => {
    vaultsOpen(VAULT);

    await openFileFromMenu();

    const tab = useEditorStore.getState().tabs[0];
    expect(tab?.filePath).toBe(PICKED);
    expect(tab?.contextId).not.toBe(VAULT.id);
    expect(switchContext).toHaveBeenCalledWith(tab?.contextId);
    expect(useContextStore.getState().activeContextId).toBe(tab?.contextId);
  });

  it("a file in the vault on screen opens under that vault, adding no context", async () => {
    vaultsOpen(VAULT);
    picked = "/v/inside.md";
    disk.set(picked, "# inside\n");

    await openFileFromMenu();

    expect(useEditorStore.getState().tabs[0]).toMatchObject({
      contextId: VAULT.id,
      filePath: "/v/inside.md",
    });
    expect(useContextStore.getState().contexts).toEqual([VAULT]);
    expect(switchContext).not.toHaveBeenCalled();
  });

  it("a file in an open vault not on screen switches to that vault and opens under it", async () => {
    vaultsOpen(VAULT, OTHER);
    picked = "/w/there.md";
    disk.set(picked, "# there\n");

    await openFileFromMenu();

    expect(switchContext).toHaveBeenCalledWith(OTHER.id);
    expect(useEditorStore.getState().tabs[0]).toMatchObject({
      contextId: OTHER.id,
      filePath: "/w/there.md",
    });
  });

  it("a refused switch opens nothing and adds no toast of its own", async () => {
    vaultsOpen(VAULT, OTHER);
    refuseSwitchTo.add(OTHER.id);
    picked = "/w/there.md";
    disk.set(picked, "# there\n");

    await openFileFromMenu();

    expect(useEditorStore.getState().tabs).toEqual([]);
    expect(reads).toEqual([]);
    expect(useUIStore.getState().toast).toBeNull();
  });

  it("a PDF outside every context opens in a tab of its own context without a text read", async () => {
    picked = "/elsewhere/paper.pdf";
    disk.set(picked, "%PDF");

    await openFileFromMenu();

    expect(useEditorStore.getState().tabs[0]?.filePath).toBe(
      "/elsewhere/paper.pdf",
    );
    expect(reads).toEqual([]);
  });

  it("an open that fails is told to the user, naming the file", async () => {
    unreadable.add(PICKED);
    disk.delete(PICKED);

    await openFileFromMenu();

    expect(useEditorStore.getState().tabs).toEqual([]);
    expect(useUIStore.getState().toast).toMatchObject({
      message: "Could not open “note.md”.",
      type: "error",
    });
  });

  // The review of the fix: the FileContext was registered and switched to before the
  // read, so a file that exists but cannot be read left the screen on a context tab that
  // opens nothing — the vault's tree emptied behind the tab that was showing.
  it("a file outside the vault that cannot be read leaves the vault on screen and no context behind", async () => {
    vaultsOpen(VAULT);
    unreadable.add(PICKED);
    disk.delete(PICKED);

    await openFileFromMenu();

    expect(useContextStore.getState().contexts).toEqual([VAULT]);
    expect(useContextStore.getState().activeContextId).toBe(VAULT.id);
    expect(switchContext).not.toHaveBeenCalled();
    expect(registered).toEqual([VAULT]);
  });

  // `ensureFileContext` asks Rust again for a FileContext the store already knows, and
  // takes the id Rust answers with — which can differ (a file window starts from the main
  // window's saved list). The context was there before the open, under another id.
  it("a FileContext the store already held stays when its file cannot be read", async () => {
    const known: ContextInfo = {
      ...VAULT,
      contextType: "file",
      id: "file-store",
      label: "note.md",
      path: PICKED,
    };
    registered.push({ ...known, id: "file-rust" });
    useContextStore.setState({ activeContextId: null, contexts: [known] });
    unreadable.add(PICKED);
    disk.delete(PICKED);

    await openFileFromMenu();

    expect(useContextStore.getState().contexts).toMatchObject([
      { contextType: "file", id: "file-rust", path: PICKED },
    ]);
    expect(registered.map((c) => c.id)).toEqual(["file-rust"]);
  });

  it("with nothing open, a file that cannot be read leaves nothing open", async () => {
    unreadable.add(PICKED);
    disk.delete(PICKED);

    await openFileFromMenu();

    expect(useContextStore.getState().contexts).toEqual([]);
    expect(useContextStore.getState().activeContextId).toBeNull();
    expect(registered).toEqual([]);
  });

  it("a picker that fails is told too, without a name", async () => {
    pickRefusal = "No such file or directory (os error 2)";

    await openFileFromMenu();

    expect(useEditorStore.getState().tabs).toEqual([]);
    expect(useUIStore.getState().toast).toMatchObject({
      message: "Could not open the file.",
      type: "error",
    });
  });

  it("cancelling the picker does nothing and says nothing", async () => {
    picked = null;

    await openFileFromMenu();

    expect(useEditorStore.getState().tabs).toEqual([]);
    expect(useUIStore.getState().toast).toBeNull();
  });

  it('the "+" menu\'s Open File tells a failure the same way', async () => {
    unreadable.add(PICKED);
    disk.delete(PICKED);

    await openFileFromPlusMenu();

    await vi.waitFor(() =>
      expect(useUIStore.getState().toast).toMatchObject({
        message: "Could not open “note.md”.",
        type: "error",
      }),
    );
  });
});
