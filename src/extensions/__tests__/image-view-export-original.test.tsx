// §5.12 — an image view tells the export which original its `<img>` draws.
//
// The editor draws a large local image from a thumbnail-cache file outside every vault
// (use-image-preview.ts), and HTML/PDF export clones that `<img>`. The export judges the
// original instead (image-originals.ts) — which works only if the view registered it.
import { render, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: (p: string) => `asset://localhost/${encodeURIComponent(p)}`,
  invoke: vi.fn(),
}));
vi.mock("../../ipc/thumbnail", () => ({
  // The preview the editor draws for a large image: a cache file, not the original.
  photoThumbnail: vi.fn(async () => "/cache/thumbnails/v2/ab12.jpg"),
}));
vi.mock("../../stores/editor/editor", () => ({
  useEditorStore: {
    getState: () => ({
      activeTabId: "t1",
      tabs: [{ filePath: "/vault/notes/today.md", id: "t1" }],
    }),
  },
}));
vi.mock("@tiptap/react", () => ({
  NodeViewWrapper: ({
    children,
    className,
  }: {
    children: React.ReactNode;
    className?: string;
  }) => <div className={className}>{children}</div>,
}));

const { ImageView } = await import("../nodes/image-view");
const { imageOriginalsOf } = await import("../../utils/image-originals");

function renderImage(src: string) {
  const props = {
    editor: {} as never,
    getPos: () => 0,
    node: { attrs: { src, widthPercent: 100 } },
    selected: false,
    updateAttributes: vi.fn(),
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return render(<ImageView {...(props as any)} />);
}

/** The originals the export would pair with a clone of `live`, as paths. */
function originalsOf(live: HTMLElement): string[] {
  const clone = live.cloneNode(true) as HTMLElement;
  return [...imageOriginalsOf(live, clone).values()];
}

describe("ImageView registers the original its <img> draws (§5.12)", () => {
  /** What fails this: dropping the `ref` on the `<img>` — the export then judges the cache
   *  file the preview names and leaves every large image out. */
  it("registers the original of a local image drawn from its preview", async () => {
    const { container, unmount } = renderImage("img/big.png");
    await waitFor(() =>
      expect(container.querySelector("img")?.getAttribute("src")).toContain(
        "ab12.jpg",
      ),
    );

    expect(originalsOf(container)).toEqual(["/vault/notes/img/big.png"]);

    // Unmounted, the element no longer stands for anything.
    const img = container.querySelector("img")!;
    unmount();
    const holder = document.createElement("div");
    holder.append(img);
    expect(originalsOf(holder)).toEqual([]);
  });

  it("registers nothing for a remote image", () => {
    const { container } = renderImage("https://example.com/a.png");
    expect(container.querySelector("img")).not.toBeNull();
    expect(originalsOf(container)).toEqual([]);
  });
});
