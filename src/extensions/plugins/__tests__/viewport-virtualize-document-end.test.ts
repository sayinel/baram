// §perf-large-file C4: a never-hidden block above the viewport gets shorter
// while the reader is near the end of the document. The engine keeps scrollTop
// inside the document, so it has already moved the reader up — by as much of
// the change as did not fit — when the controller hears about the change.
// Measured 2026-12-17 in the WKWebView of macOS 26: a block above the viewport
// shrank by 2,000px with the reader 1,478px from the end, the engine took 521px
// and the controller the whole 2,000 again, and what was on screen moved 545px.
//
// The layout these tests read is ./viewport-virtualize-layout-harness.
import { describe, expect, it } from "vitest";

import {
  installLayoutHarness,
  makeFixture,
} from "./viewport-virtualize-layout-harness";

installLayoutHarness();

describe("VirtualizeController — a block above shrinks near the end of the document", () => {
  /** 300 paragraphs and a 1000px never-hidden block at index `heavyAt`: the
   *  document is 10,000px and the viewport 200, so scrollTop ends at 9,800. The
   *  reader is `fromEnd` px short of that, and the scroll event that says so
   *  has been delivered. */
  function reading(fromEnd: number, heavyAt = 10) {
    const f = makeFixture([heavyAt]);
    const [image] = f.heavies();
    const last = f.block(300);
    f.setHeight(image, 1000);
    f.reconcile();
    f.reveal(300);
    f.scroller.scrollTop = f.maxScroll() - fromEnd;
    f.reconcile();
    f.frame();
    expect(f.scroller.scrollTop).toBe(9800 - fromEnd);
    return { f, image, last, lastTop: f.topInViewport(last) };
  }

  it("leaves the reader at the end when the engine took the whole change", () => {
    const { f, image, last, lastTop } = reading(0);

    // 600px shorter: the document now ends at 9,200 and the engine has moved
    // the reader there, 600px up — all of the change.
    f.setHeight(image, 400);
    expect(f.scroller.scrollTop).toBe(9200);
    f.resized(image);
    f.frame();

    expect(f.scroller.scrollTop).toBe(9200);
    expect(f.topInViewport(last)).toBe(lastTop);
  });

  it("moves the reader only by what the engine left", () => {
    const { f, image, last, lastTop } = reading(100);

    // The engine took 500 of the 600.
    f.setHeight(image, 400);
    expect(f.scroller.scrollTop).toBe(9200);
    f.resized(image);
    f.frame();

    expect(f.scroller.scrollTop).toBe(9100);
    expect(f.topInViewport(last)).toBe(lastTop);
  });

  it("does the same when the engine's scroll event comes before the report", () => {
    // The order measured in WKWebView (2026-12-17): the scroll event, the pass
    // it asks for, then the report. A pass rearranges the document, so by the
    // time the report comes the reader need not be at its very end any more —
    // here the last block has grown by 8px.
    const { f, image, last, lastTop } = reading(100);

    f.setHeight(image, 400);
    f.frame();
    f.setHeight(last, 38);
    f.resized(image);
    f.frame();

    expect(f.scroller.scrollTop).toBe(9100);
    expect(f.topInViewport(last)).toBe(lastTop);
  });

  it("judges the block by where it was before the engine moved the reader", () => {
    // The block ends 50px above the viewport. It gets 600px shorter, the engine
    // moves the reader 550px up to the new end, and the block now ends 100px
    // above the viewport — where it would also be had it reached 500px into
    // the viewport and the engine not moved at all.
    const { f, image, last, lastTop } = reading(50, 290);
    expect(f.topInViewport(image) + 1000).toBe(-50);

    f.setHeight(image, 400);
    expect(f.scroller.scrollTop).toBe(9200);
    f.resized(image);
    f.frame();

    expect(f.scroller.scrollTop).toBe(9150);
    expect(f.topInViewport(last)).toBe(lastTop);
  });

  it("knows the end of the document where the engine rounds it one px away", () => {
    const { f, image, last, lastTop } = reading(0);
    f.roundEnd(1);
    expect(f.scroller.scrollHeight - f.scroller.clientHeight).toBe(9801);

    f.setHeight(image, 400);
    f.resized(image);
    f.frame();

    expect(f.scroller.scrollTop).toBe(9200);
    expect(f.topInViewport(last)).toBe(lastTop);
  });

  it("starts from where a jump of the same frame went, not from where the reader was", () => {
    // The reader is at 6,000 and something scrolls to 5,000; that scroll's event
    // is still to come when the block above — it ends at 4,780 — grows by 100.
    const f = makeFixture([10]);
    const [image] = f.heavies();
    f.setHeight(image, 1000);
    f.reconcile();
    f.reveal(200);
    f.scroller.scrollTop = 6000;
    f.reconcile();
    f.frame();
    expect(f.topInViewport(image)).toBe(3780 - 6000);

    f.scroller.scrollTop = 5000;
    f.setHeight(image, 1100);
    f.resized(image);

    expect(f.scroller.scrollTop).toBe(5100);
  });
});
