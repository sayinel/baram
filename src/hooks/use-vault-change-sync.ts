// §393 Keep the link index in step with the vault, and announce `vault:changed` (spec 0072 §6).
//
// Hears the same three watcher events as `useFileWatcher` and `useTaskWatcher`, on its own (it
// shares neither's state), and `file:rescan` (issue 824), which only it hears: the watcher at a
// root lost events, so that root is read again, where the notice's paths say when it named them. Mounted in `useEditorFeatures`, which only the
// main window runs — `AppRoot` routes a file-mode window to `FileEditorLayout` — so one window
// syncs.
import { useEffect } from "react";

import { listen } from "@tauri-apps/api/event";
import type { UnlistenFn } from "@tauri-apps/api/event";

import type { IndexSyncAnswer } from "../ipc/types";

import { rescanIndex, syncIndexPaths } from "../ipc/invoke";
import {
  announceNoteChanges,
  announceUnnamedNoteChanges,
} from "../services/note-changes";
import {
  createVaultChangeBatcher,
  type VaultEventKind,
} from "../services/vault-change-batcher";
import { publishVaultChange } from "../services/vault-changes";
import { useLinkStore } from "../stores/editor/link";
import { logger } from "../utils/logger";

export function useVaultChangeSync(): void {
  useEffect(() => {
    const batcher = createVaultChangeBatcher({
      onSynced: announce,
      rescan: rescanIndex,
      sync: syncIndexPaths,
    });
    const hear =
      (kind: VaultEventKind) => (event: { payload: { path: string } }) =>
        batcher.touch(event.payload.path, kind);
    const unlistens: UnlistenFn[] = [];
    let cancelled = false;
    void (async () => {
      const results = await Promise.allSettled([
        listen<{ path: string }>("file:changed", hear("changed")),
        listen<{ path: string }>("file:created", hear("created")),
        listen<{ path: string }>("file:deleted", hear("deleted")),
        listen<{ paths?: string[]; root: string }>("file:rescan", (event) =>
          batcher.rescan(event.payload.root, event.payload.paths),
        ),
      ]);
      const fns = results.flatMap((r) =>
        r.status === "fulfilled" ? [r.value] : [],
      );
      const failed = results.length - fns.length;
      if (failed > 0) {
        logger.warn(
          "[vault-sync] watcher listen failed; sync stopped",
          results,
        );
      }
      if (cancelled || failed > 0) {
        fns.forEach((f) => f());
        return;
      }
      unlistens.push(...fns);
    })();
    return () => {
      cancelled = true;
      unlistens.forEach((f) => f());
      batcher.dispose();
    };
  }, []);
}

/**
 * Plugins hear `vault:changed` for each context the answer names — tags, tasks and search read the
 * disk whatever the links. The backlinks panel and the graph re-read on `indexVersion` only when the
 * link index changed: the watcher's echo of an auto-save finds the index as the save left it, and
 * `useAutoSave` already invalidated after `updateFileIndex`. §34 A reader of the notes' text hears
 * at most one announcement per batch (`note-changes.ts`): unnamed takes in whatever the batch named.
 */
function announce({
  contexts,
  linksChanged,
  notes,
  treeChanged,
}: IndexSyncAnswer): void {
  if (linksChanged) useLinkStore.getState().invalidate();
  if (treeChanged) announceUnnamedNoteChanges();
  else announceNoteChanges(notes);
  contexts.forEach(publishVaultChange);
}
