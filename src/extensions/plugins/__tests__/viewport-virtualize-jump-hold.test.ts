// §perf-large-file C4: a jump (Find, Outline, Bookmarks) puts its target in the
// middle of the viewport. A never-hidden block that sits before the target
// INSIDE the viewport then finishes loading and pushes the target out of view.
// Measured 2026-12-17 in the WKWebView of macOS 26, in a window 820px high, on
// the 624-block document of the report: of the 39 matches of one Find term, two
// ended 1,058px and 1,165px below the viewport's top edge once the image
// before them had loaded.
//
// The layout these tests read is ./viewport-virtualize-layout-harness.
import { describe, expect, it } from "vitest";

import { scrollRevealedIntoView } from "../viewport-virtualize";
import {
  type Fixture,
  installLayoutHarness,
  makeFixture,
  posBeforeBlock,
} from "./viewport-virtualize-layout-harness";

installLayoutHarness();

describe("scrollRevealedIntoView — the block a jump landed on", () => {
  /** Block 200 after a jump: its top edge 90px below the viewport's (what
   *  `block: "center"` comes to in this 200px viewport), the paragraph before
   *  it at 60 and the never-hidden block at index `heavyAt` where that puts
   *  it. The jump's scroll event has been delivered. `jumpTo` picks what the
   *  caller scrolls to — the block itself, or something inside it. `between`
   *  runs after the reveal and before the scroll: Find scrolls a frame after
   *  it reveals. */
  function jumped(
    heavyAt: number,
    jumpTo: (f: Fixture, block: HTMLElement) => Element = (_f, block) => block,
    between: (f: Fixture) => void = () => {},
  ): {
    f: Fixture;
    image: HTMLElement;
    target: HTMLElement;
  } {
    const f = makeFixture([heavyAt]);
    const [image] = f.heavies();
    const target = f.block(200);
    f.reconcile();
    const to = jumpTo(f, target);
    to.scrollIntoView = () => {
      f.scroller.scrollTop += f.topInViewport(target) - 90;
    };
    f.reveal(200);
    between(f);
    scrollRevealedIntoView(to);
    f.frame();
    expect(f.topInViewport(target)).toBe(90);
    return { f, image, target };
  }

  it("stays where it is when a block before it grows inside the viewport", () => {
    const { f, image, target } = jumped(198);
    expect(f.topInViewport(image)).toBe(30);

    // The image loads: 30px → 630px, entirely inside the viewport as it starts.
    f.setHeight(image, 630);
    f.resized(image);

    expect(f.topInViewport(target)).toBe(90);
  });

  it("stays where it is when the jump went to something inside the block", () => {
    // A Find match in a list item, a footnote reference in a paragraph: here
    // the line break ProseMirror renders in a paragraph left empty.
    const { f, image, target } = jumped(198, (fixture, block) => {
      const from = posBeforeBlock(fixture.editor, 200) + 1;
      fixture.editor.commands.deleteRange({ from, to: from + "p199".length });
      const inside = block.querySelector("br");
      if (!inside) throw new Error("no element inside the paragraph");
      return inside;
    });

    f.setHeight(image, 630);
    f.resized(image);

    expect(f.topInViewport(target)).toBe(90);
  });

  it("stays there through the block's later reports as well", () => {
    const { f, image, target } = jumped(198);

    f.setHeight(image, 330);
    f.resized(image);
    f.frame(); // the scroll event of the controller's own correction
    f.setHeight(image, 630);
    f.resized(image);

    expect(f.topInViewport(target)).toBe(90);
  });

  // Measured 2026-12-17 in the WKWebView of macOS 26, 39 matches of one Find
  // term: an image above the viewport grew by 700px in the task that pressed
  // Enter. The jump of the next frame put the match in the middle of a layout
  // that had the growth; the size report came after it and moved the scroll by
  // the 700px once more. The match ended 376px above the viewport's top edge.
  it("is not moved by a growth the jump has already scrolled by", () => {
    const { f, image, target } = jumped(
      198,
      (_f, block) => block,
      // The image loads between the reveal and the scroll; no report yet.
      (fixture) => fixture.setHeight(fixture.heavies()[0] as HTMLElement, 630),
    );

    f.resized(image);

    expect(f.topInViewport(target)).toBe(90);
  });

  it("is not moved by a block after it", () => {
    const { f, image, target } = jumped(201);
    expect(f.topInViewport(image)).toBe(120);
    const before = f.scroller.scrollTop;

    f.setHeight(image, 630);
    f.resized(image);

    expect(f.scroller.scrollTop).toBe(before);
    expect(f.topInViewport(target)).toBe(90);
  });

  it("is forgotten once its block is no longer one of the document's", () => {
    const { f, image, target } = jumped(201);
    target.remove();
    f.reconcile();
    expect(f.topInViewport(image)).toBe(90);
    const before = f.scroller.scrollTop;

    // Nothing is held: the block is judged by where it is, inside the viewport.
    f.setHeight(image, 630);
    f.resized(image);

    expect(f.scroller.scrollTop).toBe(before);
  });

  it("is let go once the reader scrolls", () => {
    const { f, image } = jumped(198);
    f.scroller.scrollTop += 10;
    f.frame();
    expect(f.topInViewport(image)).toBe(20);
    const before = f.scroller.scrollTop;

    // As on any page now: the block the reader is looking at keeps its own top
    // edge, and what follows it moves.
    f.setHeight(image, 630);
    f.resized(image);

    expect(f.scroller.scrollTop).toBe(before);
    expect(f.topInViewport(image)).toBe(20);
  });

  it("is kept when the engine pulls the reader back from the end of the document", () => {
    // The jump ends at the end of the document, the image partly above the
    // viewport's top edge and the target 110px below it.
    const f = makeFixture([294]);
    const [image] = f.heavies();
    const target = f.block(298);
    const last = f.block(300);
    f.reconcile();
    target.scrollIntoView = () => {
      f.scroller.scrollTop += f.topInViewport(target) - 90;
    };
    f.reveal(298);
    scrollRevealedIntoView(target);
    f.frame();
    expect(f.scroller.scrollTop).toBe(f.maxScroll());
    expect(f.topInViewport(image)).toBe(-10);
    expect(f.topInViewport(target)).toBe(110);

    // The last paragraph gets shorter: the engine moves the reader up 20px.
    f.setHeight(last, 10);
    f.frame();
    expect(f.topInViewport(target)).toBe(130);

    f.setHeight(image as HTMLElement, 630);
    f.resized(image as HTMLElement);

    expect(f.topInViewport(target)).toBe(130);
  });

  it("is let go once the reader presses a pointer inside the document", () => {
    // A click on the block itself: what it opens grows downwards from where
    // the reader pressed.
    const { f, image } = jumped(198);
    const before = f.scroller.scrollTop;

    image.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    f.setHeight(image, 630);
    f.resized(image);

    expect(f.scroller.scrollTop).toBe(before);
    expect(f.topInViewport(image)).toBe(30);
  });

  it("is let go once the reader presses a key inside the document", () => {
    const { f, image } = jumped(198);
    const before = f.scroller.scrollTop;

    f.editor.view.dom.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, key: "Shift" }),
    );
    f.setHeight(image, 630);
    f.resized(image);

    expect(f.scroller.scrollTop).toBe(before);
    expect(f.topInViewport(image)).toBe(30);
  });

  it("is kept while the reader presses pointers and keys outside the document", () => {
    // The Find bar, the Outline: where the next jump comes from.
    const { f, image, target } = jumped(198);

    f.scroller.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    f.scroller.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, key: "Enter" }),
    );
    f.setHeight(image, 630);
    f.resized(image);

    expect(f.topInViewport(target)).toBe(90);
  });

  it("is kept through a transaction that leaves the document as it is", () => {
    // Focus moving to the Find bar, a selection change, a plugin's own state.
    const { f, image, target } = jumped(198);

    f.editor.view.dispatch(f.editor.state.tr.setMeta("probe", true));
    f.setHeight(image, 630);
    f.resized(image);

    expect(f.topInViewport(target)).toBe(90);
  });

  it("is let go once the reader edits", () => {
    const { f, image } = jumped(198);
    const before = f.scroller.scrollTop;

    // A character typed into a paragraph further down: the block count stays.
    f.editor.commands.insertContentAt(posBeforeBlock(f.editor, 205) + 1, "x");
    f.setHeight(image, 630);
    f.resized(image);

    expect(f.scroller.scrollTop).toBe(before);
    expect(f.topInViewport(image)).toBe(30);
  });
});

describe("scrollRevealedIntoView — a reveal that is a frame old", () => {
  // Find reveals its match, then scrolls to it from the next animation frame.
  // Measured 2026-12-18 in the WKWebView of macOS 26, in a window 820px high,
  // on the 624-block document of the report: a block before the band grew by
  // 700px in the task that pressed Enter, the reveal settled that and so asked
  // for a pass, and the pass ran before Find's callback and put the band back
  // around the reader. The match, 290 blocks further on, was display:none when
  // Find scrolled to it: the counter read "2 of 2" and the view stayed on the
  // first match.
  it("jumps to its target though a pass has hidden the target since", () => {
    const f = makeFixture([5]);
    const [image] = f.heavies();
    const target = f.block(200);
    f.reconcile();
    f.scroller.scrollTop = 1500;
    f.frame();
    // An engine scrolls to nothing that has no box.
    target.scrollIntoView = () => {
      if (target.style.display === "none") return;
      f.scroller.scrollTop += f.topInViewport(target) - 90;
    };
    // The image, before the band, has loaded; no report yet.
    f.setHeight(image as HTMLElement, 630);

    let hiddenAtTheJump: boolean | undefined;
    f.reveal(200);
    requestAnimationFrame(() => {
      hiddenAtTheJump = target.style.display === "none";
      scrollRevealedIntoView(target);
    });
    f.frame();
    expect(hiddenAtTheJump).toBe(true);
    f.frame();

    expect(target.style.display).not.toBe("none");
    expect(f.topInViewport(target)).toBe(90);
  });
});
