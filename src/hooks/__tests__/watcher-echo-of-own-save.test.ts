// §3.6 앱 자신의 저장이 돌아오는 메아리는 그 저장이 기록을 남긴 뒤에 판정한다 (#855 (a)).
//
// 워처는 rename 으로 놓인 저장을 이제 `file:changed` 로 알린다(Rust `heard_for`) — 앱의 탭 저장도 임시 파일을
// rename 하므로 저장마다 메아리가 온다. 저장은 쓰기를 기다린 직후 `lastSaveMtime` 을 남기고, 메아리는 그보다
// 이른 mtime 이라 걸러진다. 단 판정이 그 기록 **뒤에** 올 때만이다: IPC 응답과 워처 이벤트는 따로 도착해서
// 메아리가 먼저 올 수 있고, 그때 탭에 쓰는 사이 친 글이 있으면 탭 자신의 저장을 두고 충돌 모달이 뜬다.
//
// 저장은 실제 저장 함수(`saveFromBuffer`)로, 쓰기는 실제 `writeFile` 의 큐로 한다 — IPC 만 손으로 끝낸다.
//
// 이것을 실패시키는 것: `use-file-watcher.ts` 가 그 경로의 진행 중인 쓰기(`writeInFlight`)를 기다리지 않으면 첫
// 시험이 모달로 실패한다. 둘째 시험은 기다림이 판정을 삼키지 않음을 본다 — 탭의 저장이 아닌 쓰기(태스크 쓰기
// 같은)는 끝난 뒤에도 묻는다. 셋째는 기다림 뒤의 리로드다: 쓰기가 끝나자마자 `openFiles` 를 새 글로 바꾸는 앱의
// 쓰기(PDF 하이라이트 짝 노트 · 블록 embed 동기화 · 검색 바꾸기)에서, 깨끗한 소스 버퍼를 `openFiles` 와만 비교하면
// "갈라진 버퍼" 로 읽어 옛 글로 남기고 "저장 안 된 편집을 지켰다" 는 거짓 경고를 띄운다(`syncSourceBuffers`).
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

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

import { invoke } from "@tauri-apps/api/core";

import type { EditorTab } from "../../stores/editor/editor";

import { appendHighlightBlock } from "../../components/editor/pdf/pdf-highlight-store";
import { writeFile } from "../../ipc/fs";
import { useEditorStore } from "../../stores/editor/editor";
import { useFileStore } from "../../stores/file/file";
import { useUIStore } from "../../stores/ui/ui";
import { saveFromBuffer } from "../use-code-auto-save";
import { useFileWatcher } from "../use-file-watcher";

const NOTE = "/v/a.md";
const SAVED = "saved text\n";
const TYPED_SINCE = "saved text\nand typed during the save\n";

/** 앞선 저장의 기록 · 메아리가 실은 mtime · 이번 저장이 끝난 시각 — 이 순서다. */
const LAST_SAVE = 1_000;
const ECHO_MTIME = 2_000;
const SAVE_DONE = 3_000;

const buffers = new Map<string, string>();
const disk = new Map<string, string>();
let finishWrite: (() => void) | null = null;

const tab = (): EditorTab => ({
  contextId: "c",
  filePath: NOTE,
  id: "a",
  isDirty: false,
  isPinned: false,
  title: "a",
});

async function flush() {
  await act(async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  });
}

beforeEach(() => {
  onFileChanged = null;
  finishWrite = null;
  buffers.clear();
  disk.clear();
  disk.set(NOTE, SAVED);
  vi.mocked(invoke).mockImplementation((async (
    command: string,
    args?: Record<string, unknown>,
  ) => {
    if (command === "write_file") {
      await new Promise<void>((resolve) => {
        finishWrite = resolve;
      });
      disk.set(args!.path as string, args!.content as string);
    }
    if (command === "read_file") return disk.get(args!.path as string);
    return undefined;
  }) as typeof invoke);
  vi.spyOn(Date, "now").mockReturnValue(SAVE_DONE);
  useFileStore.setState({
    diskTexts: new Map(),
    fileMtimes: new Map(),
    openFiles: new Map([[NOTE, SAVED]]),
  });
  useFileStore.getState().updateLastSaveMtime(NOTE, LAST_SAVE, SAVED);
  useUIStore.setState({
    conflictMerging: null,
    conflictModal: null,
    conflictsWaiting: [],
  });
  useUIStore.getState().dismissToast();
  // 소스 모드로 고친 탭 — 저장 중에 더 친 글이 있어 저장 뒤에도 "저장 안 됨" 이다.
  useEditorStore.setState({
    activeTabId: "a",
    mruOrder: [],
    sourceBufferAccess: {
      getSourceBuffer: (id) => buffers.get(id) ?? "",
      setSourceBuffer: (id, content) => {
        buffers.set(id, content);
      },
    },
    sourceEditedTabs: ["a"],
    sourceModeTabs: ["a"],
    tabs: [tab()],
  });
});

describe("§3.6 the echo of a write still running is judged after it (#855 (a))", () => {
  it("does not ask about the tab's own save when its echo arrives first", async () => {
    renderHook(() => useFileWatcher());
    await flush();
    buffers.set("a", SAVED);
    const saving = saveFromBuffer(
      "a",
      NOTE,
      {
        getSourceBuffer: (id) => buffers.get(id) ?? "",
        markDirty: () => undefined,
        setFileContent: () => undefined,
      },
      { reindexLinks: false },
    );
    await flush();
    expect(finishWrite).not.toBeNull();
    buffers.set("a", TYPED_SINCE);

    // 워처가 rename 을 IPC 응답보다 먼저 전한다.
    await act(async () => {
      onFileChanged!({
        payload: { mtime: ECHO_MTIME, origin: "app", path: NOTE },
      });
    });
    await act(async () => {
      finishWrite!();
      await saving;
    });
    await flush();

    expect(useFileStore.getState().getFileMtime(NOTE)?.lastSaveMtime).toBe(
      SAVE_DONE,
    );
    expect(useUIStore.getState().conflictModal).toBeNull();
    expect(useFileStore.getState().getFileMtime(NOTE)?.canReloadMtime).toBe(0);
  });

  it("still asks once a write that is not the tab's save has landed", async () => {
    renderHook(() => useFileWatcher());
    await flush();
    buffers.set("a", TYPED_SINCE);
    // 태스크 쓰기처럼 탭을 거치지 않는 앱의 쓰기 — 끝난 뒤 `lastSaveMtime` 을 남기지 않는다.
    const writing = writeFile(NOTE, "- [x] task done elsewhere\n");
    await flush();
    expect(finishWrite).not.toBeNull();

    await act(async () => {
      onFileChanged!({
        payload: { mtime: ECHO_MTIME, origin: "app", path: NOTE },
      });
    });
    expect(useUIStore.getState().conflictModal).toBeNull();
    await act(async () => {
      finishWrite!();
      await writing;
    });
    await flush();

    expect(useUIStore.getState().conflictModal).toEqual({
      base: SAVED,
      externalMtime: ECHO_MTIME,
      filePath: NOTE,
    });
  });

  it("brings a clean source buffer the text an in-app write put in openFiles", async () => {
    renderHook(() => useFileWatcher());
    await flush();
    buffers.set("a", SAVED);
    useEditorStore.setState({ sourceEditedTabs: [] });

    const appending = appendHighlightBlock(NOTE, "a highlighted line", "hl1");
    await flush();
    expect(finishWrite).not.toBeNull();
    await act(async () => {
      onFileChanged!({
        payload: { mtime: ECHO_MTIME, origin: "app", path: NOTE },
      });
    });
    await act(async () => {
      finishWrite!();
      await appending;
    });
    await flush();

    expect(buffers.get("a")).toBe(disk.get(NOTE));
    expect(buffers.get("a")).toContain("^hl1");
    expect(useUIStore.getState().toast).toBeNull();
    expect(useUIStore.getState().conflictModal).toBeNull();
  });
});
