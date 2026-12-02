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

    let answer = rescan_index_inner(&state, &ctx, &root).await.unwrap();

    assert_eq!(answer.contexts, vec!["ctx-a"]);
    assert!(answer.links_changed);
    assert!(answer.tree_changed);
    assert!(answer.notes.is_empty());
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

    let answer = rescan_index_inner(&state, &ctx, &root).await.unwrap();

    assert_eq!(answer.contexts, vec!["ctx-a", "ctx-inner"]);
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

    let answer = rescan_index_inner(&state, &ctx, &at(&root, &["sub"]))
        .await
        .unwrap();

    assert_eq!(answer.contexts, vec!["ctx-a"]);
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

    let answer = rescan_index_inner(&state, &ctx, &root).await.unwrap();

    assert!(answer.contexts.is_empty());
    assert!(!answer.links_changed);
    assert!(!answer.tree_changed);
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
    let mut rescan = Box::pin(rescan_index_inner(&state, &ctx, &root));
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

    assert_eq!(rescan.await.unwrap().contexts, vec!["ctx-a"]);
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

    let (answer, ()) = tokio::join!(rescan_index_inner(&state, &ctx, &root), async {
        publish_built_index(&state, &root, token, stale, stats)
            .await
            .unwrap();
        drop(held);
    });

    assert_eq!(answer.unwrap().contexts, vec!["ctx-a"]);
    let b = at(&root, &["b.md"]);
    assert_eq!(
        sources_of(&state, &ctx, &b).await,
        vec![at(&root, &["a.md"]), at(&root, &["c.md"])]
    );
}
