// §29 인덱스 IPC 커맨드 — 백링크 조회, 인덱스 빌드/갱신
// §33 파일 이름 변경 시 wikilink 자동 갱신
//
// A thin IPC layer (§3.2): every wrapper here hands its arguments to
// `crate::index::service` and returns what it gets back. The link index itself
// — the per-context slot map, the build/publish state machine, the key
// derivation and the renames — lives in `index/service/mod.rs`, whose header
// carries the design (issue 263) and the invariants it rests on. A new command
// belongs here; new behaviour belongs there.

use crate::context::ContextManager;
use crate::index::service::{
    get_backlinks_inner, get_link_index_inner, refresh_index_inner, rename_block_id_inner,
    rename_file_with_links_inner, rename_namespace_inner, require_registered_root,
    rescan_index_inner, sync_index_paths_inner, update_file_index_inner, LinkIndexState,
    NamespaceRenameResult, RenameResult, RescanAnswer, SyncAnswer, SyncPath,
};
use crate::index::{
    find_unlinked_mentions, BacklinkResult, IndexStats, LinkGraph, UnlinkedMentionResult,
};
use tauri::State;

#[tauri::command]
pub async fn get_backlinks(
    file_path: String,
    state: State<'_, LinkIndexState>,
    ctx_mgr: State<'_, ContextManager>,
) -> Result<Vec<BacklinkResult>, String> {
    get_backlinks_inner(&state, &ctx_mgr, &file_path).await
}

#[tauri::command]
pub async fn get_link_index(
    root_path: Option<String>,
    state: State<'_, LinkIndexState>,
    ctx_mgr: State<'_, ContextManager>,
) -> Result<LinkGraph, String> {
    get_link_index_inner(&state, &ctx_mgr, root_path).await
}

#[tauri::command]
pub async fn refresh_index(
    root_path: String,
    state: State<'_, LinkIndexState>,
    ctx_mgr: State<'_, ContextManager>,
) -> Result<IndexStats, String> {
    refresh_index_inner(&state, &ctx_mgr, &root_path).await
}

#[tauri::command]
pub async fn update_file_index(
    file_path: String,
    state: State<'_, LinkIndexState>,
    ctx_mgr: State<'_, ContextManager>,
) -> Result<(), String> {
    update_file_index_inner(&state, &ctx_mgr, &file_path).await
}

/// issue 824 Recover the link index after the watcher at `root` lost events (`file:rescan`):
/// watch `root` again (`fs_cmd::rewatch`), then rebuild every index it could have fed
/// (`rescan_index_inner`), or, when the notice named `paths`, every index they can reach. The
/// watch comes first — inotify gives a folder created during a queue overflow no watch, and a
/// Windows watch can end after one — so the rebuild reads a tree whose later changes are heard
/// again; if it fails, nothing is rebuilt and the error goes back for the batcher to retry. A
/// notice with paths comes from FSEvents, where watching the same path again changes nothing
/// (`rewatch`), so one that reaches no index costs no more than that. Answers like
/// `sync_index_paths`, for `useVaultChangeSync` to announce, and says whether a rebuild failed
/// in a way that may pass (`RescanAnswer::retry`), for the batcher to ask again. The watch runs
/// on a blocking thread: on Linux it walks the tree while holding the watcher lock.
#[tauri::command]
pub async fn rescan_index(
    root: String,
    paths: Option<Vec<String>>,
    app_handle: tauri::AppHandle,
    state: State<'_, LinkIndexState>,
    ctx_mgr: State<'_, ContextManager>,
) -> Result<RescanAnswer, String> {
    use tauri::Manager;
    let watched = root.clone();
    tokio::task::spawn_blocking(move || {
        let watchers = app_handle.state::<crate::WatcherState>();
        crate::commands::fs_cmd::rewatch(&watched, watchers.inner())
    })
    .await
    .map_err(|e| e.to_string())??;
    rescan_index_inner(&state, &ctx_mgr, &root, paths.as_deref()).await
}

/// §393 Bring the link index up to date with paths the file watcher reported, and say which
/// contexts' reads may have changed and whether the link index did (spec 0072 §5.4,
/// `SyncAnswer`). The frontend batches the watcher's events (`use-vault-change-sync`),
/// announces `vault:changed` for each id in `contexts`, refreshes the link readers only when
/// `linksChanged`, and tells the unlinked-mention search from `notes` and `treeChanged` (§34).
#[tauri::command]
pub async fn sync_index_paths(
    paths: Vec<SyncPath>,
    state: State<'_, LinkIndexState>,
    ctx_mgr: State<'_, ContextManager>,
) -> Result<SyncAnswer, String> {
    sync_index_paths_inner(&state, &ctx_mgr, &paths).await
}

/// §34 Find unlinked mentions — text occurrences of a file's name in other files
#[tauri::command]
pub async fn get_unlinked_mentions(
    file_path: String,
    root_path: String,
    ctx_mgr: State<'_, ContextManager>,
) -> Result<Vec<UnlinkedMentionResult>, String> {
    // The one command here that walks a directory the webview names without
    // touching the index: it still may not walk outside a registered context.
    require_registered_root(&ctx_mgr, &root_path).await?;
    find_unlinked_mentions(&file_path, &root_path)
        .await
        .map_err(|e| e.to_string())
}

/// §33 Rename a file and update all wikilinks that reference it
#[tauri::command]
pub async fn rename_file_with_links(
    old_path: String,
    new_path: String,
    state: State<'_, LinkIndexState>,
    ctx_mgr: State<'_, ContextManager>,
) -> Result<RenameResult, String> {
    rename_file_with_links_inner(&state, &ctx_mgr, &old_path, &new_path).await
}

/// §30a Rename a block ID and update all references in other files
#[tauri::command]
pub async fn rename_block_id(
    file_path: String,
    old_id: String,
    new_id: String,
    state: State<'_, LinkIndexState>,
    ctx_mgr: State<'_, ContextManager>,
) -> Result<RenameResult, String> {
    rename_block_id_inner(&state, &ctx_mgr, &file_path, &old_id, &new_id).await
}

/// §61 Rename a directory (namespace) and update all relative wikilinks that reference it
#[tauri::command]
pub async fn rename_namespace(
    old_dir: String,
    new_dir: String,
    root_path: String,
    state: State<'_, LinkIndexState>,
    ctx_mgr: State<'_, ContextManager>,
) -> Result<NamespaceRenameResult, String> {
    rename_namespace_inner(&state, &ctx_mgr, &old_dir, &new_dir, &root_path).await
}
