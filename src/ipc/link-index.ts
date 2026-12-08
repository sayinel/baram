// §3.2 Link Index IPC commands
import { invoke } from "@tauri-apps/api/core";

import type {
  BacklinkEntry,
  IndexRescanAnswer,
  IndexStats,
  IndexSyncAnswer,
  IndexSyncPath,
  LinkGraph,
  NamespaceRenameResult,
  RenameResult,
  UnlinkedMention,
} from "./types";

export async function getBacklinks(filePath: string): Promise<BacklinkEntry[]> {
  return invoke<BacklinkEntry[]>("get_backlinks", { filePath });
}

export async function getLinkIndex(rootPath?: string): Promise<LinkGraph> {
  return invoke<LinkGraph>("get_link_index", { rootPath: rootPath ?? null });
}

// §34 Unlinked Mentions
export async function getUnlinkedMentions(
  filePath: string,
  rootPath: string,
): Promise<UnlinkedMention[]> {
  return invoke<UnlinkedMention[]>("get_unlinked_mentions", {
    filePath,
    rootPath,
  });
}

export async function refreshIndex(rootPath: string): Promise<IndexStats> {
  return invoke<IndexStats>("refresh_index", { rootPath });
}

// §30a Rename block ID with reference auto-update
export async function renameBlockId(
  filePath: string,
  oldId: string,
  newId: string,
): Promise<RenameResult> {
  return invoke<RenameResult>("rename_block_id", { filePath, oldId, newId });
}

// §33 Rename file with wikilink auto-update
export async function renameFileWithLinks(
  oldPath: string,
  newPath: string,
): Promise<RenameResult> {
  return invoke<RenameResult>("rename_file_with_links", { oldPath, newPath });
}

// §61 Rename namespace (directory) with relative wikilink auto-update
export async function renameNamespace(
  oldDir: string,
  newDir: string,
  rootPath: string,
): Promise<NamespaceRenameResult> {
  return invoke<NamespaceRenameResult>("rename_namespace", {
    oldDir,
    newDir,
    rootPath,
  });
}

export async function updateFileIndex(filePath: string): Promise<void> {
  return invoke<void>("update_file_index", { filePath });
}

/**
 * issue 824 The watcher at `root` lost events: watch `root` again on that watcher and rebuild
 * every link index it could have fed, or only those `paths` can reach when the notice named them.
 * Answers like `syncIndexPaths`, naming the contexts rebuilt, and with `retry` when a rebuild
 * failed in a way that may pass.
 */
export async function rescanIndex(
  root: string,
  paths?: string[],
): Promise<IndexRescanAnswer> {
  return invoke<IndexRescanAnswer>("rescan_index", {
    paths: paths ?? null,
    root,
  });
}

/**
 * §393 Bring the link index up to date with watcher-reported paths (spec 0072 §5.4). Resolves with
 * the ids of the contexts whose reads may have changed — what `useVaultChangeSync` announces —
 * whether the link index changed, and which notes' text may have.
 */
export async function syncIndexPaths(
  paths: IndexSyncPath[],
): Promise<IndexSyncAnswer> {
  return invoke<IndexSyncAnswer>("sync_index_paths", { paths });
}
