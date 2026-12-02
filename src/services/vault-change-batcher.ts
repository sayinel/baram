// §393 Batch the file watcher's events into `sync_index_paths` calls (spec 0072 §6, D12 · D13).
//
// The watcher coalesces nothing — one atomic save is two or more events — so events are kept as
// a SET OF PATHS plus one bit each: whether every event for it was `file:changed`. What happened
// otherwise does not matter; Rust judges each path by what it is on disk when the batch is synced.
// A batch goes out when no event arrived for `quietMs`, or `maxWaitMs` after its first event, so
// a steady stream of writes still syncs. Batches are SERIAL: events that arrive while one is
// syncing form the next, and a timer that fires meanwhile sends it once the current one settles.
// `onSynced` runs only after `sync` resolved — what lets a listener read the index on hearing — and
// only for an answer that names a context; the batcher reads nothing else of the answer.
//
// A failed call is not dropped. A failed sync puts its paths back into the queue, merged with
// what arrived since as `touch` merges, and the next send waits `quietMs`, doubling per failure up
// to `VAULT_SYNC_RETRY_MAX_MS`; meanwhile new events only join the queue. This replaces "dropped,
// not re-queued: the next watcher event sends the path again" (Plan 0122 P8): a deleted file sends
// no next event, so its entry stayed until a build. Sending a path again cannot apply an old
// state, since Rust reads the disk when the batch arrives. `sync` rejects only when the call
// itself fails (`sync_index_paths` answers every path, skipping what it cannot read), so the
// queue grows only while the IPC is down, by one entry per distinct path.
import type { IndexSyncAnswer, IndexSyncPath } from "../ipc/types";

import { logger } from "../utils/logger";

export const VAULT_SYNC_MAX_WAIT_MS = 2000;
export const VAULT_SYNC_QUIET_MS = 500;
export const VAULT_SYNC_RETRY_MAX_MS = 30_000;

export interface VaultChangeBatcher {
  dispose(): void;
  touch(path: string, kind: VaultEventKind): void;
}

export interface VaultChangeBatcherOptions {
  maxWaitMs?: number;
  /**
   * The batch's answer — called only when it names a context. That loses no `linksChanged`,
   * `notes` or `treeChanged`: an answer with any of them set names one (Rust `SyncAnswer`).
   */
  onSynced: (answer: IndexSyncAnswer) => void;
  quietMs?: number;
  sync: (paths: IndexSyncPath[]) => Promise<IndexSyncAnswer>;
}

export type VaultEventKind = "changed" | "created" | "deleted";

export function createVaultChangeBatcher(
  options: VaultChangeBatcherOptions,
): VaultChangeBatcher {
  const quietMs = options.quietMs ?? VAULT_SYNC_QUIET_MS;
  const maxWaitMs = options.maxWaitMs ?? VAULT_SYNC_MAX_WAIT_MS;
  /** Path → whether every event for it so far was `file:changed`. */
  let pending = new Map<string, boolean>();
  let quietTimer: null | ReturnType<typeof setTimeout> = null;
  let maxTimer: null | ReturnType<typeof setTimeout> = null;
  /** Set while backing off after a failed sync; the queue only grows until it fires. */
  let retryTimer: null | ReturnType<typeof setTimeout> = null;
  /** Failed syncs in a row. */
  let failures = 0;
  let syncing = false;
  let dueAfterSync = false;
  let disposed = false;

  /** The quiet and max timers, which `fire` ends before it sends. */
  const clearTimers = () => {
    if (quietTimer) clearTimeout(quietTimer);
    if (maxTimer) clearTimeout(maxTimer);
    quietTimer = null;
    maxTimer = null;
  };

  /** Every timer, the retry included: what a failed send and `dispose` end. */
  const clearAllTimers = () => {
    clearTimers();
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
  };

  /** The wait after `count` failures in a row: `quietMs`, doubling to `VAULT_SYNC_RETRY_MAX_MS`. */
  const backoff = (count: number) =>
    Math.min(quietMs * 2 ** (count - 1), VAULT_SYNC_RETRY_MAX_MS);

  const merge = (path: string, changed: boolean) => {
    const before = pending.get(path);
    pending.set(path, before === undefined ? changed : before && changed);
  };

  const deliver = (answer: IndexSyncAnswer) => {
    if (disposed || answer.contexts.length === 0) return;
    try {
      options.onSynced(answer);
    } catch (err) {
      // A throwing listener must not strand the batch whose timer fired during this sync, nor
      // count as a failed send: the index already changed.
      logger.error("[vault-sync] onSynced failed", err);
    }
  };

  const send = async (): Promise<void> => {
    if (disposed || pending.size === 0) return;
    const batch = [...pending].map(([path, changedOnly]) => ({
      changedOnly,
      path,
    }));
    pending = new Map();
    syncing = true;
    let failed = false;
    try {
      deliver(await options.sync(batch));
    } catch (err) {
      logger.warn("[vault-sync] sync_index_paths failed; will retry", err);
      batch.forEach(({ changedOnly, path }) => merge(path, changedOnly));
      failed = true;
    }
    syncing = false;
    if (disposed) return;
    if (failed) {
      failures += 1;
      armRetry();
      return;
    }
    failures = 0;
    if (dueAfterSync) {
      dueAfterSync = false;
      // Through `fire`, so the quiet and max timers of what this send takes are cleared.
      fire();
    }
  };

  /** After a failed sync: one deadline for everything queued, ignoring the usual timers. */
  const armRetry = () => {
    clearAllTimers();
    dueAfterSync = false;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      fire();
    }, backoff(failures));
  };

  const fire = () => {
    clearTimers();
    if (syncing) {
      dueAfterSync = true;
      return;
    }
    void send();
  };

  const schedule = () => {
    if (retryTimer) return;
    if (quietTimer) clearTimeout(quietTimer);
    quietTimer = setTimeout(fire, quietMs);
    maxTimer ??= setTimeout(fire, maxWaitMs);
  };

  return {
    dispose() {
      disposed = true;
      clearAllTimers();
      pending.clear();
    },
    touch(path, kind) {
      if (disposed) return;
      merge(path, kind === "changed");
      schedule();
    },
  };
}
