// §3.6 소스 모드로 고친 마크다운 탭은 바깥 변경을 받으면 충돌 모달로 묻는다 — 자동으로 다시 불러와
// 그 글을 덮지 않는다 (#789 D).
//
// "저장 안 됨" 은 두 곳에 산다(§82): WYSIWYG 문서는 `isDirty`, 소스 모드로 고친 마크다운 버퍼는
// `sourceEditedTabs`. 메인 창에서 바깥 변경을 가르는 두 입구 — 워처의 `file:changed` 와 keep-alive 탭
// 복귀 — 가 앞의 것만 봐서, 소스 모드 편집을 저장된 탭으로 읽고 `triggerAutoReload` 로 보냈다(파일 창은
// 자기 리스너가 이미 `isTabUnsaved` 로 판정한다).
//
// 거기서 잃는 것은 경우마다 다르다. keep-alive 가 아닌 탭을 떠나면 `saveOutgoingTab` 이 버퍼를
// `openFiles` 에 넣으므로, `syncSourceBuffers` 의 "버퍼가 캐시와 다른가" 관문이 같다고 보고 버퍼를
// 디스크 내용으로 덮는다 — 아래 첫 시험은 그 떠나기를 진짜 `saveOutgoingTab` 으로 만든다. 떠나지 않은
// 활성 탭과 keep-alive 탭은 버퍼가 남지만, 리로드가 mtime 가드를 지워 다음 저장이 바깥 변경을 덮는다.
// 모달의 Reload 를 고른 뒤 남는 표시는 아래 Reload 시험 둘이 본다.
//
// 이것을 실패시키는 것: `use-file-watcher.ts` 나 `resume-keepalive-tab.ts` 의 판정을 `isDirty` 만으로
// 되돌리면 그 입구의 시험이 리로드와 모달 없음으로, `syncSourceBuffers` 의 force 갈래에서 표시를 내리지
// 않으면 Reload 시험이 남은 표시로 실패한다.
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const disk = new Map<string, string>();
/** 바깥 변경을 다시 읽는 자동 리로드의 읽기. 불렸다는 것이 곧 "리로드로 갔다" 는 뜻이다. */
const reloadRead = vi.fn(async (path: string) => disk.get(path) ?? "");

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
  readFile: (path: string) => reloadRead(path),
  updateFileIndex: () => Promise.resolve(),
  watchDir: () => Promise.resolve(),
}));

import type { EditorTab } from "../../stores/editor/editor";
import type { TabSwitchContext } from "../tab-switching/types";

import { Editor } from "@tiptap/core";
import Document from "@tiptap/extension-document";
import Text from "@tiptap/extension-text";

import { Paragraph } from "../../extensions/nodes/paragraph";
import { isTabUnsaved, useEditorStore } from "../../stores/editor/editor";
import { useFileStore } from "../../stores/file/file";
import { useUIStore } from "../../stores/ui/ui";
import { conflictAnswered } from "../conflict-turns";
import { resumeKeepaliveTab } from "../tab-switching/resume-keepalive-tab";
import { saveOutgoingTab } from "../tab-switching/save-outgoing-tab";
import { shouldDeferSave } from "../use-auto-save";
import {
  reloadAfterConflictConsent,
  triggerAutoReload,
} from "../use-file-operations";
import { useFileWatcher } from "../use-file-watcher";

const NOTE = "/v/a.md";
const OTHER = "/v/b.md";
const ON_DISK = "original\n";
const THEIRS = "changed outside\n";
const MINE = "typed in source mode\n";

const buffers = new Map<string, string>();

const tab = (id: string, filePath: string): EditorTab => ({
  contextId: "c",
  filePath,
  id,
  isDirty: false,
  isPinned: false,
  title: id,
});

async function flush() {
  await act(async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  });
}

/** 탭이 마지막으로 디스크와 맞춘 상태 — 저장(또는 불러오기)의 mtime 과 그때의 글. */
function loadedFromDisk(path: string, mtime: number) {
  useFileStore.getState().setFileContent(path, ON_DISK);
  useFileStore.getState().updateLastSaveMtime(path, mtime, ON_DISK);
}

beforeEach(() => {
  disk.clear();
  disk.set(NOTE, THEIRS);
  buffers.clear();
  reloadRead.mockClear();
  onFileChanged = null;
  useFileStore.setState({
    diskTexts: new Map(),
    fileMtimes: new Map(),
    openFiles: new Map(),
  });
  useUIStore.setState({
    conflictMerging: null,
    conflictModal: null,
    conflictsWaiting: [],
  });
  useUIStore.getState().dismissToast();
  useEditorStore.setState({
    activeTabId: null,
    mruOrder: [],
    sourceBufferAccess: {
      getSourceBuffer: (id) => buffers.get(id) ?? "",
      setSourceBuffer: (id, content) => {
        buffers.set(id, content);
      },
    },
    sourceEditedTabs: [],
    sourceModeTabs: [],
    tabs: [],
  });
});

describe("§3.6 the watcher asks about a source-edited tab (#789 D)", () => {
  /** `a` 를 소스 모드로 연 채 `b` 로 떠난다 — 앱의 탭 전환이 하는 그대로 `saveOutgoingTab` 을 부른다. */
  function leaveSourceTab(edited: boolean) {
    loadedFromDisk(NOTE, 1_000);
    buffers.set("a", edited ? MINE : ON_DISK);
    useEditorStore.setState({
      activeTabId: "b",
      sourceEditedTabs: edited ? ["a"] : [],
      sourceModeTabs: ["a"],
      tabs: [tab("a", NOTE), tab("b", OTHER)],
    });
    saveOutgoingTab(
      {
        editor: {} as TabSwitchContext["editor"],
        editorStateCache: { current: new Map() },
        getSourceBuffer: (id: string) => buffers.get(id) ?? "",
        keepalive: { get: () => undefined },
        sourceModeTabs: new Set(["a"]),
      } as unknown as TabSwitchContext,
      "a",
    );
  }

  async function changedOutside() {
    renderHook(() => useFileWatcher());
    await flush();
    await act(async () => {
      onFileChanged!({
        payload: { mtime: 5_000, origin: "external", path: NOTE },
      });
    });
    await flush();
  }

  it("keeps the unsaved source edits and opens the conflict modal", async () => {
    leaveSourceTab(true);
    // 떠나기가 버퍼를 캐시에 넣었다 — `syncSourceBuffers` 의 관문이 눈멀게 되는 바로 그 상태다.
    expect(useFileStore.getState().openFiles.get(NOTE)).toBe(MINE);

    await changedOutside();

    expect(buffers.get("a")).toBe(MINE);
    expect(reloadRead).not.toHaveBeenCalled();
    expect(useUIStore.getState().conflictModal).toEqual({
      base: ON_DISK,
      externalMtime: 5_000,
      filePath: NOTE,
    });
  });

  // 활성 탭은 떠나지 않았으므로 `openFiles` 가 버퍼와 달라 버퍼는 리로드에서도 살아남았다. 대신 모달
  // 없이 리로드가 mtime 가드를 지워(`shouldDeferSave` 가 거짓이 된다), 다음 저장이 바깥 변경을 묻지 않고
  // 덮었다.
  it("asks about the active source-edited tab and keeps its save held", async () => {
    loadedFromDisk(NOTE, 1_000);
    buffers.set("a", MINE);
    useEditorStore.setState({
      activeTabId: "a",
      sourceEditedTabs: ["a"],
      sourceModeTabs: ["a"],
      tabs: [tab("a", NOTE)],
    });

    await changedOutside();

    expect(buffers.get("a")).toBe(MINE);
    expect(reloadRead).not.toHaveBeenCalled();
    expect(useUIStore.getState().conflictModal?.filePath).toBe(NOTE);
    expect(shouldDeferSave(useFileStore.getState().getFileMtime(NOTE))).toBe(
      true,
    );
  });

  // 모달의 "Reload External Changes" 는 버퍼를 디스크 글로 바꾼다. 그 탭에 저장 안 된 글은 더 없으므로
  // 표시도 내려야 한다. 남기면 다음 바깥 변경마다 없는 편집을 두고 다시 묻고, 거기서 "Keep Local Edits"
  // 를 고르면 앞의 바깥 글이 뒤의 바깥 글을 덮는다.
  it("treats the tab as saved after Reload, so the next external change reloads", async () => {
    leaveSourceTab(true);
    await changedOutside();
    expect(useUIStore.getState().conflictModal?.filePath).toBe(NOTE);

    // 모달의 Reload 버튼이 하는 일(`ConflictModalWrapper` → `reloadAfterConflictConsent`).
    conflictAnswered(NOTE);
    reloadAfterConflictConsent(NOTE, 5_000);
    await flush();
    expect(buffers.get("a")).toBe(THEIRS);
    const { sourceEditedTabs, tabs } = useEditorStore.getState();
    expect(isTabUnsaved(tabs[0], sourceEditedTabs)).toBe(false);

    disk.set(NOTE, "changed outside again\n");
    await act(async () => {
      onFileChanged!({
        payload: { mtime: 9_000, origin: "external", path: NOTE },
      });
    });
    await flush();

    expect(useUIStore.getState().conflictModal).toBeNull();
    expect(buffers.get("a")).toBe("changed outside again\n");
  });

  // 동의 없는 리로드는 저장 안 됨이 적힌 탭(`isTabUnsaved`)에 닿지 않는다 — 읽기 뒤 `triggerAutoReload` 가
  // 두 입구의 판정을 다시 해 충돌로 묻는다(읽는 사이의 편집, `auto-reload-edit-during-read.test.tsx`). 두
  // 입구를 거치지 않고 직접 불러 그 판정만 본다 — 두 입구가 그렇듯 바깥 변경을 먼저 적어 가드를 올려 둔다.
  // 떠난 탭이라 `saveOutgoingTab` 이 버퍼를 `openFiles` 에 넣었고, 그 판정이 없던 때에는
  // 방어선(`syncSourceBuffers`)이 같아 보이는 버퍼를 디스크 글로 덮었다(#789 D 의 모양).
  it("asks, leaving the buffer and the marks, when a reload nobody consented to finds a source-edited tab", async () => {
    leaveSourceTab(true);
    useFileStore.getState().updateCanReloadMtime(NOTE, 5_000);

    await act(async () => {
      await triggerAutoReload(NOTE, 5_000);
    });

    expect(buffers.get("a")).toBe(MINE);
    expect(useEditorStore.getState().sourceEditedTabs).toContain("a");
    expect(useUIStore.getState().conflictModal?.filePath).toBe(NOTE);
  });

  // 같은 버퍼 표면의 코드 탭은 `isDirty` 하나에 저장 안 됨을 적는다 — Reload 가 그 버퍼를 바꾸면 내린다.
  it("lowers dirty on a code tab whose buffer Reload replaced", async () => {
    const code = "/v/a.txt";
    disk.set(code, THEIRS);
    loadedFromDisk(code, 1_000);
    buffers.set("c", MINE);
    useEditorStore.setState({
      activeTabId: "c",
      tabs: [{ ...tab("c", code), isDirty: true }],
    });

    reloadAfterConflictConsent(code, 5_000);
    await flush();

    expect(buffers.get("c")).toBe(THEIRS);
    expect(useEditorStore.getState().tabs[0].isDirty).toBe(false);
  });

  // 긍정 짝 — 고친 것이 없는 소스 모드 탭은 같은 사건에 그대로 다시 불러온다. 이 하네스에서 리로드가
  // 실제로 버퍼에 닿는다는 것을 보여, 위 시험의 "덮지 않았다" 가 공허하지 않게 한다.
  it("still reloads a source-mode tab with nothing unsaved", async () => {
    leaveSourceTab(false);

    await changedOutside();

    expect(reloadRead).toHaveBeenCalledTimes(1);
    expect(buffers.get("a")).toBe(THEIRS);
    expect(useUIStore.getState().conflictModal).toBeNull();
  });
});

describe("§3.6 returning to a keep-alive tab asks about a source-edited tab (#789 D)", () => {
  /** 큰 문서 탭 `big` 이 배경에 있는 동안 바뀌었고, 아직 답하지 않은 채로 돌아온다. */
  function returnToKeepaliveTab(edited: boolean) {
    loadedFromDisk(NOTE, 1_000);
    useFileStore.getState().updateCanReloadMtime(NOTE, 5_000);
    buffers.set("big", edited ? MINE : ON_DISK);
    const incoming = tab("big", NOTE);
    useEditorStore.setState({
      activeTabId: "big",
      sourceEditedTabs: edited ? ["big"] : [],
      sourceModeTabs: ["big"],
      tabs: [incoming],
    });
    const editor = new Editor({ extensions: [Document, Paragraph, Text] });
    resumeKeepaliveTab(
      {
        installContent: vi.fn(),
        onActiveEditorChange: vi.fn(),
        scrollOffsets: { current: new Map() },
        setFindReplaceMode: vi.fn(),
        setFindReplaceOpen: vi.fn(),
      } as unknown as TabSwitchContext,
      "big",
      editor,
      incoming,
    );
    return editor;
  }

  /**
   * Destroys the editor once the frame `resumeKeepaliveTab` asked for has run. That frame restores the
   * scroll through `view.dom`, and a destroyed editor has no view: Tiptap throws there, after the test
   * that destroyed it has passed, and the run fails on the unhandled error.
   */
  async function leaveKeepaliveTab(editor: Editor) {
    await new Promise((resolve) => requestAnimationFrame(resolve));
    editor.destroy();
  }

  // keep-alive 탭은 떠날 때 버퍼를 `openFiles` 에 넣지 않으므로 버퍼는 리로드에서도 살아남았다. 잃는 것은
  // 바깥 변경이었다 — 리로드가 mtime 가드를 지워, 다음 저장이 묻지 않고 덮었다.
  it("asks about a source-edited keep-alive tab and keeps its save held", async () => {
    const editor = returnToKeepaliveTab(true);
    await flush();

    expect(buffers.get("big")).toBe(MINE);
    expect(reloadRead).not.toHaveBeenCalled();
    expect(useUIStore.getState().conflictModal).toEqual({
      base: ON_DISK,
      externalMtime: 5_000,
      filePath: NOTE,
    });
    expect(shouldDeferSave(useFileStore.getState().getFileMtime(NOTE))).toBe(
      true,
    );
    await leaveKeepaliveTab(editor);
  });

  // 긍정 짝 — 고친 것이 없으면 돌아오며 다시 불러온다.
  it("still reloads a keep-alive tab with nothing unsaved", async () => {
    const editor = returnToKeepaliveTab(false);
    await flush();

    expect(reloadRead).toHaveBeenCalledTimes(1);
    expect(buffers.get("big")).toBe(THEIRS);
    expect(useUIStore.getState().conflictModal).toBeNull();
    await leaveKeepaliveTab(editor);
  });
});
