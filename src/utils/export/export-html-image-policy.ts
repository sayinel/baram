// §5.12 — where an HTML or PDF export may read a local image from, and what
// the user is told about the ones it left out.
//
// Both exports inline the local images of the cloned editor DOM as data URIs —
// every local `<img>` (`convertImagesToDataURIs` in export-html-media.ts) and
// every journal photo cell (export-journal-photos.ts) — and every one of those
// bytes comes from the backend (`read_export_image`, src-tauri/src/export/
// html_images.rs), never from a fetch of an `asset://` URL. The backend is the
// boundary: it canonicalizes the ORIGINAL's path — so a symlink that leaves the
// vault is seen for what it is — accepts it only under the root of the context
// named here and only as an image `asset://` would serve, and only then reads
// it or the thumbnail rendition the editor drew of it. This module is the
// user-facing half: it names that context, judges each original's path on the
// string first (so a plain `../../secret.png` costs no round trip), and words
// the notice.
//
// The root: the deepest vault or folder context holding the note — the one the
// Pandoc route bounds its images by (`owningDirectoryContext`) — or, for a note
// opened on its own (a `File` context), the folder it sits in. That folder is
// what `asset://` grants a lone file (§329.2) and where the editor resolves its
// relative images (`mediaRootOf` in active-file-dir.ts), so an export shows the
// images the editor shows. The Pandoc route reads nothing for a lone file; the
// two differ there on purpose (dev/design/specs/0079).
import type { Locale } from "../../i18n";
import type { ContextInfo, ExportImage } from "../../ipc/types";

import { t } from "../../i18n";
import { readExportImage } from "../../ipc/export";
import { contextRootOf } from "../../stores/context/context";
import { owningDirectoryContext } from "../owning-directory-context";
import {
  dirname,
  foldAsciiCase,
  hasDriveLetter,
  toPosixPath,
} from "../path-utils";
import {
  pathLeadsInsideScope,
  type RelativeScope,
  relativeScope,
} from "./export-image-source-policy";

/**
 * The three spellings `convertFileSrc` gives a local path: macOS and Linux
 * `asset://localhost/…`, Windows `http(s)://asset.localhost/…`.
 *
 * ‼️ A common substring cannot stand in for the list: "asset.localhost/" misses
 * the macOS/Linux form, whose scheme is "asset:" + "//" + "localhost/" with no
 * dot between "asset" and "localhost".
 */
export const ASSET_URL_PREFIXES = [
  "http://asset.localhost/",
  "https://asset.localhost/",
  "asset://localhost/",
];

/** What one export may read local images from. */
export interface ExportImageScope {
  /** The context the backend re-derives the root from. */
  contextId: string;
  documentPath: string;
  /** The root and its case rule, for the string check. */
  scope: RelativeScope;
}

/** What the image policy did to one export, for the notice. */
export interface ExportImageReport {
  /** Images replaced by their alt text: refused, or unreadable. */
  leftOut: number;
  /** Whether the note had a vault or folder to read images from at all. */
  scoped: boolean;
}

/**
 * The local path an `asset://` URL names — what the asset protocol would open:
 * the part after the prefix, before any query or fragment, percent-decoded.
 * `undefined` when `src` is not an asset URL; `null` when its path does not
 * decode, which no file can be named by.
 */
export function assetUrlPath(src: string): null | string | undefined {
  const prefix = ASSET_URL_PREFIXES.find((p) => src.startsWith(p));
  if (prefix === undefined) return undefined;
  const encoded = src.slice(prefix.length).replace(/[?#].*$/, "");
  try {
    return decodeURIComponent(encoded);
  } catch {
    return null;
  }
}

/**
 * Where an export of the note at `documentPath` may read local images from,
 * or null when nowhere: an unsaved note (`null`), or one no registered
 * context holds.
 */
export function exportImageScope(
  documentPath: null | string,
  contexts: readonly ContextInfo[],
): ExportImageScope | null {
  if (documentPath === null) return null;
  const owner = owningDirectoryContext(documentPath, contexts);
  const context =
    owner ??
    contexts.find(
      (c) => c.contextType === "file" && samePath(c.path, documentPath),
    );
  if (context === undefined) return null;
  const root = owner
    ? contextRootOf(owner.path)
    : dirname(toPosixPath(documentPath));
  const scope = relativeScope(documentPath, root);
  return scope === null ? null : { contextId: context.id, documentPath, scope };
}

/**
 * What to tell the user, or null when nothing was left out. The image count
 * and why: outside the note's vault or folder, or a file that could not be
 * read — or, when the note had none, that it needs one.
 */
export function exportImageNotice(
  { leftOut, scoped }: ExportImageReport,
  locale: Locale,
): null | string {
  if (leftOut === 0) return null;
  return t(
    scoped ? "export.htmlImagesLeftOut" : "export.htmlImagesLeftOutUnscoped",
    locale,
    { count: String(leftOut) },
  );
}

/**
 * The image whose original is at the absolute `path`, as a data URI — the
 * original's bytes, or with `maxPx` the thumbnail rendition of that size the
 * editor draws — or null when this export may not read it: no scope, a path
 * that leads outside it on the string, or a refusal from the backend (outside
 * on the canonical path, not served by `asset://`, not an image, missing, not
 * a regular file, too large).
 */
export async function readScopedImage(
  path: string,
  scope: ExportImageScope | null,
  maxPx?: number,
): Promise<ExportImage | null> {
  if (scope === null || !pathLeadsInsideScope(path, scope.scope)) return null;
  try {
    return await readExportImage(
      path,
      scope.documentPath,
      scope.contextId,
      maxPx,
    );
  } catch (e) {
    console.warn(`[export] image left out: ${String(e)}`);
    return null;
  }
}

/** One path, two spellings? Windows paths compare without ASCII case and separator. */
function samePath(a: string, b: string): boolean {
  if (hasDriveLetter(a) || hasDriveLetter(b)) {
    return foldAsciiCase(toPosixPath(a)) === foldAsciiCase(toPosixPath(b));
  }
  return a === b;
}
