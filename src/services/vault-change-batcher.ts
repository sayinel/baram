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
// issue 824: a watcher that lost events (`file:rescan`) asks for its root to be read again
// (`rescan`), where the notice's paths say when it named them (FSEvents), or as a whole. Each root
// is kept with the paths its notices named, added up, or as a whole once any notice for it named
// none: a whole root wins every merge, either way round. Roots go out in the same serial sends as
// paths and before them, and one root is rescanned at most once per `rescanGapMs`: a rescan can
// rebuild every index the watcher fed, and an OS under load can report losses in bursts. A root
// that comes again within the gap waits for its end.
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
// A root whose rescan failed goes back into the queue too, as a whole: the call fails when the
// root could not be watched again (it went, or the OS refused) or the IPC failed, and a root that
// went may be back with other contents, which the paths named before do not describe. It waits a
// backoff of its own by the same rule, and the paths keep their timing.
// `rescan_index` also fails when it cannot watch the root again, which can last (a root that is
// gone, Linux's limit on watches); on the paths' backoff, such a root would hold every path sync
// up to `VAULT_SYNC_RETRY_MAX_MS` for as long as it fails.
//
// A rescan that answers but asks to be tried again (`retry`: a rebuild failed in a way that may
// pass) is announced for what did rebuild, and its root goes back the same way, whole, on the same
// backoff — at most `VAULT_RESCAN_RETRY_LIMIT` times in a row. Rust leaves out the failures it
// knows recur (a root that is gone, a folder it may not read); the limit stops one it cannot tell
// from rebuilding the vault every `VAULT_SYNC_RETRY_MAX_MS` for good. The root waits for the
// watcher's next report then. A new report for the root gives it the whole limit again: it stands
// for a loss of its own, which must not inherit the retries an earlier one used up.
import type {
  IndexRescanAnswer,
  IndexSyncAnswer,
  IndexSyncPath,
} from "../ipc/types";

import { logger } from "../utils/logger";

export const VAULT_SYNC_MAX_WAIT_MS = 2000;
export const VAULT_SYNC_QUIET_MS = 500;
export const VAULT_SYNC_RETRY_MAX_MS = 30_000;
export const VAULT_RESCAN_GAP_MS = 10_000;
export const VAULT_RESCAN_RETRY_LIMIT = 8;

export interface VaultChangeBatcher {
  dispose(): void;
  /**
   * issue 824 The watcher at `root` lost events: read it again where `paths` say, or the whole
   * root when the notice named none (no list, or an empty one).
   */
  rescan(root: string, paths?: string[]): void;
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
  rescan: (root: string, paths?: string[]) => Promise<IndexRescanAnswer>;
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
  /** Watch root to read again → the paths its notices named, or `null` for the whole root. */
  const rescans = new Map<string, null | Set<string>>();
  /** Root → when its last rescan went out, or failed (`Date.now()`). */
  const rescannedAt = new Map<string, number>();
  /** Root → its rescans that failed in a row; while there are any, it waits their backoff. */
  const rescanFailures = new Map<string, number>();
  /** Root → its rescans in a row that answered asking to be tried again (`retry`). */
  const rescanRetries = new Map<string, number>();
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

  /**
   * Queue `root` with `paths` (`null`: the whole root). Paths add up, into the queued set itself;
   * a whole root stays whole, and makes a root queued with paths whole.
   */
  const queueRescan = (root: string, paths: null | ReadonlySet<string>) => {
    const queued = rescans.get(root);
    if (paths === null || queued === null) {
      rescans.set(root, null);
    } else if (queued === undefined) {
      rescans.set(root, new Set(paths));
    } else {
      paths.forEach((path) => queued.add(path));
    }
  };

  /** Put `root` back, whole, to go again after the backoff of one more failure. */
  const backOff = (root: string) => {
    queueRescan(root, null);
    rescannedAt.set(root, Date.now());
    rescanFailures.set(root, (rescanFailures.get(root) ?? 0) + 1);
  };

  /**
   * After a rescan that asked to be tried again: back off, unless it has asked
   * `VAULT_RESCAN_RETRY_LIMIT` times in a row already.
   */
  const askAgain = (root: string) => {
    const retries = (rescanRetries.get(root) ?? 0) + 1;
    if (retries > VAULT_RESCAN_RETRY_LIMIT) {
      logger.warn(
        "[vault-sync] rescan_index kept asking to be tried again; left to the watcher",
        root,
      );
      rescanRetries.delete(root);
      rescanFailures.delete(root);
      return;
    }
    rescanRetries.set(root, retries);
    backOff(root);
  };

  /** The queued roots whose gap has ended, with their paths, taken out of the queue. */
  const takeDueRescans = (now: number) => {
    const due = [...rescans].filter(([root]) => gapLeft(root, now) === 0);
    due.forEach(([root]) => rescans.delete(root));
    return due;
  };

  /**
   * Wake when the soonest queued root may go (`gapLeft`): at once for one already due, which
   * nothing else may wake (a root whose rescan failed in a send that went on past its backoff).
   * A quiet timer armed when this one goes off takes every due root itself, so this one leaves
   * the send to it: firing would cut short the quiet window of the root that armed it.
   */
  const armGap = () => {
    if (gapTimer) clearTimeout(gapTimer);
    gapTimer = null;
    const now = Date.now();
    const waits = [...rescans.keys()].map((root) => gapLeft(root, now));
    if (waits.length === 0) return;
    gapTimer = setTimeout(
      () => {
        gapTimer = null;
        if (quietTimer === null) fire();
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
    for (const [root, paths] of roots) {
      // A batcher disposed while an earlier call was out starts no further call.
      if (disposed) break;
      rescannedAt.set(root, Date.now());
      try {
        const answer = await options.rescan(
          root,
          paths === null ? undefined : [...paths],
        );
        deliver(answer);
        if (answer.retry) {
          askAgain(root);
        } else {
          rescanFailures.delete(root);
          rescanRetries.delete(root);
        }
      } catch (err) {
        // Only this root backs off (`gapLeft`); the send does not count as failed.
        logger.warn("[vault-sync] rescan_index failed; will retry", err);
        backOff(root);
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
    rescan(root, paths) {
      if (disposed) return;
      // An empty list names no path, as Rust reads it: the whole root.
      const named = paths === undefined || paths.length === 0 ? null : paths;
      queueRescan(root, named && new Set(named));
      rescanRetries.delete(root);
      schedule();
    },
    touch(path, kind) {
      if (disposed) return;
      merge(path, kind === "changed");
      schedule();
    },
  };
}
