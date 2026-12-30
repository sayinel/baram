// §3.6 What the Tags panel's rename and the search panel's replace do to the open tabs. Both write
// notes on disk — the rename through `rename_tag`, the replace through `writeFile` — and a tab
// showing such a note is brought in line the way every other app write to an open file is: a tab
// with nothing unsaved follows the disk, and one with unsaved edits keeps them while the conflict
// modal asks (`judgeChange` in use-file-watcher.ts, `syncCleanSurfacesAfterReferrerRewrite`).
//
// Before, both panels ended by bumping `contentReloadVersion`, which rebuilt whatever tab was
// active from `openFiles`. That text is the tab's last save (a save or leaving the tab writes it,
// not a keystroke), so the rebuild took the unsaved edits out of the document — with or without a
// change to that tab's file — and left no undo step that brings them back. The rename never writes
// `openFiles` at all, so the rebuild did not even show it.
//
// The panels are the real components; the editing surface is the hooks `App.tsx` wires, as in
// `auto-reload-edit-during-read.test.tsx`.
import { useRef } from "react";

import type { ProgressiveLoadHandle } from "../../../utils/editor/progressive-load";
import type { Editor } from "@tiptap/core";

import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const disk = new Map<string, string>();
const written: [string, string][] = [];
/** The notes `rename_tag` rewrites, and whether the watcher reports them before its answer. */
const tagRename = { echoFirst: false, paths: [] as string[] };

type ChangedHandler = (e: {
  payload: { mtime: number; origin?: string; path: string };
}) => void;
let onFileChanged: ChangedHandler | null = null;

vi.mock("@tauri-apps/api/event", () => ({
  listen: (name: string, handler: unknown) => {
    if (name === "file:changed") onFileChanged = handler as ChangedHandler;
    return Promise.resolve(() => undefined);
  },
}));
vi.mock("../../../ipc/invoke", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../ipc/invoke")>()),
  getVaultTags: () => Promise.resolve([{ count: 1, tag: "old" }]),
  readFile: (path: string) => Promise.resolve(disk.get(path) ?? ""),
  // `rename_tag` reads each note from disk and writes it back with the tag renamed. Each write is
  // the app's own (`crate::fs::write_file`), and the watcher reports it — before or after the
  // command answers; the two arrive on their own.
  renameTag: async () => {
    for (const path of tagRename.paths) {
      disk.set(path, rename(disk.get(path) ?? ""));
      if (tagRename.echoFirst) watcherReports(path);
    }
    // #838 The answer names the notes it rewrote, the ones it left, and the ones it could not read.
    return {
      filesModified: tagRename.paths.length,
      occurrencesReplaced: 1,
      skippedFiles: [],
      uncheckedFiles: [],
      updatedFiles: [...tagRename.paths],
    };
  },
  replaceSearchMatches: (text: string) => Promise.resolve(rename(text)),
  searchFiles: () =>
    Promise.resolve(
      [...disk]
        .filter(([, text]) => text.includes("#old"))
        .map(([filePath, text]) => ({
          column: text.indexOf("#old") + 1,
          filePath,
          line: 3,
          snippet: text.split("\n")[2],
        })),
    ),
  updateFileIndex: () => Promise.resolve(),
  watchDir: () => Promise.resolve(),
  writeFile: (path: string, content: string) => {
    written.push([path, content]);
    disk.set(path, content);
    return Promise.resolve();
  },
}));

import { makeTestEditor } from "../../../__tests__/helpers/make-test-editor";
import { shouldDeferSave, useAutoSave } from "../../../hooks/use-auto-save";
import { useEditorEffects } from "../../../hooks/use-editor-effects";
import { useFileWatcher } from "../../../hooks/use-file-watcher";
import { useKeepaliveEditors } from "../../../hooks/use-keepalive-editors";
import { useSourceMode } from "../../../hooks/use-source-mode";
import { useTabSwitching } from "../../../hooks/use-tab-switching";
import { useEditorStore } from "../../../stores/editor/editor";
import { useFileStore } from "../../../stores/file/file";
import { useSettingsStore } from "../../../stores/settings/store";
import { useUIStore } from "../../../stores/ui/ui";
import {
  clearOriginalDoc,
  loadedTabId,
} from "../../../utils/editor/programmatic-update";
import { serializeLiveDoc } from "../../../utils/editor/serialize-live-doc";
import { GlobalSearch } from "../GlobalSearch";
import { TagPanel } from "../TagPanel";

const NOTE = "/v/note.md";
const OTHER = "/v/other.md";
const CODE = "/v/code.txt";
const ON_DISK = "# NOTE\n\nbody #old\n";
/** `ON_DISK` with "x" typed at the start of the heading. */
const MINE = "# xNOTE\n\nbody #old\n";
const OTHER_TEXT = "# OTHER\n\nother #old\n";
const CODE_TEXT = "line one\n\ncode #old here\n";

const rename = (text: string) => text.split("#old").join("#new");

const DELAY = 300;
const DELAY_PASSED = DELAY + 200;

const fileTab = (id: string, filePath: string) => ({
  contextId: "c",
  filePath,
  id,
  isDirty: false,
  isPinned: false,
  title: id,
});

let editor: Editor;
let app: null | ReturnType<typeof mountApp> = null;

/** The hooks `App.tsx` wires for the editing surface, in its order. */
function mountApp() {
  return renderHook(() => {
    const { activeEditor, keepalive, onActiveEditorChange } =
      useKeepaliveEditors(editor);
    useAutoSave(activeEditor);
    useFileWatcher();
    const appendHandleRef = useRef<null | {
      handle: ProgressiveLoadHandle;
      tabId: string;
    }>(null);
    const isNavBackForwardRef = useRef(false);
    const scrollOffsets = useRef(new Map<string, number>());
    const source = useSourceMode({
      appendHandleRef,
      editor: activeEditor,
      pool: keepalive,
    });
    useTabSwitching({
      appendHandleRef,
      createKeepaliveEditor: () => makeTestEditor("<p></p>"),
      editor,
      editorStateCache: source.editorStateCache,
      getSourceBuffer: source.getSourceBuffer,
      isNavBackForwardRef,
      keepalive,
      onActiveEditorChange,
      scrollOffsets,
      setFindReplaceMode: vi.fn(),
      setFindReplaceOpen: vi.fn(),
      setIsParsing: vi.fn(),
      setSourceBuffer: source.setSourceBuffer,
      sourceModeTabs: source.sourceModeTabs,
    });
    useEditorEffects({
      editor: activeEditor,
      inlineAI: {
        applyContent: vi.fn(),
        previewInsertAfterSelection: vi.fn(),
      },
      setFindReplaceMode: vi.fn(),
      setFindReplaceOpen: vi.fn(),
    });
    return { activeEditor, keepalive, source };
  });
}

const installed = (id: string) =>
  waitFor(() => expect(loadedTabId()).toBe(id), { timeout: 5000 });

const show = (id: string) => {
  act(() => {
    useEditorStore.setState({ activeTabId: id });
  });
};

/** A keystroke: "x" at the start of the first block. */
const typeInto = (target: Editor) => {
  act(() => {
    target.view.dispatch(target.state.tr.insertText("x", 1));
  });
};

const settle = (ms: number) =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });

const writesTo = (path: string) =>
  written.filter(([p]) => p === path).map(([, content]) => content);

const guardRaised = (path: string) =>
  shouldDeferSave(useFileStore.getState().getFileMtime(path));

let clock = 0;

/** The watcher's `file:changed` for the app's own write to `path`. */
function watcherReports(path: string) {
  const mtime = Date.now() + 60_000 + ++clock * 1000;
  onFileChanged!({ payload: { mtime, origin: "app", path } });
  return mtime;
}

/**
 * The Tags panel renames `#old` to `#new`; the watcher reports each rewritten note after the panel
 * is done, unless `tagRename.echoFirst`. `beforeEnter` runs just before the Enter that confirms it.
 */
async function renameTagInPanel(beforeEnter = () => {}) {
  render(<TagPanel />);
  fireEvent.contextMenu(await screen.findByTitle("#old (1)"));
  fireEvent.click(screen.getByText("Rename tag..."));
  const input = screen.getByDisplayValue("old");
  fireEvent.change(input, { target: { value: "new" } });
  beforeEnter();
  fireEvent.keyDown(input, { key: "Enter" });
  await screen.findByText(/^Renamed #old to #new/);
  if (!tagRename.echoFirst) {
    await act(async () => {
      for (const path of tagRename.paths) watcherReports(path);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
  await settle(20);
}

/** The search panel with `#old` searched and `#new` typed as the replacement. */
async function openReplaceInPanel() {
  render(<GlobalSearch />);
  fireEvent.change(screen.getByPlaceholderText("Search across files…"), {
    target: { value: "#old" },
  });
  await screen.findAllByText(/#old/);
  fireEvent.click(screen.getByRole("button", { name: "Toggle replace" }));
  fireEvent.change(screen.getByPlaceholderText("Replace with…"), {
    target: { value: "#new" },
  });
}

/**
 * The search panel replaces every `#old` with `#new`; the watcher reports each note it wrote once
 * the panel is done. `beforeClick` runs just before the click on Replace All — the search before it
 * takes longer than the test's auto-save delay, which would save a keystroke typed earlier.
 */
async function replaceAllInPanel(beforeClick = () => {}) {
  await openReplaceInPanel();
  beforeClick();
  const before = written.length;
  fireEvent.click(screen.getByRole("button", { name: "Replace All" }));
  await waitFor(() => expect(written.length).toBeGreaterThan(before));
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: "Replace All" }),
    ).not.toBeDisabled(),
  );
  const wrote = written.slice(before).map(([path]) => path);
  await act(async () => {
    for (const path of wrote) watcherReports(path);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await settle(20);
}

beforeEach(() => {
  disk.clear();
  written.length = 0;
  tagRename.echoFirst = false;
  tagRename.paths = [];
  onFileChanged = null;
  editor = makeTestEditor("<p></p>");
  useSettingsStore.setState({ autoSave: true, autoSaveDelay: DELAY });
  disk.set(NOTE, ON_DISK);
  disk.set(OTHER, OTHER_TEXT);
  useFileStore.setState({
    diskTexts: new Map([[NOTE, ON_DISK]]),
    fileMtimes: new Map(),
    openFiles: new Map([[NOTE, ON_DISK]]),
    rootPath: "/v",
  });
  useEditorStore.setState({
    activeTabId: "t1",
    contentRefreshKey: 0,
    mruOrder: ["t1"],
    sourceBufferAccess: null,
    sourceEditedTabs: [],
    sourceModeTabs: [],
    staleContentTabs: [],
    tabs: [fileTab("t1", NOTE)],
  });
  useUIStore.setState({
    conflictMerging: null,
    conflictModal: null,
    conflictsWaiting: [],
  });
  useUIStore.getState().dismissToast();
  for (const id of ["t1", "t3"]) clearOriginalDoc(id);
});

afterEach(async () => {
  if (app) {
    act(() => {
      useEditorStore.setState({ activeTabId: null, tabs: [] });
    });
    await waitFor(() => expect(editor.state.doc.textContent).toBe(""));
    await new Promise((resolve) => requestAnimationFrame(resolve));
    app.unmount();
    app = null;
  }
  editor.destroy();
});

describe(
  "§3.6 the Tags panel's rename and an open tab",
  { timeout: 20000 },
  () => {
    // What fails these: the panel rebuilding the active tab from `openFiles` once the rename ends
    // (`triggerContentReload`). The "x" was gone, and the modal's answers all start from the
    // document without it — Keep Local Edits saved the text from before the rename.
    it.each([
      ["after", false],
      ["before", true],
    ])(
      "keeps the unsaved edit of a tab whose note it renamed in, and asks (echo %s the answer)",
      async (_, echoFirst) => {
        tagRename.echoFirst = echoFirst;
        tagRename.paths = [NOTE];
        app = mountApp();
        await installed("t1");

        await renameTagInPanel(() => typeInto(editor));

        expect(serializeLiveDoc(editor)).toBe(MINE);
        expect(useUIStore.getState().conflictModal).toMatchObject({
          base: ON_DISK,
          filePath: NOTE,
        });
        expect(guardRaised(NOTE)).toBe(true);
        await settle(DELAY_PASSED);
        expect(writesTo(NOTE)).toEqual([]);
      },
    );

    // What fails this: the same rebuild, which reached the active tab whatever note the rename wrote.
    // Nothing asked, and the save that followed wrote the text from before the keystroke.
    it("keeps the unsaved edit of a tab whose note it did not touch, and saves it", async () => {
      tagRename.paths = [OTHER];
      app = mountApp();
      await installed("t1");

      await renameTagInPanel(() => typeInto(editor));

      expect(serializeLiveDoc(editor)).toBe(MINE);
      expect(useUIStore.getState().conflictModal).toBeNull();
      await settle(DELAY_PASSED);
      expect(writesTo(NOTE)).toEqual([MINE]);
    });

    // The tab with nothing unsaved follows the disk without a word, as before. What fails this: a
    // panel or watcher that leaves it on the old text, or asks about it.
    it("shows the rename in a tab with nothing unsaved, and asks nothing", async () => {
      tagRename.paths = [NOTE];
      app = mountApp();
      await installed("t1");

      await renameTagInPanel();

      expect(serializeLiveDoc(editor)).toBe(rename(ON_DISK));
      expect(useUIStore.getState().conflictModal).toBeNull();
      expect(useUIStore.getState().toast).toBeNull();
      expect(written).toEqual([]);
    });

    // A background tab with nothing unsaved shows the rename when it comes back. What fails this: a
    // tab that comes back from the document it was left with.
    it("shows the rename in a background tab with nothing unsaved once it comes back", async () => {
      tagRename.paths = [OTHER];
      useFileStore.getState().setFileContent(OTHER, OTHER_TEXT);
      useFileStore.getState().noteDiskText(OTHER, OTHER_TEXT);
      useEditorStore.setState({
        tabs: [fileTab("t1", NOTE), fileTab("t3", OTHER)],
      });
      app = mountApp();
      await installed("t1");
      show("t3");
      await installed("t3");
      show("t1");
      await installed("t1");

      await renameTagInPanel();
      show("t3");
      await installed("t3");

      expect(serializeLiveDoc(editor)).toBe(rename(OTHER_TEXT));
    });
  },
);

describe(
  "§3.6 the search panel's Replace All and an open tab",
  { timeout: 20000 },
  () => {
    // What fails this: the panel rebuilding the active tab from `openFiles` once the replace ends.
    // The text replaced is that copy — the last save — and the rebuild put it on screen, without the
    // "x". The conflict modal's Merge now brings the two together.
    it("keeps the unsaved edit of a tab whose note it replaced in, and asks", async () => {
      app = mountApp();
      await installed("t1");

      await replaceAllInPanel(() => typeInto(editor));

      expect(writesTo(NOTE)).toEqual([rename(ON_DISK)]);
      expect(serializeLiveDoc(editor)).toBe(MINE);
      expect(useUIStore.getState().conflictModal).toMatchObject({
        base: ON_DISK,
        filePath: NOTE,
      });
      expect(guardRaised(NOTE)).toBe(true);
      await settle(DELAY_PASSED);
      expect(writesTo(NOTE)).toEqual([rename(ON_DISK)]);
    });

    // What fails this: the rebuild reaching the active tab when the replace wrote only another note.
    it("keeps the unsaved edit of a tab whose note it did not touch, and saves it", async () => {
      disk.set(NOTE, "# NOTE\n\nbody\n");
      useFileStore.setState({
        diskTexts: new Map([[NOTE, "# NOTE\n\nbody\n"]]),
        openFiles: new Map([[NOTE, "# NOTE\n\nbody\n"]]),
      });
      app = mountApp();
      await installed("t1");

      await replaceAllInPanel(() => typeInto(editor));

      expect(writesTo(OTHER)).toEqual([rename(OTHER_TEXT)]);
      expect(serializeLiveDoc(editor)).toBe("# xNOTE\n\nbody\n");
      expect(useUIStore.getState().conflictModal).toBeNull();
      await settle(DELAY_PASSED);
      expect(writesTo(NOTE)).toEqual(["# xNOTE\n\nbody\n"]);
    });

    // The tab with nothing unsaved shows the replacement at once — before the watcher reports the
    // write, as before — and asks nothing. What fails this: leaving it to the watcher, or asking.
    it("shows the replacement in a tab with nothing unsaved before the watcher reports it", async () => {
      app = mountApp();
      await installed("t1");
      await openReplaceInPanel();

      fireEvent.click(screen.getByRole("button", { name: "Replace All" }));
      await waitFor(() => expect(writesTo(NOTE)).toEqual([rename(ON_DISK)]));
      await settle(20);

      expect(serializeLiveDoc(editor)).toBe(rename(ON_DISK));
      expect(useUIStore.getState().conflictModal).toBeNull();
      expect(useUIStore.getState().toast).toBeNull();
    });

    // A non-markdown file the search matches (an include filter such as `*.txt`) is shown in a code
    // buffer, which never enters `sourceModeTabs`. What fails this: a sync that leaves that buffer
    // alone. The watcher's echo then reads the old buffer as unsaved edits — a "your unsaved edits
    // were kept" warning — and the buffer's next save writes the old text back.
    it("shows the replacement in an open code file's buffer, and warns about nothing", async () => {
      disk.set(CODE, CODE_TEXT);
      useFileStore.getState().setFileContent(CODE, CODE_TEXT);
      useFileStore.getState().noteDiskText(CODE, CODE_TEXT);
      useEditorStore.setState({
        tabs: [fileTab("t1", NOTE), fileTab("t5", CODE)],
      });
      app = mountApp();
      const buffer = () => app!.result.current.source.getSourceBuffer("t5");
      await installed("t1");
      show("t5");
      await waitFor(() => expect(buffer()).toBe(CODE_TEXT));

      await replaceAllInPanel();

      expect(writesTo(CODE)).toEqual([rename(CODE_TEXT)]);
      expect(buffer()).toBe(rename(CODE_TEXT));
      expect(useUIStore.getState().toast).toBeNull();
    });

    // A background tab with nothing unsaved shows the replacement when it comes back.
    it("shows the replacement in a background tab with nothing unsaved once it comes back", async () => {
      useFileStore.getState().setFileContent(OTHER, OTHER_TEXT);
      useFileStore.getState().noteDiskText(OTHER, OTHER_TEXT);
      useEditorStore.setState({
        tabs: [fileTab("t1", NOTE), fileTab("t3", OTHER)],
      });
      app = mountApp();
      await installed("t1");
      show("t3");
      await installed("t3");
      show("t1");
      await installed("t1");

      await replaceAllInPanel();
      show("t3");
      await installed("t3");

      expect(serializeLiveDoc(editor)).toBe(rename(OTHER_TEXT));
    });
  },
);
