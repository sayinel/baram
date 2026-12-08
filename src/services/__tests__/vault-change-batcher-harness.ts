// §393 — the fakes shared by the batcher's test files (`vault-change-batcher.test.ts`, its
// `-retry` and `-rescan` siblings). Moved out of the first so the issue 824 rows could live in
// their own files instead of growing it.
import type { IndexRescanAnswer, IndexSyncAnswer } from "../../ipc/types";

import { vi } from "vitest";

import {
  createVaultChangeBatcher as createBatcher,
  type VaultChangeBatcherOptions,
} from "../vault-change-batcher";

/** The batcher with a `rescan` the path tests never call. */
export const createVaultChangeBatcher = (
  options: Omit<VaultChangeBatcherOptions, "rescan"> &
    Partial<Pick<VaultChangeBatcherOptions, "rescan">>,
) => createBatcher({ rescan: vi.fn(), ...options });

/** An answer naming `contexts`; the batcher passes `linksChanged` through without reading it. */
export const answer = (contexts: string[]): IndexSyncAnswer => ({
  contexts,
  linksChanged: false,
  notes: [],
  treeChanged: false,
});

/** A rescan's answer naming `contexts`, asking to be tried again when `retry`. */
export const rescanned = (
  contexts: string[],
  retry = false,
): IndexRescanAnswer => ({ ...answer(contexts), retry });

/** A `sync` whose answer the test releases by hand. */
export function heldSync() {
  const calls: Array<{
    fail: (err: Error) => void;
    paths: unknown;
    release: (answer: IndexSyncAnswer) => void;
  }> = [];
  const sync = vi.fn(
    (paths: unknown) =>
      new Promise<IndexSyncAnswer>((resolve, reject) => {
        calls.push({ fail: reject, paths, release: resolve });
      }),
  );
  return { calls, sync };
}

/** Let resolved promises run their continuations (a few hops: `await`, `finally`, the next `send`). */
export const settle = async () => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
};
