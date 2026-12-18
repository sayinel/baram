// §perf-large-file C4: a jump to a block of the windowed document reveals the
// block and then scrolls to it without animating (see scrollRevealedIntoView).
// jsdom cannot show what goes wrong otherwise — it has no layout and no scroll
// animation — so nothing fails when a caller animates to a block by itself, or
// scrolls to one it did not reveal. This scan is the gate for that.
//
// ‼️ LIMIT OF THE SCAN: it sees an animation only as the quoted word "smooth"
// in a production .ts/.tsx file under src/. A scroll animated by CSS
// `scroll-behavior` passes unseen (2026-12-17: the two declarations under
// src/styles, in a11y.css and layout.css, both say `auto`), and so does a
// caller that scrolls to a hidden block with no animation at all.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const HELPERS = "src/extensions/plugins/viewport-virtualize.ts";
const REVEALS = /\breveal(?:Block|Element)InActiveEditor\(/;
const JUMPS = /\bscrollRevealedIntoView\(/;
const ANIMATES = /["'`]smooth["'`]/;

/** Every file that animates a scroll, and what it scrolls. A new entry is a
 *  claim that the scroll is not a jump to a block of the windowed document
 *  from elsewhere in it — or that it is the helper deciding exactly that. */
const ANIMATED: Record<string, string> = {
  "src/components/ai/AIChatPanel.tsx": "the chat panel's message list",
  "src/components/layout/TabBar.tsx": "the tab strip",
  "src/extensions/nodes/views/code-block-node-view.ts":
    "a code block that has no text when its editor is created (as the block " +
    "first becomes visible, lazy-visible.ts), to its nearest edge: a block of " +
    "the document, never hidden, reached from where it became visible",
  [HELPERS]: "scrollRevealedIntoView, for a target outside a windowed document",
};

/** Every production .ts/.tsx file under `dir` (posix paths; no `__tests__`). */
function sources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.posix.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "__tests__") out.push(...sources(full));
    } else if (
      /\.tsx?$/.test(entry.name) &&
      !/\.test\.tsx?$/.test(entry.name)
    ) {
      out.push(full);
    }
  }
  return out;
}

describe("scrolls to a block of the windowed document", () => {
  const files = sources("src").map((file) => ({
    file,
    text: readFileSync(file, "utf8"),
  }));
  const matching = (pattern: RegExp) =>
    files.filter(({ text }) => pattern.test(text)).map(({ file }) => file);

  it("are animated only in the files reviewed for it", () => {
    expect(matching(ANIMATES).sort()).toEqual(Object.keys(ANIMATED).sort());
  });

  it("are never animated by a file that reveals a block, the helpers aside", () => {
    const revealing = new Set(matching(REVEALS));
    expect(Object.keys(ANIMATED).filter((file) => revealing.has(file))).toEqual(
      [HELPERS],
    );
  });

  it("go through the helper only after a reveal", () => {
    const revealing = new Set(matching(REVEALS));
    expect(matching(JUMPS).filter((file) => !revealing.has(file))).toEqual([]);
  });

  it("are found by the scan", () => {
    // Counted 2026-12-17. Revealing: the helpers' module, QuickSwitcher,
    // FindReplaceBar, Outline, BookmarkPanel, the two footnote views,
    // vim/adapters/scroll and container-scroll. Jumping through the helper:
    // its module, FindReplaceBar, Outline, BookmarkPanel and the two footnote
    // views. Fewer means a pattern stopped matching.
    expect(matching(REVEALS).length).toBeGreaterThanOrEqual(9);
    expect(matching(JUMPS).length).toBeGreaterThanOrEqual(6);
  });
});
