// §313 디스크에 쓴 한 줄을 **그 파일을 열어 둔 표면들**에도 곧바로 반영한다.
//
// 이것이 없었을 때의 설계는 "탭이 활성 + clean이면 디스크에 쓰고, 비-dirty 탭의 외부
// 변경 자동 리로드가 에디터를 알아서 갱신한다"였다(`apply-task-write.ts`의 라우터 주석).
// 그 문장의 대가가 컸다: 사이드바에서 체크박스를 누른 결과가 **OS 워처를 한 바퀴 돌아야만**
// 화면에 도착하고, 워처가 조용하거나 늦으면 화면과 파일이 갈라진 채로 남는다.
//
// 이제 워처 왕복은 안전망이지 통로가 아니다. 쓰기가 성공한 그 자리에서 열린 표면을 맞추고,
// 뒤따라 도착하는 앱-출처(`origin: "app"`) 이벤트는 이미 같은 내용을 보므로 아무 일도
// 하지 않는다(`patchEditorContent`가 동일한 내용에는 트랜잭션을 보내지 않는다).
//
// ‼️ 표면마다 **자기 텍스트를 기준으로** 스플라이스한다. 한 표면의 문자열을 다른 표면에
// 밀어 넣으면, 둘이 이미 갈라져 있던 경우 이 조작과 아무 상관 없는 차이까지 함께 덮어쓴다.
// 낙관적 잠금(`isSameLine`)도 표면마다 따로 건다 — 맞지 않으면 그 표면은 건드리지 않고
// 조용히 지나간다. 워처의 앱-출처 리로드가 디스크에서 다시 읽어 마무리한다.

import type { TaskEntry } from "../../ipc/types";
import type { Editor } from "@tiptap/react";

import { askAboutConflictNow } from "../../hooks/conflict-turns";
import { shouldDeferSave } from "../../hooks/use-auto-save";
import { readFile } from "../../ipc/invoke";
import { isTabUnsaved, useEditorStore } from "../../stores/editor/editor";
import { useFileStore } from "../../stores/file/file";
import { patchEditorContent } from "../editor/patch-editor-content";
import {
  editorHoldsWholeDocument,
  isTabLoading,
} from "../editor/programmatic-update";
import { serializeLiveDoc } from "../editor/serialize-live-doc";
import { isMarkdownFile } from "../file-type";
import { logger } from "../logger";
import { isSameLine, lineAt, spliceLine } from "./line-splice";

/**
 * `task.line`이 `newRaw`가 됐다는 사실을 열린 표면들에 반영한다.
 *
 * - `openFiles` 캐시 — 탭을 다시 여는 경로와 읽기 전용 패널들이 읽는다.
 * - 활성 WYSIWYG 탭의 라이브 문서 — 사용자가 지금 보고 있는 것. 설치를 마친 뒤에만이다
 *   (§39). 그 전에 에디터가 든 문서는 앞 탭의 것이거나 채우는 중인 일부다.
 * - 배경 탭과 설치 중인 활성 탭 — 낡음 표시를 달아, 캐시가 아니라 방금 갱신한 `openFiles`를
 *   읽게 한다.
 *
 * ‼️ dirty 탭에는 낡음 표시를 달지 않는다. 그 캐시는 아직 저장되지 않은 편집을 들고 있고,
 * 표시를 달면 탭 전환이 그것을 버린다 — 이 조작이 고치려던 것보다 나쁜 손실이다.
 *
 * §313 라우터는 dirty 탭의 쓰기를 디스크로 보내지 않는다(`resolveTaskWriteTarget`). 이 함수를
 * 부르는 곳은 `applyTaskWrite`의 디스크 경로 하나라, 여기서 만나는 dirty 탭은 라우터가 디스크를
 * 고른 뒤 IPC를 기다리는 사이 dirty가 된 탭뿐이다. 설치된 활성 탭이면 위 분기가 문서를 맞춘다.
 * 그 밖의 탭은 문서에 이 줄이 없고 텍스트에는 있을 수 있다 — 탭 전환 캐시에 든 탭은 자동 저장이
 * 둘이 다를 때 쓰지 않지만(`saveSource`의 `cache` 갈래), keep-alive 편집기에 든 탭에는 그 검사가
 * 없다.
 */
export function syncOpenSurfacesAfterDiskWrite(
  task: TaskEntry,
  newRaw: string,
  editor: Editor | null,
): void {
  const { activeTabId, markContentStale, sourceModeTabs, tabs } =
    useEditorStore.getState();

  patchCachedContent(task, newRaw);
  patchDiskText(task, newRaw);

  for (const tab of tabs) {
    if (tab.filePath !== task.path) continue;
    // 소스 모드 탭의 권위 있는 텍스트는 CodeMirror 버퍼다. 여기까지 흘러왔다는 것은
    // 그 버퍼의 접근자가 아예 등록돼 있지 않다는 뜻이므로(라우터 주석) 쓸 버퍼가 없다.
    if (sourceModeTabs.includes(tab.id)) continue;

    if (
      tab.id === activeTabId &&
      editor?.view &&
      editorHoldsWholeDocument(tab.id)
    ) {
      patchLiveDocument(task, newRaw, editor);
    } else if (!tab.isDirty) {
      markContentStale(tab.id);
    }
  }
}

/**
 * §312 파일 **전체**가 디스크에서 바뀌었다는 사실을 열린 표면들에 반영한다.
 *
 * 아카이브는 한 파일에서 여러 줄을 한 번에 빼내므로 위의 줄 단위 동기화로는 표현할 수
 * 없다. 그러나 성질은 같다 — **디스크가 이미 진실이고 화면이 따라가는 것**이다. 그래서
 * 같은 도구를 쓴다: `patchEditorContent`가 `CONTENT_SYNC_META`를 달아 보내므로 자동
 * 저장이 이 변경을 사용자 편집으로 오해하지 않는다.
 *
 * ‼️ `requestContentRefresh`를 쓰면 안 된다. 그것은 "우리가 문서를 고쳤다"는 경로
 * (`applyTaskWrite`의 문서 분기)의 도구라 그 보호가 없다. 아카이브가 그것을 쓰는 동안
 * 탭에 저장 안 됨 표시가 붙고, 자동 저장이 방금 아카이브가 쓴 파일 위에 에디터의
 * 직렬화 결과를 덮어썼다 — `use-auto-save.ts`의 `CONTENT_SYNC_META` 분기가 막으려고
 * 존재하는 바로 그 일이다.
 *
 * dirty 탭은 건너뛴다. 그 캐시는 저장되지 않은 편집을 들고 있고, 낡음 표시를 달면 탭
 * 전환이 그것을 버린다 — 위 함수와 같은 이유다. 아카이브는 애초에 dirty 탭이 있으면
 * 시작하지 않지만(`findBlockingTab`), 판정과 쓰기 사이에 탭이 dirty가 될 수는 있다.
 *
 * #838 아카이브와 태그 rename 은 이제 이 함수가 아니라 `reloadRewrittenFile` 로 반영한다 — 소스 모드
 * 버퍼까지 맞추고, 에디터를 반영하는 순간에 찾는 쪽이다. 여기를 부르는 곳은 캡처 붙이기
 * (`capture-append.ts`) 하나이고, 그 `editor` 는 호출자가 읽기 · 쓰기를 기다리기 전에 넘긴 것이다.
 */
export function syncOpenSurfacesAfterFileRewrite(
  path: string,
  content: string,
  editor: Editor | null,
): void {
  const { activeTabId, markContentStale, sourceModeTabs, tabs } =
    useEditorStore.getState();

  // §3.5 The cache is for files a tab shows (#798). An entry for a file with none would outlive
  // every close — the closed-tab release only sees tabs go — and the watcher would read it as an
  // open file and reload it on the next outside change.
  if (tabs.some((t) => t.filePath === path)) {
    useFileStore.getState().setFileContent(path, content);
    // §3.6 디스크가 이 글을 들고 있고, 아래에서 그 파일의 표면이 모두 따라온다 — 충돌 병합의 기준이
    // 된다(`diskTexts`). dirty 탭은 따라오지 않으므로(아래) 그때는 적지 않는다: 그 탭의 글은 이 글에서
    // 이어지지 않고, 이것을 기준으로 병합하면 이 다시 쓰기를 그 탭이 되돌린 것으로 읽는다.
    if (!tabs.some((t) => t.filePath === path && t.isDirty)) {
      useFileStore.getState().noteDiskText(path, content);
    }
  }

  for (const tab of tabs) {
    if (tab.filePath !== path) continue;
    // 소스 모드 탭의 권위 있는 텍스트는 CodeMirror 버퍼다 — 여기서 손댈 것이 없다.
    if (sourceModeTabs.includes(tab.id)) continue;

    if (
      tab.id === activeTabId &&
      editor?.view &&
      editorHoldsWholeDocument(tab.id)
    ) {
      patchEditorContent(editor.view, content);
    } else if (!tab.isDirty) {
      markContentStale(tab.id);
    }
  }
}

/** `openFiles` 스냅샷의 그 줄만. 열려 있지 않거나 이야기가 다르면 손대지 않는다. */
function patchCachedContent(task: TaskEntry, newRaw: string): void {
  const cached = useFileStore.getState().openFiles.get(task.path);
  if (cached === undefined) return;
  const next = spliceMatchingLine(cached, task, newRaw);
  if (next === null) return;
  useFileStore.getState().setFileContent(task.path, next);
}

/**
 * §3.6 디스크 글 기록(`diskTexts`)의 그 줄도. 디스크가 방금 그 줄을 바꿨다 — 기록이 그 줄을 아직
 * 우리가 본 그대로 들고 있을 때만 갈아끼우고, 아니면 둔다(기록이 더 오래될 뿐이다). 그 파일의 탭이
 * dirty 면 두지 않는다: 그 탭의 문서는 이 줄을 받지 않았으므로(`syncOpenSurfacesAfterDiskWrite`)
 * 기록이 그 문서의 조상이 아니게 되고, 그 기록으로 병합하면 이 줄을 그 탭이 되돌린 것으로 읽는다.
 */
function patchDiskText(task: TaskEntry, newRaw: string): void {
  const { tabs } = useEditorStore.getState();
  if (tabs.some((t) => t.filePath === task.path && t.isDirty)) return;
  const recorded = useFileStore.getState().diskTexts.get(task.path);
  if (recorded === undefined) return;
  const next = spliceMatchingLine(recorded, task, newRaw);
  if (next !== null) useFileStore.getState().noteDiskText(task.path, next);
}

/** 화면의 문서 — 자기 마크다운을 기준으로 스플라이스한 뒤 트랜잭션 하나로 맞춘다. */
function patchLiveDocument(
  task: TaskEntry,
  newRaw: string,
  editor: Editor,
): void {
  const next = spliceMatchingLine(serializeLiveDoc(editor), task, newRaw);
  if (next === null) return;
  patchEditorContent(editor.view, next);
}

/** 그 줄이 아직 우리가 본 그 줄일 때만 갈아끼운다 — 아니면 `null`. */
function spliceMatchingLine(
  content: string,
  task: TaskEntry,
  newRaw: string,
): null | string {
  const current = lineAt(content, task.line);
  if (current === null || !isSameLine(current, task.raw)) return null;
  return spliceLine(content, task.line, newRaw);
}

/**
 * issue 594: a rename rewrote `path` on disk — it is a REFERRER whose links
 * to a renamed file or block now spell the new name. §5.11 The search panel's
 * replace calls this too, for each file it wrote. The file's open surfaces
 * follow the disk, but only if none of them holds unsaved work. A dirty or
 * source-edited tab is left entirely alone — document, buffer and `openFiles`
 * snapshot (the close guard writes THAT for a background tab) — and the two
 * rename callers say so in a toast. §3.6 The watcher's echo of the rewrite asks
 * about such a tab in the conflict modal (`use-file-watcher.ts`, #1031), and until that is
 * answered the tab's auto-saves wait (`shouldDeferSave`) — unless one ran before
 * the echo was judged: that save writes the old name back, and the echo, no newer
 * than it, is dropped. Until then its links show the old name. Clean
 * surfaces: the editor that holds the tab's whole document — its keep-alive
 * editor once that load has completed, or the shared one while the tab is
 * installed in it — is patched in place; a code buffer (a markdown tab in source
 * mode, or any non-markdown tab) takes the text; any other tab is flagged to
 * read the text when it is next installed.
 *
 * @returns whether the surfaces were updated (false: unsaved work kept them)
 */
export function syncCleanSurfacesAfterReferrerRewrite(
  path: string,
  content: string,
): boolean {
  const store = useEditorStore.getState();
  const tabs = store.tabs.filter((t) => t.filePath === path);
  const unsaved = tabs.some(
    (t) => t.isDirty || store.sourceEditedTabs.includes(t.id),
  );
  if (unsaved) {
    logger.warn(
      "[rewrite] a tab holds unsaved work; it was left without this rewrite:",
      path,
    );
    return false;
  }
  // §3.5 Only for a file a tab shows (#798), as in `syncOpenSurfacesAfterFileRewrite`. The callers
  // checked `openFiles` before reading the file, and a tab closed during that read is gone now.
  if (tabs.length > 0) {
    useFileStore.getState().setFileContent(path, content);
    // §3.6 이 탭들은 모두 clean 이고 아래에서 이 글을 받는다 — 충돌 병합의 기준(`diskTexts`).
    useFileStore.getState().noteDiskText(path, content);
  }
  const access = store.documentSurfaceAccess;
  // A non-markdown tab showing text is a code surface, and never enters
  // `sourceModeTabs` (`syncSourceBuffers` in use-file-operations.ts reads it the
  // same way). Left out, its buffer kept the old text under the new disk text
  // recorded above, and the watcher's echo then took the buffer for unsaved
  // edits: a warning, and the next save of the buffer wrote the old text back.
  // An image or PDF viewer tab does not reach here: the callers write notes, and
  // the search panel replaces in the `""` an open viewer file holds, so writes
  // nothing.
  const codeSurface = !isMarkdownFile(path);
  for (const tab of tabs) {
    // A source-mode tab's authoritative text is its CodeMirror buffer; clean,
    // it simply takes the new text (the surface re-reads its buffer).
    if (codeSurface || store.sourceModeTabs.includes(tab.id)) {
      store.sourceBufferAccess?.setSourceBuffer(tab.id, content);
      continue;
    }
    // A keep-alive editor holds the whole document only once its load has
    // completed (`locateOpenTabSurface` step 2). Patched earlier, the load then
    // appends the rest of the old text behind the new; flagged, the install
    // reads the text when it ends (`rereadMissedReload`).
    const pooled = access?.keepaliveEditor(tab.id) ?? null;
    const holder = pooled
      ? access?.isKeepaliveComplete(tab.id) && !isTabLoading(tab.id)
        ? pooled
        : null
      : editorHoldsWholeDocument(tab.id)
        ? access?.editor
        : null;
    if (holder && !holder.isDestroyed) {
      patchEditorContent(holder.view, content);
    } else {
      store.markContentStale(tab.id);
    }
  }
  return true;
}

/**
 * #838 A file Rust rewrote on disk (an archive run, a tag rename), brought into the surfaces that
 * show it. The surfaces are those of `syncCleanSurfacesAfterReferrerRewrite`, resolved when the text
 * arrives — not an editor the caller held when it began: the user may have switched tabs during the
 * run, and an editor taken then would get another tab's text. A tab with unsaved edits is left as it
 * is; the watcher's echo of the write asks about it. Asked after the read, so an edit begun during
 * the run is kept too.
 *
 * The file is read until no newer text came in while it was read (`readCurrent`). Logged, not
 * thrown, when it cannot be read or applied: the write itself is done, and the caller goes on to the
 * next file and its report.
 */
export async function reloadRewrittenFile(path: string): Promise<void> {
  if (!useEditorStore.getState().tabs.some((tab) => tab.filePath === path)) {
    return;
  }
  await readCurrent(path, ({ text }) => {
    try {
      syncCleanSurfacesAfterReferrerRewrite(path, text);
    } catch (err) {
      logger.warn("[sync] could not reload", path, err);
    }
  });
}

/**
 * #838 A rename's file the backend did NOT rewrite, brought into its clean open surfaces when the
 * disk now differs from what they show: a referrer whose rewrite was refused because it changed
 * meanwhile, or the renamed note whose own rewrite was. The change itself may have been heard
 * before the rename moved the tab to the note's new path, and then nothing would bring it in —
 * the tab would show the old text, and its next save would write that over the change.
 *
 * A tab with unsaved edits keeps them, and is judged first, against the text the app last knew to
 * be on disk (`diskTexts`) — not against `openFiles`, which may hold those edits or a write the tab
 * never took. If the disk moved past it, its saves are held and the conflict is asked, as the
 * watcher would have (`holdForConflict`) — the watcher may never have heard of it.
 */
export async function followDiskIfChanged(path: string): Promise<void> {
  if (useFileStore.getState().openFiles.get(path) === undefined) return;
  await readCurrent(path, ({ before, text }) => {
    try {
      const { sourceEditedTabs, tabs } = useEditorStore.getState();
      const unsaved = tabs.some(
        (tab) => tab.filePath === path && isTabUnsaved(tab, sourceEditedTabs),
      );
      if (unsaved) {
        if (before.disk !== undefined && text !== before.disk) {
          holdForConflict(path);
        }
        return;
      }
      if (text !== before.shown) {
        syncCleanSurfacesAfterReferrerRewrite(path, text);
      }
    } catch (err) {
      logger.warn("[sync] could not follow", path, err);
    }
  });
}

/** How many reads `readCurrent` takes before it leaves a file that keeps changing to the watcher. */
const READ_ATTEMPTS = 3;

/**
 * #838 Reads the file and hands the text to `apply`, read again while a newer reload or save landed
 * during the read (`readStillCurrent`): the newest read wins, so of two overlapping reads the later
 * never gives way to the earlier. ‼️ `apply` runs in the continuation that found the read current,
 * with no wait between: handed back to the caller across an `await`, two reads that end in one turn
 * would both pass the check before either applied, and the older could land last. Nothing is applied
 * when the file cannot be read, or keeps changing — the watcher follows it then.
 */
async function readCurrent(
  path: string,
  apply: (read: {
    before: ReturnType<typeof recordedTexts>;
    text: string;
  }) => void,
): Promise<void> {
  for (let attempt = 0; attempt < READ_ATTEMPTS; attempt += 1) {
    const before = recordedTexts(path);
    let text: string;
    try {
      text = await readFile(path);
    } catch (err) {
      logger.warn("[sync] could not read", path, err);
      return;
    }
    if (readStillCurrent(path, before)) {
      apply({ before, text });
      return;
    }
  }
  logger.warn("[sync] kept changing while it was read", path);
}

/** What the app holds for `path` before a read: the text its tabs show, and the disk text. */
function recordedTexts(path: string): {
  disk: string | undefined;
  shown: string | undefined;
} {
  const { diskTexts, openFiles } = useFileStore.getState();
  return { disk: diskTexts.get(path), shown: openFiles.get(path) };
}

/**
 * #838 Whether a read that began at `before` is still the newest news of the file. A reload or a save
 * that landed while it ran moved one of the two records: installed now, the read would go over it
 * and become the base of the next save, so it is taken again (`readCurrent`).
 */
function readStillCurrent(
  path: string,
  before: ReturnType<typeof recordedTexts>,
): boolean {
  const now = recordedTexts(path);
  return now.shown === before.shown && now.disk === before.disk;
}

/**
 * #838 The disk moved past what a tab with unsaved edits descends from, and nothing told the
 * watcher's conflict path. Its saves are held (`shouldDeferSave`) — past the last save, as the
 * second window does without a watcher mtime (`FileEditorLayout.tsx`) — and the conflict is asked.
 */
function holdForConflict(path: string): void {
  const { getFileMtime, updateCanReloadMtime } = useFileStore.getState();
  const entry = getFileMtime(path);
  if (!shouldDeferSave(entry)) {
    updateCanReloadMtime(path, (entry?.lastSaveMtime ?? 0) + 1);
  }
  askAboutConflictNow(path);
}
