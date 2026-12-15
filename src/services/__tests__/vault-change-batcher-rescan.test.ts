// §393 issue 824 — a watch root that lost events becomes one `rescan_index` call per root, sent
// before the paths and no sooner than the gap; a root whose rescan failed backs off on its own.
// What would make each case fail is stated on it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  VAULT_RESCAN_GAP_MS,
  VAULT_RESCAN_RETRY_LIMIT,
  VAULT_SYNC_QUIET_MS,
  type VaultChangeBatcherOptions,
} from "../vault-change-batcher";
import {
  answer,
  createVaultChangeBatcher,
  heldSync,
  rescanned,
  settle,
} from "./vault-change-batcher-harness";

describe("createVaultChangeBatcher", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  describe("issue 824 a watch root that lost events is read again", () => {
    // Fails if a rescan is not sent, is sent per request instead of per root, or goes after the
    // paths (a path synced first would then be rebuilt over anyway, but the order is the contract:
    // the rebuild reads the disk, the paths after it only confirm).
    it("sends each root once after the quiet window, before the paths, and announces it", async () => {
      const order: string[] = [];
      const onSynced = vi.fn();
      const rescan = vi.fn(async (root: string) => {
        order.push(`rescan ${root}`);
        return rescanned(["ctx-v"]);
      });
      const sync = vi.fn(async () => {
        order.push("sync");
        return answer([]);
      });
      const batcher = createVaultChangeBatcher({ onSynced, rescan, sync });
      batcher.rescan("/v");
      batcher.rescan("/v");
      batcher.touch("/v/a.md", "changed");
      batcher.rescan("/v");
      await vi.advanceTimersByTimeAsync(VAULT_SYNC_QUIET_MS - 1);
      expect(order).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      await settle();
      expect(order).toEqual(["rescan /v", "sync"]);
      expect(onSynced).toHaveBeenCalledWith(rescanned(["ctx-v"]));
    });

    // Fails if a root's paths are not passed on, or if a later notice's paths replace the earlier
    // ones instead of adding to them (`/v/a` would be lost; the order is not compared).
    it("passes on the paths a root's notices named, added up", async () => {
      const rescan = vi.fn<VaultChangeBatcherOptions["rescan"]>(async () =>
        rescanned([]),
      );
      const batcher = createVaultChangeBatcher({
        onSynced: vi.fn(),
        rescan,
        sync: vi.fn(async () => answer([])),
      });
      batcher.rescan("/v", ["/v/a"]);
      batcher.rescan("/v", ["/v/b"]);
      batcher.rescan("/v", ["/v/a"]);
      await vi.advanceTimersByTimeAsync(VAULT_SYNC_QUIET_MS);
      expect(rescan).toHaveBeenCalledTimes(1);
      const [root, paths] = rescan.mock.calls[0];
      expect([root, paths && [...paths].sort()]).toEqual([
        "/v",
        ["/v/a", "/v/b"],
      ]);
    });

    // Fails if a notice that named no path loses to one that named some, in either order: the
    // root would be read only where the paths say, missing what the whole-root notice stood for.
    it("reads a root whole once any notice for it named no path, either way round", async () => {
      const rescan = vi.fn(async () => rescanned([]));
      const batcher = createVaultChangeBatcher({
        onSynced: vi.fn(),
        rescan,
        sync: vi.fn(async () => answer([])),
      });
      batcher.rescan("/v", ["/v/a"]);
      batcher.rescan("/v");
      batcher.rescan("/w");
      batcher.rescan("/w", ["/w/a"]);
      await vi.advanceTimersByTimeAsync(VAULT_SYNC_QUIET_MS);
      expect(rescan.mock.calls).toEqual([
        ["/v", undefined],
        ["/w", undefined],
      ]);
    });

    // Fails if an empty path list is kept as paths: Rust reads it as the whole root, but merged
    // with a later notice's paths it would narrow the root to them (`.git` alone, nothing rebuilt).
    it("reads a root whole when a notice named an empty list of paths", async () => {
      const rescan = vi.fn(async () => rescanned([]));
      const batcher = createVaultChangeBatcher({
        onSynced: vi.fn(),
        rescan,
        sync: vi.fn(async () => answer([])),
      });
      batcher.rescan("/v", []);
      batcher.rescan("/v", ["/v/.git"]);
      await vi.advanceTimersByTimeAsync(VAULT_SYNC_QUIET_MS);
      expect(rescan.mock.calls).toEqual([["/v", undefined]]);
    });

    // Fails if a root asked for again within the gap is rescanned at once (a burst of loss
    // reports would rebuild the vault every quiet window), or never.
    it("rescans a root again no sooner than the gap after its last rescan", async () => {
      const rescan = vi.fn(async () => rescanned([]));
      const batcher = createVaultChangeBatcher({
        onSynced: vi.fn(),
        rescan,
        sync: vi.fn(async () => answer([])),
      });
      batcher.rescan("/v");
      await vi.advanceTimersByTimeAsync(VAULT_SYNC_QUIET_MS);
      expect(rescan).toHaveBeenCalledTimes(1);
      batcher.rescan("/v");
      await vi.advanceTimersByTimeAsync(VAULT_RESCAN_GAP_MS - 1);
      expect(rescan).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(rescan).toHaveBeenCalledTimes(2);
    });

    // Fails if paths wait with a root that waits for its gap.
    it("does not hold paths behind a root that waits for its gap", async () => {
      const rescan = vi.fn(async () => rescanned([]));
      const sync = vi.fn(async () => answer([]));
      const batcher = createVaultChangeBatcher({
        onSynced: vi.fn(),
        rescan,
        sync,
      });
      batcher.rescan("/v");
      await vi.advanceTimersByTimeAsync(VAULT_SYNC_QUIET_MS);
      batcher.rescan("/v");
      batcher.touch("/v/a.md", "changed");
      await vi.advanceTimersByTimeAsync(VAULT_SYNC_QUIET_MS);
      expect(sync).toHaveBeenCalledTimes(1);
      expect(rescan).toHaveBeenCalledTimes(1);
    });

    // Fails if the gap timer wakes for a root whose gap has passed: a root first asked for
    // while a sync is out would go when that sync settles, before its own quiet window ends.
    it("lets a newly asked root wait for its quiet window when a sync settles", async () => {
      const { calls, sync } = heldSync();
      const rescan = vi.fn(async () => rescanned([]));
      const batcher = createVaultChangeBatcher({
        onSynced: vi.fn(),
        rescan,
        sync,
      });
      batcher.touch("/v/a.md", "changed");
      await vi.advanceTimersByTimeAsync(VAULT_SYNC_QUIET_MS);
      batcher.rescan("/w");
      await vi.advanceTimersByTimeAsync(VAULT_SYNC_QUIET_MS - 100);
      calls[0].release(answer([]));
      await settle();
      // A timer the settled sync armed for this root would fire at once; give it the chance.
      await vi.advanceTimersByTimeAsync(1);
      expect(rescan).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(99);
      expect(rescan).toHaveBeenCalledTimes(1);
    });

    // Fails if a clock set back since the last rescan holds the root until the clock catches up
    // (an hour here) instead of counting the gap as passed.
    it("does not hold a root when the clock was set back since its last rescan", async () => {
      const rescan = vi.fn(async () => rescanned([]));
      const batcher = createVaultChangeBatcher({
        onSynced: vi.fn(),
        rescan,
        sync: vi.fn(async () => answer([])),
      });
      batcher.rescan("/v");
      await vi.advanceTimersByTimeAsync(VAULT_SYNC_QUIET_MS);
      expect(rescan).toHaveBeenCalledTimes(1);
      vi.setSystemTime(Date.now() - 3_600_000);
      batcher.rescan("/v");
      await vi.advanceTimersByTimeAsync(VAULT_SYNC_QUIET_MS);
      expect(rescan).toHaveBeenCalledTimes(2);
    });

    // Fails if a failed rescan is dropped, or waits for its gap instead of the backoff.
    it("retries a failed rescan after the backoff", async () => {
      const rescan = vi
        .fn()
        .mockRejectedValueOnce(new Error("boom"))
        .mockResolvedValueOnce(rescanned([]));
      const batcher = createVaultChangeBatcher({
        onSynced: vi.fn(),
        rescan,
        sync: vi.fn(async () => answer([])),
      });
      batcher.rescan("/v");
      await vi.advanceTimersByTimeAsync(VAULT_SYNC_QUIET_MS);
      expect(rescan).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(VAULT_SYNC_QUIET_MS);
      expect(rescan).toHaveBeenCalledTimes(2);
      expect(rescan).toHaveBeenLastCalledWith("/v", undefined);
    });

    // Fails if a failed rescan's backoff runs from when the call went out: one that took longer
    // than the backoff to fail would be due at once, and no timer wakes for a root already due.
    it("backs a failed rescan off from when it failed, however long the call took", async () => {
      const q = VAULT_SYNC_QUIET_MS;
      const fail: Array<(err: Error) => void> = [];
      const rescan = vi
        .fn()
        .mockImplementationOnce(
          () => new Promise((_, reject) => fail.push(reject)),
        )
        .mockResolvedValue(rescanned([]));
      const batcher = createVaultChangeBatcher({
        onSynced: vi.fn(),
        rescan,
        sync: vi.fn(async () => answer([])),
      });
      batcher.rescan("/v");
      await vi.advanceTimersByTimeAsync(3 * q); // out at q, still out at 3q
      fail[0](new Error("watch /v again"));
      await settle();
      await vi.advanceTimersByTimeAsync(q - 1);
      expect(rescan).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(rescan).toHaveBeenCalledTimes(2);
    });

    // Fails if a failed rescan goes back into the queue with the paths it had, alone or merged
    // with what came for its root while it was out: the root may be back with other contents.
    it("retries a failed rescan as the whole root, whatever paths it or later notices had", async () => {
      const q = VAULT_SYNC_QUIET_MS;
      for (const meanwhile of [undefined, ["/v/b"], null] as const) {
        const fail: Array<(err: Error) => void> = [];
        const rescan = vi
          .fn()
          .mockImplementationOnce(
            () => new Promise((_, reject) => fail.push(reject)),
          )
          .mockResolvedValue(rescanned([]));
        const batcher = createVaultChangeBatcher({
          onSynced: vi.fn(),
          rescan,
          sync: vi.fn(async () => answer([])),
        });
        batcher.rescan("/v", ["/v/a"]);
        await vi.advanceTimersByTimeAsync(q); // out at q
        if (meanwhile !== null)
          batcher.rescan("/v", meanwhile && [...meanwhile]);
        fail[0](new Error("watch /v again"));
        await settle();
        await vi.advanceTimersByTimeAsync(q); // the backoff, and any quiet window, end at 2q
        expect(rescan).toHaveBeenCalledTimes(2);
        expect(rescan.mock.calls[1]).toEqual(["/v", undefined]);
        batcher.dispose();
      }
    });

    // Fails if no timer wakes for a root whose backoff ran out while the rest of its send was
    // still out: past its backoff when that send settles, it waited for the next watcher event.
    it("retries a failed rescan whose backoff ran out while the paths were syncing", async () => {
      const q = VAULT_SYNC_QUIET_MS;
      const { calls, sync } = heldSync();
      const rescan = vi
        .fn()
        .mockRejectedValueOnce(new Error("watch /v again"))
        .mockResolvedValue(rescanned([]));
      const batcher = createVaultChangeBatcher({
        onSynced: vi.fn(),
        rescan,
        sync,
      });
      batcher.rescan("/v");
      batcher.touch("/v/a.md", "changed");
      await vi.advanceTimersByTimeAsync(q); // /v fails at q, the paths go out after it
      await vi.advanceTimersByTimeAsync(2 * q); // its backoff (q) ends while they are out
      expect(rescan).toHaveBeenCalledTimes(1);
      calls[0].release(answer([]));
      await settle();
      await vi.advanceTimersByTimeAsync(1);
      expect(rescan).toHaveBeenCalledTimes(2);
    });

    // Fails if the gap timer, set to wake a root that is due, fires the send although a quiet
    // timer was armed since: a root asked for in between would go at once, its quiet window cut.
    it("leaves a root asked for after the gap timer was set to its quiet window", async () => {
      const q = VAULT_SYNC_QUIET_MS;
      const { calls, sync } = heldSync();
      const rescan = vi
        .fn()
        .mockRejectedValueOnce(new Error("watch /v again"))
        .mockResolvedValue(rescanned([]));
      const batcher = createVaultChangeBatcher({
        onSynced: vi.fn(),
        rescan,
        sync,
      });
      batcher.rescan("/v");
      batcher.touch("/v/a.md", "changed");
      await vi.advanceTimersByTimeAsync(q); // /v fails at q, the paths go out after it
      await vi.advanceTimersByTimeAsync(2 * q); // its backoff ends while they are out
      calls[0].release(answer([]));
      await settle(); // the gap timer is set to wake /v at once
      batcher.rescan("/w");
      await vi.advanceTimersByTimeAsync(1);
      expect(rescan).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(q - 1);
      expect(rescan.mock.calls.map(([root]) => root)).toEqual([
        "/v",
        "/v",
        "/w",
      ]);
    });

    // Fails if a failed rescan counts as a failed send: the paths would wait out the backoff of
    // the root's failures (4000 ms after the fourth) instead of their own quiet window.
    it("keeps the paths on their own timing while a root keeps failing", async () => {
      const q = VAULT_SYNC_QUIET_MS;
      const rescan = vi.fn().mockRejectedValue(new Error("watch /v again"));
      const sync = vi.fn(async () => answer([]));
      const batcher = createVaultChangeBatcher({
        onSynced: vi.fn(),
        rescan,
        sync,
      });
      batcher.rescan("/v");
      await vi.advanceTimersByTimeAsync(8 * q); // failed at q, 2q, 4q and 8q
      expect(rescan).toHaveBeenCalledTimes(4);
      batcher.touch("/v/a.md", "changed");
      await vi.advanceTimersByTimeAsync(q - 1);
      expect(sync).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(sync).toHaveBeenCalledTimes(1);
      expect(rescan).toHaveBeenCalledTimes(4);
    });

    // Fails if a failing root's wait does not double (the third call would come at 3q), or if a
    // success does not end its backoff: asked again, it would go 2q after, not the gap.
    it("doubles a failing root's wait and gives it the gap again once it succeeds", async () => {
      const q = VAULT_SYNC_QUIET_MS;
      const start = Date.now();
      const at: number[] = [];
      const rescan = vi.fn(async () => {
        at.push(Date.now() - start);
        if (at.length <= 2) throw new Error("watch /v again");
        return rescanned([]);
      });
      const batcher = createVaultChangeBatcher({
        onSynced: vi.fn(),
        rescan,
        sync: vi.fn(async () => answer([])),
      });
      batcher.rescan("/v");
      await vi.advanceTimersByTimeAsync(4 * q);
      expect(at).toEqual([q, 2 * q, 4 * q]);
      batcher.rescan("/v");
      await vi.advanceTimersByTimeAsync(VAULT_RESCAN_GAP_MS - 1);
      expect(rescan).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(at.at(-1)).toBe(4 * q + VAULT_RESCAN_GAP_MS);
    });

    // Fails if an answer that asks to be tried again is not, or is not announced first (what did
    // rebuild would wait for the retry), or goes again with the paths it had instead of whole.
    it("announces a rescan that asks to be tried again and asks again, whole, after the backoff", async () => {
      const q = VAULT_SYNC_QUIET_MS;
      const onSynced = vi.fn();
      const rescan = vi
        .fn()
        .mockResolvedValueOnce(rescanned(["ctx-v"], true))
        .mockResolvedValue(rescanned([]));
      const batcher = createVaultChangeBatcher({
        onSynced,
        rescan,
        sync: vi.fn(async () => answer([])),
      });
      batcher.rescan("/v", ["/v/sub"]);
      await vi.advanceTimersByTimeAsync(q);
      expect(rescan).toHaveBeenCalledTimes(1);
      expect(onSynced).toHaveBeenCalledWith(rescanned(["ctx-v"], true));
      await vi.advanceTimersByTimeAsync(q - 1);
      expect(rescan).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(rescan).toHaveBeenCalledTimes(2);
      expect(rescan.mock.calls[1]).toEqual(["/v", undefined]);
    });

    // Fails if a root whose rescans keep asking to be tried again is retried without end (a
    // failure Rust cannot tell from a passing one would rebuild the vault every 30 s), or one
    // time too few or too many.
    it("stops asking again after the retry limit", async () => {
      const rescan = vi.fn(async () => rescanned([], true));
      const batcher = createVaultChangeBatcher({
        onSynced: vi.fn(),
        rescan,
        sync: vi.fn(async () => answer([])),
      });
      batcher.rescan("/v");
      await vi.advanceTimersByTimeAsync(300_000);
      expect(rescan).toHaveBeenCalledTimes(1 + VAULT_RESCAN_RETRY_LIMIT);
      await vi.advanceTimersByTimeAsync(300_000);
      expect(rescan).toHaveBeenCalledTimes(1 + VAULT_RESCAN_RETRY_LIMIT);
    });

    // Fails if a new report for a root does not give it the whole retry limit again: a loss
    // reported while an earlier one was being retried would get only the retries left over (here
    // the report comes while the second call is out, so it gets one call fewer than the limit).
    it("gives a root its retries back when the watcher reports a new loss", async () => {
      const reported: Array<() => void> = [];
      const rescan = vi.fn(async () => {
        if (rescan.mock.calls.length === 2)
          reported.forEach((report) => report());
        return rescanned([], true);
      });
      const batcher = createVaultChangeBatcher({
        onSynced: vi.fn(),
        rescan,
        sync: vi.fn(async () => answer([])),
      });
      reported.push(() => batcher.rescan("/v"));
      batcher.rescan("/v");
      await vi.advanceTimersByTimeAsync(600_000);
      expect(rescan).toHaveBeenCalledTimes(1 + 1 + VAULT_RESCAN_RETRY_LIMIT);
    });

    // Fails if a rescan that goes through does not give the root its retries back: asked again
    // later, it would give up at the first retry instead of after the limit.
    it("gives a root its retries back once a rescan goes through", async () => {
      const retrying = Array.from({ length: VAULT_RESCAN_RETRY_LIMIT }, () =>
        rescanned([], true),
      );
      const answers = [...retrying, rescanned([]), ...retrying, rescanned([])];
      const rescan = vi.fn(async () => answers.shift() ?? rescanned([]));
      const batcher = createVaultChangeBatcher({
        onSynced: vi.fn(),
        rescan,
        sync: vi.fn(async () => answer([])),
      });
      batcher.rescan("/v");
      await vi.advanceTimersByTimeAsync(300_000);
      expect(rescan).toHaveBeenCalledTimes(VAULT_RESCAN_RETRY_LIMIT + 1);
      batcher.rescan("/v");
      await vi.advanceTimersByTimeAsync(300_000);
      expect(rescan).toHaveBeenCalledTimes(2 * (VAULT_RESCAN_RETRY_LIMIT + 1));
    });
  });
});
