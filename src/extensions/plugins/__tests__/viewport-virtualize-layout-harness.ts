// §perf-large-file C4 — a layout for the windowing controller's tests.
//
// jsdom has no layout and no ResizeObserver. The fixture supplies both: every
// top-level block reads its height from a table the test edits, and a small
// layout model answers the geometry calls — the `--vtop` spacer, then every
// block that is not display:none, top to bottom, then `--vbot`. The assertions
// read that model (where a block is on screen), not the controller's own
// height map.
//
// What the model is not: blocks have no margins, and the document is only as
// tall as those three parts. It keeps scrollTop inside the document the way an
// engine does — when a block gets shorter (setHeight) and when scrollTop is
// written — but not when the controller changes a spacer. The scroller always
// has a box. A size report comes when a test says so (resized(), reconcile()),
// not with a frame.
//
// A scroll position that changed tells the scroll listeners on the next
// frame(), as in an engine, or when the test says so (scrollEvent()).
//
// Timers are fake (the controller arms 200ms and 300ms timers that each run a
// pass): nothing runs unless a test advances the clock, and frame() is one
// animation frame.
import { Editor, Node } from "@tiptap/core";
import Document from "@tiptap/extension-document";
import Text from "@tiptap/extension-text";
import { afterEach, beforeEach, vi } from "vitest";

import { Paragraph } from "../../nodes/paragraph";
import {
  _activeControllerForTest,
  ViewportVirtualize,
} from "../viewport-virtualize";

export const BLOCK_H = 30;
const CLIENT_H = 200;

// Named like a heavy type → not wrapped by the generic NodeView, so the
// controller treats it as non-windowable: never hidden, never in a spacer.
const HeavyBlock = Node.create({
  content: "text*",
  group: "block",
  name: "codeBlock",
  parseHTML: () => [{ tag: "pre" }],
  renderHTML: () => ["pre", 0],
});

export interface Fixture {
  block(index: number): HTMLElement;
  editor: Editor;
  /** The browser's next frame: a scroll event that is still to come, then the
   *  animation frame callbacks. */
  frame(): void;
  heavies(): HTMLElement[];
  /** The keep-alive editor's wrapper is display:none (another tab is showing
   *  in the same scroller): no block has a box. */
  hideEditor(hidden: boolean): void;
  /** The largest scrollTop the document allows. */
  maxScroll(): number;
  /** One controller pass, then what an engine tells a new observer: every
   *  block that is newly observed and has a box is reported once, at the size
   *  it has. */
  reconcile(): void;
  /** The browser telling its observers that these blocks changed size. A block
   *  nobody observes is told to nobody — which is the unfixed controller. */
  resized(...els: HTMLElement[]): void;
  /** Doc position inside the Nth top-level block, for revealBlock. */
  reveal(index: number): void;
  /** From now on scrollHeight - clientHeight comes out `px` more than the
   *  largest scroll position (maxScroll()). Measured in WKWebView (2026-12-17)
   *  under the editor zoom:
   *  the two differ by one px, either way, at a quarter of the zoom values. */
  roundEnd(px: number): void;
  scroller: HTMLElement;
  /** Deliver the scroll event that is still to come, if any. */
  scrollEvent(): void;
  /** The block is `px` tall from now on. If that leaves the scroll position
   *  past the end of the document the engine moves it back to the end, and
   *  the scroll event for that is still to come. */
  setHeight(el: HTMLElement, px: number): void;
  /** Re-attach the geometry stubs after PM re-created block DOM. */
  stubGeometry(): void;
  /** Where the block's top edge is, measured from the viewport's top edge, in
   *  layout px (the unit of scrollTop). */
  topInViewport(el: HTMLElement): number;
  /** The editor zoom: `.editor-area-scroll` carries CSS `zoom`. Measured in
   *  WKWebView (2026-12-17) at 1.5: offsetHeight, clientHeight and scrollTop
   *  stay in layout px, client rects come back 1.5 times as large. */
  zoomTo(zoom: number): void;
}

export class MockResizeObserver {
  static instances: MockResizeObserver[] = [];
  /** The `box` each target was observed with. */
  readonly boxes = new Map<Element, string | undefined>();
  disconnected = false;
  /** Targets this observer has told its callback about at least once. */
  readonly reported = new Set<Element>();
  readonly targets = new Set<Element>();
  private readonly cb: ResizeObserverCallback;

  constructor(cb: ResizeObserverCallback) {
    this.cb = cb;
    MockResizeObserver.instances.push(this);
  }

  static live(): MockResizeObserver[] {
    return MockResizeObserver.instances.filter((o) => !o.disconnected);
  }

  /** Every live observer watching `el`. */
  static watching(el: Element): MockResizeObserver[] {
    return MockResizeObserver.live().filter((o) => o.targets.has(el));
  }

  deliver(els: Element[]): void {
    for (const el of els) this.reported.add(el);
    this.cb(
      els.map((target) => ({ target }) as ResizeObserverEntry),
      this as unknown as ResizeObserver,
    );
  }

  disconnect(): void {
    this.disconnected = true;
    this.targets.clear();
  }

  observe(el: Element, options?: ResizeObserverOptions): void {
    this.targets.add(el);
    this.boxes.set(el, options?.box);
  }

  unobserve(el: Element): void {
    this.targets.delete(el);
    this.reported.delete(el);
  }
}

const editors: Editor[] = [];
/** What the engine answers to CSS.supports("overflow-anchor", "auto"). False is
 *  the WKWebView the defect was reported on (measured 2026-12-17). jsdom's own
 *  answer is true although it anchors nothing, so it is never left to answer. */
let engineAnchors = false;

export function controller() {
  const c = _activeControllerForTest();
  if (!c) throw new Error("no active controller");
  return c;
}

/** The per-test setup and teardown of this harness: call once, at the top level
 *  of a test file that uses makeFixture(). */
export function installLayoutHarness(): void {
  beforeEach(() => {
    MockResizeObserver.instances = [];
    engineAnchors = false;
    vi.useFakeTimers();
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    vi.spyOn(CSS, "supports").mockImplementation(
      (property: string, value?: string) =>
        engineAnchors && property === "overflow-anchor" && value === "auto",
    );
  });

  afterEach(() => {
    while (editors.length) editors.pop()?.destroy();
    document.body.innerHTML = "";
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });
}

/** 300 paragraphs with a non-windowable block inserted before each given index. */
export function makeFixture(heavyBefore: number[]): Fixture {
  const scroller = document.createElement("div");
  scroller.className = "editor-area-scroll";
  document.body.appendChild(scroller);
  // 0 until the geometry stubs are in place: the plugin view engages as soon as
  // the scroller has a height, and a pass that ran now would measure jsdom's
  // zeros and window the document on estimates. The test's first reconcile() is
  // then the first pass, with every block displayed and measured — as in the app.
  let clientHeight = 0;
  let scrollTop = 0;
  let scrollEventDue = false;
  let editorHidden = false;
  let endRounding = 0;
  let zoom = 1;
  // Set once the editor exists; the scroller's own properties are read before.
  let documentHeight = () => 0;
  // While another tab's document is in the scroller its height is not ours to
  // model: nothing is clamped.
  const maxScroll = () =>
    editorHidden
      ? Number.MAX_SAFE_INTEGER
      : Math.max(0, documentHeight() - clientHeight);
  const scrollEvent = () => {
    if (!scrollEventDue) return;
    scrollEventDue = false;
    scroller.dispatchEvent(new Event("scroll"));
  };
  for (const prop of ["clientHeight", "offsetHeight"]) {
    Object.defineProperty(scroller, prop, {
      configurable: true,
      get: () => clientHeight,
    });
  }
  Object.defineProperty(scroller, "scrollTop", {
    configurable: true,
    get: () => scrollTop,
    set: (v: number) => {
      const to = Math.min(Math.max(0, v), maxScroll());
      if (to === scrollTop) return;
      scrollTop = to;
      scrollEventDue = true;
    },
  });
  Object.defineProperty(scroller, "scrollHeight", {
    configurable: true,
    get: () => maxScroll() + clientHeight + endRounding,
  });

  const editor = new Editor({
    content: {
      content: Array.from({ length: 300 }, (_, i) => ({
        content: [{ text: `p${i}`, type: "text" }],
        type: "paragraph",
      })),
      type: "doc",
    },
    element: scroller,
    extensions: [
      Document,
      Paragraph,
      Text,
      HeavyBlock,
      ViewportVirtualize.configure({ isEnabled: () => true }),
    ],
  });
  editors.push(editor);
  // Highest index first, so the earlier insert positions stay valid.
  for (const at of [...heavyBefore].sort((a, b) => b - a)) {
    editor.commands.insertContentAt(posBeforeBlock(editor, at), {
      content: [{ text: "code", type: "text" }],
      type: "codeBlock",
    });
  }

  const root = editor.view.dom as HTMLElement;
  const heights = new Map<HTMLElement, number>();
  const heightOf = (el: HTMLElement) => heights.get(el) ?? BLOCK_H;
  const hasBox = (el: HTMLElement) =>
    !editorHidden && el.style.display !== "none";
  const layoutTop = (el: HTMLElement): number => {
    let y = parseFloat(root.style.getPropertyValue("--vtop") || "0");
    for (const child of Array.from(root.children) as HTMLElement[]) {
      if (child === el) return y;
      if (child.style.display !== "none") y += heightOf(child);
    }
    throw new Error("not a top-level block");
  };
  const spacer = (name: string) =>
    parseFloat(root.style.getPropertyValue(name) || "0");
  documentHeight = () => {
    let y = spacer("--vtop") + spacer("--vbot");
    for (const child of Array.from(root.children) as HTMLElement[])
      if (child.style.display !== "none") y += heightOf(child);
    return y;
  };
  const rect = (top: number, height: number) =>
    ({ bottom: top + height, height, top }) as DOMRect;
  // The scroller is shared with the other editor, so it keeps its box while the
  // keep-alive editor is hidden.
  scroller.getBoundingClientRect = () => rect(0, clientHeight * zoom);

  const stubGeometry = () => {
    for (const el of Array.from(root.children) as HTMLElement[]) {
      Object.defineProperty(el, "offsetHeight", {
        configurable: true,
        get: () => (hasBox(el) ? heightOf(el) : 0),
      });
      const box = () =>
        hasBox(el)
          ? rect((layoutTop(el) - scrollTop) * zoom, heightOf(el) * zoom)
          : rect(0, 0);
      el.getBoundingClientRect = box;
      // Measured in WKWebView (2026-12-17): a box with no height still has one
      // client rect; a block inside a display:none subtree has none.
      el.getClientRects = () =>
        (hasBox(el) ? [box()] : []) as unknown as DOMRectList;
    }
  };
  stubGeometry();
  clientHeight = CLIENT_H;

  const resized = (...els: HTMLElement[]) => {
    for (const o of MockResizeObserver.live()) {
      const mine = els.filter((el) => o.targets.has(el));
      if (mine.length) o.deliver(mine);
    }
  };
  return {
    block: (index) => root.children[index] as HTMLElement,
    editor,
    frame: () => {
      scrollEvent();
      vi.advanceTimersToNextFrame();
    },
    heavies: () =>
      (Array.from(root.children) as HTMLElement[]).filter(
        (el) => el.tagName === "PRE",
      ),
    hideEditor: (hidden) => {
      editorHidden = hidden;
    },
    maxScroll,
    reconcile: () => {
      controller().reconcile();
      for (const o of MockResizeObserver.live()) {
        const fresh = [...o.targets].filter(
          (el) => !o.reported.has(el) && hasBox(el as HTMLElement),
        );
        if (fresh.length) o.deliver(fresh);
      }
    },
    resized,
    reveal: (index) =>
      controller().revealBlock(posBeforeBlock(editor, index) + 1),
    roundEnd: (px) => {
      endRounding = px;
    },
    scrollEvent,
    scroller,
    setHeight: (el, px) => {
      heights.set(el, px);
      if (scrollTop > maxScroll()) {
        scrollTop = maxScroll();
        scrollEventDue = true;
      }
    },
    stubGeometry,
    topInViewport: (el) => layoutTop(el) - scrollTop,
    zoomTo: (to) => {
      zoom = to;
    },
  };
}

/** Doc position just before the Nth top-level block. */
export function posBeforeBlock(editor: Editor, n: number): number {
  let pos = 0;
  editor.state.doc.forEach((_node, offset, index) => {
    if (index === n) pos = offset;
  });
  return pos;
}

/** What the engine answers from here on (reset to false before each test). */
export function setEngineAnchors(anchors: boolean): void {
  engineAnchors = anchors;
}
