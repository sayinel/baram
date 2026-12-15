// §88 ContextManager — multi-vault/folder/file context registry with path confinement

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use tokio::sync::RwLock;

use super::types::{ContextInfo, ContextType};
use super::vault_config::{load_vault_config, VaultConfig};

// ── Internal state ─────────────────────────────────────────────────────────────

/// Internal state kept per registered context entry.
#[derive(Debug, Clone)]
pub struct ContextState {
    pub info: ContextInfo,
    /// Canonicalized path (symlink-resolved). Used by validate_path (M2+).
    pub canonical_path: PathBuf,
    /// VaultConfig loaded from `.baram/config.json` (only for Vault contexts).
    pub config: Option<VaultConfig>,
    /// issue 263: which registration this is — a counter that only grows, so a
    /// path registered, removed and registered again gets a larger number.
    /// The link index (commands/index_cmd.rs) records the incarnation it was
    /// built for and ignores a stale `forget` from an earlier one.
    pub incarnation: u64,
    /// §89 The windows using a `File` context, by webview label. One registration serves every
    /// window with that file open, so taking it away for one refuses the others' writes. Empty for
    /// a directory context, which only the main window adds and closes.
    pub holders: HashSet<String>,
}

/// What the link index needs to know about a registration (issue 263): the
/// public info, the incarnation an index must have been built for to count,
/// and the canonical root every path it touches must stay under.
#[derive(Debug, Clone)]
pub struct Registered {
    pub info: ContextInfo,
    pub incarnation: u64,
    pub canonical_path: PathBuf,
}

impl ContextState {
    fn add_holder(&mut self, holder: Option<&str>) {
        if let (ContextType::File, Some(holder)) = (&self.info.context_type, holder) {
            self.holders.insert(holder.to_string());
        }
    }

    fn registered(&self) -> Registered {
        Registered {
            info: self.info.clone(),
            incarnation: self.incarnation,
            canonical_path: self.canonical_path.clone(),
        }
    }
}

/// The entry registered for this exact path, now also held by `holder`.
fn held(
    map: &mut HashMap<String, ContextState>,
    canonical: &Path,
    holder: Option<&str>,
) -> Option<ContextInfo> {
    let existing = map.values_mut().find(|s| s.canonical_path == canonical)?;
    existing.add_holder(holder);
    Some(existing.info.clone())
}

// ── ContextManager ─────────────────────────────────────────────────────────────

/// Thread-safe registry of vault/folder/file contexts.
#[derive(Clone)]
pub struct ContextManager {
    contexts: Arc<RwLock<HashMap<String, ContextState>>>,
    active_id: Arc<RwLock<Option<String>>>,
    /// alias → context id
    aliases: Arc<RwLock<HashMap<String, String>>>,
    /// Source of `ContextState::incarnation`.
    next_incarnation: Arc<AtomicU64>,
    /// Canonical directories a namespace rename is moving right now (issue
    /// 591). `add` refuses to register at or below one while it is held, so a
    /// registration cannot slip in between the rename's check and its move and
    /// be left pointing at a path that is gone. Std mutex: released from `Drop`.
    reserved: Arc<std::sync::Mutex<Vec<PathBuf>>>,
}

/// A subtree reservation (`ContextManager::reserve_subtree`); released on drop.
pub struct SubtreeReservation {
    canonical: PathBuf,
    reserved: Arc<std::sync::Mutex<Vec<PathBuf>>>,
}

impl Drop for SubtreeReservation {
    fn drop(&mut self) {
        if let Ok(mut list) = self.reserved.lock() {
            if let Some(i) = list.iter().position(|p| *p == self.canonical) {
                list.swap_remove(i);
            }
        }
    }
}

impl ContextManager {
    /// Create an empty manager.
    pub fn new() -> Self {
        Self {
            contexts: Arc::new(RwLock::new(HashMap::new())),
            active_id: Arc::new(RwLock::new(None)),
            aliases: Arc::new(RwLock::new(HashMap::new())),
            next_incarnation: Arc::new(AtomicU64::new(0)),
            reserved: Arc::new(std::sync::Mutex::new(Vec::new())),
        }
    }

    /// Reserve `canonical` and everything below it for a namespace move:
    /// `Err` if a directory context is registered at or below it (moving that
    /// would leave the registration dangling — close it first), otherwise no
    /// `add` may register there until the returned guard is dropped. Checked
    /// and recorded under the registry's write lock, the same lock `add`
    /// inserts under, so the two cannot interleave.
    pub async fn reserve_subtree(&self, canonical: &Path) -> Result<SubtreeReservation, String> {
        let map = self.contexts.write().await;
        if map.values().any(|s| {
            matches!(
                s.info.context_type,
                ContextType::Vault | ContextType::Folder
            ) && s.canonical_path.starts_with(canonical)
        }) {
            return Err(format!(
                "{} is (or contains) a registered folder; close it before renaming",
                canonical.display()
            ));
        }
        self.reserved
            .lock()
            .map_err(|_| "reservation list poisoned".to_string())?
            .push(canonical.to_path_buf());
        drop(map);
        Ok(SubtreeReservation {
            canonical: canonical.to_path_buf(),
            reserved: Arc::clone(&self.reserved),
        })
    }

    // ── Registration ───────────────────────────────────────────────────────────

    /// Register a new context entry.
    ///
    /// Validates that the path exists, canonicalizes it, loads `VaultConfig` for
    /// Vault-type contexts, and registers any alias.
    ///
    /// §88 Dedup by path: if a context with the same canonical path already exists,
    /// returns the existing entry instead of creating a duplicate. This prevents
    /// `setVaultRoot` (legacy-xxx) and `addContext` (ctx-xxx) from creating two
    /// entries for the same directory.
    pub async fn add(&self, info: ContextInfo) -> Result<ContextInfo, String> {
        self.register(info, None).await
    }

    /// `add`, on behalf of the window `holder`. Recorded under the lock that finds or inserts the
    /// entry: tearing a tab off has the new window registering while the main window removes.
    pub async fn add_held_by(
        &self,
        info: ContextInfo,
        holder: &str,
    ) -> Result<ContextInfo, String> {
        self.register(info, Some(holder)).await
    }

    async fn register(
        &self,
        info: ContextInfo,
        holder: Option<&str>,
    ) -> Result<ContextInfo, String> {
        let canonical = resolve_canonical(&info.path)?;
        if !canonical.exists() {
            return Err(format!("Path does not exist: {}", info.path));
        }
        // issue 263: a directory context is a link-index build root
        // (`LinkIndex::build` reads the directory); a File context never is.
        // The wrong kind would hand the rename gate a key no build can fill.
        match info.context_type {
            ContextType::Vault | ContextType::Folder if !canonical.is_dir() => {
                return Err(format!("Not a directory: {}", info.path));
            }
            ContextType::File if !canonical.is_file() => {
                return Err(format!("Not a file: {}", info.path));
            }
            _ => {}
        }

        // §88 Dedup: return existing context if one already covers this path
        // (fast path, before the config read below).
        if let Some(existing) = held(&mut *self.contexts.write().await, &canonical, holder) {
            return Ok(existing);
        }

        let vault_config = if info.context_type == ContextType::Vault {
            Some(load_vault_config(&canonical)?)
        } else {
            None
        };

        {
            // The dedup check again, under the write lock that inserts: two
            // concurrent adds of one directory must not both insert — the link
            // index keys by registered path and needs at most one context per
            // canonical directory (issue 263).
            let mut map = self.contexts.write().await;
            if let Some(existing) = held(&mut map, &canonical, holder) {
                return Ok(existing);
            }
            if self
                .reserved
                .lock()
                .map_err(|_| "reservation list poisoned".to_string())?
                .iter()
                .any(|r| canonical.starts_with(r))
            {
                return Err(format!(
                    "{} is being renamed; try again when the rename has finished",
                    info.path
                ));
            }
            let mut state = ContextState {
                info: info.clone(),
                canonical_path: canonical,
                config: vault_config,
                incarnation: self.next_incarnation.fetch_add(1, Ordering::SeqCst) + 1,
                holders: HashSet::new(),
            };
            state.add_holder(holder);
            map.insert(info.id.clone(), state);
        }

        if let Some(alias) = &info.alias {
            self.claim_alias(alias, &info.id).await;
        }

        Ok(info)
    }

    /// Point `alias` at `id`. The last writer wins: two directories can carry
    /// the same default alias (`/work/notes` and `/personal/notes`), and the
    /// later registration owns the mapping.
    async fn claim_alias(&self, alias: &str, id: &str) {
        self.aliases
            .write()
            .await
            .insert(alias.to_string(), id.to_string());
    }

    /// Drop `alias` only while it still points at `id` — the one rule every
    /// site that gives an alias up follows. A space whose directory moved is
    /// registered anew under the same alias before the old registration is
    /// retired (issue 598), and a context that does not own the mapping must
    /// not take the owner's resolution with it when it is renamed or cleared.
    async fn release_alias_if_owned(&self, alias: &str, id: &str) {
        let mut aliases = self.aliases.write().await;
        if aliases.get(alias).map(String::as_str) == Some(id) {
            aliases.remove(alias);
        }
    }

    /// Remove a context entry by id, whoever holds it: §335 a revoked approval closes the entry for
    /// every window. Removal takes its alias mapping and clears `active_id` if it was active.
    pub async fn remove(&self, id: &str) -> Result<(), String> {
        let removed = self.contexts.write().await.remove(id);
        let Some(removed) = removed else {
            return Err(format!("Context not found: {id}"));
        };
        self.after_removal(id, &removed).await;
        Ok(())
    }

    /// Remove a context entry by id, for the window `holder`.
    ///
    /// §89 An entry another window still holds stays, with this window off its list.
    ///
    /// @returns whether the entry is gone
    pub async fn remove_for(&self, id: &str, holder: &str) -> Result<bool, String> {
        let removed = {
            let mut map = self.contexts.write().await;
            let Some(state) = map.get_mut(id) else {
                return Err(format!("Context not found: {id}"));
            };
            state.holders.remove(holder);
            if !state.holders.is_empty() {
                return Ok(false);
            }
            map.remove(id)
        };
        if let Some(removed) = removed {
            self.after_removal(id, &removed).await;
        }
        Ok(true)
    }

    /// §89 A window is gone: take it off every entry it held, and remove those left with no holder.
    ///
    /// @returns the id, path and incarnation of each entry removed, for the link index
    pub async fn release_holder(&self, holder: &str) -> Vec<(String, String, u64)> {
        let removed: Vec<(String, ContextState)> = {
            let mut map = self.contexts.write().await;
            let emptied: Vec<String> = map
                .iter_mut()
                .filter_map(|(id, state)| {
                    (state.holders.remove(holder) && state.holders.is_empty()).then(|| id.clone())
                })
                .collect();
            emptied
                .into_iter()
                .filter_map(|id| map.remove(&id).map(|state| (id, state)))
                .collect()
        };
        let mut released = Vec::with_capacity(removed.len());
        for (id, state) in removed {
            self.after_removal(&id, &state).await;
            released.push((id, state.info.path, state.incarnation));
        }
        released
    }

    async fn after_removal(&self, id: &str, removed: &ContextState) {
        // The alias goes only if this entry still owns it (`release_alias_if_owned`):
        // dropping an alias the replacement context now holds would break
        // `resolve_cross_vault_link` for it until restart.
        if let Some(alias) = removed.info.alias.as_ref() {
            self.release_alias_if_owned(alias, id).await;
        }

        // Clear active_id if it pointed to this entry.
        let mut active = self.active_id.write().await;
        if active.as_deref() == Some(id) {
            *active = None;
        }
    }

    // ── Active context ─────────────────────────────────────────────────────────

    /// Set the active context by id.
    pub async fn set_active(&self, id: &str) -> Result<(), String> {
        let map = self.contexts.read().await;
        if !map.contains_key(id) {
            return Err(format!("Context not found: {id}"));
        }
        drop(map);
        let mut active = self.active_id.write().await;
        *active = Some(id.to_string());
        Ok(())
    }

    /// Return the current active context id.
    pub async fn active_id(&self) -> Option<String> {
        self.active_id.read().await.clone()
    }

    /// §260 Phase 4a — the canonical root a vault-RELATIVE path resolves against,
    /// with the entry's type, for one registered context.
    ///
    /// Exists for the sandboxed plugin tier, whose paths are relative to a root it is
    /// never told (`plugin_cmd::check_plugin_file_path`): an absolute path would disclose
    /// the user's home directory to every `files`-granted plugin. The type comes along
    /// because a `File` context (§89 single-file mode) has no directory to join to.
    ///
    /// Returns the CANONICAL path, so the join happens below a symlink-resolved root and
    /// `validate_path_any`'s later `starts_with` compares like with like.
    pub async fn context_root(&self, context_id: &str) -> Option<(PathBuf, ContextType)> {
        let map = self.contexts.read().await;
        map.get(context_id)
            .map(|s| (s.canonical_path.clone(), s.info.context_type.clone()))
    }

    /// A context by id, as the link index sees it.
    pub async fn registered(&self, context_id: &str) -> Option<Registered> {
        let map = self.contexts.read().await;
        map.get(context_id).map(ContextState::registered)
    }

    /// The registered path and incarnation of a context — what `remove_context`
    /// hands the link index so a stale `forget` cannot wipe a newer registration.
    pub async fn registration(&self, context_id: &str) -> Option<(String, u64)> {
        let map = self.contexts.read().await;
        map.get(context_id)
            .map(|s| (s.info.path.clone(), s.incarnation))
    }

    /// The directory context registered for exactly this directory, in any
    /// spelling (trailing slash, symlink) — unlike `contexts_containing`, never a
    /// parent. A link index is built only from a registration (issue 263): a
    /// root that merely lies inside one would rebuild the parent's index from a
    /// subtree. `add` dedups by canonical path, so there is at most one.
    pub async fn context_registered_at(&self, path: &str) -> Option<Registered> {
        let canonical = resolve_canonical(path).ok()?;
        let map = self.contexts.read().await;
        map.values()
            .find(|s| {
                matches!(
                    s.info.context_type,
                    ContextType::Vault | ContextType::Folder
                ) && s.canonical_path == canonical
            })
            .map(ContextState::registered)
    }

    /// Every directory context whose root contains `path` — a file inside a
    /// vault, or the vault root itself in any spelling (trailing slash, symlink;
    /// both sides are canonical, like `validate_path_any`) — deepest first.
    /// Nested roots each scan the file, so callers that mutate or ask about a
    /// file must reach all of them. When no directory context contains the
    /// path, a `File` context (§89 single-file mode) registered for that very
    /// file is the only entry. Empty when no registered context contains it.
    pub async fn contexts_containing(&self, path: &str) -> Vec<Registered> {
        let Ok(canonical) = resolve_canonical(path) else {
            return Vec::new();
        };
        let map = self.contexts.read().await;
        let mut directories: Vec<&ContextState> = map
            .values()
            .filter(|s| {
                matches!(
                    s.info.context_type,
                    ContextType::Vault | ContextType::Folder
                ) && canonical.starts_with(&s.canonical_path)
            })
            .collect();
        if directories.is_empty() {
            return map
                .values()
                .filter(|s| {
                    s.info.context_type == ContextType::File && canonical == s.canonical_path
                })
                .map(ContextState::registered)
                .take(1)
                .collect();
        }
        directories.sort_by_key(|s| std::cmp::Reverse(s.canonical_path.as_os_str().len()));
        directories
            .into_iter()
            .map(ContextState::registered)
            .collect()
    }

    /// issue 824: every directory context (Vault, Folder) that overlaps the tree at `path`, in
    /// either direction — registered under it, or containing it. A watcher rooted at `path` sees
    /// changes in both: a vault root watches its own nested registrations (`/v` and `/v/sub`),
    /// and the parent folder of an out-of-vault tab (`/work`) can hold a vault (`/work/v`).
    /// Judged on canonical paths like `contexts_containing`, in no set order. Empty when `path`
    /// does not resolve.
    pub async fn directory_contexts_overlapping(&self, path: &str) -> Vec<Registered> {
        let Ok(canonical) = resolve_canonical(path) else {
            return Vec::new();
        };
        let map = self.contexts.read().await;
        map.values()
            .filter(|s| {
                matches!(
                    s.info.context_type,
                    ContextType::Vault | ContextType::Folder
                ) && (canonical.starts_with(&s.canonical_path)
                    || s.canonical_path.starts_with(&canonical))
            })
            .map(ContextState::registered)
            .collect()
    }

    /// issue 545: the canonical root of the vault or folder context named by
    /// `context_id` — the export's owning context, chosen by the frontend
    /// (`owningDirectoryContext` in src/utils/export/pandoc-image-policy.ts) — when the
    /// document lies inside it; `None` otherwise, and for a `File` context,
    /// which authorizes exactly one file, and for an unknown id. No wider
    /// search is made here: this is the boundary, judged on canonical paths,
    /// and a request that names a context the document is not in fails rather
    /// than being redirected to one it is in.
    pub async fn owning_directory_root(
        &self,
        document_path: &str,
        context_id: Option<&str>,
    ) -> Option<PathBuf> {
        let canonical = resolve_canonical(document_path).ok()?;
        let (root, kind) = self.context_root(context_id?).await?;
        match kind {
            ContextType::Vault | ContextType::Folder if canonical.starts_with(&root) => Some(root),
            _ => None,
        }
    }

    /// §5.12: the canonical folder an HTML or PDF export of `document_path` may
    /// inline images from — the `asset://` grant (`asset_scope_grant`) of the
    /// context `context_id` names, when that context holds the document: a
    /// vault or folder whose canonical root contains it, or a `File` context
    /// registered for exactly it, whose grant is the folder it sits in
    /// (§329.2). The frontend names the context (`exportImageScope` in
    /// src/utils/export/export-html-image-policy.ts); a context that does not
    /// hold the document gives `None`, as does an unknown id. For a vault or a
    /// folder this is `owning_directory_root`; it differs for a `File`
    /// context, where the Pandoc route reads nothing and this route reads the
    /// folder the editor already shows images from.
    pub async fn export_image_root(
        &self,
        document_path: &str,
        context_id: &str,
    ) -> Option<PathBuf> {
        let canonical = resolve_canonical(document_path).ok()?;
        let (info, root) = {
            let map = self.contexts.read().await;
            let state = map.get(context_id)?;
            (state.info.clone(), state.canonical_path.clone())
        };
        let holds = match info.context_type {
            ContextType::Vault | ContextType::Folder => canonical.starts_with(&root),
            ContextType::File => canonical == root,
        };
        if !holds {
            return None;
        }
        match super::asset_grant::asset_scope_grant(&info) {
            super::asset_grant::AssetScopeGrant::Dir(dir) => {
                resolve_canonical(&dir.to_string_lossy()).ok()
            }
            // A file with no parent directory grants only itself: no image beside it.
            super::asset_grant::AssetScopeGrant::File(_) => None,
        }
    }

    // ── Listing ────────────────────────────────────────────────────────────────

    /// Return all registered contexts sorted by `added_at` (ascending).
    pub async fn list(&self) -> Vec<ContextInfo> {
        let map = self.contexts.read().await;
        let mut entries: Vec<ContextInfo> = map.values().map(|s| s.info.clone()).collect();
        entries.sort_by_key(|e| e.added_at);
        entries
    }

    // ── Path validation ────────────────────────────────────────────────────────

    /// Check that `path` is confined within the context identified by `context_id`.
    ///
    /// - `File` context: exact canonical match only.
    /// - `Vault`/`Folder` context: path must start with the context root.
    ///
    /// Uses canonicalization on both sides to prevent symlink traversal.
    #[allow(dead_code)] // Public API for single-context validation (used by tests, future IPC with contextId param)
    pub async fn validate_path(&self, path: &str, context_id: &str) -> Result<(), String> {
        let map = self.contexts.read().await;
        let state = map
            .get(context_id)
            .ok_or_else(|| format!("Context not found: {context_id}"))?;

        let canonical_path = resolve_canonical(path)?;
        let root = &state.canonical_path;

        match state.info.context_type {
            ContextType::File => {
                if canonical_path != *root {
                    return Err("Access denied: path does not match file context".to_string());
                }
            }
            ContextType::Vault | ContextType::Folder => {
                if !canonical_path.starts_with(root) {
                    return Err("Access denied: path is outside the context root".to_string());
                }
            }
        }

        Ok(())
    }

    /// Validate `path` against the active context.
    ///
    /// If no context is active, all paths are allowed (backward-compatibility with
    /// single-vault mode where `VaultRootState` already handles confinement).
    #[allow(dead_code)] // Public API for active-context validation (future use when contextId is added to IPC)
    pub async fn validate_path_active(&self, path: &str) -> Result<(), String> {
        let active = self.active_id.read().await.clone();
        match active {
            None => Ok(()),
            Some(id) => self.validate_path(path, &id).await,
        }
    }

    /// §88 Validate that `path` is within ANY registered context.
    ///
    /// Used by file IPC commands to allow cross-context file access in multi-vault
    /// scenarios (e.g., a tab from Vault A should still read its file even when
    /// Vault B is the active context).
    ///
    /// If no contexts are registered, returns `Ok(())` for backward compatibility.
    pub async fn validate_path_any(&self, path: &str) -> Result<(), String> {
        let canonical_path = resolve_canonical(path)?;
        let contexts = self.contexts.read().await;

        if contexts.is_empty() {
            return Ok(());
        }

        for state in contexts.values() {
            match state.info.context_type {
                ContextType::File => {
                    if canonical_path == state.canonical_path {
                        return Ok(());
                    }
                }
                ContextType::Vault | ContextType::Folder => {
                    if canonical_path.starts_with(&state.canonical_path) {
                        return Ok(());
                    }
                }
            }
        }

        Err("Access denied: path is outside all registered contexts".to_string())
    }

    // ── Metadata updates ──────────────────────────────────────────────────────

    /// Update the alias for a context. Also updates the aliases HashMap.
    pub async fn update_alias(&self, context_id: &str, new_alias: String) -> Result<(), String> {
        let mut contexts = self.contexts.write().await;
        let state = contexts
            .get_mut(context_id)
            .ok_or_else(|| format!("Context not found: {}", context_id))?;

        if let Some(old_alias) = state.info.alias.take() {
            self.release_alias_if_owned(&old_alias, context_id).await;
        }

        // Set the new alias (an empty one clears it).
        if !new_alias.is_empty() {
            self.claim_alias(&new_alias, context_id).await;
            state.info.alias = Some(new_alias);
        }

        Ok(())
    }

    /// Update label for a context.
    pub async fn update_label(&self, context_id: &str, label: String) -> Result<(), String> {
        let mut contexts = self.contexts.write().await;
        let state = contexts
            .get_mut(context_id)
            .ok_or_else(|| format!("Context not found: {}", context_id))?;
        state.info.label = label;
        Ok(())
    }

    /// Update color for a context.
    pub async fn update_color(&self, context_id: &str, color: String) -> Result<(), String> {
        let mut contexts = self.contexts.write().await;
        let state = contexts
            .get_mut(context_id)
            .ok_or_else(|| format!("Context not found: {}", context_id))?;
        state.info.color = color;
        Ok(())
    }

    // ── Config access ──────────────────────────────────────────────────────────

    /// Return the `VaultConfig` for a context (only populated for Vault contexts).
    pub async fn get_config(&self, context_id: &str) -> Result<Option<VaultConfig>, String> {
        let map = self.contexts.read().await;
        let state = map
            .get(context_id)
            .ok_or_else(|| format!("Context not found: {context_id}"))?;
        Ok(state.config.clone())
    }

    // ── Alias resolution ───────────────────────────────────────────────────────

    /// Resolve an alias string to a context id.
    /// §87 Used by resolve_cross_vault_link IPC command.
    pub async fn resolve_alias(&self, alias: &str) -> Option<String> {
        self.aliases.read().await.get(alias).cloned()
    }
}

impl Default for ContextManager {
    fn default() -> Self {
        Self::new()
    }
}

// ── Helpers ────────────────────────────────────────────────────────────────────

/// Canonicalize a path, walking up ancestors for paths that do not exist yet
/// (same logic as `check_vault` in `fs_cmd.rs`).
pub fn resolve_canonical(path: &str) -> Result<PathBuf, String> {
    match std::fs::canonicalize(path) {
        Ok(p) => Ok(p),
        Err(_) => {
            let target = Path::new(path);
            let mut pending: Vec<std::ffi::OsString> = Vec::new();
            let mut current = target;
            loop {
                match std::fs::canonicalize(current) {
                    Ok(canonical) => {
                        let mut result = canonical;
                        for component in pending.into_iter().rev() {
                            result = result.join(component);
                        }
                        return Ok(result);
                    }
                    Err(_) => {
                        let name = current.file_name().ok_or_else(|| {
                            "Cannot resolve path: no existing ancestor found".to_string()
                        })?;
                        pending.push(name.to_os_string());
                        current = current.parent().ok_or_else(|| {
                            "Cannot resolve path: no existing ancestor found".to_string()
                        })?;
                    }
                }
            }
        }
    }
}

// ── Tests ──────────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn make_info(id: &str, path: &str, kind: ContextType) -> ContextInfo {
        ContextInfo {
            id: id.to_string(),
            context_type: kind,
            path: path.to_string(),
            label: id.to_string(),
            color: "#ffffff".to_string(),
            alias: None,
            vault_type: None,
            added_at: 0,
        }
    }

    fn make_info_with_alias(id: &str, path: &str, alias: &str) -> ContextInfo {
        ContextInfo {
            id: id.to_string(),
            context_type: ContextType::Vault,
            path: path.to_string(),
            label: id.to_string(),
            color: "#ffffff".to_string(),
            alias: Some(alias.to_string()),
            vault_type: None,
            added_at: 0,
        }
    }

    /// A file for `File` contexts to register, and the directory that keeps it alive.
    fn a_file() -> (TempDir, String) {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("note.md");
        std::fs::write(&path, "x").unwrap();
        (dir, path.to_str().unwrap().to_string())
    }

    // §89 이것을 실패시키는 것: 소유자를 세지 않으면 파일 창을 닫을 때 같은 파일을 연 main 탭의 쓰기가 거부되고,
    // main 이 탭을 닫을 때 파일 창의 쓰기가 거부된다.
    #[tokio::test]
    async fn a_file_context_stays_until_its_last_window_lets_go() {
        let (_dir, path) = a_file();
        let mgr = ContextManager::new();
        let first = mgr
            .add_held_by(make_info("f1", &path, ContextType::File), "main")
            .await
            .unwrap();
        let second = mgr
            .add_held_by(make_info("f2", &path, ContextType::File), "file-1")
            .await
            .unwrap();
        assert_eq!(first.id, second.id, "one registration per path");

        assert!(!mgr.remove_for("f1", "main").await.unwrap());
        assert_eq!(mgr.list().await.len(), 1);

        assert!(mgr.remove_for("f1", "file-1").await.unwrap());
        assert!(mgr.list().await.is_empty());
    }

    #[tokio::test]
    async fn removing_for_a_window_that_never_held_it_leaves_the_holders_alone() {
        let (_dir, path) = a_file();
        let mgr = ContextManager::new();
        mgr.add_held_by(make_info("f1", &path, ContextType::File), "file-1")
            .await
            .unwrap();

        assert!(!mgr.remove_for("f1", "main").await.unwrap());

        assert_eq!(mgr.list().await.len(), 1);
    }

    // The pair: nothing else is held, so a directory context goes when it is closed. A window on a
    // file inside it does not keep the whole vault open under the main window.
    #[tokio::test]
    async fn a_directory_context_goes_when_it_is_closed() {
        let dir = TempDir::new().unwrap();
        let mgr = ContextManager::new();
        mgr.add_held_by(
            make_info("v1", dir.path().to_str().unwrap(), ContextType::Vault),
            "main",
        )
        .await
        .unwrap();
        mgr.add_held_by(
            make_info("v2", dir.path().to_str().unwrap(), ContextType::Vault),
            "file-1",
        )
        .await
        .unwrap();

        assert!(mgr.remove_for("v1", "main").await.unwrap());
        assert!(mgr.list().await.is_empty());
    }

    #[tokio::test]
    async fn removing_an_unknown_context_for_a_window_is_an_error() {
        let mgr = ContextManager::new();
        assert!(mgr.remove_for("nope", "main").await.is_err());
    }

    // 이것을 실패시키는 것: 창이 사라져도 소유가 남으면 그 파일의 등록이 앱을 끌 때까지 남고, 다른 창의 것까지
    // 지우면 그 창의 쓰기가 거부된다.
    #[tokio::test]
    async fn a_window_going_away_removes_only_what_it_alone_held() {
        let (_shared_dir, shared) = a_file();
        let (_own_dir, own) = a_file();
        let mgr = ContextManager::new();
        mgr.add_held_by(make_info("shared", &shared, ContextType::File), "main")
            .await
            .unwrap();
        mgr.add_held_by(make_info("shared", &shared, ContextType::File), "file-1")
            .await
            .unwrap();
        mgr.add_held_by(make_info("own", &own, ContextType::File), "file-1")
            .await
            .unwrap();

        let released = mgr.release_holder("file-1").await;

        assert_eq!(released.len(), 1);
        assert_eq!(released[0].0, "own");
        assert_eq!(released[0].1, own);
        let left = mgr.list().await;
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].id, "shared");
        assert!(mgr.remove_for("shared", "main").await.unwrap());
    }

    // §89 파일 창이 vault 안의 파일을 잡으면 vault 를 닫아도 그 파일은 쓸 수 있고, 나머지는 닫힌다.
    #[tokio::test]
    async fn a_file_held_inside_a_vault_outlives_the_vault_and_only_it() {
        let dir = TempDir::new().unwrap();
        let held = dir.path().join("held.md");
        let other = dir.path().join("other.md");
        std::fs::write(&held, "x").unwrap();
        std::fs::write(&other, "x").unwrap();
        let mgr = ContextManager::new();
        mgr.add_held_by(
            make_info("v1", dir.path().to_str().unwrap(), ContextType::Vault),
            "main",
        )
        .await
        .unwrap();
        mgr.add_held_by(
            make_info("f1", held.to_str().unwrap(), ContextType::File),
            "file-1",
        )
        .await
        .unwrap();

        assert!(mgr.remove_for("v1", "main").await.unwrap());

        assert!(mgr.validate_path_any(held.to_str().unwrap()).await.is_ok());
        assert!(mgr
            .validate_path_any(other.to_str().unwrap())
            .await
            .is_err());
    }

    #[tokio::test]
    async fn removing_outright_ignores_who_holds_it() {
        let (_dir, path) = a_file();
        let mgr = ContextManager::new();
        mgr.add_held_by(make_info("f1", &path, ContextType::File), "file-1")
            .await
            .unwrap();

        mgr.remove("f1").await.unwrap();

        assert!(mgr.list().await.is_empty());
    }

    #[tokio::test]
    async fn a_file_context_added_without_a_holder_goes_on_the_first_removal() {
        let (_dir, path) = a_file();
        let mgr = ContextManager::new();
        mgr.add(make_info("f1", &path, ContextType::File))
            .await
            .unwrap();

        assert!(mgr.remove_for("f1", "main").await.unwrap());
    }

    #[tokio::test]
    async fn add_and_list() {
        let dir = TempDir::new().unwrap();
        let mgr = ContextManager::new();
        let info = make_info("v1", dir.path().to_str().unwrap(), ContextType::Vault);
        mgr.add(info).await.unwrap();
        let list = mgr.list().await;
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, "v1");
    }

    #[tokio::test]
    async fn add_nonexistent_fails() {
        let mgr = ContextManager::new();
        let info = make_info("v1", "/nonexistent/path/xyz", ContextType::Vault);
        assert!(mgr.add(info).await.is_err());
    }

    #[tokio::test]
    async fn removing_a_retired_context_keeps_an_alias_the_replacement_now_owns() {
        // issue 598: a space moved to a new directory is registered anew under
        // the same alias BEFORE the old registration is retired.
        let dir_a = tempfile::tempdir().unwrap();
        let dir_b = tempfile::tempdir().unwrap();
        let mgr = ContextManager::new();
        mgr.add(make_info_with_alias(
            "old",
            dir_a.path().to_str().unwrap(),
            "journal",
        ))
        .await
        .unwrap();
        mgr.add(make_info_with_alias(
            "new",
            dir_b.path().to_str().unwrap(),
            "journal",
        ))
        .await
        .unwrap();
        mgr.remove_for("old", "main").await.unwrap();
        assert_eq!(mgr.resolve_alias("journal").await.as_deref(), Some("new"));
        // Retiring the owner does drop it.
        mgr.remove_for("new", "main").await.unwrap();
        assert_eq!(mgr.resolve_alias("journal").await, None);
    }

    #[tokio::test]
    async fn renaming_a_non_owner_alias_keeps_the_owner_mapping() {
        // `/work/notes` and `/personal/notes` both default to "notes"; the
        // later add owns the mapping.
        let dir_a = tempfile::tempdir().unwrap();
        let dir_b = tempfile::tempdir().unwrap();
        let mgr = ContextManager::new();
        mgr.add(make_info_with_alias(
            "a",
            dir_a.path().to_str().unwrap(),
            "notes",
        ))
        .await
        .unwrap();
        mgr.add(make_info_with_alias(
            "b",
            dir_b.path().to_str().unwrap(),
            "notes",
        ))
        .await
        .unwrap();
        assert_eq!(mgr.resolve_alias("notes").await.as_deref(), Some("b"));

        mgr.update_alias("a", "work".to_string()).await.unwrap();
        assert_eq!(mgr.resolve_alias("notes").await.as_deref(), Some("b"));
        assert_eq!(mgr.resolve_alias("work").await.as_deref(), Some("a"));
        // The owner renaming itself does move the mapping.
        mgr.update_alias("b", "personal".to_string()).await.unwrap();
        assert_eq!(mgr.resolve_alias("notes").await, None);
        assert_eq!(mgr.resolve_alias("personal").await.as_deref(), Some("b"));
    }

    #[tokio::test]
    async fn clearing_a_non_owner_alias_keeps_the_owner_mapping() {
        let dir_a = tempfile::tempdir().unwrap();
        let dir_b = tempfile::tempdir().unwrap();
        let mgr = ContextManager::new();
        mgr.add(make_info_with_alias(
            "a",
            dir_a.path().to_str().unwrap(),
            "notes",
        ))
        .await
        .unwrap();
        mgr.add(make_info_with_alias(
            "b",
            dir_b.path().to_str().unwrap(),
            "notes",
        ))
        .await
        .unwrap();

        mgr.update_alias("a", String::new()).await.unwrap();
        assert_eq!(mgr.resolve_alias("notes").await.as_deref(), Some("b"));
        let a = mgr.list().await.into_iter().find(|c| c.id == "a").unwrap();
        assert_eq!(a.alias, None);
    }

    #[tokio::test]
    async fn owning_directory_root_is_the_named_context_only_when_it_holds_the_document() {
        let vault = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        let lone = tempfile::tempdir().unwrap();
        let vault_root = std::fs::canonicalize(vault.path()).unwrap();
        std::fs::create_dir_all(vault_root.join("sub")).unwrap();
        std::fs::write(vault_root.join("sub/a.md"), "x").unwrap();
        let lone_root = std::fs::canonicalize(lone.path()).unwrap();
        std::fs::write(lone_root.join("solo.md"), "x").unwrap();

        let mgr = ContextManager::new();
        mgr.add(make_info(
            "v",
            vault_root.to_str().unwrap(),
            ContextType::Vault,
        ))
        .await
        .unwrap();
        mgr.add(make_info(
            "s",
            vault_root.join("sub").to_str().unwrap(),
            ContextType::Folder,
        ))
        .await
        .unwrap();
        mgr.add(make_info(
            "o",
            other.path().to_str().unwrap(),
            ContextType::Vault,
        ))
        .await
        .unwrap();
        mgr.add(make_info(
            "f",
            lone_root.join("solo.md").to_str().unwrap(),
            ContextType::File,
        ))
        .await
        .unwrap();
        let doc = vault_root.join("sub/a.md");
        let doc = doc.to_str().unwrap();

        // Either directory context that holds the document, as named.
        assert_eq!(
            mgr.owning_directory_root(doc, Some("v")).await,
            Some(vault_root.clone())
        );
        assert_eq!(
            mgr.owning_directory_root(doc, Some("s")).await,
            Some(vault_root.join("sub"))
        );
        // A context that does not hold the document, an unknown id, no id at
        // all, a File context: nothing — no wider search on this path.
        assert_eq!(mgr.owning_directory_root(doc, Some("o")).await, None);
        assert_eq!(mgr.owning_directory_root(doc, Some("no-such")).await, None);
        assert_eq!(mgr.owning_directory_root(doc, None).await, None);
        let solo = lone_root.join("solo.md");
        assert_eq!(
            mgr.owning_directory_root(solo.to_str().unwrap(), Some("f"))
                .await,
            None
        );
    }

    /// What fails this: taking the named context's root without asking whether it holds the
    /// document — `o` would then hand back a vault the note is not in.
    #[tokio::test]
    async fn export_image_root_is_the_named_contexts_grant_when_it_holds_the_document() {
        let vault = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        let lone = tempfile::tempdir().unwrap();
        let vault_root = std::fs::canonicalize(vault.path()).unwrap();
        std::fs::create_dir_all(vault_root.join("sub")).unwrap();
        std::fs::write(vault_root.join("sub/a.md"), "x").unwrap();
        let lone_root = std::fs::canonicalize(lone.path()).unwrap();
        std::fs::write(lone_root.join("solo.md"), "x").unwrap();
        std::fs::write(lone_root.join("other.md"), "x").unwrap();

        let mgr = ContextManager::new();
        for (id, path, kind) in [
            ("v", vault_root.clone(), ContextType::Vault),
            ("s", vault_root.join("sub"), ContextType::Folder),
            (
                "o",
                std::fs::canonicalize(other.path()).unwrap(),
                ContextType::Vault,
            ),
            ("f", lone_root.join("solo.md"), ContextType::File),
        ] {
            mgr.add(make_info(id, path.to_str().unwrap(), kind))
                .await
                .unwrap();
        }
        let doc = vault_root.join("sub/a.md");
        let doc = doc.to_str().unwrap();

        assert_eq!(
            mgr.export_image_root(doc, "v").await,
            Some(vault_root.clone())
        );
        assert_eq!(
            mgr.export_image_root(doc, "s").await,
            Some(vault_root.join("sub"))
        );
        assert_eq!(mgr.export_image_root(doc, "o").await, None);
        assert_eq!(mgr.export_image_root(doc, "no-such").await, None);
        // A file opened on its own: the folder it sits in, as `asset://` grants it — but
        // only for that file, not for a neighbour the File context was not registered for.
        let solo = lone_root.join("solo.md");
        assert_eq!(
            mgr.export_image_root(solo.to_str().unwrap(), "f").await,
            Some(lone_root.clone())
        );
        let neighbour = lone_root.join("other.md");
        assert_eq!(
            mgr.export_image_root(neighbour.to_str().unwrap(), "f")
                .await,
            None
        );
    }

    #[tokio::test]
    async fn remove() {
        let dir = TempDir::new().unwrap();
        let mgr = ContextManager::new();
        let info = make_info("v1", dir.path().to_str().unwrap(), ContextType::Vault);
        mgr.add(info).await.unwrap();
        mgr.remove_for("v1", "main").await.unwrap();
        assert!(mgr.list().await.is_empty());
    }

    #[tokio::test]
    async fn set_active() {
        let dir = TempDir::new().unwrap();
        let mgr = ContextManager::new();
        let info = make_info("v1", dir.path().to_str().unwrap(), ContextType::Vault);
        mgr.add(info).await.unwrap();
        mgr.set_active("v1").await.unwrap();
        assert_eq!(mgr.active_id().await.as_deref(), Some("v1"));
    }

    #[tokio::test]
    async fn set_active_unknown_fails() {
        let mgr = ContextManager::new();
        assert!(mgr.set_active("no-such-id").await.is_err());
    }

    #[tokio::test]
    async fn remove_active_clears() {
        let dir = TempDir::new().unwrap();
        let mgr = ContextManager::new();
        let info = make_info("v1", dir.path().to_str().unwrap(), ContextType::Vault);
        mgr.add(info).await.unwrap();
        mgr.set_active("v1").await.unwrap();
        mgr.remove_for("v1", "main").await.unwrap();
        assert!(mgr.active_id().await.is_none());
    }

    #[tokio::test]
    async fn validate_path_within() {
        let dir = TempDir::new().unwrap();
        let mgr = ContextManager::new();
        let info = make_info("v1", dir.path().to_str().unwrap(), ContextType::Vault);
        mgr.add(info).await.unwrap();

        // Create a file inside so resolve_canonical works for a concrete path.
        let inner = dir.path().join("notes.md");
        std::fs::write(&inner, "").unwrap();
        mgr.validate_path(inner.to_str().unwrap(), "v1")
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn validate_path_outside_fails() {
        let dir = TempDir::new().unwrap();
        let other_dir = TempDir::new().unwrap();
        let mgr = ContextManager::new();
        let info = make_info("v1", dir.path().to_str().unwrap(), ContextType::Vault);
        mgr.add(info).await.unwrap();

        let outside = other_dir.path().join("secret.txt");
        std::fs::write(&outside, "").unwrap();
        assert!(mgr
            .validate_path(outside.to_str().unwrap(), "v1")
            .await
            .is_err());
    }

    #[tokio::test]
    async fn validate_path_no_active_allows_all() {
        let mgr = ContextManager::new();
        // No active context — all paths are allowed.
        mgr.validate_path_active("/any/path/at/all").await.unwrap();
    }

    #[tokio::test]
    async fn alias_registration() {
        let dir = TempDir::new().unwrap();
        let mgr = ContextManager::new();
        let info = make_info_with_alias("v1", dir.path().to_str().unwrap(), "work");
        mgr.add(info).await.unwrap();
        assert_eq!(mgr.resolve_alias("work").await.as_deref(), Some("v1"));
    }

    #[tokio::test]
    async fn alias_removed_on_remove() {
        let dir = TempDir::new().unwrap();
        let mgr = ContextManager::new();
        let info = make_info_with_alias("v1", dir.path().to_str().unwrap(), "work");
        mgr.add(info).await.unwrap();
        mgr.remove_for("v1", "main").await.unwrap();
        assert!(mgr.resolve_alias("work").await.is_none());
    }

    // §88 Dedup by path tests

    #[tokio::test]
    async fn add_dedup_returns_existing() {
        let dir = TempDir::new().unwrap();
        let mgr = ContextManager::new();
        let info1 = make_info(
            "legacy-1",
            dir.path().to_str().unwrap(),
            ContextType::Folder,
        );
        let saved1 = mgr.add(info1).await.unwrap();
        assert_eq!(saved1.id, "legacy-1");

        // Adding with a different ID but same path should return the existing entry
        let info2 = make_info("ctx-2", dir.path().to_str().unwrap(), ContextType::Folder);
        let saved2 = mgr.add(info2).await.unwrap();
        assert_eq!(saved2.id, "legacy-1"); // returns existing, not "ctx-2"

        // Only one entry in the list
        assert_eq!(mgr.list().await.len(), 1);
    }

    #[tokio::test]
    async fn add_different_paths_not_deduped() {
        let dir1 = TempDir::new().unwrap();
        let dir2 = TempDir::new().unwrap();
        let mgr = ContextManager::new();
        let info1 = make_info("v1", dir1.path().to_str().unwrap(), ContextType::Vault);
        let info2 = make_info("v2", dir2.path().to_str().unwrap(), ContextType::Vault);
        mgr.add(info1).await.unwrap();
        mgr.add(info2).await.unwrap();
        assert_eq!(mgr.list().await.len(), 2);
    }

    // §88 validate_path_any tests

    #[tokio::test]
    async fn validate_path_any_within_any_context() {
        let dir1 = TempDir::new().unwrap();
        let dir2 = TempDir::new().unwrap();
        let mgr = ContextManager::new();
        let info1 = make_info("v1", dir1.path().to_str().unwrap(), ContextType::Vault);
        let info2 = make_info("v2", dir2.path().to_str().unwrap(), ContextType::Vault);
        mgr.add(info1).await.unwrap();
        mgr.add(info2).await.unwrap();
        mgr.set_active("v1").await.unwrap();

        // File inside v2 (non-active) should pass validate_path_any
        let inner2 = dir2.path().join("notes.md");
        std::fs::write(&inner2, "").unwrap();
        mgr.validate_path_any(inner2.to_str().unwrap())
            .await
            .unwrap();

        // File inside v1 (active) should also pass
        let inner1 = dir1.path().join("doc.md");
        std::fs::write(&inner1, "").unwrap();
        mgr.validate_path_any(inner1.to_str().unwrap())
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn validate_path_any_outside_all_fails() {
        let dir1 = TempDir::new().unwrap();
        let other = TempDir::new().unwrap();
        let mgr = ContextManager::new();
        let info1 = make_info("v1", dir1.path().to_str().unwrap(), ContextType::Vault);
        mgr.add(info1).await.unwrap();

        let outside = other.path().join("secret.txt");
        std::fs::write(&outside, "").unwrap();
        assert!(mgr
            .validate_path_any(outside.to_str().unwrap())
            .await
            .is_err());
    }

    #[tokio::test]
    async fn validate_path_any_no_contexts_allows_all() {
        let mgr = ContextManager::new();
        // No contexts registered — all paths allowed for backward compat
        mgr.validate_path_any("/any/path").await.unwrap();
    }

    #[tokio::test]
    async fn validate_path_any_path_in_non_active_context_passes() {
        let dir_a = TempDir::new().unwrap();
        let dir_b = TempDir::new().unwrap();
        let mgr = ContextManager::new();
        let info_a = make_info("a", dir_a.path().to_str().unwrap(), ContextType::Folder);
        let info_b = make_info("b", dir_b.path().to_str().unwrap(), ContextType::Vault);
        mgr.add(info_a).await.unwrap();
        mgr.add(info_b).await.unwrap();
        mgr.set_active("a").await.unwrap();

        // A file in context B (non-active) should pass validate_path_any
        let file_in_b = dir_b.path().join("doc.md");
        std::fs::write(&file_in_b, "content").unwrap();
        mgr.validate_path_any(file_in_b.to_str().unwrap())
            .await
            .unwrap();

        // But validate_path_active should fail (active is A, file is in B)
        assert!(mgr
            .validate_path_active(file_in_b.to_str().unwrap())
            .await
            .is_err());
    }

    #[test]
    fn resolve_canonical_nonexistent_walks_ancestors() {
        let dir = TempDir::new().unwrap();
        // Path where the file does not exist yet, but parent does
        let nonexistent = dir.path().join("subdir").join("new-file.md");
        let result = resolve_canonical(nonexistent.to_str().unwrap()).unwrap();
        // Should resolve to canonical parent + pending components
        assert!(result.ends_with("subdir/new-file.md") || result.ends_with("subdir\\new-file.md"));
        // The canonical prefix should match the real temp dir
        let canonical_dir = std::fs::canonicalize(dir.path()).unwrap();
        assert!(result.starts_with(&canonical_dir));
    }

    #[tokio::test]
    async fn validate_path_any_file_context_exact_match() {
        let dir = TempDir::new().unwrap();
        let file_path = dir.path().join("single.md");
        std::fs::write(&file_path, "hello").unwrap();

        let mgr = ContextManager::new();
        let info = make_info("f1", file_path.to_str().unwrap(), ContextType::File);
        mgr.add(info).await.unwrap();

        // Exact match passes
        mgr.validate_path_any(file_path.to_str().unwrap())
            .await
            .unwrap();

        // Different file in same dir fails (File context = exact match only)
        let other_file = dir.path().join("other.md");
        std::fs::write(&other_file, "").unwrap();
        assert!(mgr
            .validate_path_any(other_file.to_str().unwrap())
            .await
            .is_err());
    }

    #[tokio::test]
    async fn add_refuses_a_directory_context_on_a_file_and_a_file_context_on_a_directory() {
        let dir = TempDir::new().unwrap();
        let file = dir.path().join("note.md");
        std::fs::write(&file, "x").unwrap();
        let mgr = ContextManager::new();
        let err = mgr
            .add(make_info("f", file.to_str().unwrap(), ContextType::Folder))
            .await
            .unwrap_err();
        assert!(err.contains("Not a directory"), "{err}");
        let err = mgr
            .add(make_info(
                "v",
                dir.path().to_str().unwrap(),
                ContextType::File,
            ))
            .await
            .unwrap_err();
        assert!(err.contains("Not a file"), "{err}");
        assert!(mgr.list().await.is_empty());
    }

    #[tokio::test]
    async fn concurrent_adds_of_one_directory_register_it_once() {
        use std::future::Future;
        let dir = TempDir::new().unwrap();
        let root = dir.path().to_str().unwrap().to_string();
        let mgr = ContextManager::new();
        let mut a = Box::pin(mgr.add(make_info("ctx-a", &root, ContextType::Folder)));
        let mut b = Box::pin(mgr.add(make_info("ctx-b", &root, ContextType::Folder)));
        // Park both behind the registry lock, so neither has inserted when the
        // other passes its fast-path dedup check.
        let guard = mgr.contexts.write().await;
        {
            let mut task = std::task::Context::from_waker(futures::task::noop_waker_ref());
            assert!(a.as_mut().poll(&mut task).is_pending());
            assert!(b.as_mut().poll(&mut task).is_pending());
        }
        drop(guard);
        let (a, b) = tokio::join!(a, b);
        let (a, b) = (a.unwrap(), b.unwrap());
        assert_eq!(a.id, b.id);
        assert_eq!(mgr.list().await.len(), 1);
    }

    #[tokio::test]
    async fn context_registered_at_matches_only_the_registered_directory_itself() {
        let dir = TempDir::new().unwrap();
        let root = dir.path().to_str().unwrap().to_string();
        std::fs::create_dir(dir.path().join("sub")).unwrap();
        std::fs::write(dir.path().join("n.md"), "x").unwrap();
        let mgr = ContextManager::new();
        mgr.add(make_info("ctx", &root, ContextType::Folder))
            .await
            .unwrap();
        let found = mgr
            .context_registered_at(&format!("{root}/"))
            .await
            .unwrap();
        assert_eq!(found.info.path, root);
        assert_eq!(found.incarnation, 1);
        assert_eq!(found.canonical_path, dir.path().canonicalize().unwrap());
        assert!(mgr
            .context_registered_at(&format!("{root}/sub"))
            .await
            .is_none());
        assert!(mgr
            .context_registered_at(dir.path().parent().unwrap().to_str().unwrap())
            .await
            .is_none());
        // A File context registered for a file inside is not a build root.
        let note = dir.path().join("n.md");
        mgr.add(make_info("f", note.to_str().unwrap(), ContextType::File))
            .await
            .unwrap();
        assert!(mgr
            .context_registered_at(note.to_str().unwrap())
            .await
            .is_none());
    }

    #[tokio::test]
    async fn a_re_registration_gets_a_larger_incarnation() {
        let dir = TempDir::new().unwrap();
        let root = dir.path().to_str().unwrap().to_string();
        let mgr = ContextManager::new();
        mgr.add(make_info("ctx", &root, ContextType::Folder))
            .await
            .unwrap();
        let (_, first) = mgr.registration("ctx").await.unwrap();
        mgr.remove_for("ctx", "main").await.unwrap();
        mgr.add(make_info("ctx", &root, ContextType::Folder))
            .await
            .unwrap();
        let (path, second) = mgr.registration("ctx").await.unwrap();
        assert_eq!(path, root);
        assert!(second > first);
    }
}
