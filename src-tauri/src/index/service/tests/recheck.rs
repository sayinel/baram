//! #838 The rename passes write a file only over the text they read (`fs::write_file_if_unchanged`).
//! A file that changed in between is left as it is, reported in `skipped_files`, and the index
//! follows what it holds now. The hook (`fs::seam`) changes the file right before the recheck.

use super::*;
use crate::fs::seam::{self, Stage};
use std::path::{Path, PathBuf};

/// Write `text` into `path` when a recheck of `path` begins.
fn change_before_the_recheck(path: &Path, text: &'static str) {
    let at = path.to_path_buf();
    seam::at(path, Stage::BeforeRecheck, move || {
        std::fs::write(&at, text).unwrap()
    });
}

fn backlinks_of(found: &[BacklinkResult]) -> Vec<&str> {
    let mut out = sources(found);
    out.sort();
    out
}

/// A referrer that changed between its read and its rewrite keeps the other edit, is reported,
/// and the index reads what it holds now. Fails if the referrer is written with plain
/// `write_file` (the edit is lost) or if its current text is not queued for the index (the new
/// link to `c` is not a backlink).
#[tokio::test]
async fn a_referrer_changed_since_the_read_is_left_and_indexed_as_it_is() {
    let ctx = ContextManager::new();
    let (dir, root) = vault_with_a_link(&ctx, "ctx-838-ref", true).await;
    let state = LinkIndexState::new();
    refresh_index_inner(&state, &ctx, &root).await.unwrap();
    let a = dir.path().join("a.md");
    change_before_the_recheck(&a, "see [[b]] and [[c]]");

    let result =
        rename_file_with_links_inner(&state, &ctx, &at(&root, &["b.md"]), &at(&root, &["c.md"]))
            .await
            .unwrap();

    assert_eq!(result.skipped_files, vec![at(&root, &["a.md"])]);
    assert!(
        result.updated_files.is_empty(),
        "{:?}",
        result.updated_files
    );
    assert_eq!(std::fs::read_to_string(&a).unwrap(), "see [[b]] and [[c]]");
    let found = get_backlinks_inner(&state, &ctx, &at(&root, &["c.md"]))
        .await
        .unwrap();
    assert_eq!(backlinks_of(&found), vec![at(&root, &["a.md"])]);
    assert_eq!(seam::pending(&a), 0);
}

/// A referrer deleted between its read and its rewrite is not brought back, and leaves the index.
/// Fails if a gone referrer is not queued for removal: the index would still read its old links.
#[tokio::test]
async fn a_referrer_deleted_since_the_read_leaves_the_index() {
    let ctx = ContextManager::new();
    let (dir, root) = vault_with_a_link(&ctx, "ctx-838-gone", true).await;
    let state = LinkIndexState::new();
    refresh_index_inner(&state, &ctx, &root).await.unwrap();
    let a = dir.path().join("a.md");
    let at_a = a.clone();
    seam::at(&a, Stage::BeforeRecheck, move || {
        std::fs::remove_file(&at_a).unwrap()
    });

    let result =
        rename_file_with_links_inner(&state, &ctx, &at(&root, &["b.md"]), &at(&root, &["c.md"]))
            .await
            .unwrap();

    assert_eq!(result.skipped_files, vec![at(&root, &["a.md"])]);
    assert!(!a.exists());
    let key = active_index_key(&ctx).await.unwrap();
    assert!(!knows(&state, &key, &at(&root, &["a.md"])).await);
    assert_eq!(seam::pending(&a), 0);
}

/// The renamed note changed between its read and its own rewrite: it keeps the other edit, is
/// reported, and the index holds what it says now. Fails if the note is written with plain
/// `write_file`, or if the refusal files the text read before the move (the new link to `b` is
/// not a backlink).
#[tokio::test]
async fn the_renamed_note_changed_since_the_read_is_left_and_indexed_as_it_is() {
    let ctx = ContextManager::new();
    let (dir, root) = vault_with_a_link(&ctx, "ctx-838-own", true).await;
    std::fs::write(dir.path().join("old.md"), "see [[old]]").unwrap();
    let state = LinkIndexState::new();
    refresh_index_inner(&state, &ctx, &root).await.unwrap();
    let new = dir.path().join("new.md");
    change_before_the_recheck(&new, "see [[old]] and [[b]]");

    let result = rename_file_with_links_inner(
        &state,
        &ctx,
        &at(&root, &["old.md"]),
        &at(&root, &["new.md"]),
    )
    .await
    .unwrap();

    assert_eq!(result.skipped_files, vec![at(&root, &["new.md"])]);
    assert!(
        result.updated_files.is_empty(),
        "{:?}",
        result.updated_files
    );
    assert_eq!(
        std::fs::read_to_string(&new).unwrap(),
        "see [[old]] and [[b]]"
    );
    let found = get_backlinks_inner(&state, &ctx, &at(&root, &["b.md"]))
        .await
        .unwrap();
    assert_eq!(
        backlinks_of(&found),
        vec![at(&root, &["a.md"]), at(&root, &["new.md"])]
    );
    assert_eq!(seam::pending(&new), 0);
}

/// A file outside a renamed folder that changed between its read and its rewrite keeps the
/// other edit and is reported. Fails if it is written with plain `write_file`.
#[tokio::test]
async fn a_folder_renames_referrer_changed_since_the_read_is_left() {
    let ctx = ContextManager::new();
    let (dir, root) = vault_with_a_link(&ctx, "ctx-838-ns", true).await;
    std::fs::create_dir(dir.path().join("ns")).unwrap();
    std::fs::write(dir.path().join("ns/c.md"), "target").unwrap();
    std::fs::write(dir.path().join("a.md"), "see [[./ns/c]]").unwrap();
    let state = LinkIndexState::new();
    refresh_index_inner(&state, &ctx, &root).await.unwrap();
    let a = dir.path().join("a.md");
    change_before_the_recheck(&a, "see [[./ns/c]] edited");

    let result = rename_namespace_inner(
        &state,
        &ctx,
        &at(&root, &["ns"]),
        &at(&root, &["ns2"]),
        &root,
    )
    .await
    .unwrap();

    assert_eq!(result.skipped_files, vec![at(&root, &["a.md"])]);
    assert!(
        result.updated_files.is_empty(),
        "{:?}",
        result.updated_files
    );
    assert_eq!(
        std::fs::read_to_string(&a).unwrap(),
        "see [[./ns/c]] edited"
    );
    assert_eq!(seam::pending(&a), 0);
}

/// A highlight sidecar that changed between its read and its rewrite — an open PDF saving a
/// highlight — keeps what was saved; the rename reports it still names the old PDF. Fails if
/// the sidecar is written with plain `write_file`.
#[tokio::test]
async fn a_sidecar_changed_since_the_read_is_left_and_reported() {
    let ctx = ContextManager::new();
    let (dir, root) = vault_with_a_link(&ctx, "ctx-838-pdf", true).await;
    let sidecar_dir = dir.path().join(".baram/pdf-highlights/papers");
    std::fs::create_dir_all(&sidecar_dir).unwrap();
    std::fs::write(
        sidecar_dir.join("Paper.json"),
        r#"{"companion":"highlights/papers/Paper.md","pdf":"papers/Paper.pdf"}"#,
    )
    .unwrap();
    std::fs::create_dir_all(dir.path().join("papers")).unwrap();
    std::fs::write(dir.path().join("papers/Paper.pdf"), b"%PDF-1.4\n").unwrap();
    let state = LinkIndexState::new();
    refresh_index_inner(&state, &ctx, &root).await.unwrap();
    let survey: PathBuf = sidecar_dir.join("Survey.json");
    const SAVED: &str =
        r#"{"companion":"highlights/papers/Paper.md","pdf":"papers/Paper.pdf","saved":1}"#;
    change_before_the_recheck(&survey, SAVED);

    let result = rename_file_with_links_inner(
        &state,
        &ctx,
        &at(&root, &["papers", "Paper.pdf"]),
        &at(&root, &["papers", "Survey.pdf"]),
    )
    .await
    .unwrap();

    assert_eq!(std::fs::read_to_string(&survey).unwrap(), SAVED);
    assert!(
        result.skipped_files.contains(&at(
            &root,
            &[".baram", "pdf-highlights", "papers", "Survey.json"]
        )),
        "{:?}",
        result.skipped_files
    );
    assert_eq!(seam::pending(&survey), 0);
}

/// Replace `path` with a FIFO when a recheck of `path` begins.
#[cfg(unix)]
fn fifo_before_the_recheck(path: &Path) {
    let at = path.to_path_buf();
    seam::at(path, Stage::BeforeRecheck, move || {
        std::fs::remove_file(&at).unwrap();
        let c = std::ffi::CString::new(at.to_str().unwrap()).unwrap();
        // SAFETY: `c` is a NUL-terminated path that lives across the call.
        assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o644) }, 0);
    });
}

/// The rename, given five seconds: a read waiting on a FIFO writer never returns. Past them a
/// writer opens `fifo` and lets that read go before the test fails — the runtime would otherwise
/// wait on the blocked thread forever, and the test would hang rather than fail.
#[cfg(unix)]
async fn rename_within_seconds(
    state: &LinkIndexState,
    ctx: &ContextManager,
    from: &str,
    to: &str,
    fifo: &Path,
) -> RenameResult {
    let renamed = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        rename_file_with_links_inner(state, ctx, from, to),
    )
    .await;
    match renamed {
        Ok(result) => result.unwrap(),
        Err(_) => {
            use std::os::unix::fs::OpenOptionsExt;
            let _ = std::fs::OpenOptions::new()
                .write(true)
                .custom_flags(libc::O_NONBLOCK)
                .open(fifo);
            panic!("the rename waited on the FIFO");
        }
    }
}

/// A referrer swapped for a FIFO after its read is refused, and its read after the refusal does
/// not wait for a writer; the index lets it go. Fails if that read opens without `O_NONBLOCK`
/// (the rename never returns) or reads a FIFO as a note (it stays indexed, as an empty note).
#[cfg(unix)]
#[tokio::test]
async fn a_referrer_swapped_for_a_fifo_does_not_hold_the_rename() {
    let ctx = ContextManager::new();
    let (dir, root) = vault_with_a_link(&ctx, "ctx-838-fifo", true).await;
    let state = LinkIndexState::new();
    refresh_index_inner(&state, &ctx, &root).await.unwrap();
    let a = dir.path().join("a.md");
    fifo_before_the_recheck(&a);

    let result = rename_within_seconds(
        &state,
        &ctx,
        &at(&root, &["b.md"]),
        &at(&root, &["c.md"]),
        &a,
    )
    .await;

    assert_eq!(result.skipped_files, vec![at(&root, &["a.md"])]);
    let key = active_index_key(&ctx).await.unwrap();
    assert!(!knows(&state, &key, &at(&root, &["a.md"])).await);
    assert_eq!(seam::pending(&a), 0);
}

/// The renamed note swapped for a FIFO after its read: its own rewrite is refused and the read
/// after it does not wait. Fails if that read opens without `O_NONBLOCK`.
#[cfg(unix)]
#[tokio::test]
async fn the_renamed_note_swapped_for_a_fifo_does_not_hold_the_rename() {
    let ctx = ContextManager::new();
    let (dir, root) = vault_with_a_link(&ctx, "ctx-838-own-fifo", true).await;
    std::fs::write(dir.path().join("old.md"), "see [[old]]").unwrap();
    let state = LinkIndexState::new();
    refresh_index_inner(&state, &ctx, &root).await.unwrap();
    let new = dir.path().join("new.md");
    fifo_before_the_recheck(&new);

    let result = rename_within_seconds(
        &state,
        &ctx,
        &at(&root, &["old.md"]),
        &at(&root, &["new.md"]),
        &new,
    )
    .await;

    assert_eq!(result.skipped_files, vec![at(&root, &["new.md"])]);
    assert_eq!(seam::pending(&new), 0);
}
