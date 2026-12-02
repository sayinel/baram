// §393 issue 824 — a batch whose call failed goes back into the queue and is sent again after a
// backoff, and a disposed batcher starts nothing more. What would make each case fail is stated
// on it.
import type { IndexSyncAnswer } from "../../ipc/types";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createVaultChangeBatcher,
  VAULT_SYNC_MAX_WAIT_MS,
  VAULT_SYNC_QUIET_MS,
  VAULT_SYNC_RETRY_MAX_MS,
} from "../vault-change-batcher";
import { answer, heldSync, settle } from "./vault-change-batcher-harness";

/** A `sync` that fails or answers per call as `script` says, recording when each call came. */
function scriptedSync(script: Array<"fail" | IndexSyncAnswer>) {
  const at: number[] = [];
  const start = Date.now();
  const sync = vi.fn(async (_paths: unknown): Promise<IndexSyncAnswer> => {
    at.push(Date.now() - start);
    const next = script.shift() ?? answer([]);
    if (next === "fail") throw new Error("boom");
    return next;
  });
  return { at, sync };
}

describe("createVaultChangeBatcher", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  describe("issue 824 a failed send is sent again", () => {
    // Fails if the failed batch is dropped (the second call never comes) or if a rejection
    // escapes `send`. Without a new event: a deleted file sends none.
    it("re-queues the paths and sends them after the backoff, unprompted", async () => {
      const onSynced = vi.fn();
      const { at, sync } = scriptedSync(["fail", answer(["ctx-1"])]);
      const batcher = createVaultChangeBatcher({ onSynced, sync });
      batcher.touch("/v/gone.md", "deleted");
      await vi.advanceTimersByTimeAsync(VAULT_SYNC_QUIET_MS * 2);
      await settle();
      expect(at).toEqual([VAULT_SYNC_QUIET_MS, VAULT_SYNC_QUIET_MS * 2]);
      expect(sync.mock.calls[1][0]).toEqual([
        { changedOnly: false, path: "/v/gone.md" },
      ]);
      expect(onSynced).toHaveBeenCalledWith(answer(["ctx-1"]));
    });

    // Fails if the wait does not double, or if a success does not reset it: the failure after
    // the success would wait 4000 ms, not 500 ms.
    it("doubles the wait per failure and starts over after a success", async () => {
      const q = VAULT_SYNC_QUIET_MS;
      const { at, sync } = scriptedSync(["fail", "fail", "fail", answer([])]);
      const batcher = createVaultChangeBatcher({ onSynced: vi.fn(), sync });
      batcher.touch("/v/a.md", "changed");
      await vi.advanceTimersByTimeAsync(q + q + 2 * q + 4 * q);
      expect(at).toEqual([q, 2 * q, 4 * q, 8 * q]);
      batcher.touch("/v/b.md", "changed");
      // The script is used up: the next call fails, then the one after succeeds.
      sync.mockImplementationOnce(() => {
        at.push(-1);
        return Promise.reject(new Error("again"));
      });
      await vi.advanceTimersByTimeAsync(q);
      expect(at.at(-1)).toBe(-1);
      const calls = sync.mock.calls.length;
      await vi.advanceTimersByTimeAsync(q - 1);
      expect(sync.mock.calls.length).toBe(calls);
      await vi.advanceTimersByTimeAsync(1);
      expect(sync.mock.calls.length).toBe(calls + 1);
    });

    // Fails if the wait is not capped: after the seventh failure it would be 64q (32 s), not
    // `VAULT_SYNC_RETRY_MAX_MS` (30 s). Uncapped, 20 failures in a row would wait 500 ms × 2^19.
    it("caps the wait at VAULT_SYNC_RETRY_MAX_MS", async () => {
      const q = VAULT_SYNC_QUIET_MS;
      const fails = Array.from({ length: 7 }, () => "fail" as const);
      const { at, sync } = scriptedSync([...fails, answer([])]);
      const batcher = createVaultChangeBatcher({ onSynced: vi.fn(), sync });
      batcher.touch("/v/a.md", "changed");
      // The waits q, 2q, …, 32q put the seventh call at 64q.
      const seventh = 64 * q;
      await vi.advanceTimersByTimeAsync(seventh + VAULT_SYNC_RETRY_MAX_MS - 1);
      expect(at).toEqual([q, 2 * q, 4 * q, 8 * q, 16 * q, 32 * q, seventh]);
      await vi.advanceTimersByTimeAsync(1);
      expect(at.at(-1)).toBe(seventh + VAULT_SYNC_RETRY_MAX_MS);
    });

    // Fails if a failed path is merged with OR (a.md would stay changed-only), or if events in
    // the backoff send before it ends (the quiet window would send at 500 ms).
    it("merges what arrived since as touch does and holds it until the retry", async () => {
      const q = VAULT_SYNC_QUIET_MS;
      const { at, sync } = scriptedSync(["fail", "fail", answer([])]);
      const batcher = createVaultChangeBatcher({ onSynced: vi.fn(), sync });
      batcher.touch("/v/a.md", "changed");
      await vi.advanceTimersByTimeAsync(q + q);
      await settle();
      expect(at).toEqual([q, 2 * q]);
      // The second failure backs off 2q; these land at its start.
      batcher.touch("/v/a.md", "created");
      batcher.touch("/v/b.md", "changed");
      await vi.advanceTimersByTimeAsync(2 * q - 1);
      expect(sync).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(sync).toHaveBeenCalledTimes(3);
      expect(sync.mock.calls[2][0]).toEqual([
        { changedOnly: false, path: "/v/a.md" },
        { changedOnly: true, path: "/v/b.md" },
      ]);
    });

    // Fails if a timer that fired during the failed sync still sends right after it, skipping
    // the backoff (`dueAfterSync` left set).
    it("waits out the backoff even when a timer fired during the failed sync", async () => {
      const { calls, sync } = heldSync();
      const batcher = createVaultChangeBatcher({ onSynced: vi.fn(), sync });
      batcher.touch("/v/a.md", "changed");
      await vi.advanceTimersByTimeAsync(VAULT_SYNC_QUIET_MS);
      batcher.touch("/v/b.md", "changed");
      await vi.advanceTimersByTimeAsync(VAULT_SYNC_MAX_WAIT_MS);
      expect(sync).toHaveBeenCalledTimes(1);
      calls[0].fail(new Error("boom"));
      await settle();
      expect(sync).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(VAULT_SYNC_QUIET_MS);
      expect(sync).toHaveBeenCalledTimes(2);
      expect(calls[1].paths).toEqual([
        { changedOnly: true, path: "/v/b.md" },
        { changedOnly: true, path: "/v/a.md" },
      ]);
      // The flag that timer set belonged to the failed send. Fails if the failure leaves it set:
      // once the retry succeeds, a path touched during the retry would go out at once instead of
      // after its own quiet window.
      batcher.touch("/v/c.md", "changed");
      calls[1].release(answer([]));
      await settle();
      expect(sync).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(VAULT_SYNC_QUIET_MS);
      expect(sync).toHaveBeenCalledTimes(3);
    });

    // Fails if the failed batch's paths are put back by overwriting rather than merging: a.md
    // was touched as created while the failed sync was out, so it must go out not changed-only.
    it("merges the failed paths with what was touched while they were out", async () => {
      const { calls, sync } = heldSync();
      const batcher = createVaultChangeBatcher({ onSynced: vi.fn(), sync });
      batcher.touch("/v/a.md", "changed");
      await vi.advanceTimersByTimeAsync(VAULT_SYNC_QUIET_MS);
      batcher.touch("/v/a.md", "created");
      calls[0].fail(new Error("boom"));
      await settle();
      await vi.advanceTimersByTimeAsync(VAULT_SYNC_QUIET_MS);
      expect(calls[1].paths).toEqual([{ changedOnly: false, path: "/v/a.md" }]);
    });

    // Fails if `dispose` leaves the retry timer armed: it would wake a dead batcher.
    it("clears the retry timer on dispose", async () => {
      const failing = createVaultChangeBatcher({
        onSynced: vi.fn(),
        sync: vi.fn().mockRejectedValue(new Error("boom")),
      });
      failing.touch("/v/a.md", "changed");
      await vi.advanceTimersByTimeAsync(VAULT_SYNC_QUIET_MS);
      await settle();
      // The failed send left the retry timer.
      expect(vi.getTimerCount()).toBe(1);
      failing.dispose();
      expect(vi.getTimerCount()).toBe(0);
    });

    // Fails if a rejection that lands after `dispose` re-queues and arms a retry.
    it("does nothing with a failure that lands after dispose", async () => {
      const { calls, sync } = heldSync();
      const batcher = createVaultChangeBatcher({ onSynced: vi.fn(), sync });
      batcher.touch("/v/a.md", "changed");
      await vi.advanceTimersByTimeAsync(VAULT_SYNC_QUIET_MS);
      batcher.dispose();
      calls[0].fail(new Error("boom"));
      await settle();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sync).toHaveBeenCalledTimes(1);
    });
  });
});
