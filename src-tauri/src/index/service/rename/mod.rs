//! §33/§61 Rename with link updates — the result types and the helpers its parts share.

mod block_id;
mod destination;
mod file;
mod markdown_referrers;
mod namespace;
mod passes;
mod pdf_highlights;
mod referrers;
mod scope;

pub(crate) use block_id::rename_block_id_inner;
pub(crate) use file::rename_file_with_links_inner;
pub(crate) use namespace::rename_namespace_inner;
// `rename_namespace_inner` calls these itself; only the service's tests reach
// them from outside this module.
#[cfg(test)]
pub(super) use namespace::{commit_namespace_rename, settle_namespace_rebuild};

use crate::context::manager::Registered;
use crate::context::ContextManager;
use serde::Serialize;
use std::collections::HashMap;
use std::path::Path;

use super::keys::{keys_of, owning_contexts};
use super::mutation::Mutation;

/// §33 Result of renaming a file (or a block ID) with wikilink updates.
///
/// An `Err` from these commands means nothing on disk changed. Everything that
/// fails AFTER the point of no return (the file has moved, a first referrer has
/// been rewritten) is reported here instead — the log is not a channel the
/// user can see (issue 594).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RenameResult {
    pub updated_files: Vec<String>,
    /// Files the rename cannot vouch for: each MAY still spell the old name.
    /// A referrer the index named that is unreadable, unwritable, changed
    /// since it was read (#838), covered by none of the file's contexts, or
    /// resolves outside them; one named but
    /// holding nothing to rename now (a stale index, issue 668 — the
    /// reference may live elsewhere).
    /// And, for a file rename only (issue 678): a file holding links that
    /// cannot spell the new stem — it may be in `updated_files` too, for the
    /// links that were rewritten — and the renamed note itself, under its
    /// new path, on the same terms; and a file inside the note's own
    /// contexts holding a link to it behind an alias two vaults carry — the
    /// link is left, since it may mean the other vault's note — updated or
    /// not. A referrer in the other vault is never visited, so not listed. For both renames: a file
    /// holding a path reference another root reads as a different existing
    /// note, which is left as written (`judgement::Judgement::Ambiguous`),
    /// updated or not. For a file rename, too: a note of the file's contexts
    /// holding a markdown link, image or link definition the move leaves
    /// pointing at the old name (`markdown_referrers`) — never rewritten,
    /// updated or not — and, for a PDF, a highlight file that could not
    /// follow it, by its old path, with what the highlight note's own rename
    /// reported (`pdf_highlights`). A block ID rename lists referrers only.
    pub skipped_files: Vec<String>,
    /// Every file the rename moved besides the one it was asked to rename —
    /// a PDF's highlight note and sidecar (`pdf_highlights`) — so the caller
    /// can move what it holds for each: an open tab left on the old path
    /// would write the file back there on its next save. Empty for a block
    /// ID rename.
    pub moved: Vec<MovedFile>,
}

/// A file a rename moved from `from` to `to`, spelled as the rename spells
/// the paths it reports.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct MovedFile {
    pub from: String,
    pub to: String,
}

/// §61 Result of renaming a namespace (directory) with wikilink updates
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NamespaceRenameResult {
    pub updated_files: Vec<String>,
    /// See [`RenameResult::skipped_files`] — here, only files whose rewrite
    /// was attempted and failed.
    pub skipped_files: Vec<String>,
    /// Files outside the moved directory that could not be read, so whether
    /// they refer to it was never checked. Their links MAY still spell the old
    /// directory.
    pub unchecked_files: Vec<String>,
    pub files_moved: u32,
    /// `false`: the files moved, but the index under the root was not rebuilt —
    /// the rebuild failed and the stale index was dropped, or the context was
    /// removed while it ran. Backlinks read empty until the next build.
    pub index_rebuilt: bool,
}

/// The contexts among `keys` that cover `path`. `rewrite_referrers` passes
/// the keys of the renamed file's contexts; `queue_rewritten`, through
/// `keys_covering`, passes `Referrers::holding_keys`, which also include
/// contexts holding referrers without holding the renamed file. A reference
/// file outside a nested root belongs to the enclosing index alone, and
/// must not be written into, or judged under, the nested one.
async fn contexts_covering(
    ctx_mgr: &ContextManager,
    keys: &[String],
    path: &str,
) -> Vec<Registered> {
    owning_contexts(ctx_mgr, path)
        .await
        .into_iter()
        .filter(|c| keys.contains(&c.info.path))
        .collect()
}

/// Which of the holding keys passed by `queue_rewritten` cover `path`
/// (`contexts_covering`). Defence in depth: `Mutation::apply_to` already
/// skips a path its index's root cannot spell.
async fn keys_covering(ctx_mgr: &ContextManager, keys: &[String], path: &str) -> Vec<String> {
    keys_of(&contexts_covering(ctx_mgr, keys, path).await)
}

/// `Err` unless `path` is absolute as the host reads it (`Path::is_absolute`)
/// and has no `..` component. The renames take the paths the webview's file
/// tree holds, which are both; a relative one would resolve against the
/// process's working directory, a place no registered context names, and the
/// checks that follow read the path lexically as well as canonically — the
/// path keys (`root_relative_key`) and the same-directory check keep a `..`
/// as a name, so `/v/sub/../old.md` would key as `sub/../old` and miss every
/// path link to `/v/old.md`. Refused before anything is read or written.
fn plain_absolute(path: &str) -> Result<(), String> {
    let p = Path::new(path);
    if !p.is_absolute() {
        Err(format!("{path} is not an absolute path"))
    } else if p.components().any(|c| c == std::path::Component::ParentDir) {
        Err(format!(
            "a rename path may not climb with `..`; {path} does"
        ))
    } else {
        Ok(())
    }
}

/// Whether a canonical path lies under one of these directory contexts. The
/// renames confine every path they write to the file's own contexts: a
/// destination outside them, or a "referring file" an index names that now
/// resolves elsewhere (a symlink planted after the scan), is never written.
fn confined_by(canonical: &Path, dirs: &[Registered]) -> bool {
    dirs.iter()
        .any(|d| canonical.starts_with(&d.canonical_path))
}

/// Queue `mutation` for every key in `keys`. Spelling is decided later, per
/// index (`Mutation::apply_to`).
fn push_for_keys(
    per_key: &mut HashMap<String, Vec<Mutation>>,
    keys: &[String],
    mutation: &Mutation,
) {
    for key in keys {
        per_key
            .entry(key.clone())
            .or_default()
            .push(mutation.clone());
    }
}
