//! issue 824 `rescan_index_inner`: after the watcher lost events, every index it could have fed
//! is rebuilt from the disk.

use super::*;

/// Changes no event reported — a note added, a note deleted — are in the index after the
/// rescan, and the answer names the context as changed in links and tree. Fails if the rescan
/// rebuilds nothing (b's backlinks stay `[a]`).
#[tokio::test]
async fn a_rescan_brings_in_what_the_lost_events_changed() {
    let ctx = ContextManager::new();
    let (dir, root, state) = built(&ctx, &[]).await;
    std::fs::write(dir.path().join("c.md"), "see [[b]]").unwrap();
    std::fs::remove_file(dir.path().join("a.md")).unwrap();

    let answer = rescan_index_inner(&state, &ctx, &root, None).await.unwrap();

    assert_eq!(answer.synced.contexts, vec!["ctx-a"]);
    assert!(answer.synced.links_changed);
    assert!(answer.synced.tree_changed);
    assert!(answer.synced.notes.is_empty());
    assert!(!answer.retry);
    let b = at(&root, &["b.md"]);
    assert_eq!(
        sources_of(&state, &ctx, &b).await,
        vec![at(&root, &["c.md"])]
    );
}

/// A vault root's watcher also feeds a folder registered inside it. Fails if only the contexts
/// that CONTAIN the watch root are rebuilt (`ctx-inner` is under it).
#[tokio::test]
async fn a_rescan_of_a_vault_root_rebuilds_its_nested_registration_too() {
    let ctx = ContextManager::new();
    let (dir, root, state) = built(&ctx, &[("sub/keep.md", "x")]).await;
    let inner = at(&root, &["sub"]);
    ctx.add(info("ctx-inner", &inner, ContextType::Folder))
        .await
        .unwrap();
    refresh_index_inner(&state, &ctx, &inner).await.unwrap();
    std::fs::write(dir.path().join("sub/n.md"), "see [[keep]]").unwrap();

    let answer = rescan_index_inner(&state, &ctx, &root, None).await.unwrap();

    assert_eq!(answer.synced.contexts, vec!["ctx-a", "ctx-inner"]);
    let n = at(&inner, &["n.md"]);
    for key in [root.as_str(), inner.as_str()] {
        assert!(knows(&state, key, &n).await, "{key} holds {n}");
    }
}

/// A watch inside a vault — a file window watches its note's folder — lost events of that
/// vault. Fails if only the contexts registered UNDER the watch root are rebuilt.
#[tokio::test]
async fn a_rescan_of_a_folder_inside_a_vault_rebuilds_that_vault() {
    let ctx = ContextManager::new();
    let (dir, root, state) = built(&ctx, &[]).await;
    std::fs::create_dir(dir.path().join("sub")).unwrap();
    std::fs::write(dir.path().join("sub/n.md"), "see [[b]]").unwrap();

    let answer = rescan_index_inner(&state, &ctx, &at(&root, &["sub"]), None)
        .await
        .unwrap();

    assert_eq!(answer.synced.contexts, vec!["ctx-a"]);
    assert!(knows(&state, &root, &at(&root, &["sub", "n.md"])).await);
}

/// A registered folder with no live index has nothing to fix; it is left to its next build,
/// which reads the disk after the loss. Fails if the live-index guard goes: the rescan would
/// build it and name it.
#[tokio::test]
async fn a_context_with_no_live_index_is_left_to_its_next_build() {
    let ctx = ContextManager::new();
    let (_dir, root) = vault_with_a_link(&ctx, "ctx-a", true).await;
    let state = LinkIndexState::new();

    let answer = rescan_index_inner(&state, &ctx, &root, None).await.unwrap();

    assert!(answer.synced.contexts.is_empty());
    assert!(!answer.synced.links_changed);
    assert!(!answer.synced.tree_changed);
    assert_eq!(state.build_root(&root).await, None);
}

/// A build that read the disk BEFORE the lost change and publishes after the rescan took its
/// version, while the rescan waits for the build lock, must not stand in for the rescan's own
/// read. The order is pinned by polling the rescan by hand: the map lock stops it after the
/// first build-lock wait, and the build lock stops it after it read its version. Fails with
/// `coalesce: true`: `published_since` hands back the stale build's result and c.md stays out.
#[tokio::test]
async fn a_build_that_read_before_the_loss_does_not_answer_the_rescan() {
    use std::future::Future;

    let ctx = ContextManager::new();
    let (dir, root, state) = built(&ctx, &[]).await;
    // A background build has read the vault; then the change the lost events stood for lands.
    let (token, stale, stats) = staged_build(&state, &ctx, &root, &root).await;
    std::fs::write(dir.path().join("c.md"), "see [[b]]").unwrap();

    let mut task = std::task::Context::from_waker(futures::task::noop_waker_ref());
    let mut rescan = Box::pin(rescan_index_inner(&state, &ctx, &root, None));
    // Past the first build-lock wait, parked on the map lock in `build_root`.
    let slots = state.hold_slots().await;
    assert!(rescan.as_mut().poll(&mut task).is_pending());
    // With the build lock held, the rescan reads its version and parks on that lock.
    let lock = state.build_lock(&root).await;
    let held = lock.lock().await;
    drop(slots);
    assert!(rescan.as_mut().poll(&mut task).is_pending());

    // The stale build publishes after the rescan's version, then lets the rescan go.
    publish_built_index(&state, &root, token, stale, stats)
        .await
        .unwrap();
    drop(held);

    assert_eq!(rescan.await.unwrap().synced.contexts, vec!["ctx-a"]);
    let b = at(&root, &["b.md"]);
    assert_eq!(
        sources_of(&state, &ctx, &b).await,
        vec![at(&root, &["a.md"]), at(&root, &["c.md"])]
    );
}

/// A first build still reading when the loss is reported has no live index yet. Fails if the
/// rescan skips that context instead of waiting for the build lock and rebuilding over what it
/// published: c.md, written after the first build read, stays out.
#[tokio::test]
async fn a_first_build_still_reading_is_rebuilt_over_once_it_publishes() {
    let ctx = ContextManager::new();
    let (dir, root) = vault_with_a_link(&ctx, "ctx-a", true).await;
    let state = LinkIndexState::new();
    let (token, stale, stats) = staged_build(&state, &ctx, &root, &root).await;
    std::fs::write(dir.path().join("c.md"), "see [[b]]").unwrap();
    let lock = state.build_lock(&root).await;
    let held = lock.lock().await;

    let (answer, ()) = tokio::join!(rescan_index_inner(&state, &ctx, &root, None), async {
        publish_built_index(&state, &root, token, stale, stats)
            .await
            .unwrap();
        drop(held);
    });

    assert_eq!(answer.unwrap().synced.contexts, vec!["ctx-a"]);
    let b = at(&root, &["b.md"]);
    assert_eq!(
        sources_of(&state, &ctx, &b).await,
        vec![at(&root, &["a.md"]), at(&root, &["c.md"])]
    );
}

/// A loss named under a folder the vault's walks skip (`.git/`) reaches no index: the rescan
/// rebuilds nothing. Fails if a path under a context's root rebuilds it whether or not its walks
/// go there (c.md would come in).
#[tokio::test]
async fn a_loss_named_under_a_skipped_folder_rebuilds_nothing() {
    let ctx = ContextManager::new();
    let (dir, root, state) = built(&ctx, &[(".git/objects/x", "x")]).await;
    std::fs::write(dir.path().join("c.md"), "see [[b]]").unwrap();
    let paths = [at(&root, &[".git", "objects"])];

    let answer = rescan_index_inner(&state, &ctx, &root, Some(&paths[..]))
        .await
        .unwrap();

    assert!(answer.synced.contexts.is_empty());
    assert!(!knows(&state, &root, &at(&root, &["c.md"])).await);
}

/// The positive half of the one above: a loss named under a folder the walks enter rebuilds the
/// vault. Fails if a path under a context's root does not reach it.
#[tokio::test]
async fn a_loss_named_under_a_walked_folder_rebuilds_the_vault() {
    let ctx = ContextManager::new();
    let (dir, root, state) = built(&ctx, &[("sub/keep.md", "x")]).await;
    std::fs::write(dir.path().join("sub/c.md"), "see [[b]]").unwrap();
    let paths = [at(&root, &["sub"])];

    let answer = rescan_index_inner(&state, &ctx, &root, Some(&paths[..]))
        .await
        .unwrap();

    assert_eq!(answer.synced.contexts, vec!["ctx-a"]);
    assert!(knows(&state, &root, &at(&root, &["sub", "c.md"])).await);
}

/// A registration inside a folder the vault skips (`/v/.hidden/notes`) has an index of its own.
/// A loss named in it rebuilds that registration and not the vault around it, whose walks skip
/// `.hidden`; one named at `.hidden`, above it, rebuilds it too. Fails if the vault is rebuilt
/// for a path its walks skip, if a path under a registration does not reach it (first row), or
/// if a path above a registration does not (second row).
#[tokio::test]
async fn a_loss_named_in_or_above_a_hidden_registration_rebuilds_only_it() {
    for named in [&[".hidden", "notes", "n.md"][..], &[".hidden"][..]] {
        let ctx = ContextManager::new();
        let (dir, root, state) = built(&ctx, &[(".hidden/notes/keep.md", "x")]).await;
        let inner = at(&root, &[".hidden", "notes"]);
        ctx.add(info("ctx-inner", &inner, ContextType::Folder))
            .await
            .unwrap();
        refresh_index_inner(&state, &ctx, &inner).await.unwrap();
        std::fs::write(dir.path().join(".hidden/notes/n.md"), "see [[keep]]").unwrap();
        let paths = [at(&root, named)];

        let answer = rescan_index_inner(&state, &ctx, &root, Some(&paths[..]))
            .await
            .unwrap();

        assert_eq!(answer.synced.contexts, vec!["ctx-inner"], "{named:?}");
        assert!(
            knows(&state, &inner, &at(&inner, &["n.md"])).await,
            "{named:?}"
        );
    }
}

/// A path outside the watch root as spelled says nothing about where the loss was, nor does one
/// with a `..` part, nor an empty list: every overlapping context is rebuilt. Each row but the
/// last names such a path next to a skipped one, or as a skipped one. Fails if a path outside
/// the root is passed over or kept (only `.git` would be left, which reaches nothing), if the
/// `..` row is judged as written (`.git/../sub` lies under `.git`, which the vault skips), or if
/// an empty list rebuilds nothing.
#[tokio::test]
async fn a_loss_named_nowhere_usable_rebuilds_everything() {
    let elsewhere = tempfile::tempdir().unwrap();
    let elsewhere = elsewhere.path().to_str().unwrap().to_string();
    for row in ["outside", "dot-dot", "empty"] {
        let ctx = ContextManager::new();
        let (dir, root, state) = built(&ctx, &[(".git/x", "x"), ("sub/keep.md", "x")]).await;
        std::fs::write(dir.path().join("c.md"), "see [[b]]").unwrap();
        let paths = match row {
            "outside" => vec![elsewhere.clone(), at(&root, &[".git"])],
            "dot-dot" => vec![at(&root, &[".git", "..", "sub"])],
            _ => Vec::new(),
        };

        let answer = rescan_index_inner(&state, &ctx, &root, Some(&paths))
            .await
            .unwrap();

        assert_eq!(answer.synced.contexts, vec!["ctx-a"], "{row}");
        assert!(knows(&state, &root, &at(&root, &["c.md"])).await, "{row}");
    }
}

/// A folder the notice named may have become a link since — here to a hidden folder the vault
/// skips. The path is judged as it lies under the watch root, not by where it resolves now, so
/// the vault whose notes were in that folder is rebuilt and they leave the index. Fails if the
/// reported path is resolved (it would lie under `.archive` and reach nothing).
#[cfg(unix)]
#[tokio::test]
async fn a_loss_named_at_a_folder_that_became_a_link_rebuilds_the_vault() {
    let ctx = ContextManager::new();
    let (dir, root, state) = built(&ctx, &[("notes/n.md", "see [[b]]")]).await;
    let n = at(&root, &["notes", "n.md"]);
    assert!(knows(&state, &root, &n).await);
    std::fs::remove_dir_all(dir.path().join("notes")).unwrap();
    std::fs::create_dir(dir.path().join(".archive")).unwrap();
    std::os::unix::fs::symlink(dir.path().join(".archive"), dir.path().join("notes")).unwrap();
    let paths = [at(&root, &["notes"])];

    let answer = rescan_index_inner(&state, &ctx, &root, Some(&paths[..]))
        .await
        .unwrap();

    assert_eq!(answer.synced.contexts, vec!["ctx-a"]);
    assert!(!knows(&state, &root, &n).await);
}

/// Whether the permission bits bind this user: running as root, a `000` folder still reads, and
/// the tests that make one unreadable have nothing to test.
#[cfg(unix)]
fn permissions_bind() -> bool {
    use std::os::unix::fs::PermissionsExt;
    let probe = tempfile::tempdir().unwrap();
    std::fs::set_permissions(probe.path(), std::fs::Permissions::from_mode(0o000)).unwrap();
    let binds = std::fs::read_dir(probe.path()).is_err();
    std::fs::set_permissions(probe.path(), std::fs::Permissions::from_mode(0o755)).unwrap();
    binds
}

/// A rebuild that failed for a reason that passes asks to be tried again, and the contexts that
/// did rebuild are still named. Here a folder is unreadable when the rebuild walks into it and
/// readable again when the failure is walked for (`fs::BEFORE_ENTERING` flips it). Fails if a
/// failure that does not happen again is not retried.
#[cfg(unix)]
#[tokio::test]
async fn a_rebuild_failure_that_passes_asks_to_be_tried_again() {
    use std::os::unix::fs::PermissionsExt;
    thread_local! {
        static ENTERED: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    }
    fn unreadable_once(dir: &std::path::Path) {
        if dir.file_name().is_some_and(|name| name == "flaky") {
            let first = ENTERED.with(|n| {
                n.set(n.get() + 1);
                n.get() == 1
            });
            let mode = if first { 0o000 } else { 0o755 };
            std::fs::set_permissions(dir, std::fs::Permissions::from_mode(mode)).unwrap();
        }
    }
    struct Unhook;
    impl Drop for Unhook {
        fn drop(&mut self) {
            crate::fs::BEFORE_ENTERING.with(|hook| hook.set(None));
        }
    }
    if !permissions_bind() {
        eprintln!("skipped: this user can read a 000 directory");
        return;
    }
    let ctx = ContextManager::new();
    let (dir, root, state) = built(&ctx, &[("flaky/f.md", "x"), ("sub/keep.md", "x")]).await;
    let inner = at(&root, &["sub"]);
    ctx.add(info("ctx-inner", &inner, ContextType::Folder))
        .await
        .unwrap();
    refresh_index_inner(&state, &ctx, &inner).await.unwrap();
    crate::fs::BEFORE_ENTERING.with(|hook| hook.set(Some(unreadable_once)));
    let _unhook = Unhook;

    let answer = rescan_index_inner(&state, &ctx, &root, None).await.unwrap();
    let flaky = dir.path().join("flaky");
    std::fs::set_permissions(&flaky, std::fs::Permissions::from_mode(0o755)).unwrap();

    assert_eq!(
        ENTERED.with(std::cell::Cell::get),
        2,
        "built once, walked for once"
    );
    assert!(answer.retry);
    assert_eq!(answer.synced.contexts, vec!["ctx-inner"]);
}

/// A folder the walk may not read fails every rebuild the same way (§387), so it is not retried:
/// retrying would rebuild the vault on every backoff. Fails if `PermissionDenied` counts as a
/// failure that may pass.
#[cfg(unix)]
#[tokio::test]
async fn a_folder_the_walk_may_not_read_is_not_retried() {
    use std::os::unix::fs::PermissionsExt;
    if !permissions_bind() {
        eprintln!("skipped: this user can read a 000 directory");
        return;
    }
    let ctx = ContextManager::new();
    let (dir, root, state) = built(&ctx, &[("locked/f.md", "x")]).await;
    let locked = dir.path().join("locked");
    std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o000)).unwrap();

    let answer = rescan_index_inner(&state, &ctx, &root, None).await.unwrap();
    std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o755)).unwrap();

    assert!(answer.synced.contexts.is_empty());
    assert!(!answer.retry);
}

/// A vault whose folder was deleted, or had a file put in its place, fails every rebuild the same
/// way, so it is not retried. Fails if a root that is gone (`NotFound`, the `deleted` row) or
/// replaced (`NotADirectory`, the `file` row) counts as a failure that may pass.
#[tokio::test]
async fn a_vault_whose_folder_is_gone_is_not_retried() {
    for row in ["deleted", "file"] {
        let ctx = ContextManager::new();
        let (dir, root, state) = built(&ctx, &[]).await;
        std::fs::remove_dir_all(dir.path()).unwrap();
        if row == "file" {
            std::fs::write(dir.path(), "a file now").unwrap();
        }

        let answer = rescan_index_inner(&state, &ctx, &root, None).await.unwrap();
        if row == "file" {
            std::fs::remove_file(dir.path()).unwrap();
        }

        assert!(answer.synced.contexts.is_empty(), "{row}");
        assert!(!answer.retry, "{row}");
    }
}

/// A registration whose path is a link that now points somewhere else is refused by the build,
/// and not walked to decide on a retry: the walk would read a tree outside the registration, and
/// asking again cannot help until the registration is fixed. Fails if the failure is walked
/// whatever the root resolves to now (the new target walks fine, so `retry` would be set).
#[cfg(unix)]
#[tokio::test]
async fn a_root_that_now_names_another_folder_is_not_walked_or_retried() {
    let ctx = ContextManager::new();
    let base = tempfile::tempdir().unwrap();
    let real = base.path().join("real");
    let other = base.path().join("other");
    for dir in [&real, &other] {
        std::fs::create_dir(dir).unwrap();
        std::fs::write(dir.join("a.md"), "see [[b]]").unwrap();
    }
    let link = base.path().join("link");
    std::os::unix::fs::symlink(&real, &link).unwrap();
    let key = link.to_str().unwrap().to_string();
    ctx.add(info("ctx-link", &key, ContextType::Folder))
        .await
        .unwrap();
    let state = LinkIndexState::new();
    refresh_index_inner(&state, &ctx, &key).await.unwrap();
    std::fs::remove_file(&link).unwrap();
    std::os::unix::fs::symlink(&other, &link).unwrap();

    let answer = rescan_index_inner(&state, &ctx, base.path().to_str().unwrap(), None)
        .await
        .unwrap();

    assert!(answer.synced.contexts.is_empty());
    assert!(!answer.retry);
}

/// The answer goes over IPC as one flat object: `IndexSyncAnswer`'s fields with `retry` beside
/// them (`IndexRescanAnswer`). Fails if `synced` is no longer flattened (the fields would sit
/// under `synced`, and the frontend would announce nothing), or a field is renamed.
#[test]
fn a_rescan_answer_goes_over_ipc_as_one_flat_object() {
    let answer = RescanAnswer {
        synced: SyncAnswer {
            contexts: vec!["ctx-a".to_string()],
            links_changed: true,
            notes: Vec::new(),
            tree_changed: true,
        },
        retry: true,
    };
    assert_eq!(
        serde_json::to_value(&answer).unwrap(),
        serde_json::json!({
            "contexts": ["ctx-a"],
            "linksChanged": true,
            "notes": [],
            "treeChanged": true,
            "retry": true,
        })
    );
}
