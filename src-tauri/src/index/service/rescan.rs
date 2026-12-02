//! issue 824 Recover the link index after the file watcher lost events (§393).
//!
//! When the OS drops watcher events — FSEvents `MustScanSubDirs`, an inotify queue overflow, a
//! Windows buffer overflow — `fs::start_watching` sends one `file:rescan` naming its watch root,
//! and the frontend batcher answers it with `rescan_index`. What was lost cannot be narrowed,
//! so every index the watcher could have fed is rebuilt from the disk: each directory context
//! overlapping the watch root, in either direction (`ContextManager::directory_contexts_overlapping`
//! — a vault root watches its nested registrations, and an out-of-vault tab's parent folder can
//! hold a vault).
//!
//! A rebuild, not `sync`'s folder `refill`: a refill removes and re-adds each note through
//! `remove_file`, which walks the index's maps, so refilling a whole vault can cost more than a
//! build; `rebuild_and_publish` reads once and replays the mutations that landed while it read.
//! It runs with `coalesce: false`: a build that was already reading when the events were lost
//! may have read before them, so publishing its result would keep what they missed.
//!
//! Only contexts with a live index are rebuilt, under the spelling that index was built from
//! (`LinkIndexState::build_root`). After waiting for any build in flight, the rescan leaves a
//! context with no live index to its next build, which reads the disk after the loss. A first
//! build still reading when the loss is reported has no live index yet but may have read before
//! the loss, so the rescan first waits for the key's build lock: once that build has published,
//! it is rebuilt over like any other.

use super::build::{prepare_index_build, rebuild_and_publish};
use super::state::LinkIndexState;
use super::sync::SyncAnswer;
use crate::context::ContextManager;

/// See the module doc. The answer names the contexts rebuilt — what `useVaultChangeSync`
/// announces — with `links_changed` and `tree_changed` set when there is one: a rebuild can
/// change any link and any note, and names none (`notes` stays empty, like a folder refill).
/// A context whose rebuild fails is logged and left out; the others still answer.
pub(crate) async fn rescan_index_inner(
    state: &LinkIndexState,
    ctx_mgr: &ContextManager,
    watch_root: &str,
) -> Result<SyncAnswer, String> {
    let mut rebuilt = Vec::new();
    for ctx in ctx_mgr.directory_contexts_overlapping(watch_root).await {
        let key = ctx.info.path.as_str();
        drop(state.build_lock(key).await.lock().await);
        let Some(spelling) = state.build_root(key).await else {
            continue;
        };
        let built = match prepare_index_build(state, ctx_mgr, key).await {
            Ok(target) => rebuild_and_publish(state, &target, &spelling, false).await,
            Err(e) => Err(e),
        };
        match built {
            Ok(_) => rebuilt.push(ctx.info.id.clone()),
            Err(e) => log::warn!("issue 824 rescan of {key} after lost watcher events: {e}"),
        }
    }
    rebuilt.sort();
    let any = !rebuilt.is_empty();
    Ok(SyncAnswer {
        contexts: rebuilt,
        links_changed: any,
        notes: Vec::new(),
        tree_changed: any,
    })
}
