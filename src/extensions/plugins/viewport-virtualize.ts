// §perf-large-file C4 — true windowing (display:none + pseudo-element spacers).
// Design: dev/design/specs/0021-large-file-windowing-design.md.
import type { Node as PMNode } from "@tiptap/pm/model";
import type { EditorState } from "@tiptap/pm/state";
import type { EditorView, NodeView } from "@tiptap/pm/view";

import { Extension } from "@tiptap/core";
import { DOMSerializer } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";

import {
  type Band,
  computeBand,
  computeDelta,
  HeightMap,
} from "./viewport-virtualize-geometry";

/** Light top-level types wrapped by the generic NodeView (PM won't clobber the
 *  wrapper dom's inline style; default-rendered blocks would be clobbered). The
 *  final list is locked by the container-safety spike (plan Task 7). */
export const LIGHT_VIRTUALIZED_TYPES = [
  "paragraph",
  "heading",
  "bulletList",
  "orderedList",
  "taskList",
  "blockquote",
  "horizontalRule",
  "definitionList",
  "callout",
];

/** Heavy top-level types with their own React NodeViews — toggled directly on
 *  their existing dom by the controller, never wrapped. */
export const HEAVY_VIRTUALIZED_TYPES = [
  "codeBlock",
  "mathBlock",
  "mermaidBlock",
  "queryBlock",
  "table",
];

export interface BlockHandle {
  dom: HTMLElement;
  setHidden(hidden: boolean): void;
  /** False for heavy blocks (math/mermaid/code/table) — never display:none'd by
   *  the controller. They own a lazy-visible IntersectionObserver that mounts
   *  their content; display:none removes the observed box, breaking mount +
   *  edit-entry. They stay rendered (cheap — few of them) and the spacer counts
   *  only the hidden light blocks. Defaults to windowable (true) when omitted. */
  windowable?: boolean;
}

export interface BlockNodeView extends BlockHandle, NodeView {
  dom: HTMLElement;
}

export interface Controller {
  register(handle: BlockHandle): void;
  unregister(handle: BlockHandle): void;
}

export function makeBlockNodeView(
  node: PMNode,
  controller: Controller,
): BlockNodeView {
  const toDOM = node.type.spec.toDOM;
  const rendered = toDOM
    ? DOMSerializer.renderSpec(document, toDOM(node))
    : { contentDOM: null, dom: document.createElement("div") };
  const dom = rendered.dom as HTMLElement;
  const contentDOM = (rendered.contentDOM as HTMLElement | null) ?? undefined;
  let current = node;
  let hidden = false;

  const nv: BlockNodeView = {
    contentDOM,
    dom,
    destroy() {
      controller.unregister(nv);
    },
    ignoreMutation(m) {
      // Ignore only our own style write on the wrapper; never ignore content
      // edits (those target contentDOM children, not `dom`).
      return m.type === "attributes" && m.target === dom;
    },
    setHidden(h: boolean) {
      if (h === hidden) return;
      hidden = h;
      dom.style.display = h ? "none" : "";
    },
    update(newNode: PMNode) {
      if (newNode.type !== current.type || !newNode.sameMarkup(current))
        return false;
      current = newNode;
      return true;
    },
    windowable: true,
  };
  controller.register(nv);
  return nv;
}

/** Whether the engine itself keeps the reader's place when a box above the
 *  viewport changes size (CSS Scroll Anchoring). Where it does, the controller
 *  writes no scroll position at all — the two corrections would add up. That
 *  includes the write that keeps a jump's target in place (see hold()): a
 *  block growing inside the viewport before the target is left to the engine
 *  there.
 *  Measured 2026-12-17: the WKWebView of macOS 26 answers false. The true branch
 *  has not been run on an engine that anchors — it follows the specification. */
function engineAnchorsScroll(): boolean {
  return (
    typeof CSS !== "undefined" &&
    typeof CSS.supports === "function" &&
    CSS.supports("overflow-anchor", "auto")
  );
}

/** prosemirror-tables renders a table as `div.tableWrapper > table` when column
 *  resizing is on (BaramTable sets `resizable:true`), or a bare `<table>`
 *  otherwise. Either is a heavy block the controller can safely display:none —
 *  tables have NO lazy-visible observer, so hiding the box breaks nothing. */
function isTableWrapper(el: HTMLElement): boolean {
  return el.classList.contains("tableWrapper") || el.tagName === "TABLE";
}

// Off-screen pre-render margin above + below the viewport. A static, generous
// margin: box count doesn't move typing p50 (GUI 2026-06-20), and a DYNAMIC
// small-idle/large-scroll margin lowered the p99 hitch but its shrink-on-idle
// reconcile changed --vtop and made the scroll position jump when you stopped
// scrolling. Correctness (stable scroll) wins; keep it static.
const BUFFER_PX = 1200;
const REMEASURE_MS = 200;
const ESTIMATE_PX = 28;
// True if `scrollTop` is in VISUAL (zoom-scaled) space, so layout `offsetHeight`
// must be divided by zoom before comparing to `scrollTop`. It is not: measured
// 2026-12-17 in the WKWebView of macOS 26 at `--editor-zoom: 1.5`, a block with
// offsetHeight 28 has a 42px client rect and `scrollTop += 100` moves it by
// 150 — offsetHeight and scrollTop are both layout px.
const MEASURE_DIVIDES_BY_ZOOM = false;
/** What the reader does to the document itself, as opposed to scrolling it (see
 *  onReaderInput). */
const READER_INPUT = ["pointerdown", "keydown"] as const;

/** Per-editor windowing controller. Maintains a node-keyed height map, computes
 *  the visible band from scrollTop on scroll (rAF-throttled) — NEVER on typing —
 *  toggles only the delta of blocks crossing the band, and reserves off-screen
 *  height via the `--vtop`/`--vbot` spacer pseudo-elements. */
export class VirtualizeController implements Controller {
  private band: Band | null = null;
  private destroyed = false;
  private engageTimer: null | ReturnType<typeof setTimeout> = null;
  private engageTries = 0;
  private growthTimer: null | ReturnType<typeof setTimeout> = null;
  private handles = new Map<HTMLElement, BlockHandle>();
  /** The top-level block a jump put in front of the reader, until one of the
   *  things listed at hold() lets it go. */
  private held: HTMLElement | null = null;
  private hm = new HeightMap();
  private ordered: BlockHandle[] = [];
  private rafPending = false;
  private remeasureTimer: null | ReturnType<typeof setTimeout> = null;
  private scroller: HTMLElement | null = null;
  /** The scroll position the reader was last known to have (see
   *  readerPosition()). */
  private seen = 0;
  /** Reports size changes of the blocks in `watched`. Null until the first
   *  never-hidden block is collected, and again after destroy(). */
  private sizes: null | ResizeObserver = null;
  /** The revealAll() calls still waiting for their rewindow(). While there is
   *  one, the windowing hides no block — the export reads the DOM only after
   *  awaiting the blocks it woke — whatever asks for a pass meanwhile (a
   *  scroll, a timer, a block that changed size as it mounted, a caller
   *  revealing one block). */
  private suspensions = 0;
  private view: EditorView | null = null;
  /** The never-hidden blocks, each with the height (layout px) settle() last
   *  read from it: null until it is first read with a box, and again once it
   *  is read without one. */
  private watched = new Map<HTMLElement, null | number>();

  /** DEV introspection (exposed on window.__virt). */
  debugState(): Record<string, unknown> {
    const hidden = this.ordered.filter(
      (b) => b.dom.style.display === "none",
    ).length;
    const active = (globalThis as Record<string, unknown>).__baramEditor as
      undefined | { view?: EditorView };
    return {
      band: this.band,
      clientHeight: this.scroller?.clientHeight,
      destroyed: this.destroyed,
      domChildren: (this.view?.dom as HTMLElement | undefined)?.children.length,
      engageTries: this.engageTries,
      hidden,
      hmLength: this.hm.length,
      matchesActiveEditor: this.view === active?.view,
      orderedLength: this.ordered.length,
      sampleHeights: [0, 1, 2, 100, 1000].map((i) => this.hm.heightAt(i)),
      scrollerResolved: !!this.scroller,
      scrollTop: this.scroller?.scrollTop,
      suspended: this.suspensions > 0,
      totalHeight: this.hm.totalHeight,
      watched: this.watched.size,
      zoom: this.zoom(),
    };
  }

  destroy(): void {
    this.destroyed = true;
    if (this.remeasureTimer) clearTimeout(this.remeasureTimer);
    if (this.engageTimer) clearTimeout(this.engageTimer);
    if (this.growthTimer) clearTimeout(this.growthTimer);
    this.scroller?.removeEventListener("scroll", this.onScroll);
    for (const type of READER_INPUT)
      this.view?.dom.removeEventListener(type, this.onReaderInput, true);
    this.sizes?.disconnect();
    this.sizes = null;
    this.watched.clear();
  }

  /** Retry until the scroll container resolves AND is visible (the keep-alive
   *  editor mounts detached / in a hidden tab, so the first attempts fail and
   *  nothing else would re-resolve it — this is the prior `8d881e3` bug), then
   *  run the first reconcile. After engaging, scroll events drive it. */
  engage(): void {
    if (this.destroyed) return;
    const sc = this.ensureScroller();
    if (sc && sc.clientHeight > 0) {
      this.reconcile();
      return;
    }
    if (this.engageTries++ > 50) return; // ~10s safety cap
    this.engageTimer = setTimeout(() => this.engage(), 200);
  }

  /** A jump has just scrolled to `target`: its top-level block is what the
   *  reader came for. While it is held, what a never-hidden block anywhere
   *  before it grows by is added to the scroll position — also for a block
   *  inside the viewport, which would otherwise push the target away from
   *  where the jump put it. (See settle() for what counts as growth, and
   *  engineAnchorsScroll() for the engines where nothing is written.)
   *
   *  Let go when
   *  - the scroll position changes by anything but this controller's write or
   *    the engine's pull-back at the end of the document — the reader
   *    scrolling, and other code as well (see readerPosition());
   *  - the document changes (see onUpdate());
   *  - a pointer or a key is pressed inside the document (see onReaderInput).
   *  It counts only while its block is a child of the document's root (see
   *  settle()). A caller that also moves the selection does that first: a
   *  selection change can change the document. */
  hold(target: Element): void {
    const root = this.view?.dom;
    const sc = this.scroller;
    if (this.destroyed || !root || !sc) return;
    let top: Element | null = target;
    while (top && top.parentElement !== root) top = top.parentElement;
    this.held = top instanceof HTMLElement ? top : null;
    this.seen = sc.scrollTop;
  }

  /** Re-window ONLY on a STRUCTURAL change (top-level block added/removed). The
   *  band and spacers depend on the block COUNT, never on text typed inside an
   *  already-visible block (a visible block is never reserved by a spacer). A
   *  text-only edit therefore skips the debounced reconcile entirely: reconcile's
   *  measureBand() reads offsetHeight over the displayed blocks and FORCES A FULL
   *  REFLOW, which on a ~3,000-block doc cost ~1s on the first keystrokes (the
   *  "first few chars are slow" symptom, profiled 2026-06-23). Scroll still
   *  refreshes heights via onScroll; progressive-load growth still re-windows
   *  because each appended chunk changes the top-level block count. */
  onUpdate(structuralChange: boolean, docChanged: boolean): void {
    // A document that changes lets go of the block a jump held: from here on
    // a block can change size because of what is done to it, not only because
    // it is still loading. That is wider than typing, and wider than the
    // reader. A file still being loaded changes the document with every chunk
    // it appends (utils/editor/progressive-load.ts), and — measured 2026-12-17
    // on a Find jump — the selection leaving bold text is followed by a
    // syntax-reveal transaction that changes it.
    if (docChanged) this.held = null;
    if (!structuralChange || this.destroyed) return;
    if (this.remeasureTimer) clearTimeout(this.remeasureTimer);
    this.remeasureTimer = setTimeout(() => {
      this.remeasureTimer = null;
      if (this.destroyed) return;
      // Debounced (not per-keystroke) → safe to run a full reconcile. This also
      // re-windows after progressive load finishes (block count grew) WITHOUT
      // needing a user scroll: the last load chunk's tx schedules this.
      this.reconcile();
    }, REMEASURE_MS);
  }

  reconcile(): void {
    const sc = this.ensureScroller();
    if (!sc || this.destroyed || this.suspensions > 0) return;
    const blocks = this.collectBlocks();
    if (blocks.length === 0) return;

    const firstPass = this.hm.length !== blocks.length;
    if (firstPass) {
      this.rebuildKeys();
      // Measure all currently-displayed blocks for accurate spacers.
      this.measureBand({ first: 0, last: blocks.length - 1 });
      // Block count changed (first load / progressive growth / structural edit)
      // → force a FULL pass below. A delta from a stale band near the top would
      // never hide the newly-appended tail (hide = prev \ next = ∅).
      this.band = null;
      // Likely still progressively loading (chunks appended over idle ticks).
      // Self-schedule a follow-up so we keep windowing as the doc grows even if
      // onUpdate's debounce was cleared by a reconfigure destroy(). Self-stops
      // once the count stabilizes (firstPass false → no reschedule).
      if (this.growthTimer) clearTimeout(this.growthTimer);
      this.growthTimer = setTimeout(() => {
        this.growthTimer = null;
        if (!this.destroyed) this.reconcile();
      }, 300);
    }

    const z = this.zoom();
    const next = computeBand(
      sc.scrollTop / z,
      sc.clientHeight / z,
      BUFFER_PX,
      this.hm,
    );
    this.applyBand(blocks, next);
    if (!firstPass) this.measureBand(next); // measure newly-revealed blocks
    this.applySpacers();
  }

  register(handle: BlockHandle): void {
    this.handles.set(handle.dom, handle);
  }

  /** Reveal every block (e.g. for export); pair with a later rewindow(). */
  revealAll(): void {
    this.suspensions++;
    for (const b of this.collectBlocks()) b.setHidden(false);
    this.setVars(0, 0);
  }

  /** Force the window to include the block at doc position `pos`, then
   *  reconcile — call BEFORE scrollIntoView to an off-screen target. */
  revealBlock(pos: number): void {
    const blocks = this.collectBlocks();
    if (!blocks.length || !this.view) return;
    const doc = this.view.state.doc;
    const $pos = doc.resolve(Math.max(0, Math.min(pos, doc.content.size)));
    const index = Math.min(Math.max(0, $pos.index(0)), blocks.length - 1);
    this.revealAround(index, blocks);
  }

  /** Force the window to include the top-level block containing `el` (for
   *  callers that hold a DOM node, not a doc position). */
  revealElement(el: Element): void {
    const root = this.view?.dom as HTMLElement | undefined;
    const blocks = this.collectBlocks();
    if (!root || !blocks.length) return;
    let top: Element | null = el;
    while (top && top.parentElement !== root) top = top.parentElement;
    if (!top) return;
    const index = blocks.findIndex((b) => b.dom === top);
    if (index >= 0) this.revealAround(index, blocks);
  }

  /** Re-apply windowing from scratch (after a full reveal) — once every
   *  revealAll() has had its rewindow(). */
  rewindow(): void {
    if (this.suspensions > 0 && --this.suspensions > 0) return;
    this.band = null;
    this.reconcile();
  }

  setView(view: EditorView): void {
    this.view = view;
    // REVIVE: ProseMirror's updatePluginViews destroys + recreates ALL plugin
    // views whenever the plugins array reference changes (every reconfigure /
    // registerPlugin — e.g. @tiptap/react menus). The controller is created once
    // per plugin INSTANCE (in addProseMirrorPlugins) and reused across these
    // recreations, so a one-way destroy() would leave it permanently dead
    // (engage/reconcile bail on `destroyed`). Reset here so each recreated plugin
    // view re-attaches a working controller. (handles/hm are preserved.)
    if (this.destroyed) {
      this.destroyed = false;
      this.scroller = null;
      this.band = null;
      this.engageTries = 0;
    }
    this.ensureScroller();
    // In the capture phase: a block's own handlers may stop the event.
    for (const type of READER_INPUT)
      view.dom.addEventListener(type, this.onReaderInput, {
        capture: true,
        passive: true,
      });
  }

  /** Settle, now, whatever has changed size since its last report (see
   *  settle()) — for a caller about to scroll by the layout it measures. That
   *  layout already holds the change, and the report of it comes after the
   *  scroll: left to the report, the change would move the scroll a second
   *  time. Measured 2026-12-17 in the WKWebView of macOS 26: an image above the
   *  viewport grew by 700px in the task that started a Find jump, and the
   *  match ended 376px above the viewport's top edge. */
  settleSizes(): void {
    this.settle(null);
  }

  unregister(handle: BlockHandle): void {
    this.handles.delete(handle.dom);
  }

  /** Whether `el` is in the document this controller windows. */
  windows(el: Element): boolean {
    return !this.destroyed && !!this.view?.dom.contains(el);
  }

  /** Show blocks inside `next`, hide outside. Cheap delta from the previous
   *  band when set; a full pass when band is null (first load / post-reveal /
   *  post-rewindow), since the DOM may have arbitrary blocks shown. */
  private applyBand(blocks: BlockHandle[], next: Band): void {
    if (this.band === null) {
      for (let i = 0; i < blocks.length; i++)
        blocks[i]?.setHidden(i < next.first || i > next.last);
    } else {
      const { hide, show } = computeDelta(this.band, next);
      for (const i of show) blocks[i]?.setHidden(false);
      for (const i of hide) blocks[i]?.setHidden(true);
    }
    this.band = next;
  }

  private applySpacers(): void {
    if (!this.band) return;
    const { first, last } = this.band;
    // Reserve only the HIDDEN windowable (light) blocks' heights. Non-windowable
    // blocks (heavy/image/…) stay rendered as real boxes, so they must NOT be
    // counted here or the spacer would double-count their height.
    let vtop = 0;
    for (let i = 0; i < first; i++)
      if (this.ordered[i]?.windowable !== false) vtop += this.hm.heightAt(i);
    let vbot = 0;
    for (let i = last + 1; i < this.ordered.length; i++)
      if (this.ordered[i]?.windowable !== false) vbot += this.hm.heightAt(i);
    this.setVars(vtop, vbot);
  }

  /** Doc-order handles from .tiptap's direct children. Light blocks resolve to
   *  their registered NodeView handle; tables get an ad-hoc handle toggling
   *  their wrapper dom directly; other heavy blocks stay non-windowable. */
  private collectBlocks(): BlockHandle[] {
    const root = this.view?.dom as HTMLElement | undefined;
    if (!root) return [];
    const out: BlockHandle[] = [];
    let neverHidden = 0;
    for (const el of Array.from(root.children) as HTMLElement[]) {
      const light = this.handles.get(el);
      if (light) {
        // Registered light NodeView block — windowed via its own setHidden.
        out.push(light);
      } else if (isTableWrapper(el)) {
        // §perf-large-file heavy-block windowing (Phase 0): tables build their
        // cell contentDOM eagerly and own NO lazy-visible IntersectionObserver,
        // so display:none only skips off-screen LAYOUT and is fully reversible.
        // Toggle it directly on the existing prosemirror-tables wrapper — no
        // custom NodeView needed. Counted in the spacer (windowable: true). The
        // ad-hoc handle is recreated each pass; applyBand writes display
        // idempotently, so no per-table hidden-state closure is needed.
        out.push({
          dom: el,
          setHidden: (h) => {
            el.style.display = h ? "none" : "";
          },
          windowable: true,
        });
      } else {
        // Other heavy blocks (math/mermaid/code lazy-visible NodeViews, images,
        // frontmatter, …) are never display:none'd — display:none removes a
        // lazy-visible block's observed box so its content never mounts (math
        // edit-entry lag, mermaid broken).
        out.push({ dom: el, setHidden: () => {}, windowable: false });
        neverHidden++;
        this.watch(el);
      }
    }
    this.ordered = out;
    // Each block in `watched` was a never-hidden block when it was added: more
    // of them than this pass counted means some no longer are.
    if (this.watched.size > neverHidden) this.unwatchAllBut(out);
    return out;
  }

  /** Resolve the scroll container lazily (the keep-alive editor mounts detached
   *  — NodeViews register before <EditorContent> attaches). */
  private ensureScroller(): HTMLElement | null {
    if (this.scroller) return this.scroller;
    const sc =
      this.view?.dom.closest<HTMLElement>(".editor-area-scroll") ?? null;
    if (sc) {
      this.scroller = sc;
      sc.addEventListener("scroll", this.onScroll, { passive: true });
    }
    return sc;
  }

  private keyOf(el: HTMLElement, i: number): string {
    return el.getAttribute("data-block-id") ?? `#${i}`;
  }

  /** Measure displayed blocks in [band.first, band.last] into the height map.
   *  Pure READS in the loop (no interleaved writes) → a single forced layout. */
  private measureBand(band: Band): void {
    const z = this.zoom();
    for (let i = Math.max(0, band.first); i <= band.last; i++) {
      const el = this.ordered[i]?.dom;
      if (!el || el.style.display === "none") continue;
      const h = el.offsetHeight / z;
      if (h > 0) this.hm.setHeight(i, h);
    }
  }

  private onBlockResize = (entries: ResizeObserverEntry[]): void => {
    const reported = new Set<Element>();
    for (const entry of entries) reported.add(entry.target);
    this.settle(reported);
  };

  /** A pointer or a key pressed inside the document: the reader has turned to
   *  it, and the block a jump held is let go. What changes size from here on
   *  may be what the reader opened — a formula going into its editor — and
   *  that grows downwards from where the reader pressed. */
  private onReaderInput = (): void => {
    this.held = null;
  };

  private onScroll = (): void => {
    const sc = this.scroller;
    if (sc) {
      // The engine has moved the reader (see readerPosition()) and nothing has
      // settled that layout yet: if a watched block is what changed, its size
      // report is still to come. Measured 2026-12-17 in the WKWebView of
      // macOS 26: the scroll event, then the pass it asks for below, then the
      // report. The sizes are settled here, while the position still shows
      // how far the engine went — that pass works from the recorded heights
      // and rearranges the document before the report arrives.
      if (this.readerPosition(sc) !== sc.scrollTop) this.settle(null);
      else this.seen = sc.scrollTop;
    }
    if (this.rafPending || this.destroyed) return;
    this.rafPending = true;
    requestAnimationFrame(() => {
      this.rafPending = false;
      this.reconcile();
    });
  };

  /** The scroll position the reader had before the layout now being handled —
   *  not always the one the scroller has. An engine keeps scrollTop inside the
   *  document: a layout that leaves the document ending above the reader's
   *  position moves the reader up to the new end, and a size report for that
   *  layout already reads the moved position. So a position at the end of the
   *  document that is above the last one seen is taken as the engine's doing,
   *  and the last one seen as where the reader was. (Two other things read the
   *  same and are taken the same way: the reader's own move of a px or less up
   *  to the end, and a scroller that has no box, where every number read here
   *  is 0. The first is off by that px at most; in the second no block has a
   *  box either, and settle() compares none.) Any other position that differs
   *  from the last one seen is a scroll this controller did not make — the
   *  reader's, or other code's, such as ProseMirror bringing the selection
   *  into view. All of it is taken as the reader having moved, and the block a
   *  jump held is let go.
   *
   *  Asked by the scroll listener and by settle() alike, in whichever order
   *  the scroll event and the size report come. */
  private readerPosition(sc: HTMLElement): number {
    const now = sc.scrollTop;
    if (now === this.seen) return now;
    // One px of slack. Measured 2026-12-17 in the WKWebView of macOS 26 at the
    // 251 zoom values from 0.50 to 3.00 in steps of 0.01 (the app allows 0.5
    // to 2), in a window 1,500px high and in one 777px high: at the end of the
    // document scrollTop was scrollHeight - clientHeight, one less or one more
    // at every one of them (in the taller window 186, 34 and 31 times).
    if (now < this.seen && now >= sc.scrollHeight - sc.clientHeight - 1)
      return this.seen;
    this.held = null;
    return now;
  }

  /** (Re)build the height-map keys from current DOM order, preserving measured
   *  heights by key across structural edits. */
  private rebuildKeys(): void {
    const keys = this.ordered.map((b, i) => this.keyOf(b.dom, i));
    // Always syncKeys (never reset): preserves measured heights by key across
    // progressive-load appends + edits, so off-screen spacers don't revert to
    // estimates on every count change.
    this.hm.syncKeys(keys, ESTIMATE_PX);
  }

  /** Reveal a window CENTRED on `index` (independent of current scroll) so a
   *  following scrollIntoView finds the target with real geometry; the post-
   *  scroll reconcile then re-centres on the landing position. */
  private revealAround(index: number, blocks: BlockHandle[]): void {
    // The caller scrolls next, by the layout as it is now (see settleSizes()).
    this.settle(null);
    if (this.suspensions > 0) return; // no block is hidden meanwhile
    if (this.hm.length !== blocks.length) {
      this.rebuildKeys();
      this.measureBand({ first: 0, last: blocks.length - 1 });
    }
    const sc = this.ensureScroller();
    const z = this.zoom();
    const vh = sc ? sc.clientHeight / z : 800;
    // Reveal generously around the target (it's about to be scrolled into view).
    const next = computeBand(this.hm.offsetAt(index), vh, BUFFER_PX, this.hm);
    this.band = null; // full pass: hide the old viewport, show the target band
    this.applyBand(blocks, next);
    this.measureBand(next);
    this.applySpacers();
  }

  /** A never-hidden block's box changed size — settle what that means for the
   *  height map and the scroll position. These blocks stay real boxes
   *  outside the band, where a pass measures nothing unless the block count
   *  has changed, and the band is computed from their recorded heights — so
   *  their size is recorded as it changes, not only when the band passes over
   *  them. (Reported 2026-12-16:
   *  after a Find jump the images stacked above the band loaded, the map kept
   *  their unloaded heights, and the viewport stayed on those images while the
   *  band sat thousands of px below.)
   *
   *  A block that was entirely above the viewport pushes what the reader sees
   *  down by its growth; the scroll moves by the same amount, unless the engine
   *  does that itself. "Above" is judged where the block was BEFORE the layout
   *  being reported: its box now, less the growth of the reported blocks up to
   *  and including it, less what the engine has moved the scroll by itself
   *  (see readerPosition()). A block that reaches into the viewport keeps its
   *  own top edge where it is. While a jump's target is held (see hold()) the
   *  question is a different one: every block before the target counts,
   *  wherever it is, and no block from the target on does.
   *
   *  A report without a box — the block is detached, or it or an ancestor is
   *  display:none: a folded section, an editor hidden while the scroller shows
   *  another tab — says nothing about a size. The block's next report with a
   *  box is taken as its size and not compared with the one before.
   *
   *  `reported` is what the observer delivered. Null stands for a delivery
   *  that has not come yet: every watched block is then compared with its
   *  recorded height (see onScroll and settleSizes()).
   *
   *  Runs for typing too (a code block gaining a line; lines deleted at the
   *  end of the document with the reader there, where the engine's pull-back
   *  takes the null road). It reads layout from the
   *  scroller and from the blocks named above, writes nothing but scrollTop,
   *  and never calls reconcile() directly. */
  private settle(reported: null | Set<Element>): void {
    const sc = this.scroller;
    if (this.destroyed || !sc) return;
    // Every collectBlocks() replaces `ordered`; the height map is re-keyed to
    // it by reconcile() and revealAround() only, and by neither while a
    // revealAll() is in force. After a change in the block count an index then
    // names different blocks in the two, until the next of those re-keys —
    // which also measures every displayed block, these included.
    const inStep = this.hm.length === this.ordered.length;
    const z = this.zoom();
    // Client rects are in visual px and offsetHeight/scrollTop in layout px;
    // they differ by the editor zoom, which the scroller itself carries (`zoom`
    // on .editor-area-scroll). Measured in WKWebView at zoom 1.5: a 28px block
    // reports a 42px rect, scrollTop += 100 moves it 150, and the scroller's
    // own rect is 1.5 times its offsetHeight.
    const viewport = sc.getBoundingClientRect();
    const scale = sc.offsetHeight > 0 ? viewport.height / sc.offsetHeight : 1;
    const now = sc.scrollTop;
    const was = this.readerPosition(sc);
    const held = this.held?.parentElement === this.view?.dom ? this.held : null;
    let beforeHeld = held !== null;
    // Visual px by which a block's box is lower now than before the layout:
    // what the engine moved the scroll, and the growth of the reported blocks
    // so far in document order.
    let lowered = (was - now) * scale;
    let shift = 0; // layout px
    let bandMoved = false;
    for (let i = 0; i < this.ordered.length; i++) {
      const el = this.ordered[i]?.dom;
      if (!el) continue;
      if (el === held) beforeHeld = false;
      if (reported && !reported.has(el)) continue;
      const before = this.watched.get(el);
      if (before === undefined) continue;
      const px = el.offsetHeight;
      // Measured in WKWebView: a block inside a display:none subtree has no
      // client rects; a rendered box with no height has one.
      if (px === 0 && el.getClientRects().length === 0) {
        this.watched.set(el, null);
        continue;
      }
      this.watched.set(el, px);
      if (inStep && this.hm.heightAt(i) !== px / z) {
        this.hm.setHeight(i, px / z);
        if (this.band && i < this.band.first) bandMoved = true;
      }
      if (before === null || before === px) continue;
      lowered += (px - before) * scale;
      const above = held
        ? beforeHeld
        : el.getBoundingClientRect().bottom - lowered <= viewport.top;
      if (above) shift += px - before;
    }
    if (shift !== 0 && !engineAnchorsScroll()) sc.scrollTop = was + shift;
    this.seen = sc.scrollTop;
    // The recorded height of a block before the band has changed, and with it
    // the offset of every block after it: the band a pass computes for this
    // scroll position may start and end at other blocks now. That asks for a
    // pass. Where the scroll followed the change, the scroll event asks for
    // the same pass anyway. A change inside the band moves only the band's
    // far edge; that waits for the next scroll, as it always has — a pass
    // here would run for the lines typed into a code block.
    if (bandMoved) this.onScroll();
  }

  private setVars(vtop: number, vbot: number): void {
    const root = this.view?.dom as HTMLElement | undefined;
    root?.style.setProperty("--vtop", `${Math.round(vtop)}px`);
    root?.style.setProperty("--vbot", `${Math.round(vbot)}px`);
  }

  /** Stop watching the blocks that are not among the never-hidden ones of
   *  `blocks`. */
  private unwatchAllBut(blocks: BlockHandle[]): void {
    const current = new Set<HTMLElement>();
    for (const b of blocks) if (b.windowable === false) current.add(b.dom);
    for (const el of this.watched.keys()) {
      if (current.has(el)) continue;
      this.sizes?.unobserve(el);
      this.watched.delete(el);
    }
  }

  /** Start watching a never-hidden block's size (see settle()). No-op
   *  where there is no ResizeObserver (jsdom): heights are then learned in the
   *  band only. */
  private watch(el: HTMLElement): void {
    if (this.destroyed || this.watched.has(el)) return;
    if (typeof ResizeObserver === "undefined") return;
    this.sizes ??= new ResizeObserver(this.onBlockResize);
    // The box offsetHeight measures.
    this.sizes.observe(el, { box: "border-box" });
    this.watched.set(el, null);
  }

  private zoom(): number {
    if (!MEASURE_DIVIDES_BY_ZOOM || !this.scroller) return 1;
    return parseFloat(getComputedStyle(this.scroller).zoom) || 1;
  }
}

export const viewportVirtualizeKey = new PluginKey("viewportVirtualize");

export interface ViewportVirtualizeOptions {
  /** Runtime kill-switch; the large-doc gate is the conditional registration in
   *  createBaramExtensions (small docs never get this extension). */
  isEnabled: () => boolean;
}

/** The active large-doc controller, for module-level nav/export helpers. Set in
 *  the plugin's view() when enabled, cleared on destroy. */
let activeController: null | VirtualizeController = null;

/** Test-only: the controller of the most recently created enabled editor. */
export function _activeControllerForTest(): null | VirtualizeController {
  return activeController;
}

/** Force the active large-doc editor's window to include `pos` (no-op when no
 *  controller is active). Call before scrollIntoView to an off-screen target. */
export function revealBlockInActiveEditor(pos: number): void {
  activeController?.revealBlock(pos);
}

/** Like revealBlockInActiveEditor but for callers holding a DOM node (no pos). */
export function revealElementInActiveEditor(el: HTMLElement): void {
  activeController?.revealElement(el);
}

/** Scroll `target` to the middle of its scroller — the step after a reveal,
 *  and after the caller's own selection change if it makes one (see hold()).
 *  Animated, except inside the windowed document: an animated scroll keeps the
 *  destination it had when it started, and on the way there it passes the
 *  never-hidden blocks stacked before the band. They load and grow, the target
 *  moves down by that much, and the animation ends short of it. Measured
 *  2026-12-17 in the WKWebView of macOS 26 on a 624-block document with 26
 *  images: the animated jump ended at the offset the Find match had at the
 *  start, ten images loaded on the way, and the match was 6,157px further
 *  down; unanimated, the match ended in the viewport. (A scroll written while
 *  the animation runs does not rescue it: the animation's next step overrides
 *  the write and the animation stops there.) */
export function scrollRevealedIntoView(target: Element): void {
  const windowed = activeController?.windows(target) ?? false;
  // Revealed again: the caller's reveal may be a frame old (Find), and a pass
  // asked for in between puts the band back around the reader. Measured
  // 2026-12-18 in the WKWebView of macOS 26: a block before the band had
  // grown by 700px, the reveal settled that — which asks for a pass (see
  // settle()) — the pass ran before Find's callback, and the match, 290
  // blocks further on, had no box when Find scrolled to it.
  if (windowed) activeController?.revealElement(target);
  target.scrollIntoView({
    behavior: windowed ? "instant" : "smooth",
    block: "center",
  });
  if (windowed) activeController?.hold(target);
}

/** Settle whatever has changed size in the active large-doc editor since its
 *  last report (no-op when no controller is active). Call before measuring the
 *  layout to scroll by it — see VirtualizeController.settleSizes(). A reveal
 *  settles them itself (revealAround). */
export function settleSizesInActiveEditor(): void {
  activeController?.settleSizes();
}

/** Reveal every block for the duration of `fn` (e.g. export clones the DOM),
 *  then re-window. No-op when no controller is active. */
export function withVirtualizationSuspended<T>(fn: () => T): T {
  const c = activeController;
  if (!c) return fn();
  c.revealAll();
  try {
    return fn();
  } finally {
    c.rewindow();
  }
}

/**
 * Await version of {@link withVirtualizationSuspended}.
 *
 * §5.12: the export cannot do its work inside the synchronous variant any more.
 * Waking every lazily-mounted heavy block starts CodeMirror, KaTeX and Mermaid
 * renders that only finish on later ticks, and the clone has to be taken AFTER
 * they land — so the reveal has to stay in force across an await, not just
 * across a call.
 */
export async function withVirtualizationSuspendedAsync<T>(
  fn: () => Promise<T>,
): Promise<T> {
  const c = activeController;
  if (!c) return fn();
  c.revealAll();
  try {
    return await fn();
  } finally {
    c.rewindow();
  }
}

/** Inert NodeView: renders via toDOM, no controller registration, no hiding. */
function passthroughNodeView(node: PMNode): NodeView {
  const toDOM = node.type.spec.toDOM;
  const rendered = toDOM
    ? DOMSerializer.renderSpec(document, toDOM(node))
    : { contentDOM: null, dom: document.createElement("div") };
  return {
    contentDOM: (rendered.contentDOM as HTMLElement | null) ?? undefined,
    dom: rendered.dom as HTMLElement,
  };
}

export const ViewportVirtualize = Extension.create<ViewportVirtualizeOptions>({
  name: "viewportVirtualize",

  addOptions() {
    return { isEnabled: () => false };
  },

  addProseMirrorPlugins() {
    const enabled = this.options.isEnabled;
    const controller = new VirtualizeController();
    const nodeViews: Record<string, (node: PMNode) => NodeView> = {};
    for (const type of LIGHT_VIRTUALIZED_TYPES) {
      nodeViews[type] = (node) =>
        enabled()
          ? makeBlockNodeView(node, controller)
          : passthroughNodeView(node);
    }
    return [
      new Plugin({
        key: viewportVirtualizeKey,
        props: { nodeViews },
        view: (view) => {
          if (enabled()) {
            controller.setView(view);
            activeController = controller;
            // DEV-only perf introspection (window.__virt.debugState()).
            if (import.meta.env.DEV)
              (globalThis as Record<string, unknown>).__virt = controller;
            // Engage once the scroller resolves + is visible (retries through
            // the detached/hidden-tab mount window). Scroll drives it after.
            controller.engage();
          }
          return {
            destroy: () => {
              if (activeController === controller) activeController = null;
              controller.destroy();
            },
            update: (v, prev: EditorState) => {
              // Only a top-level block-count delta needs a re-window. Text edits
              // inside a block must NOT trigger reconcile's measureBand reflow
              // (the per-keystroke ~1s freeze on large docs).
              if (enabled())
                controller.onUpdate(
                  v.state.doc.childCount !== prev.doc.childCount,
                  v.state.doc !== prev.doc,
                );
            },
          };
        },
      }),
    ];
  },
});
