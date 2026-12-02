// §393 — the fakes the batcher's test files share. Moved out of `vault-change-batcher.test.ts`
// so the issue 824 rows can live in files of their own instead of growing it.
import type { IndexSyncAnswer } from "../../ipc/types";

import { vi } from "vitest";

/** An answer naming `contexts`; the batcher passes `linksChanged` through without reading it. */
export const answer = (contexts: string[]): IndexSyncAnswer => ({
  contexts,
  linksChanged: false,
  notes: [],
  treeChanged: false,
});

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
