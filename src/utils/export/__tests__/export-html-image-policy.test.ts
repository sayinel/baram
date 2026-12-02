// §5.12 — the image boundary of HTML and PDF export: which local images are
// inlined, which become their alt text, and what the user is told.
//
// The canonical half (a symlink inside the vault pointing out, a file
// `asset://` would not serve) lives in the backend and is tested there:
// src-tauri/src/export/html_images.rs. Here the backend is a mock that answers
// what it is asked, so a test fails only when the frontend reads what it must
// not or drops what it must keep.
import type { ContextInfo } from "../../../ipc/types";
import type { Editor } from "@tiptap/core";

import { afterEach, describe, expect, it, vi } from "vitest";

const readExportImage = vi.fn();
vi.mock("../../../ipc/export", () => ({
  readExportImage: (...args: unknown[]) =>
    readExportImage(...args) as Promise<unknown>,
}));

const { useContextStore } = await import("../../../stores/context/context");
const { captureEditorExport } = await import("../export-html");
const { convertImagesToDataURIs } = await import("../export-html-media");
const { registerImageOriginal } = await import("../../image-originals");
const { assetUrlPath, exportImageNotice, exportImageScope } =
  await import("../export-html-image-policy");

function context(
  id: string,
  path: string,
  contextType: ContextInfo["contextType"],
): ContextInfo {
  return { addedAt: 0, color: "", contextType, id, label: id, path };
}

const VAULT = context("ctx-v", "/vault", "vault");
const NOTE = "/vault/notes/today.md";
const IN_VAULT = exportImageScope(NOTE, [VAULT]);

const asset = (path: string) => `asset://localhost/${encodeURIComponent(path)}`;

function cloneWith(...imgs: { alt?: string; src: string }[]): HTMLElement {
  const clone = document.createElement("div");
  for (const { alt, src } of imgs) {
    const img = document.createElement("img");
    img.setAttribute("src", src);
    if (alt !== undefined) img.setAttribute("alt", alt);
    clone.append(img);
  }
  return clone;
}

/** The backend reading a file inside the root, as `data:` naming the path. */
function backendReads() {
  readExportImage.mockImplementation((source: string) =>
    Promise.resolve({
      dataUri: `data:image/png;base64,${btoa(source)}`,
      original: true,
    }),
  );
}

const NONE: ReadonlyMap<Element, string> = new Map();

/** The thumbnail-cache file the editor draws a large image from — outside every vault. */
const CACHED = "/Users/me/Library/Caches/com.inel.baram/thumbnails/v2/ab12.jpg";

afterEach(() => {
  readExportImage.mockReset();
  useContextStore.setState({ contexts: [] });
  vi.restoreAllMocks();
});

describe("exportImageScope", () => {
  it("is the deepest vault or folder holding the note, named for the backend", () => {
    const sub = context("ctx-s", "/vault/notes", "folder");
    expect(exportImageScope(NOTE, [VAULT, sub])).toMatchObject({
      contextId: "ctx-s",
      documentPath: NOTE,
      scope: { root: "/vault/notes" },
    });
    expect(IN_VAULT).toMatchObject({
      contextId: "ctx-v",
      scope: { root: "/vault" },
    });
  });

  /** §329.2: `asset://` grants a lone file its folder, and the editor shows images from it.
   *  What fails this: dropping the `File` context — such a note's images become alt text. */
  it("is the folder of a note opened on its own, through its File context", () => {
    const lone = context("ctx-f", "/Users/me/Downloads/read.md", "file");
    expect(
      exportImageScope("/Users/me/Downloads/read.md", [lone]),
    ).toMatchObject({
      contextId: "ctx-f",
      scope: { root: "/Users/me/Downloads" },
    });
    // A File context is for its own file only.
    expect(exportImageScope("/Users/me/Downloads/other.md", [lone])).toBeNull();
  });

  it("is nowhere for a note never saved, or one no context holds", () => {
    expect(exportImageScope(null, [VAULT])).toBeNull();
    expect(exportImageScope("/elsewhere/n.md", [VAULT])).toBeNull();
  });

  it("matches a Windows File context across drive-letter case and separators", () => {
    const lone = context("ctx-f", "C:\\Notes\\read.md", "file");
    expect(exportImageScope("c:/notes/read.md", [lone])).toMatchObject({
      contextId: "ctx-f",
      scope: { caseInsensitive: true },
    });
  });
});

describe("assetUrlPath", () => {
  it("reads the path out of every spelling convertFileSrc gives", () => {
    for (const prefix of [
      "asset://localhost/",
      "http://asset.localhost/",
      "https://asset.localhost/",
    ]) {
      expect(assetUrlPath(`${prefix}%2Fvault%2Fa%20b.png`)).toBe(
        "/vault/a b.png",
      );
    }
    // What the asset protocol opens ends before a query or fragment.
    expect(assetUrlPath("asset://localhost/%2Fvault%2Fa.svg#icon")).toBe(
      "/vault/a.svg",
    );
  });

  it("is undefined for what is not an asset URL, null for one that does not decode", () => {
    expect(assetUrlPath("https://example.com/a.png")).toBeUndefined();
    expect(assetUrlPath("data:image/png;base64,AAAA")).toBeUndefined();
    expect(assetUrlPath("/vault/a.png")).toBeUndefined();
    expect(assetUrlPath("asset://localhost/%E0%A4%A")).toBeNull();
  });
});

describe("convertImagesToDataURIs", () => {
  /** What fails this: refusing everything — an image in the note's vault must still be inlined. */
  it("inlines an image inside the note's vault, read through the backend", async () => {
    backendReads();
    const clone = cloneWith({ alt: "a", src: asset("/vault/img/a.png") });

    const leftOut = await convertImagesToDataURIs(clone, IN_VAULT, NONE);

    expect(leftOut).toBe(0);
    // Read as the file the `src` names — no rendition size for an unregistered image.
    expect(readExportImage).toHaveBeenCalledWith(
      "/vault/img/a.png",
      NOTE,
      "ctx-v",
      undefined,
    );
    expect(clone.querySelector("img")?.getAttribute("src")).toBe(
      `data:image/png;base64,${btoa("/vault/img/a.png")}`,
    );
  });

  /** The reach this boundary closes: `asset://` serves the app's own data folder.
   *  What fails this: inlining without the string check — the backend is asked, and a
   *  backend that answered would put the file into the export. */
  it("leaves an absolute path outside the vault out, as its alt text, without asking", async () => {
    backendReads();
    const secret =
      "/Users/me/Library/Application Support/com.inel.baram/approved-roots.json";
    const clone = cloneWith(
      { alt: "diagram", src: asset(secret) },
      { alt: "climb", src: asset("/vault/notes/../../etc/hosts") },
    );

    const leftOut = await convertImagesToDataURIs(clone, IN_VAULT, NONE);

    expect(leftOut).toBe(2);
    expect(readExportImage).not.toHaveBeenCalled();
    expect(clone.querySelector("img")).toBeNull();
    expect(
      [...clone.querySelectorAll(".export-image-alt")].map(
        (s) => s.textContent,
      ),
    ).toEqual(["diagram", "climb"]);
    // The asset URL spells the exporting user's path; it does not ship either.
    expect(clone.innerHTML).not.toContain("Application");
  });

  /** A symlink inside the vault pointing out passes the string check; the backend sees it.
   *  What fails this: keeping the asset URL (or anything) when the backend refuses. */
  it("leaves out what the backend refuses, and counts it", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    readExportImage.mockRejectedValue(
      "/vault/pic.png: outside the document's vault or folder",
    );
    const clone = cloneWith({ alt: "pic", src: asset("/vault/pic.png") });

    const leftOut = await convertImagesToDataURIs(clone, IN_VAULT, NONE);

    expect(leftOut).toBe(1);
    expect(clone.innerHTML).toBe('<span class="export-image-alt">pic</span>');
  });

  it("removes an image with no alt text, and leaves remote and data images alone", async () => {
    backendReads();
    const clone = cloneWith(
      { src: asset("/elsewhere/x.png") },
      { alt: "r", src: "https://example.com/r.png" },
      { alt: "d", src: "data:image/png;base64,AAAA" },
    );

    const leftOut = await convertImagesToDataURIs(clone, IN_VAULT, NONE);

    expect(leftOut).toBe(1);
    expect(
      [...clone.querySelectorAll("img")].map((i) => i.getAttribute("src")),
    ).toEqual(["https://example.com/r.png", "data:image/png;base64,AAAA"]);
  });

  /** The editor draws a large image from the thumbnail cache, outside every vault. The review
   *  that found this measured it: judged by its `src`, every photo over 2048 px was refused.
   *  What fails this: judging a registered image by its `src` — it is left out — or reading
   *  it at full size instead of the size the editor drew. */
  it("exports a registered image by its original, at the size the editor drew it", async () => {
    backendReads();
    const clone = cloneWith({ alt: "big", src: asset(CACHED) });
    const img = clone.querySelector("img")!;

    const leftOut = await convertImagesToDataURIs(
      clone,
      IN_VAULT,
      new Map([[img, "/vault/img/big.png"]]),
    );

    expect(leftOut).toBe(0);
    expect(readExportImage).toHaveBeenCalledWith(
      "/vault/img/big.png",
      NOTE,
      "ctx-v",
      2048,
    );
    expect(img.getAttribute("src")).toMatch(/^data:image\/png;base64,/);
  });

  /** The original decides, not the preview: a registered image whose original lies outside the
   *  vault is left out without asking, whatever its `src` says. */
  it("leaves out a registered image whose original is outside the vault", async () => {
    backendReads();
    const clone = cloneWith({
      alt: "x",
      src: asset("/vault/img/looks-fine.png"),
    });
    const img = clone.querySelector("img")!;

    const leftOut = await convertImagesToDataURIs(
      clone,
      IN_VAULT,
      new Map([[img, "/elsewhere/x.png"]]),
    );

    expect(leftOut).toBe(1);
    expect(readExportImage).not.toHaveBeenCalled();
  });

  /** A vault on a network share spells every image as a UNC path. What fails this: refusing a
   *  path that starts with two separators — every image of such a vault becomes alt text. */
  it("reads an image of a vault on a network share", async () => {
    backendReads();
    const share = context("ctx-u", "\\\\server\\share\\vault", "vault");
    const note = "\\\\server\\share\\vault\\n.md";
    const clone = cloneWith({
      alt: "a",
      src: `http://asset.localhost/${encodeURIComponent("\\\\server\\share\\vault\\img\\a.png")}`,
    });

    const leftOut = await convertImagesToDataURIs(
      clone,
      exportImageScope(note, [share]),
      NONE,
    );

    expect(leftOut).toBe(0);
    expect(readExportImage).toHaveBeenCalledTimes(1);
  });

  it("reads nothing when the note has no vault or folder", async () => {
    backendReads();
    const clone = cloneWith({ alt: "a", src: asset("/vault/img/a.png") });

    expect(await convertImagesToDataURIs(clone, null, NONE)).toBe(1);
    expect(readExportImage).not.toHaveBeenCalled();
  });
});

describe("captureEditorExport", () => {
  function editorOver(dom: HTMLElement): Editor {
    return {
      state: { doc: { descendants() {} } },
      view: { dom },
    } as unknown as Editor;
  }

  /** What fails this: the capture not passing the note's path on — every image is refused. */
  it("bounds the capture by the note it is given, and reports what it left out", async () => {
    backendReads();
    useContextStore.setState({ contexts: [VAULT] });
    const dom = cloneWith(
      { alt: "in", src: asset("/vault/img/in.png") },
      { alt: "out", src: asset("/elsewhere/out.png") },
    );

    const scoped = await captureEditorExport(editorOver(dom), {
      documentPath: NOTE,
    });
    expect(scoped.images).toEqual({ leftOut: 1, scoped: true });
    expect(scoped.html).toContain("data:image/png;base64,");
    expect(scoped.html).not.toContain("elsewhere");

    const unsaved = await captureEditorExport(editorOver(dom), {
      documentPath: null,
    });
    expect(unsaved.images).toEqual({ leftOut: 2, scoped: false });
  });

  /** The registration an image view makes reaches the export through the clone.
   *  What fails this: the capture not pairing the live images with their clones. */
  it("pairs each live image an image view registered with its clone", async () => {
    backendReads();
    useContextStore.setState({ contexts: [VAULT] });
    const dom = cloneWith({ alt: "big", src: asset(CACHED) });
    const dispose = registerImageOriginal(
      dom.querySelector("img")!,
      "/vault/img/big.png",
    );

    try {
      const { html, images } = await captureEditorExport(editorOver(dom), {
        documentPath: NOTE,
      });
      expect(images).toEqual({ leftOut: 0, scoped: true });
      expect(readExportImage).toHaveBeenCalledWith(
        "/vault/img/big.png",
        NOTE,
        "ctx-v",
        2048,
      );
      expect(html).not.toContain("Caches");
    } finally {
      dispose();
    }
  });
});

describe("exportImageNotice", () => {
  it("says nothing when nothing was left out, and why when something was", () => {
    expect(exportImageNotice({ leftOut: 0, scoped: true }, "en")).toBeNull();
    expect(exportImageNotice({ leftOut: 2, scoped: true }, "en")).toContain(
      "outside the note’s vault or folder",
    );
    expect(exportImageNotice({ leftOut: 1, scoped: false }, "en")).toContain(
      "saved note",
    );
  });
});
