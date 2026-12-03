// §33 Inline rename with wikilink auto-update
import { useCallback, useState } from "react";

import type {
  MovedFile,
  NamespaceRenameResult,
  RenameResult,
} from "../../../ipc/types";
import type { FileEntry } from "../../../stores/file/file";

import { type Locale, t } from "../../../i18n";
import {
  readFile,
  refreshIndex,
  renameFileWithLinks,
  renameNamespace,
} from "../../../ipc/invoke";
import {
  beginFileOperation,
  notifyRenamed,
} from "../../../plugins/file-decorations/operation-notices";
import { useEditorStore } from "../../../stores/editor/editor";
import { useLinkStore } from "../../../stores/editor/link";
import { useFileStore } from "../../../stores/file/file";
import { useSettingsStore } from "../../../stores/settings/store";
import { useUIStore } from "../../../stores/ui/ui";
import { logger } from "../../../utils/logger";
import { lastPathSegment } from "../../../utils/path-utils";
import {
  followDiskIfChanged,
  syncCleanSurfacesAfterReferrerRewrite,
} from "../../../utils/tasks/sync-open-surfaces";

interface UseFileTreeRenameReturn {
  handleCancelRename: () => void;
  handleConfirmRename: (oldPath: string, newName: string) => Promise<void>;
  handleStartRename: (path: string) => void;
  renamingPath: null | string;
  setRenamingPath: (path: null | string) => void;
}

export function useFileTreeRename(
  treeRef: React.RefObject<HTMLDivElement | null>,
): UseFileTreeRenameReturn {
  const [renamingPath, setRenamingPath] = useState<null | string>(null);
  const fileTree = useFileStore((s) => s.fileTree);
  const rootPath = useFileStore((s) => s.rootPath);
  const renameFileEntry = useFileStore((s) => s.renameFileEntry);
  const renameTab = useEditorStore((s) => s.renameTab);

  const handleStartRename = useCallback(
    (path: string): void => setRenamingPath(path),
    [],
  );

  const handleCancelRename = useCallback((): void => {
    setRenamingPath(null);
    treeRef.current?.focus();
  }, [treeRef]);

  const handleConfirmRename = useCallback(
    async (oldPath: string, newName: string): Promise<void> => {
      setRenamingPath(null);
      treeRef.current?.focus();
      // The tree's entry for this path knows its name and whether it is a
      // directory. issue 595: the name is NOT what follows the last `/` —
      // on Windows the tree's paths are joined with `\`, and splitting on
      // `/` made the whole path the name and `newPath` the bare new name,
      // which the backend refused as a destination outside the vault.
      // Only the last name changes, so `newPath` keeps whatever separator
      // the tree used. A path the tree no longer knows (replaced under an
      // open rename) is split the way it is spelled, not on `/` alone.
      const entry = findEntry(fileTree, oldPath);
      const oldName = entry?.name ?? lastPathSegment(oldPath);
      if (newName === oldName || !newName.trim()) return;
      const newPath =
        oldPath.substring(0, oldPath.length - oldName.length) + newName;
      const isDir = entry?.isDir ?? false;

      // §61 Namespace rename (directory + relative wikilink updates) vs single
      // file rename. One decision, read three times below — it used to be two
      // near-identical branches, which is how the try grew to cover both the
      // IPC call and the local state updates.
      const isNamespaceRename = isDir && !!rootPath;

      // §395 spec 0074 D12 — the vault:changed of every context holding either
      // path waits until this rename has told plugins. Raised as the first
      // statement of the try whose finally releases it, so nothing thrown
      // between here and the IPC leaves it raised. The files a PDF's rename
      // carries along (`moved`) are known only from the IPC's result, but the
      // backend carries them only under the root of a directory context
      // holding the PDF (`carry_pdf_highlights`), so every context holding one
      // holds the PDF too and is held here — except one registered at or
      // inside that root's `highlights/` or `.baram/` that does not hold the
      // PDF, whose vault:changed is then not held.
      let release: (() => void) | undefined;
      try {
        release = beginFileOperation([oldPath, newPath]);
        // issue 263: ONLY the IPC call belongs inside the try whose catch says
        // the rename failed. A throw from here means nothing happened on disk,
        // and that is the only case in which "Rename failed" is true.
        let result: NamespaceRenameResult | RenameResult;
        try {
          result = isNamespaceRename
            ? await renameNamespace(oldPath, newPath, rootPath)
            : await renameFileWithLinks(oldPath, newPath);
        } catch (err) {
          logger.error("[FileTree] Rename failed:", err);
          // issue 263: the backend now refuses a rename it cannot complete (the
          // link index is still being built, the file is outside every context)
          // instead of renaming and leaving references stale. The reason has to
          // reach the user, not only the log — the tree simply keeps the old
          // name otherwise.
          const { locale } = useSettingsStore.getState();
          useUIStore.getState().showToast(
            t("fileTree.rename.failed.toast", locale as Locale, {
              message: String(err),
            }),
            "error",
          );
          return;
        }

        // The file is already renamed on disk by now. Reporting a local-state
        // failure as "Rename failed" would tell the user the opposite of what
        // happened, so this half only logs.
        let referrersHeldBack = 0;
        // issue 678: the renamed note is counted apart from the referrers. Its
        // tab is the one the person is looking at, so "reload it to see the new
        // name" would tell them to throw away the edit they are making.
        let renamedNoteHeldBack = false;
        try {
          // §395 spec 0074 D10 — the `notifyRenamed` in each branch of this if
          // runs after its `renameFileEntry` and the tab re-key that follows
          // it, in the tree update's synchronous span, before the first await
          // below: a row re-mounted under the new path finds its decoration
          // already there, and a trusted plugin's `file:rename` handler finds
          // the tabs already on the new path. The branch taken decides
          // `isDir`: `renameNamespace` moved a folder, `renameFileWithLinks`
          // files — the renamed one and each one it carried along, every one
          // an in-app rename plugins hear of.
          if (isNamespaceRename) {
            renameFileEntry(oldPath, newPath, newName);
            useEditorStore.getState().renameDirInTabs(oldPath, newPath);
            notifyRenamed(oldPath, newPath, true);
          } else {
            // The renamed file, then §33 every file the rename carried along
            // (`moved`: a PDF's highlight note and sidecar) — each followed the
            // same way, or a tab left on the old path writes the file back
            // there on its next save (`writeFile` creates a missing file).
            const files: MovedFile[] = [
              { from: oldPath, to: newPath },
              ...("moved" in result ? result.moved : []),
            ];
            for (const { from, to } of files) {
              const name = to === newPath ? newName : lastPathSegment(to);
              renameFileEntry(from, to, name);
              renameTab(from, to, name);
              notifyRenamed(from, to, false);
            }
          }
          // Each moved file's cached content is already under its new path:
          // `renameFileEntry` re-keys openFiles (`rekeyOpenFilesPrefix`,
          // stores/file/file-tree-ops.ts). Read the map after it.
          const { openFiles } = useFileStore.getState();
          // The files the backend rewrote — referrers, and since issue 678 the
          // renamed note itself under its NEW path (re-keyed above, so it is
          // found here): every CLEAN open surface of each follows the disk
          // (issue 594); one with unsaved work keeps its edits and takes the
          // conflict path, as for any external write.
          for (const updatedFile of result.updatedFiles) {
            if (openFiles.has(updatedFile)) {
              try {
                const newContent = await readFile(updatedFile);
                if (
                  !syncCleanSurfacesAfterReferrerRewrite(
                    updatedFile,
                    newContent,
                  )
                ) {
                  if (updatedFile === newPath) renamedNoteHeldBack = true;
                  else referrersHeldBack += 1;
                }
              } catch {
                /* ignore */
              }
            }
          }
          // #838 The files the rename left — the renamed note among them, under its new path,
          // when its own rewrite was refused: one may have changed meanwhile, and the tab now on
          // the new path may never hear that change. Each follows the disk where it differs.
          for (const path of result.skippedFiles) {
            await followDiskIfChanged(path);
          }
          useLinkStore.getState().invalidate();
        } catch (err) {
          logger.error(
            "[FileTree] Rename committed, local state update failed:",
            err,
          );
        }

        // issue 594: what the backend could not finish AFTER the move is in the
        // result, not in an `Err` — and it has to reach the user the same way a
        // refusal does. Warnings, not errors: the rename itself is done.
        reportPostRenameOutcomes(
          result,
          isNamespaceRename ? rootPath : null,
          referrersHeldBack,
          renamedNoteHeldBack,
        );
      } finally {
        release?.();
      }
    },
    [treeRef, renameFileEntry, renameTab, fileTree, rootPath],
  );

  return {
    renamingPath,
    setRenamingPath,
    handleStartRename,
    handleCancelRename,
    handleConfirmRename,
  };
}

/** The tree entry at `path`, at any depth, or undefined. */
function findEntry(entries: FileEntry[], path: string): FileEntry | undefined {
  for (const e of entries) {
    if (e.path === path) return e;
    if (e.isDir && e.children) {
      const found = findEntry(e.children, path);
      if (found) return found;
    }
  }
  return undefined;
}

/**
 * issue 594: a rename's result names the referring files it could not rewrite
 * (their links still say the old name), for a directory the files it could
 * not even read, and whether the link index was rebuilt. None of that is an
 * `Err` — the files have moved — so it arrives here, as ONE warning the user
 * can act on: the UI store holds a single toast, so two calls would show only
 * the second. A dropped index gets one rebuild attempt right away; if the
 * context was removed meanwhile that attempt is refused, which only the log
 * needs to know.
 */
function reportPostRenameOutcomes(
  result: NamespaceRenameResult | RenameResult,
  rebuildRoot: null | string,
  referrersHeldBack: number,
  renamedNoteHeldBack = false,
): void {
  const { locale } = useSettingsStore.getState();
  const sentences: string[] = [];
  // issue 678: the renamed note's own links were rewritten on disk, but the
  // tab holding it has unsaved work, so the buffer still says the old name
  // and saving it writes that back. Telling the person to reload would cost
  // them the edit; telling them what a save will do lets them choose.
  if (renamedNoteHeldBack) {
    sentences.push(t("fileTree.rename.selfUnsaved.toast", locale as Locale));
  }
  if (referrersHeldBack > 0) {
    sentences.push(
      t("fileTree.rename.referrersUnsaved.toast", locale as Locale, {
        count: String(referrersHeldBack),
      }),
    );
  }
  if (result.skippedFiles.length > 0) {
    logger.warn(
      "[FileTree] Renamed, but these files may still link to the old name:",
      result.skippedFiles,
    );
    sentences.push(
      t("fileTree.rename.skipped.toast", locale as Locale, {
        count: String(result.skippedFiles.length),
      }),
    );
  }
  if ("uncheckedFiles" in result && result.uncheckedFiles.length > 0) {
    logger.warn(
      "[FileTree] Directory renamed, but these files could not be read, so their links were not checked:",
      result.uncheckedFiles,
    );
    sentences.push(
      t("fileTree.rename.unchecked.toast", locale as Locale, {
        count: String(result.uncheckedFiles.length),
      }),
    );
  }
  if (
    rebuildRoot !== null &&
    "indexRebuilt" in result &&
    !result.indexRebuilt
  ) {
    logger.warn(
      "[FileTree] Directory renamed, but the link index was not rebuilt; requesting a rebuild",
    );
    sentences.push(
      t("fileTree.rename.indexNotRebuilt.toast", locale as Locale),
    );
    refreshIndex(rebuildRoot).catch((err: unknown) => {
      logger.warn("[FileTree] Link index rebuild after rename refused:", err);
    });
  }
  if (sentences.length > 0) {
    useUIStore.getState().showToast(sentences.join(" "), "warning");
  }
}
