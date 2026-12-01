// The vault or folder context that owns a file — the bound both the Pandoc image policy
// (pandoc-image-policy.ts, issue 545) and the editor's relative media paths (media-src.ts,
// `localMediaPath`) climb to and no further. One rule in one place: a note whose `../x.png`
// shows in the editor and is refused by the export, or the reverse, would tell the user two
// different things about the same image.
import type { ContextInfo } from "../ipc/types";

import { contextRootOf } from "../stores/context/context";
import { hasDriveLetter, isUnderRoot, toPosixPath } from "./path-utils";

/**
 * issue 545: the vault or folder context whose files an export of
 * `documentPath` may embed — the deepest directory context holding it, as
 * everywhere else in the app (§81, longest prefix). Never a `File` context:
 * a file opened on its own authorizes exactly that file. Not the tab's own
 * context: `openTab` backfills that id from whatever context was active, and
 * a wider one would let `../secret.png` climb past a folder the user opened
 * on purpose. This is the user-facing half of the rule; the backend
 * re-derives the boundary from canonical paths
 * (`ContextManager::owning_directory_root`).
 */
export function owningDirectoryContext(
  documentPath: string,
  contexts: readonly ContextInfo[],
): ContextInfo | null {
  let best: ContextInfo | null = null;
  let bestLength = -1;
  for (const c of contexts) {
    if (c.contextType === "file") continue;
    // Windows: the root and the document may differ in drive-letter or
    // directory case and in separator (`C:\Vault` vs `c:/vault/…`), and are
    // still one tree — the same rule `relativeScope` applies (issue 631).
    const fold = hasDriveLetter(documentPath) || hasDriveLetter(c.path);
    const candidate = fold ? toPosixPath(documentPath) : documentPath;
    const root = fold ? toPosixPath(c.path) : c.path;
    if (!isUnderRoot(candidate, root, fold)) continue;
    const length = contextRootOf(root).length;
    if (length > bestLength) {
      best = c;
      bestLength = length;
    }
  }
  return best;
}
