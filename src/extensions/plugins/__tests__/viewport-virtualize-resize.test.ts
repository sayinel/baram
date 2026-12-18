// §perf-large-file C4: blocks the controller never hides (images, code, math, …)
// stay real boxes OUTSIDE the band, so their height can change where the
// controller is not measuring — an image above the band finishing its lazy load
// is the case that was reported ("Find lands on a pile of figures and scrolling
// stays there", 2026-12-16).
//
// The layout these tests read is ./viewport-virtualize-layout-harness.
import { Plugin } from "@tiptap/pm/state";
import { describe, expect, it, vi } from "vitest";

import {
  BLOCK_H,
  controller,
  installLayoutHarness,
  makeFixture,
  MockResizeObserver,
  posBeforeBlock,
  setEngineAnchors,
} from "./viewport-virtualize-layout-harness";

installLayoutHarness();

describe("VirtualizeController — a never-hidden block changes height outside the band", () => {
  it("keeps the block the reader lands on rendered and on screen", () => {
    const f = makeFixture([10]);
    const [image] = f.heavies();
    const target = f.block(200);
    f.reconcile();
    // A jump: the band is built around block 200 while the image (index 10)
    // stays a real box above it.
    f.reveal(200);

    // The image finishes loading: 30px → 3000px, outside the band.
    f.setHeight(image, 3000);
    f.resized(image);

    // The scroll lands where the block REALLY is: 199 paragraphs + the image.
    f.scroller.scrollTop = 199 * BLOCK_H + 3000;
    f.reconcile();

    expect(target.style.display).toBe("");
    expect(f.topInViewport(target)).toBe(0);
  });

  it("holds the viewport's content still when a block above it grows", () => {
    const f = makeFixture([10]);
    const [image] = f.heavies();
    const target = f.block(200);
    f.reconcile();
    f.reveal(200);
    f.scroller.scrollTop = 200 * BLOCK_H; // block 200 at the viewport's top edge
    f.reconcile();
    expect(f.topInViewport(target)).toBe(0);

    f.setHeight(image, 3000);
    f.resized(image);

    // This engine does not anchor scrolling, so the controller moves the
    // scroll by the growth: 3000 - 30.
    expect(f.scroller.scrollTop).toBe(200 * BLOCK_H + 2970);
    expect(f.topInViewport(target)).toBe(0);
  });

  it("holds it still when a block above shrinks, too", () => {
    const f = makeFixture([10]);
    const [image] = f.heavies();
    const target = f.block(200);
    f.setHeight(image, 500);
    f.reconcile();
    f.reveal(200);
    f.scroller.scrollTop = 199 * BLOCK_H + 500;
    f.reconcile();

    f.setHeight(image, 100);
    f.resized(image);

    expect(f.scroller.scrollTop).toBe(199 * BLOCK_H + 100);
    expect(f.topInViewport(target)).toBe(0);
  });

  it("counts every block above the viewport when several change in one delivery", () => {
    // Two never-hidden blocks above the viewport; the lower one sits 180px
    // above the top edge and the growth of the upper one pushes it BELOW that
    // edge before the observer runs.
    const f = makeFixture([10, 194]);
    const [upper, lower] = f.heavies();
    const target = f.block(201);
    f.reconcile();
    f.reveal(201);
    f.scroller.scrollTop = 201 * BLOCK_H;
    f.reconcile();
    expect(f.topInViewport(lower)).toBe(-180);
    expect(f.topInViewport(target)).toBe(0);

    f.setHeight(upper, 3000);
    f.setHeight(lower, 1000);
    f.resized(upper, lower);

    expect(f.scroller.scrollTop).toBe(201 * BLOCK_H + 2970 + 970);
    expect(f.topInViewport(target)).toBe(0);
  });

  it("leaves the scroll alone when the block that grew is below the viewport", () => {
    const f = makeFixture([250]);
    const [image] = f.heavies();
    f.reconcile();
    f.reveal(200);
    f.scroller.scrollTop = 200 * BLOCK_H;
    f.reconcile();

    f.setHeight(image, 3000);
    f.resized(image);
    expect(f.scroller.scrollTop).toBe(200 * BLOCK_H);

    // …and the new height is known: block 280 is found where it really is.
    const later = f.block(280);
    f.scroller.scrollTop = 279 * BLOCK_H + 3000;
    f.reconcile();
    expect(later.style.display).toBe("");
    expect(f.topInViewport(later)).toBe(0);
  });

  it("leaves the scroll alone when the block that grew reaches into the viewport", () => {
    // The block the reader is looking at: its top edge is 100px above the
    // viewport's, its bottom edge 200px below. Its own top stays where it is;
    // what follows it moves, as on any page.
    const f = makeFixture([200]);
    const [image] = f.heavies();
    f.setHeight(image, 300);
    f.reconcile();
    f.reveal(200);
    f.scroller.scrollTop = 200 * BLOCK_H + 100;
    f.reconcile();
    expect(f.topInViewport(image)).toBe(-100);

    f.setHeight(image, 900);
    f.resized(image);

    expect(f.scroller.scrollTop).toBe(200 * BLOCK_H + 100);
    expect(f.topInViewport(image)).toBe(-100);
  });

  it("moves the scroll by layout px when the editor is zoomed", () => {
    // The block ends 60 layout px above the viewport's top edge — 90px on
    // screen at zoom 1.5 — and grows by 400 (600 on screen), so its bottom edge
    // is 510px INSIDE the viewport when the observer runs.
    const f = makeFixture([198]);
    const [image] = f.heavies();
    const target = f.block(201);
    f.zoomTo(1.5);
    f.reconcile();
    f.reveal(201);
    f.scroller.scrollTop = 201 * BLOCK_H;
    f.reconcile();
    expect(f.topInViewport(image)).toBe(-90);

    f.setHeight(image, 430);
    f.resized(image);

    expect(f.scroller.scrollTop).toBe(201 * BLOCK_H + 400);
    expect(f.topInViewport(target)).toBe(0);
  });

  it("leaves the scroll alone when a zoomed block reaching into the viewport collapses", () => {
    // Top edge 300 layout px above the viewport's, bottom edge 100 below; then
    // it has no height at all. A box without a height says nothing about the
    // zoom, so the units have to come from somewhere else.
    const f = makeFixture([200]);
    const [image] = f.heavies();
    f.zoomTo(1.5);
    f.setHeight(image, 400);
    f.reconcile();
    f.reveal(200);
    f.scroller.scrollTop = 200 * BLOCK_H + 300;
    f.reconcile();
    expect(f.topInViewport(image)).toBe(-300);

    f.setHeight(image, 0);
    f.resized(image);

    expect(f.scroller.scrollTop).toBe(200 * BLOCK_H + 300);
  });

  it("leaves the scroll to an engine that anchors it, and still learns the height", () => {
    setEngineAnchors(true);
    const f = makeFixture([10]);
    const [image] = f.heavies();
    const target = f.block(200);
    f.reconcile();
    f.reveal(200);
    f.scroller.scrollTop = 200 * BLOCK_H;
    f.reconcile();

    f.setHeight(image, 3000);
    f.resized(image);
    expect(f.scroller.scrollTop).toBe(200 * BLOCK_H);

    // What such an engine does by itself, followed by the scroll-driven pass.
    f.scroller.scrollTop = 200 * BLOCK_H + 2970;
    f.reconcile();
    expect(target.style.display).toBe("");
    expect(f.topInViewport(target)).toBe(0);
  });

  it("windows again by itself when the scroll did not follow the change", async () => {
    // An engine that says it anchors and then does not: the scroll stays, so
    // what belongs in the viewport is now 2970px earlier in the document —
    // block 101, since 100 paragraphs + the 3000px image end at 6000.
    setEngineAnchors(true);
    const f = makeFixture([10]);
    const [image] = f.heavies();
    const earlier = f.block(101);
    f.reconcile();
    f.reveal(200);
    f.scroller.scrollTop = 200 * BLOCK_H;
    f.reconcile();
    f.frame(); // the pass that scroll asked for — not the one under test
    expect(earlier.style.display).toBe("none");

    f.setHeight(image, 3000);
    f.resized(image);
    f.frame();

    expect(earlier.style.display).toBe("");
    expect(f.topInViewport(earlier)).toBe(0);
  });

  it("starts a pass only for a block before the band", async () => {
    // A pass re-measures the whole band (a forced layout), and a code block in
    // the band reports a new height for every line typed into it.
    setEngineAnchors(true); // no scroll write, so no scroll event asks for a pass
    const f = makeFixture([10, 200]);
    const [beforeBand, inBand] = f.heavies();
    f.reconcile();
    f.reveal(200);
    f.scroller.scrollTop = 200 * BLOCK_H;
    f.reconcile();
    f.frame();
    const passes = vi.spyOn(controller(), "reconcile");

    f.setHeight(inBand, 50);
    f.resized(inBand);
    f.frame();
    expect(passes).not.toHaveBeenCalled();

    f.setHeight(beforeBand, 50);
    f.resized(beforeBand);
    f.frame();
    expect(passes).toHaveBeenCalledTimes(1);
  });

  it("files no height under another block's key while the block count is out of step", () => {
    const f = makeFixture([250]);
    // The paragraph before the never-hidden block is keyed by its block id,
    // not by its position.
    const keyed = posBeforeBlock(f.editor, 249);
    f.editor.commands.command(({ tr }) => {
      tr.setNodeAttribute(keyed, "blockId", "kept");
      return true;
    });
    f.stubGeometry();
    const [image] = f.heavies();
    f.reconcile();
    f.reveal(100);
    f.scroller.scrollTop = 100 * BLOCK_H;
    f.reconcile();

    // The first block is removed (the pass for that is debounced) and a
    // revealElement() that finds nothing re-reads the blocks: the controller's
    // list is one shorter than its height map, and index 249 is the
    // never-hidden block in one and the keyed paragraph in the other.
    f.editor.commands.deleteRange({
      from: 0,
      to: f.editor.state.doc.child(0).nodeSize,
    });
    controller().revealElement(document.createElement("div"));
    f.setHeight(image, 3000);
    f.resized(image);
    f.reconcile();

    // A block after both is where it really is: 279 paragraphs + the image.
    const later = f.block(280);
    f.scroller.scrollTop = 279 * BLOCK_H + 3000;
    f.reconcile();
    expect(later.style.display).toBe("");
    expect(f.topInViewport(later)).toBe(0);
  });
});

describe("VirtualizeController — which blocks it watches", () => {
  it("watches the never-hidden blocks and no others", () => {
    const f = makeFixture([10, 250]);
    f.reconcile();

    const [observer] = MockResizeObserver.instances;
    expect(MockResizeObserver.instances).toHaveLength(1);
    expect([...observer.targets]).toEqual(f.heavies());
  });

  it("watches the box whose height it reads", () => {
    // offsetHeight is the border box; an observer left at its default reports
    // the content box and says nothing when only padding or a border changes.
    const f = makeFixture([10]);
    f.reconcile();

    const [observer] = MockResizeObserver.instances;
    const [image] = f.heavies();
    expect(observer.boxes.get(image)).toBe("border-box");
  });

  it("stops watching a block that left the document", () => {
    const f = makeFixture([10, 250]);
    f.reconcile();
    const [first, second] = f.heavies();

    const from = posBeforeBlock(f.editor, 10);
    f.editor.commands.deleteRange({
      from,
      to: from + f.editor.state.doc.child(10).nodeSize,
    });
    f.stubGeometry();
    f.reconcile();

    expect(MockResizeObserver.watching(first)).toHaveLength(0);
    expect(MockResizeObserver.watching(second)).toHaveLength(1);
  });

  it("lets go of every block on destroy and watches again once revived", () => {
    const f = makeFixture([10]);
    f.reconcile();
    const [image] = f.heavies();
    expect(MockResizeObserver.watching(image)).toHaveLength(1);

    // registerPlugin reconfigures the plugin set: PM destroys and recreates the
    // plugin view, and the same controller comes back (see the lifecycle test).
    f.editor.registerPlugin(new Plugin({}));
    f.stubGeometry();
    const stale = MockResizeObserver.instances.filter((o) => o.disconnected);
    expect(stale).toHaveLength(1);

    f.reconcile();
    const [imageNow] = f.heavies();
    expect(MockResizeObserver.watching(imageNow)).toHaveLength(1);
  });
});

describe("VirtualizeController — what a report means", () => {
  it("does not treat a block coming back from a hidden editor as a change on screen", () => {
    const f = makeFixture([10]);
    const [image] = f.heavies();
    const target = f.block(200);
    f.setHeight(image, 500);
    f.reconcile();
    f.reveal(200);
    const mine = 199 * BLOCK_H + 500;
    f.scroller.scrollTop = mine;
    f.reconcile();

    // Another tab takes over the scroller: this editor has no boxes, and the
    // scroll position belongs to the other document.
    f.hideEditor(true);
    f.scroller.scrollTop = 40;
    f.resized(image);
    expect(f.scroller.scrollTop).toBe(40);

    // Back again, the scroll restored, the image 3000px taller than it was.
    f.hideEditor(false);
    f.setHeight(image, 3500);
    f.scroller.scrollTop = mine;
    f.resized(image);
    expect(f.scroller.scrollTop).toBe(mine);

    // The height itself was learned.
    f.scroller.scrollTop = 199 * BLOCK_H + 3500;
    f.reconcile();
    expect(target.style.display).toBe("");
    expect(f.topInViewport(target)).toBe(0);
  });

  it("believes a block that has a box and no height", () => {
    // 60 never-hidden blocks that render 0px tall, among the first paragraphs.
    // Kept at the 28px estimate they would put the model 1680px past the truth —
    // more than the 1200px buffer and the 200px viewport together.
    const f = makeFixture(Array.from({ length: 60 }, (_, k) => 10 + k));
    for (const empty of f.heavies()) f.setHeight(empty, 0);
    const target = f.block(250 + 60); // paragraph p250
    f.reconcile();

    f.reveal(250 + 60);
    f.scroller.scrollTop = 250 * BLOCK_H;
    f.reconcile();

    expect(target.style.display).toBe("");
    expect(f.topInViewport(target)).toBe(0);
  });
});
