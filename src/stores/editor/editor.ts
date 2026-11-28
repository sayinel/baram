// §3.5 에디터 상태 스토어
import type { ViewerEditMount } from "../../plugins/viewer-edit-mounts";
import type { Editor } from "@tiptap/core";
import type { EditorState as PmEditorState } from "@tiptap/pm/state";

import { create } from "zustand";

import {
  hasPendingViewerEdit,
  pendingViewerEditTabIds,
} from "../../plugins/viewer-edit-mounts";
import { isDescendantPath } from "../../utils/path-utils";
import { useContextStore } from "../context/context";

/**
 * §324-e 캡처 창의 편집기로 가는 통로 — 다이얼로그가 열려 있는 동안만 채워진다.
 *
 * 왜 스토어인가: OS에서 끌어온 파일 드래그는 ProseMirror가 아니라 Tauri 네이티브가
 * 가로채고(`use-external-drop.ts`의 `isExternalFileDrag`), 그것을 받는 훅은 App
 * 수준에서 **메인** 편집기 하나만 손에 들고 돌아간다. 캡처 편집기는 다이얼로그
 * 안에서 태어나 죽으므로, 그 훅이 볼 수 있는 유일한 방법이 이 게시판이다.
 * `sourceBufferAccess`(§312)와 같은 형태이고 같은 이유다 — 리렌더를 만들지 않는
 * 안정된 참조만 스토어에 산다.
 *
 * ‼️ 대가도 같다: 수명이다. 편집기 인스턴스를 닫고 있으므로 다이얼로그가 닫힐 때
 * 반드시 `registerCaptureDropAccess(null)`로 지워야 한다 — 안 그러면 그다음
 * **문서** 드랍이 파기된 캡처 편집기로 흘러들어 아무 데도 닿지 않는다.
 */
export interface CaptureDropAccess {
  /** 캡처 다이얼로그 자신의 편집기 인스턴스. */
  editor: Editor;
}
// ‼️ §324-e round 3: 여기 `resolveDestinationPath`가 있었다. 지금은 없다 — 드랍도
// 붙여넣기와 똑같이 data URL을 넣고 디스크에는 아무것도 쓰지 않으므로, **삽입
// 시점에** 목적지를 아는 것이 아무 의미가 없다. 목적지는 버려진 것이 아니라 저장
// 시점으로 옮겨 갔고, 그것을 아는 곳은 원래부터 다이얼로그 하나였다
// (`QuickCaptureDialog`의 `extractCaptureMedia`). 훅과 스토어를 통과시키던 배선을
// 남겨 두면 아무도 부르지 않는, 살아 있는 것처럼 보이는 API가 된다.

export interface EditorTab {
  /** §83 The context this tab belongs to */
  contextId: string;
  filePath: string;
  id: string;
  isDirty: boolean;
  /** §38 Tab Pin */
  isPinned: boolean;
  /**
   * §69 Which plugin a `type: "plugin"` tab shows. Only that type sets it.
   *
   * ‼️ Deliberately NOT parked in `filePath`: the graph tab could get away with
   * `filePath: ""` because it needs no payload, but a plugin id in that field would be
   * read as a path by `handleSave` (which offers Save As for a falsy path) and by the
   * tab-switching loader.
   */
  pluginId?: string;
  title: string;
  /** Tab type — defaults to "file" for backward compat */
  type?: EditorTabType;
}

export type EditorTabType = "file" | "graph" | "plugin";

/**
 * §312 소스 모드 버퍼로 가는 통로 — `useSourceMode`가 마운트돼 있는 동안만 채워진다.
 *
 * 버퍼 **데이터**는 훅의 ref Map에 그대로 남는다(`use-source-mode.ts:104`의 이유:
 * state로 두면 소스 모드에서 한 글자 칠 때마다 새 Map을 만든다). 스토어에 사는 것은
 * 안정된 함수 참조 두 개뿐이라 리렌더를 만들지 않으면서, React 밖에서 도는 §305 태스크
 * 쓰기 라우터가 **화면에 보이는** 텍스트에 닿게 해 준다.
 *
 * ‼️ 대가는 수명이다. 이 함수들은 훅의 ref를 닫고 있으므로 언마운트 때 반드시
 * `registerSourceBufferAccess(null)`로 지워야 한다 — 안 그러면 죽은 탭의 버퍼를
 * 가리키는 접근자에 태스크 쓰기가 흘러들어 아무도 읽지 않는 Map에 쓰게 된다.
 */
export interface SourceBufferAccess {
  getSourceBuffer: (tabId: string) => string;
  setSourceBuffer: (tabId: string, content: string) => void;
}

/**
 * issue 594: where a markdown tab's document lives when it is NOT the one in
 * the shared editor — the keep-alive pool (a large document keeps its own live
 * editor while its tab is in the background) and the per-tab EditorState cache
 * (an ordinary tab's document while it is in the background). Registered by
 * `useTabSwitching`, read outside React by the block-ID rename landing
 * (`utils/editor/block-id-rename-landing.ts`), which has to put a rename the
 * backend has already committed into that document wherever it is. Same shape,
 * same lifetime rule as `sourceBufferAccess`: stable references only, cleared
 * by whoever registered them.
 */
export interface DocumentSurfaceAccess {
  /** The shared editor — holds the document of `loadedTabId()`, unless a keep-alive editor does. */
  editor: Editor;
  editorStateCache: Map<string, PmEditorState>;
  /** Whether the pool's entry for the tab holds the WHOLE document. */
  isKeepaliveComplete: (tabId: string) => boolean;
  keepaliveEditor: (tabId: string) => Editor | null;
}

interface EditorState {
  activeTabId: null | string;
  /** §324-e Live capture-dialog editor access, or `null` when it is closed */
  captureDropAccess: CaptureDropAccess | null;
  /** §313 The tab's cached state has been discarded (or was never stale). */
  clearContentStale: (tabId: string) => void;
  /** Close all tabs (including pinned) */
  closeAllTabs: () => void;
  /** §38 Close all unpinned tabs except the given one */
  closeOtherTabs: (tabId: string) => void;
  closeTab: (tabId: string) => void;
  /**
   * §38 Close exactly `ids` (pinned ones are skipped); if the active tab is among them,
   * `anchorId` becomes active. `closeOtherTabs` and `closeTabsToRight` delegate here, and the
   * unsaved-changes guard closes the same list it asked about (#798).
   */
  closeTabsById: (ids: readonly string[], anchorId: string) => void;
  /**
   * §82 Close every tab belonging to these contexts — PINNED ONES INCLUDED.
   *
   * ‼️ `closeTab` refuses a pinned tab (§38), but the context it belongs to is being
   * removed either way, so refusing here does not keep the tab usable: it strands one
   * whose `contextId` names a context that no longer exists. `setActiveTab` then falls
   * past both of its early returns into `switchContext(deadId)`, which no-ops, and the
   * file sits in a vault Rust no longer has registered. `closeAllTabs` already drops
   * pinned tabs when the whole workspace closes; this is the same answer, scoped — so
   * the outcome no longer depends on how many contexts happened to be open.
   */
  closeTabsForContexts: (contextIds: ReadonlySet<string>) => void;
  /** §38 Close unpinned tabs to the right of the given tab */
  closeTabsToRight: (tabId: string) => void;
  /** §72 Bumped when external code (e.g. PropertiesPanel) updates file content in store */
  contentRefreshKey: number;
  /**
   * §313 How the refresh should reach the document.
   *
   * `"fresh"` throws the document away and builds a new one — right for a genuinely
   * external change, where the undo stack must NOT be able to walk back past someone
   * else's edit and have the next save write that walk-back to disk.
   *
   * `"patch"` replaces only the blocks that differ, in one transaction that stays out of
   * the history — right for a change this app made itself, which is already on disk and
   * has no business costing the user their undo stack, cursor, or node views.
   *
   * §3.6 `"reload"` builds the document anew as `"fresh"` does, from text that is the file: as just
   * read from disk (`triggerAutoReload`), or as just written to it (the conflict merge's apply,
   * `applyConflictMerge`). The new document is then the tab's saved state, and the next edit is
   * compared with it. Compared with the baseline from before — the document last installed or saved
   * — an edit that brought that document back read as no change and was never saved. A `"fresh"`
   * refresh may carry text not saved yet (a panel's write into the tab's text, which marks the tab
   * dirty), so it keeps the baseline it had. The snapshot restore passes `"fresh"` with no path
   * (`snapshot.ts`): it rebuilds the active tab whether or not its file was restored, and keeps the
   * old baseline.
   */
  contentRefreshMode: "fresh" | "patch" | "reload";
  /**
   * §313 The file the refresh is about, or `null` for "whatever is active".
   *
   * The consumer rebuilds the ACTIVE tab from `openFiles`. A refresh caused by a write to
   * a background file therefore rebuilt the active tab from its own cached snapshot — and
   * for a dirty active tab that snapshot is older than the screen, so unsaved typing was
   * reverted by a change to an entirely different file. Naming the path makes the consumer
   * skip what is not its business.
   */
  contentRefreshPath: null | string;

  /** §44 Current editor selection text (for @selection reference) */
  currentSelection: string;
  /** issue 594 — see `DocumentSurfaceAccess`. */
  documentSurfaceAccess: DocumentSurfaceAccess | null;
  /** §39 Get next/previous tab in MRU order (wraps around). Returns null if ≤1 tab. */
  getNextMruTab: (
    currentId: string,
    direction: "backward" | "forward",
  ) => null | string;
  /**
   * §313 Forget a tab's cached ProseMirror state — its file changed underneath it.
   *
   * A background tab is restored from `editorStateCache`, not from `openFiles`, so a write
   * to its file while it was away is invisible to it: switching back shows the pre-write
   * document and the next save writes that back over the change. Nothing in the mtime
   * bookkeeping catches it (an auto-reload leaves `canReloadMtime` and `lastSaveMtime`
   * equal), and it is silent — no toast, no conflict modal.
   *
   * Marked by whoever replaced the file's content in `openFiles`, consumed by the tab
   * switch, which then re-reads that fresh content instead of the cache.
   */
  markContentStale: (tabId: string) => void;
  /**
   * Gated: no-op (same state reference) if the tab is already at `dirty` or doesn't exist.
   * §392 D15: `false` is also refused while the tab's editable viewer holds a change no read
   * has taken (`hasPendingViewerEdit`) — see the action.
   */
  markDirty: (tabId: string, dirty: boolean) => void;
  /** §82 소스 모드에서 실제 편집이 일어났는지 표시/해제한다. */
  markSourceEdited: (tabId: string, edited: boolean) => void;
  /** §39 MRU tab order — index 0 is most recently used */
  mruOrder: string[];
  /** Open graph view as a singleton tab */
  openGraphTab: () => void;
  /** §69 Open a plugin's detail view as a singleton tab PER PLUGIN */
  openPluginTab: (pluginId: string, title: string) => void;
  /**
   * Open `tab`, or select the tab already showing its file.
   *
   * §81 `activate: false` opens it for later: added behind the active tab and at the
   * back of the MRU order, and a file that is already open is left as it is. The
   * launch restore needs it — the spaces open their notes while the restore decides
   * what is on screen.
   */
  openTab: (tab: EditorTab, opts?: { activate?: boolean }) => void;
  /** §38 Pin a tab — moves to end of pinned group */
  pinTab: (tabId: string) => void;
  /**
   * §392 Tabs a preview ↔ source toggle file (HTML, or a text file a viewer plugin claims) is
   * showing as source — `sourceModeTabs`' counterpart, in the store for the same kind of
   * reason: an editable viewer whose `getText` fails is switched to source from wherever the
   * read happened, React or not (spec 0071 §7.4).
   */
  previewSourceTabs: string[];
  /** §324-e Publish (or clear with `null`) the open capture dialog's editor access */
  registerCaptureDropAccess: (access: CaptureDropAccess | null) => void;
  registerDocumentSurfaceAccess: (access: DocumentSurfaceAccess | null) => void;
  /** §312 Publish (or clear with `null`) the mounted source surface's buffer accessors */
  registerSourceBufferAccess: (access: null | SourceBufferAccess) => void;
  /**
   * §82 Move every tab from one context id to another.
   *
   * ‼️ The Folder<->Vault convert has no backend "change the type": it removes the
   * context and adds it back, and `addContext` mints a NEW id. Without this, every
   * open tab of that folder keeps naming the old id — the same orphan
   * `closeTabsForContexts` exists to prevent, reached by a different door.
   */
  rekeyTabsContext: (fromContextId: string, toContextId: string) => void;
  /**
   * §61 Rename directory: update all tabs whose filePath starts with oldDir. §392 takes a
   * pending viewer change of those tabs first (`flushViewerEdits`).
   */
  renameDirInTabs: (oldDir: string, newDir: string) => void;
  /**
   * §33 Rename tab: update filePath and title for a renamed file. §392 takes a pending viewer
   * change of that tab first (`flushViewerEdits`).
   */
  renameTab: (oldPath: string, newPath: string, newTitle: string) => void;
  /** Reorder tab from one index to another */
  reorderTab: (fromIndex: number, toIndex: number) => void;
  /** §72 Signal editor to re-read content from fileStore */
  requestContentRefresh: (
    mode?: "fresh" | "patch" | "reload",
    path?: null | string,
  ) => void;
  setActiveTab: (tabId: string) => void;
  /** §44 Update current editor selection text. Gated: no-op if unchanged */
  setCurrentSelection: (text: string) => void;
  /** §392 Show a preview ↔ source toggle file as source (`on`) or as its preview. */
  setPreviewSourceForTab: (tabId: string, on: boolean) => void;
  /** §287/§312 Turn source mode on or off for one tab */
  setSourceModeForTab: (tabId: string, on: boolean) => void;
  /**
   * issue 598: give tabs new owning contexts (the re-homed files of a retired
   * space), tab id → context id, in ONE transition — not one per tab.
   */
  setTabContexts: (assignments: ReadonlyMap<string, string>) => void;
  /**
   * §69 Set a tab's display title.
   *
   * `renameTab` is for files and keys on a path; a plugin tab's label follows the installed
   * manifest's `name`, which can change under it on an update.
   */
  setTabTitle: (tabId: string, title: string) => void;
  /** §312 Live source-buffer accessors, or `null` when no source surface is mounted */
  sourceBufferAccess: null | SourceBufferAccess;
  /**
   * §82 마크다운을 **소스 모드에서 직접 고친** 탭들.
   *
   * ‼️ `isDirty`로는 알 수 없다. 소스 모드의 마크다운 편집은 일부러 dirty를 세우지
   * 않으므로(`tab-surface-renderers.tsx` — dirty의 주인은 use-auto-save 하나다),
   * 저장 안 된 글을 든 탭이 닫기 관문 눈에는 깨끗해 보인다. 그 규약을 깨지 않으려고
   * 두 번째 플래그로 둔다.
   *
   * ‼️ `sourceModeTabs`와 **다르다.** 저쪽은 "지금 소스 모드로 보고 있다"라서 한 글자도
   * 치지 않아도 켜진다 — 그것으로 관문을 만들면 종료할 때마다 헛프롬프트가 뜬다.
   * 이 집합은 CodeMirror가 실제 사용자 편집을 보고했을 때만 켜진다.
   */
  sourceEditedTabs: string[];
  /**
   * §287 Tabs showing raw markdown instead of WYSIWYG.
   *
   * ‼️ 훅의 `useState`가 아니라 여기 사는 이유: §305 태스크 쓰기 라우터가 React 밖에서
   * 이 값을 읽어야 한다. 못 읽으면 소스 모드인 더티 탭의 쓰기가 **보이지 않는**
   * ProseMirror 문서로 가고, 소스 모드를 끄거나 저장하는 순간 통째로 버려진다.
   */
  sourceModeTabs: string[];
  /** §313 Tabs whose cached ProseMirror state no longer matches `openFiles`. */
  staleContentTabs: string[];
  tabs: EditorTab[];
  /** §38 Toggle pin state */
  togglePinTab: (tabId: string) => void;
  /** §39 Move tabId to front of MRU list */
  touchMru: (tabId: string) => void;
  /** §38 Unpin a tab — moves to start of unpinned group */
  unpinTab: (tabId: string) => void;
}
/**
 * §81 Must showing a file of context `contextId` switch the app — seat, Rust's root and
 * file tree — to that context? The one rule for selecting a file tab (`setActiveTab`) and
 * for opening a file (`openFileByPath`), which apply it the same way and differ only in
 * whether they wait for the switch.
 *
 * Yes when it is another context than the seat, except:
 * - a §89 FileContext — external file tabs are global; showing one keeps the vault on
 *   screen (`openFileByPath` switches to a FileContext it has just created by its own
 *   rule, for the single-file focus view);
 * - a context at the seat's own path under another id — ids can differ by dedup
 *   (legacy-xxx vs ctx-xxx) while the path is the same.
 *
 * An id no context holds answers yes; `switchContext` then does nothing.
 */
export function contextSwitchNeeded(contextId: string): boolean {
  if (!contextId) return false;
  const ctxStore = useContextStore.getState();
  if (ctxStore.activeContextId === contextId) return false;
  const tabCtx = ctxStore.contexts.find((c) => c.id === contextId);
  if (tabCtx?.contextType === "file") return false;
  const activeCtx = ctxStore.activeContext();
  return !(tabCtx && activeCtx && tabCtx.path === activeCtx.path);
}

/** §38 The tabs "Close Others" closes: every unpinned tab but `tabId`. */
export function otherTabIds(
  tabs: readonly EditorTab[],
  tabId: string,
): string[] {
  return tabs.filter((t) => !t.isPinned && t.id !== tabId).map((t) => t.id);
}

/**
 * §392 spec 0071 §6.6 — take every pending editable-viewer change that `match` selects into
 * its tab's source buffer. Called BEFORE a state change that can put a code surface up for that
 * tab, because that surface reads the buffer in render and a take must not happen there (D16).
 * The take itself is `getSourceBuffer` (D9); this only asks it for the tabs that have something
 * to take. A tab that is already closed is skipped (§7.2).
 */
export function flushViewerEdits(
  match: (mount: ViewerEditMount) => boolean,
): void {
  const { sourceBufferAccess, tabs } = useEditorStore.getState();
  if (!sourceBufferAccess) return;
  for (const tabId of pendingViewerEditTabIds(match)) {
    if (tabs.some((tab) => tab.id === tabId)) {
      sourceBufferAccess.getSourceBuffer(tabId);
    }
  }
}

/**
 * A type predicate, not just a boolean: callers that pass the result as a gate — "return
 * unless this is a file tab" — then get `filePath` narrowed for free, which is what makes
 * the inverted guards (`if (!isFileTab(tab)) return;`) readable instead of needing a second
 * `tab &&` beside them.
 */
export function isFileTab(tab: EditorTab | undefined): tab is EditorTab {
  return !!tab && (!tab.type || tab.type === "file");
}

/** §38 The tabs "Close Tabs to the Right" closes: unpinned tabs after `tabId`. */
export function tabIdsToRight(
  tabs: readonly EditorTab[],
  tabId: string,
): string[] {
  const idx = tabs.findIndex((t) => t.id === tabId);
  if (idx === -1) return [];
  return tabs.filter((t, i) => i > idx && !t.isPinned).map((t) => t.id);
}

/**
 * §82 Does this tab hold work that is not on disk?
 *
 * ‼️ `isDirty` alone is not the answer. Markdown typed in SOURCE MODE deliberately
 * does not raise it (`tab-surface-renderers.tsx` — `use-auto-save` is the single
 * owner of markdown dirty), so a tab holding unsaved text reads as clean. Every
 * place that asks the question — the tab's dot, the tab switcher, the window title,
 * the close guards — must ask it through here, or the halves drift: the guard
 * prompts about a tab the UI never marked, or worse, the UI stays silent while the
 * text goes out with `closeTab`.
 *
 * ‼️ Deliberately NOT `sourceModeTabs`. That set means "showing source", true after
 * zero keystrokes; a gate built on it marks every tab you merely looked at.
 */
export function isGraphTab(tab: EditorTab | undefined): boolean {
  return tab?.type === "graph";
}

export function isTabUnsaved(
  tab: EditorTab | undefined,
  sourceEditedTabs: readonly string[],
): boolean {
  return isFileTab(tab) && (tab.isDirty || sourceEditedTabs.includes(tab.id));
}

/** §69 Plugin detail tab — a rendered control surface, not a document. */
export function isPluginTab(tab: EditorTab | undefined): boolean {
  return tab?.type === "plugin";
}

/**
 * §312 닫힌 탭 id를 탭별 집합에서 뺀다 — 탭을 닫는 **모든** 경로가 이것을 부른다.
 *
 * 이런 집합은 탭 밖에 살기 때문에 수명도 탭보다 길다. `sourceModeTabs`는 §305 태스크
 * 쓰기 라우터의 입력이라, 죽은 id가 남으면 라우팅이 "그 탭은 소스 모드"라고 계속
 * 주장한다. §313 `staleContentTabs`도 같은 이유로 같은 규율을 받는다.
 * §392 `previewSourceTabs`(미리보기 ↔ 소스 토글 집합)도 같은 규율을 받는다.
 *
 * ‼️ 뺄 것이 없으면 **같은 참조**를 돌려준다: 새 배열은 use-source-mode의 `useMemo`가
 * Set을 다시 만들게 해 그 소비자들의 memo를 전부 깬다.
 */
function withoutClosedTabs(
  tabIds: string[],
  isClosed: (id: string) => boolean,
): string[] {
  return tabIds.some(isClosed) ? tabIds.filter((id) => !isClosed(id)) : tabIds;
}

export const useEditorStore = create<EditorState>((set, get) => ({
  activeTabId: null,
  tabs: [],
  mruOrder: [],
  currentSelection: "",
  contentRefreshKey: 0,
  contentRefreshMode: "fresh",
  contentRefreshPath: null,
  staleContentTabs: [],
  sourceEditedTabs: [],
  sourceModeTabs: [],
  previewSourceTabs: [],
  sourceBufferAccess: null,
  captureDropAccess: null,
  documentSurfaceAccess: null,

  setActiveTab: (tabId) => {
    set({ activeTabId: tabId });
    // §81 Auto-switch context when selecting a tab from a different vault
    const tab = get().tabs.find((t) => t.id === tabId);
    // ‼️ File tabs only. `openTab` backfills `contextId` from the active context for EVERY
    // tab, so a graph or plugin tab opened in vault A carries A's id — and selecting it later
    // switched the whole app back to A, replacing the file tree, for a tab that shows no vault
    // content at all. The backfill itself stays: it is also what makes `ContextTabBar` close
    // these tabs with their vault, and dropping it would leave an invisible orphan tab (the
    // tab bar only renders when a `rootPath` is set).
    if (isFileTab(tab) && contextSwitchNeeded(tab.contextId)) {
      // Dynamic import, deliberately: a static import of the service here would close
      // file.ts → editor.ts → vault-context-loader.ts → file.ts into a real, fully-static
      // 3-node cycle (the service needs useFileStore; closeFolder needs useEditorStore). This
      // edge is the one place we break that cycle — the fire-and-forget timing is unchanged
      // either way, since switchContext was never awaited here.
      import("../../services/vault-context-loader").then(
        ({ switchContext }) => {
          switchContext(tab.contextId);
        },
      );
    }
  },

  openTab: (tab, opts) =>
    set((state) => {
      const activate = opts?.activate !== false;
      // Only dedup on non-empty filePath to avoid untitled/graph collisions
      const existing = tab.filePath
        ? state.tabs.find((t) => t.filePath === tab.filePath)
        : undefined;
      if (existing) {
        if (!activate) return state;
        // §39 Touch MRU for existing tab
        const mruOrder = [
          existing.id,
          ...state.mruOrder.filter((id) => id !== existing.id),
        ];
        return { activeTabId: existing.id, mruOrder };
      }
      // §83 Auto-fill contextId from active context if empty
      const contextId =
        tab.contextId || useContextStore.getState().activeContextId || "";
      // §38 New tab always unpinned
      const newTab = { ...tab, contextId, isPinned: false };
      if (!activate) {
        // Nobody has used it yet: the back of the MRU order, not the front.
        return {
          tabs: [...state.tabs, newTab],
          mruOrder: [...state.mruOrder, newTab.id],
        };
      }
      // §39 New tab goes to front of MRU
      const mruOrder = [newTab.id, ...state.mruOrder];
      return {
        tabs: [...state.tabs, newTab],
        activeTabId: newTab.id,
        mruOrder,
      };
    }),

  closeTab: (tabId) => {
    // Capture info before mutation for §89 FileContext cleanup
    const stateBefore = get();
    const target = stateBefore.tabs.find((t) => t.id === tabId);

    set((state) => {
      // §38 Pinned tabs cannot be closed
      if (target?.isPinned) return state;

      const tabs = state.tabs.filter((t) => t.id !== tabId);
      const activeTabId =
        state.activeTabId === tabId
          ? (tabs[tabs.length - 1]?.id ?? null)
          : state.activeTabId;
      // §39 Remove closed tab from MRU
      const mruOrder = state.mruOrder.filter((id) => id !== tabId);
      const closed = (id: string) => id === tabId;
      const sourceModeTabs = withoutClosedTabs(state.sourceModeTabs, closed);
      const sourceEditedTabs = withoutClosedTabs(
        state.sourceEditedTabs,
        closed,
      );
      const staleContentTabs = withoutClosedTabs(
        state.staleContentTabs,
        closed,
      );
      const previewSourceTabs = withoutClosedTabs(
        state.previewSourceTabs,
        closed,
      );
      return {
        tabs,
        activeTabId,
        mruOrder,
        previewSourceTabs,
        sourceEditedTabs,
        sourceModeTabs,
        staleContentTabs,
      };
    });

    // 닫힌 탭의 원문 · dirty 기준 문서는 closed-tab-release.ts 가 탭 배열의 변화를 보고 내려놓는다(#798).

    // §89 Auto-remove FileContext when its last tab is closed
    if (target && !target.isPinned && target.contextId) {
      const contextStore = useContextStore.getState();
      const ctx = contextStore.contexts.find(
        (c) => c.id === target.contextId && c.contextType === "file",
      );
      if (ctx) {
        // ‼️ Count FILE tabs. A §89 FileContext exists to serve an open file, and the
        // backfilled `contextId` on a graph or plugin tab made this count 1 when the last real
        // file tab closed — leaking the context permanently, since nothing else removes it.
        const remainingTabs = get().tabs.filter(
          (t) => t.contextId === ctx.id && isFileTab(t),
        );
        if (remainingTabs.length === 0) {
          contextStore.removeContext(ctx.id).catch(() => {});
        }
      }
    }
  },

  // 동등성 관문(CLAUDE.md 규약) — 매 keystroke마다 도는 auto-save가
  // 이미 dirty인 탭에 같은 값을 계속 밀어넣으므로, 값이 그대로면 새 배열을
  // 만들지 않고 기존 state를 그대로 돌려준다.
  markSourceEdited: (tabId, edited) =>
    set((state) => {
      // 동등성 관문 — 소스 모드의 매 keystroke가 여기를 지난다.
      if (state.sourceEditedTabs.includes(tabId) === edited) return state;
      return {
        sourceEditedTabs: edited
          ? [...state.sourceEditedTabs, tabId]
          : state.sourceEditedTabs.filter((id) => id !== tabId),
      };
    }),

  markDirty: (tabId, dirty) =>
    set((state) => {
      const tab = state.tabs.find((t) => t.id === tabId);
      if (!tab || tab.isDirty === dirty) return state;
      // §392 spec 0071 D15 — a change the tab's editable viewer reported and no read has taken
      // is in no write: not in one that finished while it was reported, and in none at all when
      // the caller wrote nothing from the viewer (the close guard's background-tab save,
      // `saveDirtyTab`, and the conflict modal's merge apply in `AppDialogs.tsx`). Lowering
      // dirty here would leave a clean-looking tab holding unwritten text, which Cmd+W and quit
      // close without saving. The next read takes the change and the next save clears it.
      if (!dirty && hasPendingViewerEdit(tabId)) return state;
      return {
        tabs: state.tabs.map((t) =>
          t.id === tabId ? { ...t, isDirty: dirty } : t,
        ),
      };
    }),

  touchMru: (tabId) =>
    set((state) => {
      const filtered = state.mruOrder.filter((id) => id !== tabId);
      return { mruOrder: [tabId, ...filtered] };
    }),

  renameTab: (oldPath, newPath, newTitle) => {
    // §392 spec 0071 §6.6 — take a pending viewer change BEFORE the path moves: a new
    // extension no viewer claims puts the code surface up in the same render, and that surface
    // reads the buffer in render (D16).
    const renamed = new Set(
      get()
        .tabs.filter((t) => t.filePath === oldPath)
        .map((t) => t.id),
    );
    flushViewerEdits((mount) => renamed.has(mount.tabId));
    set((state) => ({
      tabs: state.tabs.map((t) =>
        t.filePath === oldPath
          ? { ...t, filePath: newPath, title: newTitle }
          : t,
      ),
    }));
  },

  renameDirInTabs: (oldDir, newDir) => {
    // issue 595: the boundary after the directory is the separator the
    // directory is spelled with — on Windows tab paths are joined with
    // `\`, and `oldDir + "/"` left every tab under the removed directory
    // on its old path; on Unix a `\` is a character of a name. A
    // directory rename changes no file's own name, so the title stays.
    const moves = (t: EditorTab) =>
      !!t.filePath &&
      (t.filePath === oldDir || isDescendantPath(t.filePath, oldDir));
    // §392 spec 0071 §6.6 — the same take as `renameTab`, for every tab under the directory.
    const moved = new Set(
      get()
        .tabs.filter(moves)
        .map((t) => t.id),
    );
    flushViewerEdits((mount) => moved.has(mount.tabId));
    set((state) => ({
      tabs: state.tabs.map((t) =>
        moves(t)
          ? { ...t, filePath: newDir + t.filePath.slice(oldDir.length) }
          : t,
      ),
    }));
  },

  reorderTab: (fromIndex, toIndex) =>
    set((state) => {
      const tabs = [...state.tabs];
      const pinnedCount = tabs.filter((t) => t.isPinned).length;
      const moving = tabs[fromIndex];
      if (!moving) return state;

      // §38 Clamp: pinned tabs stay in 0..pinnedCount-1, unpinned in pinnedCount..length-1
      let clampedTo = toIndex;
      if (moving.isPinned) {
        clampedTo = Math.max(0, Math.min(clampedTo, pinnedCount - 1));
      } else {
        clampedTo = Math.max(pinnedCount, Math.min(clampedTo, tabs.length - 1));
      }

      if (clampedTo === fromIndex) return state;
      const [moved] = tabs.splice(fromIndex, 1);
      tabs.splice(clampedTo, 0, moved);
      return { tabs };
    }),

  pinTab: (tabId) =>
    set((state) => {
      const idx = state.tabs.findIndex((t) => t.id === tabId);
      if (idx === -1 || state.tabs[idx].isPinned) return state;
      const tabs = [...state.tabs];
      const [tab] = tabs.splice(idx, 1);
      const pinned = { ...tab, isPinned: true };
      // Insert at end of pinned group
      const pinnedCount = tabs.filter((t) => t.isPinned).length;
      tabs.splice(pinnedCount, 0, pinned);
      return { tabs };
    }),

  unpinTab: (tabId) =>
    set((state) => {
      const idx = state.tabs.findIndex((t) => t.id === tabId);
      if (idx === -1 || !state.tabs[idx].isPinned) return state;
      const tabs = [...state.tabs];
      const [tab] = tabs.splice(idx, 1);
      const unpinned = { ...tab, isPinned: false };
      // Insert at start of unpinned group
      const pinnedCount = tabs.filter((t) => t.isPinned).length;
      tabs.splice(pinnedCount, 0, unpinned);
      return { tabs };
    }),

  togglePinTab: (tabId) => {
    const tab = get().tabs.find((t) => t.id === tabId);
    if (!tab) return;
    if (tab.isPinned) {
      get().unpinTab(tabId);
    } else {
      get().pinTab(tabId);
    }
  },

  closeOtherTabs: (tabId) =>
    get().closeTabsById(otherTabIds(get().tabs, tabId), tabId),

  closeTabsToRight: (tabId) =>
    get().closeTabsById(tabIdsToRight(get().tabs, tabId), tabId),

  closeTabsById: (ids, anchorId) =>
    set((state) => {
      // §38 Pinned tabs stay open whoever asked.
      const closedIds = new Set(
        state.tabs
          .filter((t) => !t.isPinned && ids.includes(t.id))
          .map((t) => t.id),
      );
      if (closedIds.size === 0) return state;
      const tabs = state.tabs.filter((t) => !closedIds.has(t.id));
      // The anchor can be gone by the time an asked close runs — Cmd+W still works while the
      // unsaved-changes modal is up (#798). The active tab then falls back as `closeTab`'s does.
      const anchor = tabs.some((t) => t.id === anchorId)
        ? anchorId
        : (tabs[tabs.length - 1]?.id ?? null);
      const activeTabId = closedIds.has(state.activeTabId ?? "")
        ? anchor
        : state.activeTabId;
      const mruOrder = state.mruOrder.filter((id) => !closedIds.has(id));
      const closed = (id: string) => closedIds.has(id);
      return {
        tabs,
        activeTabId,
        mruOrder,
        previewSourceTabs: withoutClosedTabs(state.previewSourceTabs, closed),
        sourceEditedTabs: withoutClosedTabs(state.sourceEditedTabs, closed),
        sourceModeTabs: withoutClosedTabs(state.sourceModeTabs, closed),
        staleContentTabs: withoutClosedTabs(state.staleContentTabs, closed),
      };
    }),

  setTabContexts: (assignments) =>
    set((state) => {
      // Equality gate: nothing to move, no new state root.
      if (
        !state.tabs.some((t) => {
          const next = assignments.get(t.id);
          return next !== undefined && next !== t.contextId;
        })
      ) {
        return state;
      }
      return {
        tabs: state.tabs.map((t) => {
          const next = assignments.get(t.id);
          return next === undefined || next === t.contextId
            ? t
            : { ...t, contextId: next };
        }),
      };
    }),

  rekeyTabsContext: (fromContextId, toContextId) =>
    set((state) => {
      if (fromContextId === toContextId) return state;
      if (!state.tabs.some((t) => t.contextId === fromContextId)) return state;
      return {
        tabs: state.tabs.map((t) =>
          t.contextId === fromContextId ? { ...t, contextId: toContextId } : t,
        ),
      };
    }),

  closeTabsForContexts: (contextIds) => {
    const doomed = get().tabs.filter((t) => contextIds.has(t.contextId));
    if (doomed.length === 0) return;
    const ids = new Set(doomed.map((t) => t.id));
    const closed = (id: string) => ids.has(id);

    // One transition for the whole set, like `closeAllTabs` — not one per tab.
    set((state) => {
      const tabs = state.tabs.filter((t) => !ids.has(t.id));
      return {
        tabs,
        activeTabId:
          state.activeTabId && ids.has(state.activeTabId)
            ? (tabs[tabs.length - 1]?.id ?? null)
            : state.activeTabId,
        mruOrder: state.mruOrder.filter((id) => !ids.has(id)),
        previewSourceTabs: withoutClosedTabs(state.previewSourceTabs, closed),
        sourceEditedTabs: withoutClosedTabs(state.sourceEditedTabs, closed),
        sourceModeTabs: withoutClosedTabs(state.sourceModeTabs, closed),
        staleContentTabs: withoutClosedTabs(state.staleContentTabs, closed),
      };
    });

    // No §89 FileContext sweep here: every doomed tab belongs to a context the caller is
    // removing outright. The dirty-detection cleanup is closed-tab-release.ts's (#798).
  },

  closeAllTabs: () =>
    set((state) => ({
      tabs: [],
      activeTabId: null,
      mruOrder: [],
      previewSourceTabs: withoutClosedTabs(state.previewSourceTabs, () => true),
      sourceEditedTabs: withoutClosedTabs(state.sourceEditedTabs, () => true),
      sourceModeTabs: withoutClosedTabs(state.sourceModeTabs, () => true),
      staleContentTabs: withoutClosedTabs(state.staleContentTabs, () => true),
    })),

  openGraphTab: () => {
    const { tabs, openTab: open, setActiveTab } = get();
    // Singleton: if graph tab already exists, just activate it
    const existing = tabs.find((t) => t.type === "graph");
    if (existing) {
      setActiveTab(existing.id);
      return;
    }
    open({
      contextId: "",
      id: crypto.randomUUID(),
      filePath: "",
      title: "Graph View",
      isDirty: false,
      isPinned: false,
      type: "graph",
    });
  },

  openPluginTab: (pluginId, title) => {
    const { tabs, openTab: open, setActiveTab } = get();
    // Singleton per plugin — NOT per type. The graph tab is one screen; this one is a
    // screen per plugin, so keying on `type` alone would show plugin A's detail under
    // plugin B's tab.
    const existing = tabs.find(
      (t) => t.type === "plugin" && t.pluginId === pluginId,
    );
    if (existing) {
      setActiveTab(existing.id);
      return;
    }
    open({
      contextId: "",
      id: crypto.randomUUID(),
      filePath: "",
      pluginId,
      title,
      isDirty: false,
      isPinned: false,
      type: "plugin",
    });
  },

  setTabTitle: (tabId, title) =>
    set((state) => ({
      tabs: state.tabs.map((t) => (t.id === tabId ? { ...t, title } : t)),
    })),

  // 동등성 관문(CLAUDE.md 규약) — ProseMirror selectionUpdate가 모든
  // 키 입력·커서 이동마다 이걸 부르고, 커서가 collapsed면 text는 항상 ""라
  // 값이 그대로일 때 새 root를 만들지 않는다.
  setCurrentSelection: (text) =>
    set((s) => (s.currentSelection === text ? s : { currentSelection: text })),

  // §392 The same equality gate as `setSourceModeForTab` below, for the same reason.
  setPreviewSourceForTab: (tabId, on) =>
    set((state) => {
      if (state.previewSourceTabs.includes(tabId) === on) return state;
      return {
        previewSourceTabs: on
          ? [...state.previewSourceTabs, tabId]
          : state.previewSourceTabs.filter((id) => id !== tabId),
      };
    }),

  // §287/§312 동등성 관문은 장식이 아니다. partial `set`은 값이 같아도 **새 root**를
  // 만들어 스토어 구독자 전부를 깨운다(CLAUDE.md 규약). 탭을 전환할 때마다 도는
  // "이 탭은 소스 모드가 아니다" 세팅이 그대로 앱 전역 리렌더가 된다.
  setSourceModeForTab: (tabId, on) =>
    set((state) => {
      if (state.sourceModeTabs.includes(tabId) === on) return state;
      return {
        sourceModeTabs: on
          ? [...state.sourceModeTabs, tabId]
          : state.sourceModeTabs.filter((id) => id !== tabId),
      };
    }),

  registerCaptureDropAccess: (access) =>
    set((state) =>
      state.captureDropAccess === access
        ? state
        : { captureDropAccess: access },
    ),

  registerSourceBufferAccess: (access) =>
    set((state) =>
      state.sourceBufferAccess === access
        ? state
        : { sourceBufferAccess: access },
    ),

  registerDocumentSurfaceAccess: (access) =>
    set((state) =>
      state.documentSurfaceAccess === access
        ? state
        : { documentSurfaceAccess: access },
    ),

  requestContentRefresh: (mode = "fresh", path = null) =>
    set((state) => ({
      contentRefreshKey: state.contentRefreshKey + 1,
      contentRefreshMode: mode,
      contentRefreshPath: path,
    })),

  markContentStale: (tabId) =>
    set((state) =>
      state.staleContentTabs.includes(tabId)
        ? state
        : { staleContentTabs: [...state.staleContentTabs, tabId] },
    ),

  clearContentStale: (tabId) =>
    set((state) =>
      state.staleContentTabs.includes(tabId)
        ? {
            staleContentTabs: state.staleContentTabs.filter(
              (id) => id !== tabId,
            ),
          }
        : state,
    ),

  getNextMruTab: (currentId, direction) => {
    const { mruOrder } = get();
    if (mruOrder.length <= 1) return null;
    const idx = mruOrder.indexOf(currentId);
    if (idx === -1) return null;
    if (direction === "forward") {
      return mruOrder[(idx + 1) % mruOrder.length];
    }
    return mruOrder[(idx - 1 + mruOrder.length) % mruOrder.length];
  },
}));
