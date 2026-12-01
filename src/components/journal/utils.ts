// §56c Journal component utilities — shared helpers for MemoriesPanel sub-components
import { mediaRootOf } from "../../utils/active-file-dir";
import { resolveMediaSrc } from "../../utils/media-src";
import { dirname } from "../../utils/path-utils";

/** Resolve relative image src attributes in rendered HTML to Tauri asset protocol URLs.
 *
 * Uses a DOM parser rather than a regex so unusual attribute ordering/quoting
 * cannot slip an unresolved (or malicious) `src` through, and other attributes
 * (e.g. `onerror`) are handled by the DOM, not string surgery.
 *
 * A relative src is resolved against the journal file's folder by the editor's
 * rule (`resolveMediaSrc`): `./` and `..` are resolved inside the file's context
 * (`mediaRootOf`), so `../assets/x.png` shows here as it does in the editor. */
export function resolveImageSrcs(html: string, filePath: string): string {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const fileDir = dirname(filePath);
  const mediaRoot = mediaRootOf(filePath);
  for (const img of Array.from(doc.querySelectorAll("img[src]"))) {
    const src = img.getAttribute("src") ?? "";
    // Skip absolute URLs and data URIs
    if (/^(?:https?:|data:)/i.test(src)) continue;
    img.setAttribute("src", resolveMediaSrc(src, fileDir, mediaRoot));
  }
  return doc.body.innerHTML;
}

/** Resolve journal base path, handling absolute journalDirectory */
export function resolveJournalBase(
  rootPath: string,
  journalDir: string,
): string {
  if (journalDir.startsWith("/") || /^[A-Z]:\\/i.test(journalDir)) {
    return journalDir;
  }
  return `${rootPath}/${journalDir}`;
}
