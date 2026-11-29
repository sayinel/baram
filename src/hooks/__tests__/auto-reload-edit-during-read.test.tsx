// §3.6 A tab judged clean when its file changed, and edited while the auto-reload reads the file, is
// asked about — the reload does not write the disk text over the edit.
//
// The two entries that judge an external change — the watcher's `file:changed` and a keep-alive tab
// coming back — send a tab with nothing unsaved (`isTabUnsaved`) to `triggerAutoReload`. That reload
// first waits for the read of the file. What it then wrote assumed the judgement still held: the disk
// text into `openFiles`, the reload's mtime as the last save (`updateLastSaveMtime`, which lowers the
// conflict guard `shouldDeferSave`), and a refresh that rebuilds the active tab's document from that
// text (`"reload"`) or replaces the blocks that differ, outside the history (`"patch"`). A keystroke
// during the read was not in the disk text, and the refresh left no undo step that brings it back:
// gone. A tab left during the read kept its edit in its cache, but with the guard lowered, its next
// edit once it was shown again was saved over the other program's text without asking. A source-mode
// edit was kept (`syncSourceBuffers`), with the same guard lowered and nothing asked.
//
// The hooks are the ones `App.tsx` wires, as in `conflict-reload-wysiwyg-dirty.test.tsx`. The read of
// the reload is held (`holdReads`) so the test can edit in the middle of it.
import { useRef } from "react";

import type { ProgressiveLoadHandle } from "../../utils/editor/progressive-load";
import type { Editor } from "@tiptap/core";

import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const disk = new Map<string, string>();
const written: [string, string][] = [];
/** Reads held while `holdReads` is set; `releaseReads` ends them, in the order they started. */
const held: { path: string; resolve: (text: string) => void }[] = [];
let holdReads = false;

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
vi.mock("../../ipc/invoke", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../ipc/invoke")>()),
  readFile: (path: string) =>
    holdReads
      ? new Promise<string>((resolve) => held.push({ path, resolve }))
      : Promise.resolve(disk.get(path) ?? ""),
  updateFileIndex: () => Promise.resolve(),
  watchDir: () => Promise.resolve(),
  writeFile: (path: string, content: string) => {
    written.push([path, content]);
    disk.set(path, content);
    return Promise.resolve();
  },
}));

import { makeTestEditor } from "../../__tests__/helpers/make-test-editor";
import { useEditorStore } from "../../stores/editor/editor";
import { useFileStore } from "../../stores/file/file";
import { useSettingsStore } from "../../stores/settings/store";
import { useUIStore } from "../../stores/ui/ui";
import {
  clearOriginalDoc,
  isTabLoading,
  loadedTabId,
} from "../../utils/editor/programmatic-update";
import { serializeLiveDoc } from "../../utils/editor/serialize-live-doc";
import { conflictAnswered } from "../conflict-turns";
import { shouldDeferSave, useAutoSave } from "../use-auto-save";
import { useEditorEffects } from "../use-editor-effects";
import { reloadAfterConflictConsent } from "../use-file-operations";
import { useFileWatcher } from "../use-file-watcher";
import { useKeepaliveEditors } from "../use-keepalive-editors";
import { useSourceMode } from "../use-source-mode";
import { useTabSwitching } from "../use-tab-switching";

const NOTE = "/v/note.md";
const OTHER = "/v/other.md";
const BIG = "/v/big.md";
const ON_DISK = "# NOTE\n\nbody\n";
const THEIRS = "# NOTE\n\nbody\n\nadded outside\n";
const THEIRS_AGAIN = "# NOTE\n\nbody\n\nadded outside\n\nand again\n";
/** `ON_DISK` with "x" typed at the start of the heading. */
const MINE = "# xNOTE\n\nbody\n";
const OTHER_TEXT = "# OTHER\n\nother body\n";
/** 520 top-level blocks — over the keep-alive threshold. */
const BIG_TEXT =
  Array.from({ length: 520 }, (_, i) => `line ${i}`).join("\n\n") + "\n";
const BIG_THEIRS = `${BIG_TEXT}\nadded outside\n`;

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

function mount() {
  app = mountApp();
  return app;
}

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
      editorStateCache: source.editorStateCache,
      inlineAI: {
        applyContent: vi.fn(),
        previewInsertAfterSelection: vi.fn(),
      },
      setFindReplaceMode: vi.fn(),
      setFindReplaceOpen: vi.fn(),
    });
    return { activeEditor, keepalive };
  });
}

const settle = (ms: number) =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });

const show = (id: string) => {
  act(() => {
    useEditorStore.setState({ activeTabId: id });
  });
};

const installed = (id: string) =>
  waitFor(() => expect(loadedTabId()).toBe(id), { timeout: 5000 });

const loadFinished = (id: string) =>
  waitFor(() => expect(isTabLoading(id)).toBe(false), { timeout: 5000 });

/** A keystroke: "x" (or `text`) at the start of the first block. */
const typeInto = (target: Editor, text = "x") => {
  act(() => {
    target.view.dispatch(target.state.tr.insertText(text, 1));
  });
};

const dirty = (id: string) =>
  useEditorStore.getState().tabs.find((t) => t.id === id)?.isDirty;

const writesTo = (path: string) =>
  written.filter(([p]) => p === path).map(([, content]) => content);

const guardRaised = (path: string) =>
  shouldDeferSave(useFileStore.getState().getFileMtime(path));

let clock = 0;

/**
 * Another program writes `text` to `path`, and the watcher reports it (`file:changed`). The mtime is
 * later than any save this test made, or the watcher takes it for the echo of that save.
 */
async function changeOnDisk(path: string, text: string, origin?: "app") {
  disk.set(path, text);
  const mtime = Date.now() + 60_000 + ++clock * 1000;
  await act(async () => {
    onFileChanged!({ payload: { mtime, origin, path } });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return mtime;
}

/**
 * The conflict modal's Reload (ConflictModal.tsx, with what AppDialogs.tsx passes it): the conflict is
 * answered, and the change the modal asks about is reloaded with the user's consent.
 */
async function answerReload(path: string) {
  const { externalMtime } = useUIStore.getState().conflictModal!;
  await act(async () => {
    conflictAnswered(path);
    reloadAfterConflictConsent(path, externalMtime);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** The held reads finish, each with what the file holds now, in the order they started. */
async function releaseReads() {
  await act(async () => {
    for (const read of held.splice(0)) read.resolve(disk.get(read.path) ?? "");
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  disk.clear();
  written.length = 0;
  held.length = 0;
  holdReads = false;
  onFileChanged = null;
  editor = makeTestEditor("<p></p>");
  useSettingsStore.setState({ autoSave: true, autoSaveDelay: DELAY });
  disk.set(NOTE, ON_DISK);
  disk.set(OTHER, OTHER_TEXT);
  disk.set(BIG, BIG_TEXT);
  useFileStore.setState({
    // The disk text each tab descends from, as `noteFilesShown` records it when the tab opens. The
    // conflict's merge starts from it (`mergeBaseOf`); a reload that went ahead would replace it.
    diskTexts: new Map([
      [BIG, BIG_TEXT],
      [NOTE, ON_DISK],
      [OTHER, OTHER_TEXT],
    ]),
    fileMtimes: new Map(),
    openFiles: new Map([
      [BIG, BIG_TEXT],
      [NOTE, ON_DISK],
      [OTHER, OTHER_TEXT],
    ]),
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
    tabs: [fileTab("t1", NOTE), fileTab("t3", OTHER), fileTab("t4", BIG)],
  });
  useUIStore.setState({
    conflictMerging: null,
    conflictModal: null,
    conflictsWaiting: [],
    contentReloadVersion: 0,
  });
  useUIStore.getState().dismissToast();
  for (const id of ["t1", "t3", "t4"]) clearOriginalDoc(id);
});

afterEach(async () => {
  holdReads = false;
  await releaseReads();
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
  "§3.6 an auto-reload that finds the tab edited after it was judged clean",
  { timeout: 20000 },
  () => {
    // What fails this: `triggerAutoReload` going ahead on the judgement its caller made before the read.
    // The refresh rebuilt the document from the disk text, and the "x" was gone.
    it("keeps a keystroke typed into the active tab during the read, and asks", async () => {
      mount();
      await installed("t1");
      holdReads = true;
      const mtime = await changeOnDisk(NOTE, THEIRS);
      expect(held.map((read) => read.path)).toEqual([NOTE]);

      typeInto(editor);
      expect(dirty("t1")).toBe(true);
      await releaseReads();

      expect(serializeLiveDoc(editor)).toBe(MINE);
      expect(useUIStore.getState().conflictModal).toEqual({
        base: ON_DISK,
        externalMtime: mtime,
        filePath: NOTE,
      });
      expect(guardRaised(NOTE)).toBe(true);
      await settle(DELAY_PASSED);
      expect(writesTo(NOTE)).toEqual([]);
    });

    // The same for a write this app made (`origin: "app"`): its refresh patches the blocks that differ,
    // outside the history (`"patch"`), and the heading with the "x" was one of them.
    it("keeps a keystroke typed during the read of the app's own write, and asks", async () => {
      mount();
      await installed("t1");
      holdReads = true;
      const mtime = await changeOnDisk(NOTE, THEIRS, "app");

      typeInto(editor);
      await releaseReads();

      expect(serializeLiveDoc(editor)).toBe(MINE);
      expect(useUIStore.getState().conflictModal).toEqual({
        base: ON_DISK,
        externalMtime: mtime,
        filePath: NOTE,
      });
      expect(guardRaised(NOTE)).toBe(true);
    });

    // What fails this: a re-check that asks only about the active tab. Left during the read, the tab is a
    // background tab with unsaved edits. The reload left its cached document alone but lowered the
    // guard, so once the tab was shown again its next edit was saved over the other program's text
    // without asking.
    it("asks about a tab edited during the read and then left", async () => {
      mount();
      await installed("t1");
      holdReads = true;
      const mtime = await changeOnDisk(NOTE, THEIRS);

      typeInto(editor);
      show("t3");
      await installed("t3");
      await releaseReads();

      expect(useUIStore.getState().conflictModal).toEqual({
        base: ON_DISK,
        externalMtime: mtime,
        filePath: NOTE,
      });
      expect(guardRaised(NOTE)).toBe(true);

      show("t1");
      await installed("t1");
      expect(serializeLiveDoc(editor)).toBe(MINE);
      typeInto(editor, "z");
      await settle(DELAY_PASSED);
      expect(writesTo(NOTE)).toEqual([]);
    });

    // A keep-alive tab coming back while its file's change is not yet taken reloads it itself
    // (`resumeKeepaliveTab`). What fails this is what fails the first test: that reload's refresh rebuilt
    // the keep-alive editor's document, and the "y" was gone.
    it("keeps a keystroke typed into a keep-alive tab during the read its return started, and asks", async () => {
      useEditorStore.setState({ activeTabId: "t4" });
      const { result } = mount();
      await installed("t4");
      await loadFinished("t4");
      const pooled = result.current.keepalive.get("t4")!;
      await waitFor(() => expect(result.current.activeEditor).toBe(pooled));
      show("t1");
      await installed("t1");
      holdReads = true;
      const mtime = await changeOnDisk(BIG, BIG_THEIRS);

      show("t4");
      await installed("t4");
      await waitFor(() => expect(result.current.activeEditor).toBe(pooled));
      // The watcher's reload, and the one the return started.
      expect(held.map((read) => read.path)).toEqual([BIG, BIG]);
      typeInto(pooled, "y");
      expect(dirty("t4")).toBe(true);
      await releaseReads();

      expect(serializeLiveDoc(pooled)).toBe(`y${BIG_TEXT}`);
      expect(useUIStore.getState().conflictModal).toEqual({
        base: BIG_TEXT,
        externalMtime: mtime,
        filePath: BIG,
      });
      expect(guardRaised(BIG)).toBe(true);
    });

    // What fails this: a re-check that reads `isDirty` alone. A markdown tab's source-mode edits are in
    // `sourceEditedTabs` (§82): the reload kept the buffer (`syncSourceBuffers`), but lowered the guard
    // and asked nothing.
    it("asks about a source-mode edit made during the read", async () => {
      const buffers = new Map([["t1", ON_DISK]]);
      useEditorStore.setState({
        sourceBufferAccess: {
          getSourceBuffer: (id) => buffers.get(id) ?? "",
          setSourceBuffer: (id, content) => {
            buffers.set(id, content);
          },
        },
        sourceModeTabs: ["t1"],
      });
      const watcher = renderHook(() => useFileWatcher());
      holdReads = true;
      const mtime = await changeOnDisk(NOTE, THEIRS);

      buffers.set("t1", MINE);
      useEditorStore.getState().markSourceEdited("t1", true);
      await releaseReads();

      expect(buffers.get("t1")).toBe(MINE);
      expect(useUIStore.getState().conflictModal).toEqual({
        base: ON_DISK,
        externalMtime: mtime,
        filePath: NOTE,
      });
      expect(guardRaised(NOTE)).toBe(true);
      watcher.unmount();
    });

    // What fails this: a re-check that asks with its own reload's mtime. A second change came during the
    // read, and the watcher asked about that one (the tab was unsaved by then). Asked again with the first
    // change's mtime, the modal answered the older change: Reload recorded it as the last save, the newer
    // change kept the guard raised, and the next edit was never saved.
    it("asks about the newest change when another came during the read", async () => {
      mount();
      await installed("t1");
      holdReads = true;
      await changeOnDisk(NOTE, THEIRS);
      expect(held.map((read) => read.path)).toEqual([NOTE]);
      typeInto(editor);
      const newest = await changeOnDisk(NOTE, THEIRS_AGAIN);
      expect(useUIStore.getState().conflictModal?.externalMtime).toBe(newest);

      await releaseReads();
      expect(useUIStore.getState().conflictModal).toEqual({
        base: ON_DISK,
        externalMtime: newest,
        filePath: NOTE,
      });

      holdReads = false;
      await answerReload(NOTE);
      expect(serializeLiveDoc(editor)).toBe(THEIRS_AGAIN);
      typeInto(editor, "q");
      await settle(DELAY_PASSED);
      expect(writesTo(NOTE)).toEqual([
        "# qNOTE\n\nbody\n\nadded outside\n\nand again\n",
      ]);
    });

    // What fails this: a re-check that asks although the conflict was answered during the read. Keep Local
    // lowers the guard at once, and its save comes after a read of its own; until then the tab is still
    // unsaved, so the re-check found it so and brought the answered conflict back.
    it("asks nothing when the conflict was answered during the read", async () => {
      mount();
      await installed("t1");
      holdReads = true;
      await changeOnDisk(NOTE, THEIRS);
      expect(held.map((read) => read.path)).toEqual([NOTE]);
      typeInto(editor);
      await changeOnDisk(NOTE, THEIRS_AGAIN);
      // "Keep Local Edits" (`onKeepLocal` in AppDialogs.tsx), before the save it starts has finished.
      act(() => {
        conflictAnswered(NOTE);
        const entry = useFileStore.getState().getFileMtime(NOTE)!;
        useFileStore
          .getState()
          .updateLastSaveMtime(NOTE, entry.canReloadMtime, null);
      });

      await releaseReads();

      expect(useUIStore.getState().conflictModal).toBeNull();
      expect(serializeLiveDoc(editor)).toBe(MINE);
    });
  },
);

// The refresh effect (`use-editor-effects.ts`) does not ask again whether the tab is still unsaved — no
// user input can edit the tab between `triggerAutoReload`'s re-check and the effect's write. After the
// read, the reload runs to its end without awaiting. Its refresh is a store update, which React renders
// in the SyncLane (`useSyncExternalStore`), in a microtask, and the passive effects of a SyncLane commit
// run before that commit returns (react-dom 19.3: `0 !== (pendingEffectsLanes & 3) &&
// flushPendingEffects()`). A keystroke is a task of its own, so it comes after. This pins that order.
//
// What fails this: a refresh that reaches the document a task later. The probe is queued before the read
// ends, so it runs before any task queued after — React's scheduler queues with `setImmediate` here too.
describe("§3.6 the refresh after an auto-reload's re-check", () => {
  it("reaches the document before the next task", async () => {
    mount();
    await installed("t1");
    holdReads = true;
    await changeOnDisk(NOTE, THEIRS);

    const actEnv = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    const actEnvBefore = actEnv.IS_REACT_ACT_ENVIRONMENT;
    let atNextTask: null | string = null;
    // Outside `act`, React schedules its work as it does in the app.
    actEnv.IS_REACT_ACT_ENVIRONMENT = false;
    try {
      const nextTask = new Promise<void>((resolve) =>
        setImmediate(() => {
          atNextTask = serializeLiveDoc(editor);
          resolve();
        }),
      );
      const [read] = held.splice(0);
      read.resolve(THEIRS);
      await nextTask;
    } finally {
      actEnv.IS_REACT_ACT_ENVIRONMENT = actEnvBefore;
    }

    expect(atNextTask).toBe(THEIRS);
  });
});
