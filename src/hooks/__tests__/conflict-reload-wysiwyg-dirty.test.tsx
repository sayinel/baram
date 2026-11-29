// §3.6 충돌 모달에서 "Reload External Changes" 를 고른 WYSIWYG 탭은 저장 안 된 편집이 없는 탭이 된다 —
// 표시(`isDirty`)도, 다음 편집을 견줄 기준 문서도 방금 읽은 디스크 글을 따른다.
//
// Reload(`reloadAfterConflictConsent` → `triggerAutoReload(…, { force: true })`)는 활성 탭의 문서를
// refresh effect(`use-editor-effects.ts`)의 `replaceEditorStateWithVim` 으로, 배경 탭은 돌아올 때 다시
// 읽게(`markContentStale`) 바꿨다. 어느 길도 `isDirty` 를 내리지 않았다. 그래서 다음 바깥 변경마다 워처가
// 없는 편집을 두고 모달을 다시 띄웠고, 거기서 "Keep Local Edits" 를 고르면 앞의 바깥 글이 뒤의 바깥 글을
// 덮었다. 활성 탭의 기준 문서(`programmatic-update.ts` 의 `originalDocs`)도 Reload 전 문서로 남아, 바깥에서
// 더한 줄을 지우면 문서가 옛 기준과 같아 보여 저장되지 않았다 — 저장할 것이 없는 Reload 에서도 같다.
//
// Merge 를 고르고 병합 화면에서 Apply 한 탭(`applyConflictMerge`)도 같다. 병합 결과를 디스크에 쓴 뒤 활성 탭을
// 같은 refresh effect 로 다시 그렸는데 `"fresh"` 를 넘겨 기준 문서가 병합 전에 마지막으로 설치하거나 저장한
// 문서로 남았다 — 바깥 글을 그대로 받은 병합 뒤 바깥에서 더한 줄을 지우면 표시도 저장도 없었다.
//
// 앱이 묶는 대로 실제 훅을 묶는다(`task-toggle-background-dirty-tab` 의 하네스에 refresh effect 와 워처를
// 더했다). 가짜는 IPC, 이벤트 구독(워처의 `file:changed` 를 시험이 쏜다), 탭 전환 훅에 넘기는 콜백들이다.
// 모달은 그리지 않고, 버튼이 하는 일 — 모달을 닫고 `reloadAfterConflictConsent` 를 부른다
// (ConflictModal.tsx 의 `onReload`, AppDialogs.tsx 가 넘기는 함수) — 을 한다. 병합 화면도 그리지 않고, 그
// 화면이 Apply 에 넘길 글을 시험이 정해 `applyConflictMerge` 에 넘긴다(AppDialogs.tsx 의 `onApply`).
import { useRef } from "react";

import type { ProgressiveLoadHandle } from "../../utils/editor/progressive-load";
import type { Editor } from "@tiptap/core";

import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const disk = new Map<string, string>();
const written: [string, string][] = [];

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
  readFile: (path: string) => Promise.resolve(disk.get(path) ?? ""),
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
import { applyConflictMerge } from "../../utils/editor/conflict-merge";
import {
  clearOriginalDoc,
  isTabLoading,
  loadedTabId,
} from "../../utils/editor/programmatic-update";
import { serializeLiveDoc } from "../../utils/editor/serialize-live-doc";
import { conflictAnswered, mergeConflictOnScreen } from "../conflict-turns";
import { useAutoSave } from "../use-auto-save";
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
const OTHER_TEXT = "# OTHER\n\nother body\n";
/** 520 top-level blocks — over the keep-alive threshold. */
const BIG_TEXT =
  Array.from({ length: 520 }, (_, i) => `line ${i}`).join("\n\n") + "\n";
const BIG_THEIRS = `${BIG_TEXT}\nadded outside\n`;
const BIG_THEIRS_AGAIN = `${BIG_THEIRS}\nand again\n`;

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

const typeInto = (target: Editor, text: string) => {
  act(() => {
    target.view.dispatch(target.state.tr.insertText(text, 1));
  });
};

/** Takes out what the other program added: the document's last top-level block. */
const deleteLastBlock = (target: Editor) => {
  act(() => {
    const { doc } = target.state;
    target.view.dispatch(
      target.state.tr.delete(
        doc.content.size - doc.lastChild!.nodeSize,
        doc.content.size,
      ),
    );
  });
};

const dirty = (id: string) =>
  useEditorStore.getState().tabs.find((t) => t.id === id)?.isDirty;

const writesTo = (path: string) =>
  written.filter(([p]) => p === path).map(([, content]) => content);

const asked = () => useUIStore.getState().conflictModal?.filePath ?? null;

let clock = 0;

/**
 * Another program writes `text` to `path`, and the watcher reports it (`file:changed`) with the mtime
 * `at`, or by default one later than any save this test made (`updateLastSaveMtime(…, Date.now())`) —
 * not later, and the watcher takes it for the echo of that save.
 */
async function changeOnDisk(path: string, text: string, at?: number) {
  disk.set(path, text);
  const mtime = at ?? Date.now() + 60_000 + ++clock * 1000;
  await act(async () => {
    onFileChanged!({ payload: { mtime, path } });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/**
 * The modal is up for a while before it is answered: a save already waiting runs meanwhile and is held
 * back (`shouldDeferSave`), as in the app. Then the Reload button — the modal closes, and
 * `reloadAfterConflictConsent` runs (ConflictModal.tsx).
 */
async function answerReload(path: string) {
  expect(asked()).toBe(path);
  await settle(DELAY_PASSED);
  const { externalMtime } = useUIStore.getState().conflictModal!;
  await act(async () => {
    conflictAnswered(path);
    reloadAfterConflictConsent(path, externalMtime);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/**
 * The Merge button, then Apply in the merge view with `merged`: the modal leaves the screen for the
 * merge view (ConflictModal.tsx), which hands its text to `applyConflictMerge`, and the written merge
 * answers the conflict (AppDialogs.tsx). Answered after a while, as `answerReload` is.
 */
async function answerMerge(path: string, merged: string) {
  expect(asked()).toBe(path);
  await settle(DELAY_PASSED);
  await act(async () => {
    mergeConflictOnScreen();
    await applyConflictMerge(path, merged);
    conflictAnswered(path);
  });
}

beforeEach(() => {
  disk.clear();
  written.length = 0;
  onFileChanged = null;
  editor = makeTestEditor("<p></p>");
  useSettingsStore.setState({ autoSave: true, autoSaveDelay: DELAY });
  disk.set(NOTE, ON_DISK);
  disk.set(OTHER, OTHER_TEXT);
  disk.set(BIG, BIG_TEXT);
  useFileStore.setState({
    diskTexts: new Map(),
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
  act(() => {
    useEditorStore.setState({ activeTabId: null, tabs: [] });
  });
  await waitFor(() => expect(editor.state.doc.textContent).toBe(""));
  await new Promise((resolve) => requestAnimationFrame(resolve));
  app?.unmount();
  app = null;
  editor.destroy();
});

describe(
  "§3.6 the conflict modal's Reload on a WYSIWYG tab",
  { timeout: 20000 },
  () => {
    // What fails this: a forced reload that leaves `isDirty` on the active tab (`triggerAutoReload`).
    // The watcher then reads the next change as one more conflict.
    it("leaves the active tab clean, and the next external change reloads without asking", async () => {
      mount();
      await installed("t1");
      typeInto(editor, "x");
      await changeOnDisk(NOTE, THEIRS);
      await answerReload(NOTE);

      expect(serializeLiveDoc(editor)).toBe(THEIRS);
      expect(dirty("t1")).toBe(false);

      await changeOnDisk(NOTE, THEIRS_AGAIN);
      expect(asked()).toBe(null);
      expect(serializeLiveDoc(editor)).toBe(THEIRS_AGAIN);
    });

    // What fails this: the refresh effect installing the reloaded document without taking it as the
    // tab's saved state. The next edit was compared with the document from before the reload, which
    // this edit brings back — read as no change, so nothing marked it and nothing saved it.
    it("compares the active tab's next edit with the reloaded document", async () => {
      mount();
      await installed("t1");
      typeInto(editor, "x");
      await changeOnDisk(NOTE, THEIRS);
      await answerReload(NOTE);

      deleteLastBlock(editor);
      expect(dirty("t1")).toBe(true);
      await settle(DELAY_PASSED);
      expect(disk.get(NOTE)).toBe(ON_DISK);
    });

    // What fails this: a forced reload that flags a background tab stale and leaves its `isDirty`.
    it("leaves a background tab clean, and it shows the next external change when it comes back", async () => {
      mount();
      await installed("t1");
      typeInto(editor, "x");
      show("t3");
      await installed("t3");
      await changeOnDisk(NOTE, THEIRS);
      await answerReload(NOTE);

      expect(dirty("t1")).toBe(false);
      await changeOnDisk(NOTE, THEIRS_AGAIN);
      expect(asked()).toBe(null);

      show("t1");
      await installed("t1");
      expect(serializeLiveDoc(editor)).toBe(THEIRS_AGAIN);
      expect(dirty("t1")).toBe(false);
    });

    // A background tab parses its text again when it comes back, and that load takes the baseline
    // (`markContentLoaded`). This pins it: the edit that brings back the document from before the
    // reload is saved.
    it("compares a background tab's next edit with the document it comes back to", async () => {
      mount();
      await installed("t1");
      typeInto(editor, "x");
      show("t3");
      await installed("t3");
      await changeOnDisk(NOTE, THEIRS);
      await answerReload(NOTE);
      show("t1");
      await installed("t1");

      deleteLastBlock(editor);
      expect(dirty("t1")).toBe(true);
      await settle(DELAY_PASSED);
      expect(disk.get(NOTE)).toBe(ON_DISK);
    });

    // The active tab of a large document is shown by its keep-alive editor, the editor the refresh
    // effect is given (`activeEditor`).
    it("leaves an active keep-alive tab clean, and compares its next edit with the reloaded document", async () => {
      useEditorStore.setState({ activeTabId: "t4" });
      const { result } = mount();
      await installed("t4");
      await loadFinished("t4");
      const pooled = result.current.keepalive.get("t4")!;
      await waitFor(() => expect(result.current.activeEditor).toBe(pooled));
      typeInto(pooled, "y");
      await changeOnDisk(BIG, BIG_THEIRS);
      await answerReload(BIG);

      expect(serializeLiveDoc(pooled)).toBe(BIG_THEIRS);
      expect(dirty("t4")).toBe(false);

      deleteLastBlock(pooled);
      expect(dirty("t4")).toBe(true);
      await settle(DELAY_PASSED);
      expect(disk.get(BIG)).toBe(BIG_TEXT);
    });

    // A keep-alive tab in the background holds its document in its live editor; coming back patches
    // that document to the text (`rereadMissedReload`).
    it("leaves a background keep-alive tab clean, and it shows the next external change when it comes back", async () => {
      useEditorStore.setState({ activeTabId: "t4" });
      const { result } = mount();
      await installed("t4");
      await loadFinished("t4");
      const pooled = result.current.keepalive.get("t4")!;
      await waitFor(() => expect(result.current.activeEditor).toBe(pooled));
      typeInto(pooled, "y");
      show("t1");
      await installed("t1");
      await changeOnDisk(BIG, BIG_THEIRS);
      await answerReload(BIG);

      expect(dirty("t4")).toBe(false);
      await changeOnDisk(BIG, BIG_THEIRS_AGAIN);
      expect(asked()).toBe(null);

      show("t4");
      await installed("t4");
      await waitFor(() => expect(result.current.activeEditor).toBe(pooled));
      expect(serializeLiveDoc(pooled)).toBe(BIG_THEIRS_AGAIN);
      expect(dirty("t4")).toBe(false);
    });

    // Coming back marks the tab's content loaded (`installContent` in `resumeKeepaliveTab`), and the
    // next update takes the baseline. This pins it, as for the background tab above.
    it("compares a background keep-alive tab's next edit with the document it comes back to", async () => {
      useEditorStore.setState({ activeTabId: "t4" });
      const { result } = mount();
      await installed("t4");
      await loadFinished("t4");
      const pooled = result.current.keepalive.get("t4")!;
      await waitFor(() => expect(result.current.activeEditor).toBe(pooled));
      typeInto(pooled, "y");
      show("t1");
      await installed("t1");
      await changeOnDisk(BIG, BIG_THEIRS);
      await answerReload(BIG);
      show("t4");
      await installed("t4");
      await waitFor(() => expect(result.current.activeEditor).toBe(pooled));
      expect(serializeLiveDoc(pooled)).toBe(BIG_THEIRS);

      deleteLastBlock(pooled);
      expect(dirty("t4")).toBe(true);
      await settle(DELAY_PASSED);
      expect(disk.get(BIG)).toBe(BIG_TEXT);
    });
  },
);

// The merge here takes the other program's text as it is, and the next edit takes out what it added —
// back to the document the tab was installed with, its baseline from before the merge. Each change is
// reported at the present: nothing was saved before it, and the apply records its own write at
// `Date.now()`, later than the change as in the app. The default, later mtime would hold every save after
// the apply (`shouldDeferSave`), and send a keep-alive tab coming back through one more reload
// (`resumeKeepaliveTab`).
describe(
  "§3.6 the conflict modal's Merge on a WYSIWYG tab",
  { timeout: 20000 },
  () => {
    // What fails this: the apply refreshing the active tab without taking the merged document as its
    // saved state (`applyConflictMerge` passing `"fresh"`). The next edit was compared with the
    // document the tab was installed with, which this edit brings back — read as no change, so nothing
    // marked it and nothing saved it.
    it("compares the active tab's next edit with the merged document", async () => {
      mount();
      await installed("t1");
      typeInto(editor, "x");
      await changeOnDisk(NOTE, THEIRS, Date.now());
      await answerMerge(NOTE, THEIRS);

      expect(serializeLiveDoc(editor)).toBe(THEIRS);
      expect(dirty("t1")).toBe(false);

      deleteLastBlock(editor);
      expect(dirty("t1")).toBe(true);
      await settle(DELAY_PASSED);
      expect(disk.get(NOTE)).toBe(ON_DISK);
    });

    // A background tab is marked stale (`markContentStale`), parses its text again when it comes back,
    // and that load takes the baseline (`markContentLoaded`). This pins it.
    it("compares a background tab's next edit with the merged document it comes back to", async () => {
      mount();
      await installed("t1");
      typeInto(editor, "x");
      show("t3");
      await installed("t3");
      await changeOnDisk(NOTE, THEIRS, Date.now());
      await answerMerge(NOTE, THEIRS);
      show("t1");
      await installed("t1");
      expect(serializeLiveDoc(editor)).toBe(THEIRS);
      expect(dirty("t1")).toBe(false);

      deleteLastBlock(editor);
      expect(dirty("t1")).toBe(true);
      await settle(DELAY_PASSED);
      expect(disk.get(NOTE)).toBe(ON_DISK);
    });

    // The active tab of a large document is shown by its keep-alive editor, the editor the refresh
    // effect is given (`activeEditor`). What fails this is what fails the active tab's test above.
    it("compares an active keep-alive tab's next edit with the merged document", async () => {
      useEditorStore.setState({ activeTabId: "t4" });
      const { result } = mount();
      await installed("t4");
      await loadFinished("t4");
      const pooled = result.current.keepalive.get("t4")!;
      await waitFor(() => expect(result.current.activeEditor).toBe(pooled));
      typeInto(pooled, "y");
      await changeOnDisk(BIG, BIG_THEIRS, Date.now());
      await answerMerge(BIG, BIG_THEIRS);

      expect(serializeLiveDoc(pooled)).toBe(BIG_THEIRS);
      expect(dirty("t4")).toBe(false);

      deleteLastBlock(pooled);
      expect(dirty("t4")).toBe(true);
      await settle(DELAY_PASSED);
      expect(disk.get(BIG)).toBe(BIG_TEXT);
    });

    // A background keep-alive tab is marked stale too. Coming back marks its content loaded
    // (`resumeKeepaliveTab`), so the next update takes the baseline, and that signal has its live
    // document patched to the text (`rereadMissedReload`). This pins it.
    it("compares a background keep-alive tab's next edit with the merged document it comes back to", async () => {
      useEditorStore.setState({ activeTabId: "t4" });
      const { result } = mount();
      await installed("t4");
      await loadFinished("t4");
      const pooled = result.current.keepalive.get("t4")!;
      await waitFor(() => expect(result.current.activeEditor).toBe(pooled));
      typeInto(pooled, "y");
      show("t1");
      await installed("t1");
      await changeOnDisk(BIG, BIG_THEIRS, Date.now());
      await answerMerge(BIG, BIG_THEIRS);
      show("t4");
      await installed("t4");
      await waitFor(() => expect(result.current.activeEditor).toBe(pooled));
      expect(serializeLiveDoc(pooled)).toBe(BIG_THEIRS);
      expect(dirty("t4")).toBe(false);

      deleteLastBlock(pooled);
      expect(dirty("t4")).toBe(true);
      await settle(DELAY_PASSED);
      expect(disk.get(BIG)).toBe(BIG_TEXT);
    });
  },
);

describe("§3.6 a forced reload and the tabs that edit a source buffer", () => {
  // What fails this: lowering the mark on every tab of the file. A buffer tab's mark is lowered where
  // its buffer takes the disk text (`syncSourceBuffers`), which needs the buffer access; without it the
  // buffer keeps the unsaved text, and a clean mark could let the tab close without asking.
  it.each([
    ["a code tab", "/v/code.ts", []],
    ["a markdown tab in source mode", NOTE, ["s1"]],
  ])(
    "leaves the mark on %s whose buffer the reload could not replace",
    async (_, path, sourceModeTabs) => {
      disk.set(path, "changed outside\n");
      useFileStore.getState().setFileContent(path, "original\n");
      useEditorStore.setState({
        activeTabId: "s1",
        sourceBufferAccess: null,
        sourceModeTabs,
        tabs: [{ ...fileTab("s1", path), isDirty: true }],
      });

      await act(async () => {
        reloadAfterConflictConsent(path, Date.now() + 60_000);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      expect(useFileStore.getState().openFiles.get(path)).toBe(
        "changed outside\n",
      );
      expect(dirty("s1")).toBe(true);
    },
  );
});

describe("§3.6 an auto-reload of a tab with nothing unsaved", () => {
  // What fails this: the same install as the Reload's (the refresh effect), left on the baseline from
  // before the reload. The tab is saved first: a tab not edited since it was installed has no baseline
  // yet, and its next edit takes one whatever document it holds.
  it("compares the tab's next edit with the reloaded document", async () => {
    const saved = "# xNOTE\n\nbody\n";
    mount();
    await installed("t1");
    typeInto(editor, "x");
    await settle(DELAY_PASSED);
    expect(writesTo(NOTE)).toEqual([saved]);
    expect(dirty("t1")).toBe(false);

    await changeOnDisk(NOTE, `${saved}\nadded outside\n`);
    expect(asked()).toBe(null);
    expect(serializeLiveDoc(editor)).toBe(`${saved}\nadded outside\n`);

    deleteLastBlock(editor);
    expect(dirty("t1")).toBe(true);
    await settle(DELAY_PASSED);
    expect(writesTo(NOTE)).toEqual([saved, saved]);
  });
});
