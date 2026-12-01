// §56f · §5.12 export — the photos of `journal-photos` blocks, embedded from their source
// (issue 793).
//
// A cell in the live editor loads its thumbnail only when it nears the viewport, so most
// cells of a long block have no image when an export starts. Waking them all would fire a
// thumbnail request per cell at a backend that decodes two at a time
// (`src-tauri/src/commands/thumbnail_cmd.rs`), and every request still queued when the
// export gave up would keep the backend busy afterwards. So the export does not wake the
// live cells. It asks each one which photo it stands for (`cellPhotoOf` — never an
// attribute, see journal-photo-cells.ts), and fills its copy in the clone through a queue
// as wide as the backend: the backend reads the cell's own tier as a data URI, through the
// export's image boundary (§5.12, export-html-image-policy.ts). Past the deadline it starts
// no more requests. A cell it did not reach, or whose photo the boundary refused or could
// not read, gets the photo's name as text. Bytes that read but do not decode still make a
// broken image: nothing here decodes them.

import type { ExportImage } from "../../ipc/types";

import { type CellPhoto, cellPhotoOf } from "../journal/journal-photo-cells";

/** Requests in flight at once — the backend's own decode limit. */
export const EXPORT_PHOTO_CONCURRENCY = 2;

/** After this, no new photo is started; the rest export as their names. */
export const EXPORT_PHOTO_DEADLINE_MS = 120_000;

const CELL = ".journal-photos-cell";

export interface EmbedPhotosOptions {
  concurrency?: number;
  deadlineMs?: number;
}

/**
 * §5.12 — the photo whose original is at `path`, at the `px` tier, read through the export's
 * image boundary (`readScopedImage` in export-html-image-policy.ts); null when refused or
 * unreadable. The only way a photo's bytes reach the export: the live cell's own thumbnail URL
 * is never fetched. `asset://` serves more than the note's vault, and when the thumbnailer
 * refuses a source `resolveThumbUrl` falls back to the original's asset URL — a symlink in the
 * assets folder pointing out of the vault reached `$APPDATA/**` that way.
 */
export type ReadPhoto = (
  path: string,
  px: number,
) => Promise<ExportImage | null>;

/** How the cells of one export ended. */
export interface EmbedPhotosResult {
  embedded: number;
  /** Cells exported as their photo's name: refused, unreadable, or past the deadline. */
  fallback: number;
  /** Of those, the ones `read` answered with null — refused or unreadable (§5.12). */
  refused: number;
}

/** A cell's copy in the clone, and the photo its original stands for. */
export interface PhotoCell {
  cell: HTMLElement;
  photo: CellPhoto;
}

/**
 * Fill every cell with its photo as a data URI, or with its name when the photo cannot be
 * read or the deadline passed.
 */
export async function embedJournalPhotos(
  cells: readonly PhotoCell[],
  read: ReadPhoto,
  options: EmbedPhotosOptions = {},
): Promise<EmbedPhotosResult> {
  const concurrency = options.concurrency ?? EXPORT_PHOTO_CONCURRENCY;
  const deadline =
    Date.now() + (options.deadlineMs ?? EXPORT_PHOTO_DEADLINE_MS);
  const result: EmbedPhotosResult = { embedded: 0, fallback: 0, refused: 0 };
  // The copy of a cell the reader scrolled to holds the live image, whose asset URL
  // must not ship.
  for (const { cell } of cells) cell.replaceChildren();

  let next = 0;
  const done = new Set<HTMLElement>();
  const worker = async () => {
    while (next < cells.length && Date.now() < deadline) {
      const { cell, photo } = cells[next++];
      // Bounded by the deadline too: a request the backend never answers costs the cell its
      // photo, not the export its end. The read's answer arrives boxed, so a null from the
      // deadline cannot pass for a null from `read` — a read that settles just after the
      // deadline won is not counted as refused.
      const outcome = await beforeDeadline(
        read(photo.path, photo.px).then((answer) => ({ answer })),
        deadline,
      );
      const image = outcome?.answer ?? null;
      if (outcome !== null && outcome.answer === null) result.refused++;
      if (image) {
        const img = cell.ownerDocument.createElement("img");
        img.className = "journal-photos-thumb";
        img.alt = photo.alt;
        img.dataset.thumbSource = image.original ? "original" : "cache";
        img.src = image.dataUri;
        cell.append(img);
        result.embedded++;
        done.add(cell);
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));

  for (const { cell, photo } of cells) {
    if (done.has(cell)) continue;
    const name = cell.ownerDocument.createElement("span");
    name.className = "journal-photos-missing";
    name.textContent = photo.alt;
    cell.append(name);
    result.fallback++;
  }
  return result;
}

/**
 * The cells of `clone`, each with the photo its original in `live` stands for. Call it in
 * the task that cloned `live`: the two lists line up only while the trees are identical.
 * An element that merely has the class stands for nothing, so it stays as its author wrote it.
 */
export function photoCellsOf(live: ParentNode, clone: ParentNode): PhotoCell[] {
  const copies = clone.querySelectorAll<HTMLElement>(CELL);
  return [...live.querySelectorAll(CELL)].flatMap((el, i) => {
    const photo = cellPhotoOf(el);
    return photo ? [{ cell: copies[i], photo }] : [];
  });
}

/** `work`'s value, or null if `deadline` (epoch ms) comes first. */
async function beforeDeadline<T>(
  work: Promise<T>,
  deadline: number,
): Promise<null | T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), Math.max(0, deadline - Date.now()));
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}
