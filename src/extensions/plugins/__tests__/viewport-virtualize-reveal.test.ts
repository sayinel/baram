// §perf-large-file C4: what the controller owes a caller that reveals blocks —
// the export, which reveals every block and reads the DOM after an await, and
// the jumps (Find, Outline, Bookmarks), which reveal one block and scroll to it.
import { describe, expect, it, vi } from "vitest";

import { scrollContainerToPos } from "../../../utils/editor/container-scroll";
import {
  scrollRevealedIntoView,
  withVirtualizationSuspendedAsync,
} from "../viewport-virtualize";
import {
  BLOCK_H,
  type Fixture,
  installLayoutHarness,
  makeFixture,
} from "./viewport-virtualize-layout-harness";

installLayoutHarness();

describe("revealBlock — the step before a jump", () => {
  // QuickSwitcher, the jumps of backlinks and search results: they reveal the
  // target and scroll to it in one task, by the layout they measure there.
  it("settles what has changed size first, so the jump is not moved by it again", () => {
    const f = makeFixture([10]);
    const [image] = f.heavies() as [HTMLElement];
    const target = f.block(250);
    f.reconcile();

    // The image loads in a task of this frame; its report is still to come.
    f.setHeight(image, 630);
    f.reveal(250);
    f.scroller.scrollTop += f.topInViewport(target) - 90;
    f.frame();
    expect(f.topInViewport(target)).toBe(90);

    f.resized(image);

    expect(f.topInViewport(target)).toBe(90);
  });
});

describe("scrollContainerToPos — a jump that reveals nothing", () => {
  // The jumps of backlinks and search results measure their target first and
  // reveal only what they cannot measure: a target inside the band is scrolled
  // to without a reveal.
  it("is not moved again by a growth it has already scrolled by", () => {
    const f = makeFixture([2]);
    f.scroller.setAttribute("data-editor-scroll", "");
    const [image] = f.heavies() as [HTMLElement];
    const target = f.block(40);
    f.reconcile();
    expect(target.style.display).toBe("");
    const view = {
      coordsAtPos: () => {
        const { bottom, top } = target.getBoundingClientRect();
        return { bottom, left: 0, right: 0, top };
      },
      dom: f.editor.view.dom,
    };

    // The image loads in a task of this frame; its report is still to come.
    f.setHeight(image, 630);
    scrollContainerToPos(view, 1, 1);
    f.frame();
    const landed = f.topInViewport(target);
    expect(landed).toBeGreaterThan(0);
    expect(landed).toBeLessThan(170);
    expect(f.topInViewport(image)).toBeLessThan(-630);

    f.resized(image);

    expect(f.topInViewport(target)).toBe(landed);
  });
});

describe("VirtualizeController — while every block is revealed for an export", () => {
  // The export reveals every block, wakes the lazily mounted ones (they change
  // size as they mount) and reads the DOM only after that wait. A pass in
  // between puts the blocks outside the band back to display:none — the state
  // captureEditorHTML reveals them to get out of before it clones.
  const hiddenBlocks = (f: Fixture) =>
    (Array.from(f.editor.view.dom.children) as HTMLElement[]).filter(
      (el) => el.style.display === "none",
    ).length;

  /** Block 200 at the viewport's top edge, a never-hidden block five blocks
   *  before it — inside the band, above the viewport. */
  function atBlock200(): {
    f: Fixture;
    image: HTMLElement;
    target: HTMLElement;
  } {
    const f = makeFixture([195]);
    const [image] = f.heavies();
    const target = f.block(200);
    f.reconcile();
    f.reveal(200);
    f.scroller.scrollTop = 200 * BLOCK_H;
    f.reconcile();
    expect(hiddenBlocks(f)).toBeGreaterThan(0);
    expect(f.topInViewport(target)).toBe(0);
    return { f, image, target };
  }

  it("keeps them all displayed when a never-hidden block above the viewport grows", async () => {
    const { f, image, target } = atBlock200();

    await withVirtualizationSuspendedAsync(async () => {
      expect(hiddenBlocks(f)).toBe(0);
      // The block mounts: 30px → 3000px. The scroll follows it, and at the new
      // position the band would no longer reach back to blocks 160–194.
      f.setHeight(image, 3000);
      f.resized(image);
      expect(f.scroller.scrollTop).toBe(200 * BLOCK_H + 2970);
      f.frame();
      expect(hiddenBlocks(f)).toBe(0);
    });

    // Windowed again afterwards, at the place the reader was.
    expect(hiddenBlocks(f)).toBeGreaterThan(0);
    expect(target.style.display).toBe("");
    expect(f.topInViewport(target)).toBe(0);
  });

  it("keeps them all displayed when the scroller scrolls meanwhile", async () => {
    const { f } = atBlock200();

    await withVirtualizationSuspendedAsync(async () => {
      f.scroller.scrollTop = 100 * BLOCK_H;
      f.frame();
      expect(hiddenBlocks(f)).toBe(0);
    });

    expect(hiddenBlocks(f)).toBeGreaterThan(0);
    expect(f.block(100).style.display).toBe("");
  });

  it("keeps them all displayed when a caller reveals a block meanwhile", async () => {
    const { f } = atBlock200();

    await withVirtualizationSuspendedAsync(async () => {
      f.reveal(50);
      expect(hiddenBlocks(f)).toBe(0);
      await Promise.resolve();
    });

    expect(hiddenBlocks(f)).toBeGreaterThan(0);
  });

  it("keeps them all displayed until the last of two overlapping exports is done", async () => {
    const { f } = atBlock200();
    let finishFirst = (): void => {};
    const first = withVirtualizationSuspendedAsync(
      () =>
        new Promise<void>((resolve) => {
          finishFirst = resolve;
        }),
    );

    await withVirtualizationSuspendedAsync(async () => {
      expect(hiddenBlocks(f)).toBe(0);
    });
    // The second is done and the first still waits for the blocks it woke.
    expect(hiddenBlocks(f)).toBe(0);

    finishFirst();
    await first;
    expect(hiddenBlocks(f)).toBeGreaterThan(0);
  });
});

describe("scrollRevealedIntoView", () => {
  // An animated scroll fixes its destination when it starts. On the way there it
  // passes the never-hidden blocks stacked before the band; they load, grow, and
  // the target is no longer at that destination (measured in WKWebView: the
  // jump ended 6,157px short of the match).
  it("jumps to a block of the windowed document without animating", () => {
    const f = makeFixture([10]);
    f.reconcile();
    const target = f.block(200);
    const scrollIntoView = vi.fn();
    target.scrollIntoView = scrollIntoView;

    f.reveal(200);
    scrollRevealedIntoView(target);

    expect(scrollIntoView).toHaveBeenCalledExactlyOnceWith({
      behavior: "instant",
      block: "center",
    });
  });

  it("keeps the animation for an element outside the windowed document", () => {
    const f = makeFixture([10]);
    f.reconcile();
    const outside = document.body.appendChild(document.createElement("div"));
    const scrollIntoView = vi.fn();
    outside.scrollIntoView = scrollIntoView;

    scrollRevealedIntoView(outside);

    expect(scrollIntoView).toHaveBeenCalledExactlyOnceWith({
      behavior: "smooth",
      block: "center",
    });
  });

  it("keeps the animation when no document is windowed", () => {
    const el = document.body.appendChild(document.createElement("div"));
    const scrollIntoView = vi.fn();
    el.scrollIntoView = scrollIntoView;

    scrollRevealedIntoView(el);

    expect(scrollIntoView).toHaveBeenCalledExactlyOnceWith({
      behavior: "smooth",
      block: "center",
    });
  });
});
