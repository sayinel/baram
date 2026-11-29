// §71 스냅샷 복원은 복원한 파일을 보는 탭이 복원한 글을 보이게 한다 — 활성 탭은 지금 다시 짓고, 배경 탭은 돌아올 때
// 그 글을 읽는다. 다른 파일을 보는 활성 탭은 건드리지 않는다.
//
// 복원(`snapshot.ts` 의 `performRestore`)은 복원한 파일 중 열린 파일마다 `openFiles` 를 디스크 글로 바꾸고 dirty 를 내린 뒤,
// refresh effect(`use-editor-effects.ts`)에 다시 짓기를 한 번 청했다. 세 가지가 어긋났다.
//
// 1. 청에 파일 이름이 없었다(`contentRefreshPath` 가 null). 이름이 없으면 effect 는 활성 탭을 무슨 파일이든 그 탭의
//    `openFiles` 글로 다시 짓는데, 그 글에는 탭을 마지막으로 저장하거나 떠난 뒤에 친 글자가 없다(`openFiles` 는
//    저장과 탭 떠나기에서 탭의 글을 받는다). 그래서 다른 파일을 복원하면 앞에 보이는 탭에서 방금 친 글자가 사라졌고,
//    탭은 dirty 로 남아 그 글자가 걸어 둔 자동 저장이 그 글자 없는 문서를 썼다.
// 2. 배경 탭에 stale 표시(`markContentStale`)를 달지 않았다. 돌아오면 떠날 때 지니던 복원 전 문서가 다시 보이고,
//    다음 저장이 그것을 복원한 파일 위에 썼다.
// 3. 청이 `"fresh"` 였다. 활성 탭의 기준 문서가 복원 전 문서로 남아, 복원한 문서를 그 기준과 같게 되돌리는 편집이
//    변화 없음으로 읽혀 저장되지 않았다.
//
// 워처는 이 일을 대신하지 못한다. Rust 는 복원한 파일을 `std::fs::copy` 로 제자리에 쓰고, macOS 에서 그 사본은
// 스냅샷 사본의 mtime 을 지닌다(2026-11-29 실측). 워처가 그 쓰기를 알려도 mtime 이 스냅샷 뒤의 저장보다 오래돼,
// 워처는 그 저장의 메아리로 보고 버린다(`use-file-watcher.ts` 의 `lastSaveMtime` 비교). 그래서 시험의 워처 이벤트는
// 복원한 파일에 스냅샷의 mtime 을 싣는다 — 이 세션에 저장 · 리로드를 기록한 적 없는 파일(`lastSaveMtime` 이
// 없거나 0)이면 그 이벤트가 걸러지지 않고 자동 리로드로 같은 일을 하므로, 그 갈래는 이벤트 없이 돈다.
//
// 앱이 묶는 대로 실제 훅을 묶는다(`conflict-reload-wysiwyg-dirty` 의 하네스). 가짜는 IPC 와 이벤트 구독이다.
import { useRef } from "react";

import type { ProgressiveLoadHandle } from "../../utils/editor/progressive-load";
import type { Editor } from "@tiptap/core";

import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const disk = new Map<string, string>();
/** A read of a path listed here answers only once its promise settles. */
const heldReads = new Map<string, Promise<void>>();
/** What the snapshot holds, by vault-relative path. */
const snapshotData = new Map<string, string>();
/** The restored file's mtime: the snapshot copy's, older than any save a test makes. */
const SNAPSHOT_MTIME = Date.now() - 3_600_000;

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
  getFileHistory: () => Promise.resolve([]),
  listSnapshots: () => Promise.resolve([]),
  readFile: async (path: string) => {
    await heldReads.get(path);
    return disk.get(path) ?? "";
  },
  restoreSnapshot: (vault: string, _id: string, files: string[]) => {
    for (const rel of files)
      disk.set(`${vault}/${rel}`, snapshotData.get(rel)!);
    return Promise.resolve();
  },
  updateFileIndex: () => Promise.resolve(),
  watchDir: () => Promise.resolve(),
  writeFile: (path: string, content: string) => {
    disk.set(path, content);
    return Promise.resolve();
  },
}));

import { makeTestEditor } from "../../__tests__/helpers/make-test-editor";
import { useEditorStore } from "../../stores/editor/editor";
import { useSnapshotStore } from "../../stores/editor/snapshot";
import { useFileStore } from "../../stores/file/file";
import { useSettingsStore } from "../../stores/settings/store";
import { useUIStore } from "../../stores/ui/ui";
import {
  clearOriginalDoc,
  isTabLoading,
  loadedTabId,
} from "../../utils/editor/programmatic-update";
import { serializeLiveDoc } from "../../utils/editor/serialize-live-doc";
import { useAutoSave } from "../use-auto-save";
import { useEditorEffects } from "../use-editor-effects";
import { useFileWatcher } from "../use-file-watcher";
import { useKeepaliveEditors } from "../use-keepalive-editors";
import { useSourceMode } from "../use-source-mode";
import { useTabSwitching } from "../use-tab-switching";

const VAULT = "/v";
const NOTE = "/v/note.md";
const OTHER = "/v/other.md";
const BIG = "/v/big.md";
const ON_DISK = "# NOTE\n\nbody\n";
const RESTORED = "# NOTE\n\nrestored body\n";
const OTHER_TEXT = "# OTHER\n\nother body\n";
/** 520 top-level blocks — over the keep-alive threshold. */
const BIG_TEXT =
  Array.from({ length: 520 }, (_, i) => `line ${i}`).join("\n\n") + "\n";
const BIG_RESTORED = `${BIG_TEXT}\nrestored\n`;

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

const dirty = (id: string) =>
  useEditorStore.getState().tabs.find((t) => t.id === id)?.isDirty;

/**
 * Restores `path` from the snapshot as the version history panel does (`performRestore`), then —
 * with `watcherEvent` — the watcher reports the restore's write (`file:changed`) with the mtime the
 * restored file has.
 */
async function restore(path: string, watcherEvent: boolean) {
  await act(async () => {
    await useSnapshotStore
      .getState()
      .performRestore(VAULT, "s1", [path.slice(VAULT.length + 1)]);
  });
  if (!watcherEvent) return;
  await act(async () => {
    onFileChanged!({ payload: { mtime: SNAPSHOT_MTIME, path } });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  disk.clear();
  heldReads.clear();
  snapshotData.clear();
  onFileChanged = null;
  editor = makeTestEditor("<p></p>");
  useSettingsStore.setState({ autoSave: true, autoSaveDelay: DELAY });
  disk.set(NOTE, ON_DISK);
  disk.set(OTHER, OTHER_TEXT);
  disk.set(BIG, BIG_TEXT);
  snapshotData.set("note.md", RESTORED);
  snapshotData.set("big.md", BIG_RESTORED);
  useFileStore.setState({
    diskTexts: new Map(),
    fileMtimes: new Map(),
    openFiles: new Map([
      [BIG, BIG_TEXT],
      [NOTE, ON_DISK],
      [OTHER, OTHER_TEXT],
    ]),
    rootPath: VAULT,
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
  useSnapshotStore.setState({ fileHistoryPath: null, snapshots: [] });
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
  "§71 a snapshot restore and the active tab",
  { timeout: 20000 },
  () => {
    // What fails this: the restore asking for a refresh whatever the active tab's file, naming none, as
    // it did whenever it re-read an open file. The effect then rebuilds the active tab from its
    // `openFiles` text, which lacks the typing. The watcher's event changes nothing here.
    it.each([
      ["no watcher event", false],
      ["the watcher's event after the restore", true],
    ])(
      "leaves the unsaved edit of an active tab on another file (%s)",
      async (_, watcherEvent) => {
        mount();
        await installed("t1");
        show("t3");
        await installed("t3");
        typeInto(editor, "x");
        await restore(NOTE, watcherEvent);

        expect(serializeLiveDoc(editor)).toBe("# xOTHER\n\nother body\n");
        expect(dirty("t3")).toBe(true);
        await settle(DELAY_PASSED);
        expect(disk.get(OTHER)).toBe("# xOTHER\n\nother body\n");
      },
    );

    // The pair of the above: the refresh still reaches the tab that shows the restored file. With no
    // watcher event the restore's refresh is the only thing that rebuilds it. What fails this: no
    // refresh for a restored active tab — the tab keeps the edit the restore discarded, and the save
    // armed by that edit writes it over the restored file.
    it("rebuilds an active tab of the restored file, dropping its unsaved edit", async () => {
      mount();
      await installed("t1");
      typeInto(editor, "y");
      await restore(NOTE, false);

      expect(serializeLiveDoc(editor)).toBe(RESTORED);
      expect(dirty("t1")).toBe(false);
      await settle(DELAY_PASSED);
      expect(disk.get(NOTE)).toBe(RESTORED);
    });

    // What fails this: a `"fresh"` refresh, which keeps the baseline from the last save. The edit
    // that brings the document back to it reads as no change: not marked, not saved. The file was saved
    // this session, so the watcher drops its event as the echo of that save.
    it("compares the active tab's next edit with the restored document", async () => {
      snapshotData.set("note.md", ON_DISK);
      mount();
      await installed("t1");
      typeInto(editor, "x");
      await settle(DELAY_PASSED);
      expect(disk.get(NOTE)).toBe("# xNOTE\n\nbody\n");
      await restore(NOTE, true);
      expect(serializeLiveDoc(editor)).toBe(ON_DISK);

      typeInto(editor, "x");
      expect(dirty("t1")).toBe(true);
      await settle(DELAY_PASSED);
      expect(disk.get(NOTE)).toBe("# xNOTE\n\nbody\n");
    });
  },
);

describe(
  "§71 a snapshot restore and a background tab",
  { timeout: 20000 },
  () => {
    // What fails the first three tests: a restore that leaves the restored file's background tab unmarked
    // (`markContentStale`). Coming back shows the document the tab held when it was left — the one
    // from before the restore — and the next save writes it over the restored file. Each file was
    // saved this session, so the watcher drops its event as the echo of that save.
    it("comes back to the restored text, and its next edit is saved on top of it", async () => {
      mount();
      await installed("t1");
      typeInto(editor, "q");
      await settle(DELAY_PASSED);
      expect(disk.get(NOTE)).toBe("# qNOTE\n\nbody\n");
      show("t3");
      await installed("t3");
      await restore(NOTE, true);

      show("t1");
      await installed("t1");
      expect(serializeLiveDoc(editor)).toBe(RESTORED);
      typeInto(editor, "z");
      await settle(DELAY_PASSED);
      expect(disk.get(NOTE)).toBe("# zNOTE\n\nrestored body\n");
    });

    it("comes back to the restored text in its keep-alive editor", async () => {
      useEditorStore.setState({ activeTabId: "t4" });
      const { result } = mount();
      await installed("t4");
      await loadFinished("t4");
      const pooled = result.current.keepalive.get("t4")!;
      await waitFor(() => expect(result.current.activeEditor).toBe(pooled));
      typeInto(pooled, "q");
      await settle(DELAY_PASSED);
      expect(disk.get(BIG)).toBe(`q${BIG_TEXT}`);
      show("t1");
      await installed("t1");
      await restore(BIG, true);

      show("t4");
      await installed("t4");
      await waitFor(() => expect(result.current.activeEditor).toBe(pooled));
      expect(serializeLiveDoc(pooled)).toBe(BIG_RESTORED);
    });

    // The restore marks the tab clean, so without the mark the tab came back clean-looking with the
    // unsaved edit the restore discarded. Auto-save goes off after the first save, so the second edit
    // stays unsaved when the tab is left.
    it("comes back to the restored text when it left with an unsaved edit", async () => {
      mount();
      await installed("t1");
      typeInto(editor, "q");
      await settle(DELAY_PASSED);
      expect(disk.get(NOTE)).toBe("# qNOTE\n\nbody\n");
      act(() => {
        useSettingsStore.setState({ autoSave: false });
      });
      typeInto(editor, "y");
      expect(dirty("t1")).toBe(true);
      show("t3");
      await installed("t3");
      await restore(NOTE, true);

      expect(dirty("t1")).toBe(false);
      show("t1");
      await installed("t1");
      expect(serializeLiveDoc(editor)).toBe(RESTORED);
    });

    // What fails this: deciding the tabs after all the files are read. The restored file's tab, active
    // when its text arrives, is left while the next file is read; leaving puts the tab's document — the
    // one from before the restore — in `openFiles` (`save-outgoing-tab.ts`), and a stale mark added
    // after that brings the tab back to that text. Decided when the text arrives, the tab is rebuilt
    // from it before it is left.
    it("comes back to the restored text when it was left while another restored file was read", async () => {
      snapshotData.set("other.md", "# OTHER\n\nrestored other\n");
      mount();
      await installed("t1");
      let release!: () => void;
      heldReads.set(
        OTHER,
        new Promise<void>((resolve) => {
          release = resolve;
        }),
      );
      let restoring!: Promise<void>;
      await act(async () => {
        restoring = useSnapshotStore
          .getState()
          .performRestore(VAULT, "s1", ["note.md", "other.md"]);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      show("t3");
      await installed("t3");
      await act(async () => {
        release();
        await restoring;
      });

      expect(serializeLiveDoc(editor)).toBe("# OTHER\n\nrestored other\n");
      show("t1");
      await installed("t1");
      expect(serializeLiveDoc(editor)).toBe(RESTORED);
    });
  },
);
