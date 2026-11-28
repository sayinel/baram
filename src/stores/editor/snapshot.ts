import type { DiffResult, SnapshotEntry } from "../../ipc/types";

// §71 스냅샷 상태 관리 스토어
import { create } from "zustand";

import {
  createSnapshot,
  deleteSnapshot,
  getFileHistory,
  getSnapshotDiff,
  listSnapshots,
  readFile,
  restoreSnapshot,
} from "../../ipc/invoke";
import { useFileStore } from "../file/file";
import { useEditorStore } from "./editor";

interface SnapshotState {
  // Diff
  activeDiff: null | { diff: DiffResult; filePath: string };
  clearFileHistory: () => void;
  closeDiff: () => void;

  // Creating
  creating: boolean;
  deselectAllFiles: () => void;

  diffLoading: boolean;
  error: null | string;

  fileHistory: SnapshotEntry[];
  // File history mode
  fileHistoryPath: null | string;
  // Vault the current file history belongs to — guards against cross-vault staleness
  fileHistoryVault: null | string;

  loadDiff: (
    vaultPath: string,
    snapshotId: string,
    filePath: string,
  ) => Promise<void>;
  loadFileHistory: (vaultPath: string, filePath: string) => Promise<void>;

  loading: boolean;

  // Actions
  loadSnapshots: (vaultPath: string) => Promise<void>;
  markPendingAutoSnapshot: () => void;
  // Auto-snapshot dirty gate (§71)
  pendingAutoSnapshot: boolean;
  performAutoSnapshot: (vaultPath: string) => Promise<void>;
  performCreate: (vaultPath: string, label?: string) => Promise<string>;
  performDelete: (vaultPath: string, snapshotId: string) => Promise<void>;
  performRestore: (
    vaultPath: string,
    snapshotId: string,
    files?: string[],
  ) => Promise<void>;
  restoreMessage: null | string;
  // Restore
  restoring: boolean;
  selectAllFiles: () => void;
  selectedFiles: string[];
  // Selected snapshot
  selectedSnapshotId: null | string;
  selectSnapshot: (id: null | string) => void;
  // List
  snapshots: SnapshotEntry[];
  toggleFileSelection: (filePath: string) => void;
}

export const useSnapshotStore = create<SnapshotState>((set, get) => ({
  snapshots: [],
  loading: false,
  error: null,
  selectedSnapshotId: null,
  selectedFiles: [],
  activeDiff: null,
  diffLoading: false,
  fileHistoryPath: null,
  fileHistoryVault: null,
  fileHistory: [],
  restoring: false,
  restoreMessage: null,
  creating: false,
  pendingAutoSnapshot: false,

  loadSnapshots: async (vaultPath) => {
    set({ loading: true, error: null });
    try {
      const snapshots = await listSnapshots(vaultPath);
      set({ snapshots, loading: false });
    } catch (e) {
      set({ error: String(e), loading: false });
    }
  },

  selectSnapshot: (id) => {
    set({
      selectedSnapshotId: id,
      selectedFiles: [],
      activeDiff: null,
      restoreMessage: null,
    });
  },

  toggleFileSelection: (filePath) => {
    const { selectedFiles } = get();
    if (selectedFiles.includes(filePath)) {
      set({ selectedFiles: selectedFiles.filter((f) => f !== filePath) });
    } else {
      set({ selectedFiles: [...selectedFiles, filePath] });
    }
  },

  selectAllFiles: () => {
    const { selectedSnapshotId, snapshots } = get();
    const snap = snapshots.find((s) => s.id === selectedSnapshotId);
    if (snap) {
      set({ selectedFiles: snap.files.map((f) => f.path) });
    }
  },

  deselectAllFiles: () => set({ selectedFiles: [] }),

  loadDiff: async (vaultPath, snapshotId, filePath) => {
    set({ diffLoading: true });
    try {
      const diff = await getSnapshotDiff(vaultPath, snapshotId, filePath);
      set({ activeDiff: { filePath, diff }, diffLoading: false });
    } catch (e) {
      set({ diffLoading: false, error: String(e) });
    }
  },

  closeDiff: () => set({ activeDiff: null }),

  performRestore: async (vaultPath, snapshotId, files) => {
    set({ restoring: true, error: null, restoreMessage: null });
    try {
      await restoreSnapshot(vaultPath, snapshotId, files);

      // §71 Re-read restored files that are currently open in the editor, and make the tabs that show
      // them as a document show the restored text, clean: the active tab is rebuilt from it now, a
      // background tab reads it when it comes back. Decided per file, right after `openFiles` takes the
      // text, as the conflict merge's apply does (`applyConflictMerge`): a tab left during a later read,
      // unless it is a keep-alive tab, puts its own text in `openFiles` (`save-outgoing-tab.ts`). A tab
      // in source mode keeps the text of its source buffer — unlike the merge's apply, the restore does
      // not replace a source buffer.
      //
      // Nothing else does this for the restore. The watcher may report the restore's write, but on
      // macOS the restored file keeps the mtime of the snapshot's copy (`std::fs::copy`, measured
      // 2026-11-29), older than a save made after the snapshot, and the watcher drops a change no newer
      // than the last save or reload recorded for the file (`lastSaveMtime`) as the echo of that write
      // (`use-file-watcher.ts`).
      const restoredPaths =
        files ??
        get()
          .snapshots.find((s) => s.id === snapshotId)
          ?.files.map((f) => f.path) ??
        [];
      const { openFiles } = useFileStore.getState();

      for (const relPath of restoredPaths) {
        const fullPath = vaultPath + "/" + relPath;
        if (!openFiles.has(fullPath)) continue;
        try {
          const content = await readFile(fullPath);
          const editorStore = useEditorStore.getState();
          const shown = editorStore.tabs.filter((t) => t.filePath === fullPath);
          // §3.5 A tab closed during the read has released this file (#798); putting it back
          // would leave an entry no close releases.
          if (shown.length === 0) continue;
          useFileStore.getState().setFileContent(fullPath, content);
          for (const tab of shown) {
            // Clear dirty flag so auto-save doesn't overwrite the restored file
            editorStore.markDirty(tab.id, false);
            if (tab.id === editorStore.activeTabId) {
              // The refresh rebuilds the active tab only, from its file's `openFiles` text, so it
              // names this file (`contentRefreshPath`). It named none, and was asked whenever an open
              // file was re-read: restoring another file rebuilt the active tab from its own text,
              // which lacks what was typed since the tab was last saved or left — the typing went off
              // the screen, the tab stayed dirty, and the save it had armed wrote the file without it.
              // `"reload"`: the text is the file as just read, so the rebuilt document is the tab's
              // saved state (`contentRefreshMode`). Left on the baseline from before the restore, an
              // edit that brought that document back read as no change and was never saved.
              editorStore.requestContentRefresh("reload", fullPath);
            } else {
              // A background tab not marked stale comes back to the document it held when it was left —
              // the one from before the restore, which its next save wrote over the restored file.
              editorStore.markContentStale(tab.id);
            }
          }
        } catch {
          // file may have been deleted in snapshot; ignore
        }
      }

      // Reload snapshots after restore (a new auto-snapshot was created)
      await get().loadSnapshots(vaultPath);

      // §71 File history mode: the pre-restore backup snapshot must show up,
      // and any open diff is now stale (it would show the inverse of what
      // just happened) — reload history + close the diff.
      if (get().fileHistoryPath) {
        await get().loadFileHistory(vaultPath, get().fileHistoryPath!);
        set({ activeDiff: null });
      }

      const fileCount = restoredPaths.length;
      const msg = `Restored ${fileCount} file${fileCount !== 1 ? "s" : ""}`;
      set({ restoring: false, selectedFiles: [], restoreMessage: msg });
    } catch (e) {
      set({ restoring: false, error: String(e) });
    }
  },

  performCreate: async (vaultPath, label) => {
    set({ creating: true, error: null });
    try {
      const id = await createSnapshot(vaultPath, "manual", label);
      await get().loadSnapshots(vaultPath);
      set({ creating: false });
      return id;
    } catch (e) {
      set({ creating: false, error: String(e) });
      throw e;
    }
  },

  markPendingAutoSnapshot: () => {
    if (!get().pendingAutoSnapshot) set({ pendingAutoSnapshot: true });
  },

  performAutoSnapshot: async (vaultPath) => {
    if (!get().pendingAutoSnapshot) return;
    set({ pendingAutoSnapshot: false });
    try {
      await createSnapshot(vaultPath, "auto", undefined);
      await get().loadSnapshots(vaultPath);
    } catch (e) {
      // re-arm so the next tick retries; surface the error
      set({ pendingAutoSnapshot: true, error: String(e) });
    }
  },

  performDelete: async (vaultPath, snapshotId) => {
    set({ error: null });
    try {
      await deleteSnapshot(vaultPath, snapshotId);
      const { selectedSnapshotId } = get();
      if (selectedSnapshotId === snapshotId) {
        set({ selectedSnapshotId: null, selectedFiles: [], activeDiff: null });
      }
      await get().loadSnapshots(vaultPath);
    } catch (e) {
      set({ error: String(e) });
    }
  },

  loadFileHistory: async (vaultPath, filePath) => {
    set({
      loading: true,
      error: null,
      fileHistoryPath: filePath,
      fileHistoryVault: vaultPath,
    });
    try {
      const fileHistory = await getFileHistory(vaultPath, filePath);
      set({ fileHistory, loading: false });
    } catch (e) {
      set({ error: String(e), loading: false });
    }
  },

  clearFileHistory: () =>
    set({ fileHistoryPath: null, fileHistoryVault: null, fileHistory: [] }),
}));
