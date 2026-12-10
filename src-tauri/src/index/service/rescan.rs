//! issue 824 Recover the link index after the file watcher lost events (§393).
//!
//! When the OS drops watcher events — FSEvents `MustScanSubDirs`, an inotify queue overflow, a
//! Windows buffer overflow — `fs::start_watching` sends one `file:rescan` naming its watch root,
//! and the frontend batcher answers it with `rescan_index`. Every index the watcher could have
//! fed is rebuilt from the disk: each directory context overlapping the watch root, in either
//! direction (`ContextManager::directory_contexts_overlapping` — a vault root watches its nested
//! registrations, and an out-of-vault tab's parent folder can hold a vault).
//!
//! When the notice names where the loss was — FSEvents names the folder it coalesced events
//! under, unless it dropped them (`fs::rescan_payload`) — only the contexts such a path can
//! reach are rebuilt (`Lost::reaches`): one whose root lies under the path, or one under whose
//! root the path lies where its walks go. A loss under `/v/.git/` then rebuilds nothing, and
//! one under a registration inside a hidden folder (`/v/.hidden/notes`) rebuilds that
//! registration and not the vault around it, whose walks skip `.hidden`.
//!
//! A reported path is judged by where it lies under the watch root, not by what it resolves to
//! now: notify spells a path inside the watch under the root as `watch_dir` was given it
//! (`notify-9.0.0/src/paths.rs`, `reported_path`), so the part after the root is joined to the
//! root's canonical path as it is written. Resolving the whole path would follow a link put in
//! the folder's place since the notice — `/v/notes` turned into a link to `/v/.archive` — and
//! leave the vault whose notes were under `/v/notes` unrebuilt. A path outside the root as
//! spelled — FSEvents can name an ancestor of it, even `/` — or one with a `..` part says nothing
//! usable, so every overlapping context is rebuilt then, as for a notice with no path. A `.` part
//! names the same place: `Path::components` drops one inside an absolute path, so it never
//! reaches the check.
//!
//! A rebuild, not `sync`'s folder `refill`: a refill removes and re-adds each note through
//! `remove_file`, which walks the index's maps, so refilling a whole vault can cost more than a
//! build; `rebuild_and_publish` reads once and replays the mutations that landed while it read.
//! It runs with `coalesce: false`: a build that was already reading when the events were lost
//! may have read before them, so publishing its result would keep what they missed.
//!
//! A context whose rebuild fails is left out of the answer, which still names the others. The
//! answer asks to be tried again (`RescanAnswer::retry`) when such a failure may pass
//! (`worth_retrying`): the folder walk is run again on that context's root, as
//! `cli::ops::index_failure` does to name what failed, the error having become a string on the
//! way. A root that is gone and a folder the walk may not read fail the same way every time, so
//! they are not retried: retrying them would rebuild the vault on every backoff. A folder under
//! the root that went away does not fail the walk at all (`fs::gone_is_empty`).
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
use crate::context::manager::resolve_canonical;
use crate::context::ContextManager;
use crate::fs::FsError;
use serde::Serialize;
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};

/// What `rescan_index` answers: what the rebuilds changed, as `sync_index_paths` answers it, and
/// whether to ask again.
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RescanAnswer {
    #[serde(flatten)]
    pub synced: SyncAnswer,
    /// True when a context's rebuild failed in a way that may pass (`worth_retrying`); the
    /// batcher then asks again for the whole watch root after that root's backoff.
    pub retry: bool,
}

/// Where the watcher lost events, as `rescan_index` was told (see the module doc).
enum Lost {
    /// Anywhere under the watch root: no path, or one that says nothing usable.
    Anywhere,
    /// Under these paths: each the watch root's canonical path joined with where the reported
    /// path lies under the root as spelled.
    Under(Vec<PathBuf>),
}

impl Lost {
    /// `paths` as `file:rescan` carried them for the watch root `watch_root`; `None` when the
    /// notice carried none.
    fn reported(watch_root: &str, paths: Option<&[String]>) -> Self {
        let Some(paths) = paths else {
            return Self::Anywhere;
        };
        let root = resolve_canonical(watch_root).ok();
        let mut under = Vec::with_capacity(paths.len());
        for path in paths {
            let placed = Path::new(path)
                .strip_prefix(watch_root)
                .ok()
                .filter(|relative| {
                    relative
                        .components()
                        .all(|part| matches!(part, Component::Normal(_)))
                })
                .and_then(|relative| root.as_ref().map(|root| root.join(relative)));
            match placed {
                Some(path) => under.push(path),
                None => return Self::Anywhere,
            }
        }
        if under.is_empty() {
            return Self::Anywhere;
        }
        Self::Under(under)
    }

    /// Whether the index of the directory context at `root` (canonical) could have missed a
    /// change: its root lies under a reported path, or a reported path lies under its root
    /// where its walks go (`fs::is_skipped_relative`).
    fn reaches(&self, root: &Path) -> bool {
        match self {
            Self::Anywhere => true,
            Self::Under(paths) => paths.iter().any(|path| {
                root.starts_with(path)
                    || path
                        .strip_prefix(root)
                        .is_ok_and(|relative| !crate::fs::is_skipped_relative(relative))
            }),
        }
    }
}

/// See the module doc. `paths` are the ones `file:rescan` carried, `None` when it carried none.
/// The answer names the contexts rebuilt — what `useVaultChangeSync` announces — with
/// `links_changed` and `tree_changed` set when there is one: a rebuild can change any link and
/// any note, and names none (`notes` stays empty, like a folder refill). A context whose rebuild
/// fails is logged and left out; the others still answer, and `retry` says whether a failure
/// may pass.
pub(crate) async fn rescan_index_inner(
    state: &LinkIndexState,
    ctx_mgr: &ContextManager,
    watch_root: &str,
    paths: Option<&[String]>,
) -> Result<RescanAnswer, String> {
    let lost = Lost::reported(watch_root, paths);
    let mut rebuilt = Vec::new();
    let mut retry = false;
    for ctx in ctx_mgr.directory_contexts_overlapping(watch_root).await {
        if !lost.reaches(&ctx.canonical_path) {
            continue;
        }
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
            Err(e) => {
                let passing = worth_retrying(&spelling, &ctx.canonical_path).await;
                retry |= passing;
                let then = if passing {
                    "asking again"
                } else {
                    "not retried"
                };
                log::warn!("issue 824 rescan of {key} after lost watcher events ({then}): {e}");
            }
        }
    }
    rebuilt.sort();
    let any = !rebuilt.is_empty();
    Ok(RescanAnswer {
        synced: SyncAnswer {
            contexts: rebuilt,
            links_changed: any,
            notes: Vec::new(),
            tree_changed: any,
        },
        retry,
    })
}

/// Whether a context whose rebuild failed may rebuild if asked again. The root (`spelling`) is
/// walked only while it still resolves to the registered directory (`registered`): the build
/// refuses a spelling that names another directory now (a link retargeted), and walking it
/// would read a tree outside the registration. Such a root is not retried; the registration has
/// to be fixed first. The walk is the build's (`fs::collect_md_files`): one that fails with the
/// root gone (`NotFound`, or `NotADirectory` for a file in its place) or a folder it may not read
/// (`PermissionDenied`) will fail the same way again. Any other error, or a walk that now goes
/// through, may pass. It is a second walk, at another moment: an error it meets need not be the
/// one the build met. Run on the failure path only; the walk reads no file.
async fn worth_retrying(spelling: &str, registered: &Path) -> bool {
    if resolve_canonical(spelling).ok().as_deref() != Some(registered) {
        return false;
    }
    let mut files = Vec::new();
    match crate::fs::collect_md_files(Path::new(spelling), &mut files).await {
        Err(FsError::ReadDir { source, .. }) => !matches!(
            source.kind(),
            ErrorKind::NotFound | ErrorKind::NotADirectory | ErrorKind::PermissionDenied
        ),
        _ => true,
    }
}
