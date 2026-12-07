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
// issue 824: a watcher that lost events (`file:rescan`) asks for its whole root to be read again
// (`rescan`). Roots are kept as a set, go out in the same serial sends as paths and before them,
// and one root is rescanned at most once per `rescanGapMs`: a rescan rebuilds every index the
// watcher fed, and an OS under load can report losses in bursts. A root that comes again within
// the gap waits for its end.
//
// A failed call is not dropped. A failed sync puts its paths back into the queue, merged with
// what arrived since as `touch` merges, and the next send waits `quietMs`, doubling per failure up
// to `VAULT_SYNC_RETRY_MAX_MS`; meanwhile new events only join the queue. This replaces "dropped,
// not re-queued: the next watcher event sends the path again" (Plan 0122 P8): a deleted file sends
// no next event, so its entry stayed until a build. Sending a path again cannot apply an old
// state, since Rust reads the disk when the batch arrives. `sync` rejects only when the call
// itself fails (`sync_index_paths` answers every path, skipping what it cannot read), so the
// queue grows only while the IPC is down, by one entry per distinct path.
//
// A root whose rescan failed goes back into the queue too, on a backoff of its own by the same
// rule, and the paths keep their timing. `rescan_index` also fails when it cannot watch the root
// again, which can last (a root that is gone, Linux's limit on watches); on the paths' backoff,
// such a root would hold every path sync up to `VAULT_SYNC_RETRY_MAX_MS` for as long as it fails.
import type { IndexSyncAnswer, IndexSyncPath } from "../ipc/types";

import { logger } from "../utils/logger";

export const VAULT_SYNC_MAX_WAIT_MS = 2000;
export const VAULT_SYNC_QUIET_MS = 500;
export const VAULT_SYNC_RETRY_MAX_MS = 30_000;
export const VAULT_RESCAN_GAP_MS = 10_000;

export interface VaultChangeBatcher {
  dispose(): void;
  /** issue 824 The watcher at `root` lost events: read the whole root again. */
  rescan(root: string): void;
  touch(path: string, kind: VaultEventKind): void;
}

export interface VaultChangeBatcherOptions {
  maxWaitMs?: number;
  /**
   * The batch's answer — called only when it names a context. That loses no `linksChanged`,
   * `notes` or `treeChanged`: an answer with any of them set names one (Rust `SyncAnswer`).
   * A rescan's answer comes here too.
   */
  onSynced: (answer: IndexSyncAnswer) => void;
  quietMs?: number;
  rescan: (root: string) => Promise<IndexSyncAnswer>;
  rescanGapMs?: number;
  sync: (paths: IndexSyncPath[]) => Promise<IndexSyncAnswer>;
}

export type VaultEventKind = "changed" | "created" | "deleted";

export function createVaultChangeBatcher(
  options: VaultChangeBatcherOptions,
): VaultChangeBatcher {
  const quietMs = options.quietMs ?? VAULT_SYNC_QUIET_MS;
  const maxWaitMs = options.maxWaitMs ?? VAULT_SYNC_MAX_WAIT_MS;
  const rescanGapMs = options.rescanGapMs ?? VAULT_RESCAN_GAP_MS;
  /** Path → whether every event for it so far was `file:changed`. */
  let pending = new Map<string, boolean>();
  /** Watch roots to read again. */
  const rescans = new Set<string>();
  /** Root → when its last rescan went out, or failed (`Date.now()`). */
  const rescannedAt = new Map<string, number>();
  /** Root → its rescans that failed in a row; while there are any, it waits their backoff. */
  const rescanFailures = new Map<string, number>();
  let quietTimer: null | ReturnType<typeof setTimeout> = null;
  let maxTimer: null | ReturnType<typeof setTimeout> = null;
  /** Set while backing off after a failed sync; the queue only grows until it fires. */
  let retryTimer: null | ReturnType<typeof setTimeout> = null;
  /** Set while a rescanned root waits for the end of its gap, or of its backoff. */
  let gapTimer: null | ReturnType<typeof setTimeout> = null;
  /** Failed syncs in a row. A root counts its own failed rescans in `rescanFailures`. */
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

  /** Every timer, the gap and the retry included: what a failed send and `dispose` end. */
  const clearAllTimers = () => {
    clearTimers();
    if (gapTimer) clearTimeout(gapTimer);
    if (retryTimer) clearTimeout(retryTimer);
    gapTimer = null;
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

  /**
   * How long until `root` may be rescanned again; 0 when it may now. A root waits `rescanGapMs`
   * after a rescan that went through, and the backoff of its failures after one that failed. A
   * clock set back since counts as the wait having passed, rather than holding the root that long.
   */
  const gapLeft = (root: string, now: number): number => {
    const last = rescannedAt.get(root);
    if (last === undefined || last > now) return 0;
    const count = rescanFailures.get(root) ?? 0;
    const wait = count === 0 ? rescanGapMs : backoff(count);
    return Math.max(0, last + wait - now);
  };

  /** The queued roots whose gap has ended, taken out of the queue. */
  const takeDueRescans = (now: number): string[] => {
    const roots = [...rescans].filter((root) => gapLeft(root, now) === 0);
    roots.forEach((root) => rescans.delete(root));
    return roots;
  };

  /**
   * Wake when the soonest root held by its gap or its backoff (`gapLeft`) may go. A queued root
   * whose wait has passed is not this timer's while the quiet timer is armed: that timer's `fire`
   * takes it, and waking now would cut the quiet window of a root `rescan` just queued. With no
   * quiet timer armed nothing else wakes such a root (one whose rescan failed in a send that went
   * on past its backoff), so the timer wakes at once.
   */
  const armGap = () => {
    if (gapTimer) clearTimeout(gapTimer);
    gapTimer = null;
    const now = Date.now();
    const quiet = quietTimer !== null;
    const waits = [...rescans]
      .map((root) => gapLeft(root, now))
      .filter((wait) => wait > 0 || !quiet);
    if (waits.length === 0) return;
    gapTimer = setTimeout(
      () => {
        gapTimer = null;
        fire();
      },
      Math.min(...waits),
    );
  };

  const send = async (): Promise<void> => {
    const roots = takeDueRescans(Date.now());
    if (roots.length === 0 && pending.size === 0) {
      armGap();
      return;
    }
    const batch = [...pending].map(([path, changedOnly]) => ({
      changedOnly,
      path,
    }));
    pending = new Map();
    syncing = true;
    let failed = false;
    for (const root of roots) {
      // A batcher disposed while an earlier call was out starts no further call.
      if (disposed) break;
      rescannedAt.set(root, Date.now());
      try {
        deliver(await options.rescan(root));
        rescanFailures.delete(root);
      } catch (err) {
        // Only this root backs off (`gapLeft`); the send does not count as failed.
        logger.warn("[vault-sync] rescan_index failed; will retry", err);
        rescans.add(root);
        rescannedAt.set(root, Date.now());
        rescanFailures.set(root, (rescanFailures.get(root) ?? 0) + 1);
      }
    }
    if (batch.length > 0 && !disposed) {
      try {
        deliver(await options.sync(batch));
      } catch (err) {
        logger.warn("[vault-sync] sync_index_paths failed; will retry", err);
        batch.forEach(({ changedOnly, path }) => merge(path, changedOnly));
        failed = true;
      }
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
      return;
    }
    armGap();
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
      rescans.clear();
    },
    rescan(root) {
      if (disposed) return;
      rescans.add(root);
      schedule();
    },
    touch(path, kind) {
      if (disposed) return;
      merge(path, kind === "changed");
      schedule();
    },
  };
}
