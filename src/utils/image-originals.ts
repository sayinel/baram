// §3.3 · §5.12 — which original file an editor image stands for.
//
// The editor draws a local image from its preview (use-image-preview.ts): for
// one larger than `PREVIEW_MAX_PX` that is a file in the thumbnail cache, which
// lies outside every vault. An export judging the drawn URL would refuse every
// such image; one trusting it would inline whatever the cache path names. So
// `ImageView` records here the original each `<img>` it renders stands for, and
// the export judges that original and asks the backend for the rendition the
// editor drew (export-html-media.ts).
//
// ‼️ A WeakMap, never a DOM attribute: a note can write any class or `data-*`
// attribute into an HTML block (`sanitizeHtmlBlock` keeps them), and an
// attribute naming a path would be a path the export reads. An `<img>` no image
// view registered — an HTML block's, a plugin's — is judged by its own `src`.
// Same pattern as the journal photo cells (journal-photo-cells.ts).

const originals = new WeakMap<Element, string>();

/**
 * The original each image of `clone` stands for, keyed by the image in the
 * clone. Call it in the task that cloned `live`: the two lists line up only
 * while the trees are identical.
 */
export function imageOriginalsOf(
  live: ParentNode,
  clone: ParentNode,
): Map<Element, string> {
  const copies = clone.querySelectorAll("img");
  const paired = new Map<Element, string>();
  live.querySelectorAll("img").forEach((img, i) => {
    const original = originals.get(img);
    const copy = copies[i];
    if (original !== undefined && copy !== undefined)
      paired.set(copy, original);
  });
  return paired;
}

/** Record that `img` draws the file at the absolute `path`; returns the disposer. */
export function registerImageOriginal(img: Element, path: string): () => void {
  originals.set(img, path);
  return () => {
    if (originals.get(img) === path) originals.delete(img);
  };
}
