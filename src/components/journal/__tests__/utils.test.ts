import { afterEach, describe, expect, it, vi } from "vitest";

// Mock the Tauri asset-URL converter so tests run outside a Tauri runtime.
vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: (p: string) => `asset://localhost/${p}`,
}));

import { useContextStore } from "../../../stores/context/context";
import { resolveImageSrcs } from "../utils";

// §backlog #5 — resolveImageSrcs must resolve relative image srcs via a DOM
// parser (not a double-quote-only regex) so no relative/malicious src slips
// through unresolved.
describe("resolveImageSrcs", () => {
  afterEach(() => {
    useContextStore.setState({ contexts: [] });
  });

  it("resolves a relative src against the file's folder", () => {
    const out = resolveImageSrcs(
      '<img src="pic.png">',
      "/vault/journal/2025-01-01.md",
    );
    expect(out).toContain("/vault/journal/pic.png");
  });

  it("strips a leading ./", () => {
    const out = resolveImageSrcs('<img src="./a/b.png">', "/d/n.md");
    expect(out).toContain("/d/a/b.png");
  });

  it("keeps an already-rooted path", () => {
    const out = resolveImageSrcs('<img src="/abs/x.png">', "/d/n.md");
    expect(out).toContain("asset://localhost//abs/x.png");
  });

  it("skips http(s) and data URLs untouched", () => {
    expect(
      resolveImageSrcs('<img src="https://x/y.png">', "/d/n.md"),
    ).toContain('src="https://x/y.png"');
    expect(
      resolveImageSrcs('<img src="data:image/png;base64,AA">', "/d/n.md"),
    ).toContain("data:image/png;base64,AA");
  });

  it("resolves single-quoted src the old regex would have missed", () => {
    const out = resolveImageSrcs("<img src='rel.png'>", "/d/n.md");
    expect(out).toContain("/d/rel.png");
    // The relative src must not survive unresolved.
    expect(out).not.toMatch(/src=["']rel\.png["']/);
  });

  // The Memories panel used to join the src to the folder itself and kept `..`, which the
  // asset protocol refuses — an image that shows in the editor stayed broken here. What
  // fails this: a resolver of its own instead of the editor's `resolveMediaSrc`.
  it("resolves `..` inside the journal's vault, as the editor does", () => {
    useContextStore.setState({
      contexts: [
        {
          addedAt: 0,
          color: "",
          contextType: "vault",
          id: "ctx-v",
          label: "vault",
          path: "/vault",
        },
      ],
    });
    const out = resolveImageSrcs(
      '<img src="../assets/x.png">',
      "/vault/journal/daily/n.md",
    );
    expect(out).toContain(
      'src="asset://localhost//vault/journal/assets/x.png"',
    );
  });
});
