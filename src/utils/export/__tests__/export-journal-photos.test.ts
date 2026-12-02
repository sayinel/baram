// §56f · §5.12 Issue 793: an export embeds every journal-photos cell from its source,
// through a queue as wide as the backend, and stops at its deadline. §5.12: every photo's
// bytes come through the export's image boundary — never from the cell's asset URL.

import type { ExportImage } from "../../../ipc/types";

import { afterEach, describe, expect, test, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: (p: string) => `asset://localhost/${p}`,
}));
vi.mock("../../../stores/editor/editor", () => ({
  useEditorStore: {
    getState: () => ({
      activeTabId: "t1",
      tabs: [{ filePath: "/vault/notes/today.md", id: "t1" }],
    }),
  },
}));
const readExportImage = vi.fn();
vi.mock("../../../ipc/export", () => ({
  readExportImage: (...args: unknown[]) =>
    readExportImage(...args) as Promise<ExportImage>,
}));

const { embedJournalPhotos, photoCellsOf } =
  await import("../export-journal-photos");
const { registerCellPhoto } = await import("../../journal/journal-photo-cells");
const { convertImagesToDataURIs, IMAGE_CONVERSION_CONCURRENCY } =
  await import("../export-html-media");
const { captureEditorExport, captureEditorHTML } =
  await import("../export-html");
const { exportImageScope } = await import("../export-html-image-policy");
const { useContextStore } = await import("../../../stores/context/context");

const VAULT = {
  addedAt: 0,
  color: "",
  contextType: "vault" as const,
  id: "ctx-v",
  label: "vault",
  path: "/vault",
};
const NOTE = "/vault/notes/today.md";
const MONTH = "/vault/journal/assets/2026-08";

/** A rendition of the photo at `path`, as the backend hands one back. */
function image(path: string, original = false): ExportImage {
  return { dataUri: `data:image/jpeg;base64,${btoa(path)}`, original };
}

/** A reader answering every photo, tracking how many it serves at once. */
function reader(answer: (path: string) => ExportImage | null = image) {
  let inFlight = 0;
  let peak = 0;
  const read = vi.fn(async (path: string, _px: number) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 1));
    inFlight--;
    return answer(path);
  });
  return { peak: () => peak, read };
}

/** `n` live cells that never came into view, registered the way `JournalPhotoCell` does. */
function liveCells(n: number): HTMLElement {
  const live = document.createElement("div");
  for (let i = 0; i < n; i++) {
    const cell = document.createElement("div");
    cell.className = "journal-photos-cell";
    registerCellPhoto(cell, {
      alt: `p${i}.jpg`,
      path: `${MONTH}/p${i}.jpg`,
      px: 640,
      revision: "1:1",
    });
    live.append(cell);
  }
  return live;
}

/** The clone of `live` and its cells, as `captureEditorHTML` pairs them. */
function cloneOf(live: HTMLElement) {
  const root = live.cloneNode(true) as HTMLElement;
  return { cells: photoCellsOf(live, root), root };
}

/** A cloned block of `n` cells: no image in any of them. */
function cells(n: number) {
  return cloneOf(liveCells(n));
}

describe("embedJournalPhotos", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** 이것을 실패시키는 것: 칸을 채우지 않는 것, 또는 `data-photo-*`(절대 경로)를 남기는 것. */
  test("fills every cell the reader never scrolled to, and ships no source path", async () => {
    const { read } = reader();
    const { cells: five, root } = cells(5);
    const result = await embedJournalPhotos(five, read);

    expect(result).toEqual({ embedded: 5, fallback: 0, refused: 0 });
    const imgs = [...root.querySelectorAll("img")];
    expect(imgs).toHaveLength(5);
    expect(imgs.every((img) => img.src.startsWith("data:"))).toBe(true);
    expect(read.mock.calls.every(([, px]) => px === 640)).toBe(true);
    expect(root.innerHTML).not.toContain("/vault/");
  });

  /** A cell the reader scrolled to holds its live image, an asset URL; its copy holds it too.
   *  이것을 실패시키는 것: 사본의 자식을 비우지 않는 것 — 칸에 사진이 둘 들어간다. */
  test("a cell the reader scrolled to exports one image, not its live one too", async () => {
    const { read } = reader();
    const live = liveCells(1);
    const shown = document.createElement("img");
    shown.setAttribute("src", "asset://localhost//cache/640/p0.jpg");
    live.firstElementChild!.append(shown);
    const { cells: one, root } = cloneOf(live);

    await embedJournalPhotos(one, read);

    const imgs = [...root.querySelectorAll("img")];
    expect(imgs).toHaveLength(1);
    expect(imgs[0].getAttribute("src")).toMatch(/^data:/);
  });

  /** 이것을 실패시키는 것: 동시 요청 수를 backend 의 2 보다 넓히는 것. */
  test("asks for at most two photos at a time", async () => {
    const { peak, read } = reader();
    await embedJournalPhotos(cells(10).cells, read);

    expect(read).toHaveBeenCalledTimes(10);
    expect(peak()).toBe(2);
  });

  /** Past the deadline nothing new starts, and the cells not reached show their names.
   *  이것을 실패시키는 것: 반복 조건에서 deadline 검사를 지우는 것 — 남은 칸마다 요청이 나간다
   *  (또는 `beforeDeadline` 을 지우는 것 — 답하지 않는 요청에서 export 가 멈춘다). */
  test("stops at its deadline: no request after it, the rest by name", async () => {
    const read = vi.fn(() => new Promise<ExportImage | null>(() => {}));
    const { cells: ten, root } = cells(10);
    // Fake timers, so the deadline passes when the test moves the clock and not
    // when a loaded machine gets round to it: with real time, both workers can
    // find the 30 ms already gone before their first request, and the count
    // below drops under 2.
    vi.useFakeTimers();
    let result;
    try {
      const pending = embedJournalPhotos(ten, read, { deadlineMs: 30 });
      await vi.advanceTimersByTimeAsync(31);
      result = await pending;
    } finally {
      vi.useRealTimers();
    }

    expect(read).toHaveBeenCalledTimes(2);
    // Cut off by the deadline, not refused: nothing for the notice to count.
    expect(result).toEqual({ embedded: 0, fallback: 10, refused: 0 });
    expect(root.querySelectorAll("img")).toHaveLength(0);
    expect(root.querySelector(".journal-photos-missing")?.textContent).toBe(
      "p0.jpg",
    );
  });

  /** A photo the boundary refused, or could not read, is its name — and counted.
   *  이것을 실패시키는 것: 거부한 사진에 <img> 를 남기는 것, 또는 그것을 세지 않는 것. */
  test("a photo the boundary refuses exports as its name, and is counted", async () => {
    const { read } = reader((path) =>
      path.endsWith("p1.jpg") ? null : image(path),
    );
    const { cells: three, root } = cells(3);
    const result = await embedJournalPhotos(three, read);

    expect(result).toEqual({ embedded: 2, fallback: 1, refused: 1 });
    const second = root.children[1];
    expect(second.querySelector("img")).toBeNull();
    expect(second.querySelector(".journal-photos-missing")?.textContent).toBe(
      "p1.jpg",
    );
  });

  /** A note can write the class and any `data-*` attribute: `sanitizeHtmlBlock` and
   *  `sanitizeSvg` keep both. Neither an HTML block nor an ```svg fence makes a cell.
   *  이것을 실패시키는 것: `photoCellsOf` 가 등록이 아니라 class 나 속성으로 칸을 고르는 것 —
   *  저자의 내용이 지워지고, 저자가 적은 경로의 파일이 내보내기에 들어간다. */
  test.each([
    [
      "an HTML block",
      '<div class="html-block-render"><div class="journal-photos-cell" data-photo-path="/vault/private/secret.md" data-photo-px="320">my text</div></div>',
    ],
    [
      "an svg fence",
      '<div class="svg-block-render"><svg><g class="journal-photos-cell" data-photo-path="/vault/private/secret.md" data-photo-px="320"><text>my text</text></g></svg></div>',
    ],
  ])("leaves a forged cell in %s as written", async (_where, markup) => {
    const { read } = reader();
    const live = liveCells(1);
    const forged = document.createElement("div");
    forged.innerHTML = markup;
    live.append(forged);
    const { cells: found, root } = cloneOf(live);
    const copy = root.lastElementChild!;
    const written = copy.innerHTML;

    const result = await embedJournalPhotos(found, read);

    expect(result).toEqual({ embedded: 1, fallback: 0, refused: 0 });
    expect(copy.innerHTML).toBe(written);
    expect(read.mock.calls.map(([path]) => path)).toEqual([`${MONTH}/p0.jpg`]);
  });

  test("marks a photo exported as its original file rather than a cache rendition", async () => {
    const { read } = reader((path) => image(path, path.endsWith("p0.jpg")));
    const { cells: two, root } = cells(2);
    await embedJournalPhotos(two, read);

    const [first, second] = [...root.querySelectorAll("img")];
    expect(first.dataset.thumbSource).toBe("original");
    expect(second.dataset.thumbSource).toBe("cache");
  });
});

describe("captureEditorHTML", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    readExportImage.mockReset();
    useContextStore.setState({ contexts: [] });
  });

  function editorOver(dom: HTMLElement) {
    return {
      state: { doc: { descendants() {} } },
      view: { dom },
    } as unknown as Parameters<typeof captureEditorHTML>[0];
  }

  /** The HTML and PDF capture fills the cells — the reader never scrolled to them — through
   *  the backend's boundary, for the note it exports, at the cell's tier.
   *  이것을 실패시키는 것: `captureEditorHTML` 에서 `embedJournalPhotos` 호출을 지우는 것, 또는
   *  사진을 칸의 asset URL 로 읽는 것(fetch). */
  test("captures every cell of a block the reader never scrolled to, through the boundary", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    readExportImage.mockImplementation(async (path: string) => image(path));
    useContextStore.setState({ contexts: [VAULT] });

    const html = await captureEditorHTML(editorOver(liveCells(4)), {
      documentPath: NOTE,
    });

    const out = document.createElement("div");
    out.innerHTML = html;
    expect(out.querySelectorAll(".journal-photos-cell img")).toHaveLength(4);
    expect(html).not.toContain("/vault/journal");
    expect(readExportImage).toHaveBeenCalledWith(
      `${MONTH}/p0.jpg`,
      NOTE,
      "ctx-v",
      640,
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  /** §5.12 — 이것을 실패시키는 것: capture 가 사진에 경계를 걸지 않는 것. */
  test("embeds no photo of a note the export has no vault or folder for", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    useContextStore.setState({ contexts: [VAULT] });

    const { html, images } = await captureEditorExport(
      editorOver(liveCells(2)),
      { documentPath: null },
    );

    expect(readExportImage).not.toHaveBeenCalled();
    const out = document.createElement("div");
    out.innerHTML = html;
    expect(out.querySelectorAll(".journal-photos-cell img")).toHaveLength(0);
    expect(images).toEqual({ leftOut: 2, scoped: false });
  });

  /** The settle pass says so when a block falls back; a photo exported as its name is the same
   *  kind of loss — and one the boundary refused counts in the notice like any image.
   *  이것을 실패시키는 것: `embedJournalPhotos` 의 결과를 버리는 것. */
  test("says how many photos were exported as their names, and counts the refused", async () => {
    readExportImage.mockImplementation(async (path: string) => {
      if (/p[02]\.jpg$/.test(path)) throw new Error("refused");
      return image(path);
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    useContextStore.setState({ contexts: [VAULT] });

    const { images } = await captureEditorExport(editorOver(liveCells(3)), {
      documentPath: NOTE,
    });

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("2 of 3 journal photo(s)"),
    );
    expect(images).toEqual({ leftOut: 2, scoped: true });
  });
});

describe("convertImagesToDataURIs", () => {
  afterEach(() => {
    readExportImage.mockReset();
  });

  /** 이것을 실패시키는 것: 모든 이미지를 한꺼번에 읽는 것(`Promise.all` 로 전부). */
  test("reads a bounded number of images at once", async () => {
    let inFlight = 0;
    let peak = 0;
    readExportImage.mockImplementation(async (path: string) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 1));
      inFlight--;
      return image(path);
    });
    const clone = document.createElement("div");
    for (let i = 0; i < 12; i++) {
      const img = document.createElement("img");
      img.setAttribute("src", `asset://localhost//vault/i${i}.png`);
      clone.append(img);
    }
    await convertImagesToDataURIs(
      clone,
      exportImageScope(NOTE, [VAULT]),
      new Map(),
    );

    expect(
      [...clone.querySelectorAll("img")].every((img) =>
        img.getAttribute("src")!.startsWith("data:"),
      ),
    ).toBe(true);
    expect(peak).toBe(IMAGE_CONVERSION_CONCURRENCY);
  });
});
