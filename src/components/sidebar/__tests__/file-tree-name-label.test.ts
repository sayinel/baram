// §4.3 — `attachFileTreeNameLabels`: the label for file tree rows whose names are cut.
// jsdom has no layout, so "cut" is a `data-clipped` flag the controller is told to read.
import { fireEvent } from "@testing-library/react";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { attachTooltip, SHOW_DELAY_MS } from "../../tooltip-core";
import { attachFileTreeNameLabels } from "../file-tree-name-label";

const isClipped = (el: HTMLElement): boolean => el.dataset.clipped === "true";
const pills = (): string[] =>
  [...document.querySelectorAll('[role="tooltip"]')].map(
    (p) => p.textContent ?? "",
  );
const rest = (): void => {
  vi.advanceTimersByTime(SHOW_DELAY_MS);
};

const owned: HTMLElement[] = [];

/** `.file-tree-item > .file-tree-name` holding the name's text node and `.file-tree-result-path`. */
function addResult(
  tree: HTMLElement,
  name: string,
  path: string,
  clipped: boolean,
): HTMLElement {
  const row = document.createElement("div");
  row.className = "file-tree-item file-tree-file";
  const label = document.createElement("span");
  label.className = "file-tree-name text-truncate";
  if (clipped) label.dataset.clipped = "true";
  const where = document.createElement("span");
  where.className = "file-tree-result-path";
  where.textContent = path;
  label.append(document.createTextNode(name), where);
  row.append(label);
  tree.append(row);
  return row;
}

/** `.file-tree-item > .file-tree-row-body[data-decoration-title?] > .file-tree-name[data-clipped?]` */
function addRow(
  tree: HTMLElement,
  name: string,
  o: { clipped?: boolean; decoration?: string } = {},
): HTMLElement {
  const row = document.createElement("div");
  row.className = "file-tree-item";
  row.dataset.treePath = `/v/${name}`;
  row.tabIndex = -1;
  const body = document.createElement("div");
  body.className = "file-tree-row-body";
  if (o.decoration) body.dataset.decorationTitle = o.decoration;
  const label = document.createElement("span");
  label.className = "file-tree-name text-truncate";
  if (o.clipped) label.dataset.clipped = "true";
  label.textContent = name;
  body.append(label);
  row.append(body);
  tree.append(row);
  return row;
}

/** `<div class="sidebar-content"><div class="file-tree"/></div>` in the body, with the controller attached. */
function mount(): {
  detach: () => void;
  scroller: HTMLElement;
  tree: HTMLElement;
} {
  const scroller = document.createElement("div");
  scroller.className = "sidebar-content";
  const tree = document.createElement("div");
  tree.className = "file-tree";
  scroller.append(tree);
  document.body.append(scroller);
  owned.push(scroller);
  return {
    detach: attachFileTreeNameLabels(tree, { isClipped }),
    scroller,
    tree,
  };
}

/** Give `el` a vertical extent for the scroll rule. */
function place(el: HTMLElement, top: number, bottom: number): void {
  vi.spyOn(el, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, top, 240, bottom - top),
  );
}

let moves = 0;
/** A pointer position the pointer has not been at. */
const newPosition = (): { clientX: number; clientY: number } => ({
  clientX: ++moves,
  clientY: 10,
});

/** The engine's pair for a pointer that arrives on `el`: `pointerover`, then `pointermove`, at one position. */
function hover(
  el: HTMLElement,
  init: { buttons?: number; clientX?: number; clientY?: number } = {},
): void {
  const at = { ...newPosition(), ...init };
  fireEvent.pointerOver(el, at);
  fireEvent.pointerMove(el, at);
}

let clipped: HTMLElement;
let clipped2: HTMLElement;
let detach: () => void;
let elsewhere: HTMLElement;
let fits: HTMLElement;
let scroller: HTMLElement;
let searchInput: HTMLInputElement;
let tree: HTMLElement;

beforeAll(() => {
  vi.useFakeTimers();
});

afterAll(() => {
  vi.useRealTimers();
});

// The warm window is module state: jump the clock forward so a label an earlier test dismissed
// does not make this test's delay vacuous.
beforeEach(() => {
  vi.setSystemTime(Date.now() + 60_000);
  ({ detach, scroller, tree } = mount());
  // The pointer sits somewhere: one event that only records its position.
  fireEvent.pointerMove(tree, newPosition());
  clipped = addRow(tree, "a very long name.md", { clipped: true });
  clipped2 = addRow(tree, "another long name.md", { clipped: true });
  fits = addRow(tree, "short.md");
  searchInput = document.createElement("input");
  tree.append(searchInput);
  elsewhere = document.createElement("div");
  scroller.after(elsewhere);
  owned.push(elsewhere);
});

afterEach(() => {
  detach();
  for (const el of owned.splice(0)) el.remove();
  vi.restoreAllMocks();
});

describe("attachFileTreeNameLabels", () => {
  it("labels a clipped row with its full name after the delay, and not a row whose name fits", () => {
    hover(fits);
    rest();
    expect(pills()).toEqual([]);
    hover(clipped); // cold: nothing was showing
    expect(pills()).toEqual([]);
    rest();
    expect(pills()).toEqual(["a very long name.md"]);
    expect(document.querySelector('[role="tooltip"]')?.className).toBe(
      "tooltip tooltip-multiline",
    );
  });

  it("labels a row that was focused while its name fit, when the pointer comes to it once the name is cut", () => {
    fireEvent.focusIn(fits);
    rest();
    expect(pills()).toEqual([]);
    fits.querySelector<HTMLElement>(".file-tree-name")!.dataset.clipped =
      "true";
    hover(fits);
    rest();
    expect(pills()).toEqual(["short.md"]);
  });

  it("measures a row that has nothing to say once, however the pointer moves on it", () => {
    detach();
    const measured = vi.fn(isClipped);
    detach = attachFileTreeNameLabels(tree, { isClipped: measured });
    fireEvent.pointerMove(tree, newPosition()); // the pointer sits somewhere
    hover(fits);
    expect(measured).toHaveBeenCalledTimes(1);
    hover(fits);
    fireEvent.pointerMove(fits, newPosition());
    expect(measured).toHaveBeenCalledTimes(1);
    hover(clipped); // another row is measured
    expect(measured).toHaveBeenCalledTimes(2);
  });

  it("does not name the row for assistive tech", () => {
    hover(clipped);
    rest();
    expect(pills()).toHaveLength(1);
    expect(clipped.hasAttribute("aria-label")).toBe(false);
    expect(clipped.hasAttribute("title")).toBe(false);
  });

  it("re-titles at once as the pointer moves down the rows", () => {
    hover(clipped);
    rest();
    hover(clipped2);
    expect(pills()).toEqual(["another long name.md"]);
  });

  it("hides when the pointer moves to a part of the tree that is not a row, or leaves the tree", () => {
    hover(clipped);
    rest();
    hover(tree);
    expect(pills()).toEqual([]);
    hover(clipped); // warm
    expect(pills()).toHaveLength(1);
    fireEvent.pointerLeave(tree);
    expect(pills()).toEqual([]);
  });

  it("hides on press, and stays away while a button is held and until the pointer leaves the row", () => {
    hover(clipped);
    rest();
    fireEvent.pointerDown(clipped);
    expect(pills()).toEqual([]);
    hover(clipped2, { buttons: 1 }); // dragging across another row
    rest();
    expect(pills()).toEqual([]);
    hover(clipped.querySelector(".file-tree-name")!, {
      buttons: 0,
    });
    rest();
    expect(pills()).toEqual([]); // released, still on the pressed row
    hover(clipped2);
    rest();
    expect(pills()).toEqual(["another long name.md"]);
  });

  it("a press's own focus brings no label; an arrow key's focus does", () => {
    fireEvent.pointerDown(clipped);
    fireEvent.focusIn(clipped);
    rest(); // `rest` also runs the task that drops the press guard
    expect(pills()).toEqual([]);
    fireEvent.focusIn(clipped2);
    rest();
    expect(pills()).toEqual(["another long name.md"]);
    fireEvent.focusOut(clipped2);
    expect(pills()).toEqual([]);
  });

  it("keeps the pressed row when its click moves focus to the tree", () => {
    hover(clipped);
    rest();
    expect(pills()).toEqual(["a very long name.md"]);
    fireEvent.pointerDown(clipped);
    fireEvent.focusIn(clipped);
    rest(); // drops the press guard
    fireEvent.focusIn(tree); // the row's click handler focuses the tree container
    hover(clipped.querySelector(".file-tree-name")!);
    rest();
    expect(pills()).toEqual([]); // still the pressed row
    hover(clipped2);
    rest();
    expect(pills()).toEqual(["another long name.md"]);
  });

  it("a pointer label goes away on a scroll of what holds the row, and ignores other scrolls", () => {
    hover(clipped);
    rest();
    fireEvent.scroll(elsewhere); // a sibling of the scroller
    expect(pills()).toHaveLength(1);
    fireEvent.scroll(scroller);
    expect(pills()).toEqual([]);
  });

  it("a focus label survives the scroll its own arrow key caused", () => {
    place(scroller, 0, 600);
    place(clipped, 300, 320);
    fireEvent.focusIn(clipped);
    fireEvent.scroll(scroller); // arrives while the delay is still running
    rest();
    expect(pills()).toHaveLength(1);
    fireEvent.scroll(scroller); // and again once it shows
    expect(pills()).toHaveLength(1);
  });

  it("a focus label goes when its row is scrolled out of the scroller", () => {
    place(scroller, 0, 600);
    place(clipped, 300, 320);
    fireEvent.focusIn(clipped);
    rest();
    expect(pills()).toHaveLength(1);
    place(clipped, -40, -20);
    fireEvent.scroll(scroller);
    expect(pills()).toEqual([]);
  });

  it("puts the plugin lines under the name, and labels a decorated row whose name fits", () => {
    hover(addRow(tree, "long.md", { clipped: true, decoration: "A: 1\nB: 2" }));
    rest();
    expect(pills()).toEqual(["long.md\nA: 1\nB: 2"]);
    hover(addRow(tree, "short.md", { decoration: "A: 1" }));
    expect(pills()).toEqual(["A: 1"]);
  });

  it("labels a filter result with its name and path when it is cut, and not when it fits", () => {
    hover(addResult(tree, "b.md", "notes/b.md", false));
    rest();
    expect(pills()).toEqual([]);
    hover(addResult(tree, "a.md", "notes/deep/a.md", true));
    rest();
    expect(pills()).toEqual(["a.md\nnotes/deep/a.md"]);
  });

  it("labels a root-level filter result with its name once", () => {
    hover(addResult(tree, "a long root name.md", "a long root name.md", true));
    rest();
    expect(pills()).toEqual(["a long root name.md"]);
  });

  it("shows nothing for a row that holds a rename input", () => {
    const row = addRow(tree, "long.md", {
      clipped: true,
      decoration: "A: 1",
    });
    row.querySelector(".file-tree-name")?.replaceWith(
      Object.assign(document.createElement("input"), {
        className: "file-tree-rename-input",
      }),
    );
    hover(row);
    rest();
    expect(pills()).toEqual([]);
    hover(clipped);
    rest(); // the controller is alive
    expect(pills()).toHaveLength(1);
  });

  it("hides when its row starts renaming", async () => {
    hover(clipped);
    rest();
    expect(pills()).toHaveLength(1);
    clipped.querySelector(".file-tree-name")?.replaceWith(
      Object.assign(document.createElement("input"), {
        className: "file-tree-rename-input",
      }),
    );
    await vi.waitFor(() => expect(pills()).toEqual([]));
  });

  it("hides when its row leaves the document", async () => {
    hover(clipped);
    rest();
    expect(pills()).toHaveLength(1);
    clipped.remove();
    await vi.waitFor(() => expect(pills()).toEqual([]));
  });

  it("hides when focus moves to an input in the tree", () => {
    fireEvent.focusIn(clipped);
    rest();
    expect(pills()).toHaveLength(1);
    fireEvent.focusIn(searchInput); // an <input> appended to the tree
    expect(pills()).toEqual([]);
  });

  it("Escape hides it until the pointer comes back to the row", () => {
    hover(clipped);
    rest();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(pills()).toEqual([]);
    hover(clipped.querySelector(".file-tree-name")!);
    rest();
    expect(pills()).toEqual([]); // still the same row
    hover(fits);
    hover(clipped);
    rest();
    expect(pills()).toHaveLength(1);
  });

  it("shares the one pill with attachTooltip", () => {
    const button = document.body.appendChild(document.createElement("button"));
    const detachButton = attachTooltip(button, { label: () => "New File" });
    hover(clipped);
    rest();
    expect(pills()).toEqual(["a very long name.md"]);
    fireEvent.pointerEnter(button);
    rest(); // cold: the row's pill is still up, nothing has hidden
    expect(pills()).toEqual(["New File"]); // the button's pill evicted the row's
    detachButton();
    button.remove();
  });

  it("takes its pill and its listeners away on detach", () => {
    hover(clipped);
    rest();
    expect(pills()).toHaveLength(1);
    detach();
    expect(pills()).toEqual([]);
    hover(clipped2);
    rest();
    expect(pills()).toEqual([]);
    fireEvent.pointerMove(clipped2, newPosition());
    rest();
    expect(pills()).toEqual([]);
  });

  it("removes the document scroll listener it added, on detach", () => {
    const added = vi.spyOn(document, "addEventListener");
    const removed = vi.spyOn(document, "removeEventListener");
    hover(clipped);
    rest();
    expect(pills()).toHaveLength(1);
    detach();
    // Each scroll registration as [listener, capture], in call order.
    const scrolls = (calls: unknown[][]): unknown[][] =>
      calls.filter(([type]) => type === "scroll").map((c) => [c[1], c[2]]);
    expect(scrolls(added.mock.calls)).toHaveLength(1);
    expect(scrolls(removed.mock.calls)).toEqual(scrolls(added.mock.calls));
  });

  it("keeps the focus label when a row slides under a resting pointer", () => {
    const resting = newPosition();
    fireEvent.pointerMove(tree, resting);
    fireEvent.focusIn(clipped);
    rest();
    expect(pills()).toEqual(["a very long name.md"]);
    fireEvent.pointerOver(clipped2, resting);
    fireEvent.pointerMove(clipped2, resting);
    rest();
    expect(pills()).toEqual(["a very long name.md"]);
    fireEvent.pointerOver(clipped2, newPosition());
    expect(pills()).toEqual(["another long name.md"]);
  });

  it("does not label the row that slides under a resting pointer after a scroll", () => {
    hover(clipped);
    rest();
    expect(pills()).toEqual(["a very long name.md"]);
    const still = newPosition();
    fireEvent.pointerMove(clipped, still);
    fireEvent.scroll(scroller);
    expect(pills()).toEqual([]);
    fireEvent.pointerOver(clipped2, still);
    fireEvent.pointerMove(clipped2, still);
    rest();
    expect(pills()).toEqual([]);
    fireEvent.pointerMove(clipped2, newPosition());
    rest();
    expect(pills()).toEqual(["another long name.md"]);
  });

  it("takes the first pointer event as the pointer's position only", () => {
    detach();
    ({ detach, scroller, tree } = mount());
    const row = addRow(tree, "a very long name.md", { clipped: true });
    fireEvent.pointerOver(row, newPosition());
    rest();
    expect(pills()).toEqual([]);
    fireEvent.pointerMove(row, newPosition());
    rest();
    expect(pills()).toEqual(["a very long name.md"]);
  });

  /** A viewport of `width` x 480, the row at x 48 and y 27 (259x23), and a 340x40 pill. */
  function crowd(row: HTMLElement, width: number, y = 27): void {
    vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(
      width,
    );
    vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(
      480,
    );
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(340);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(40);
    vi.spyOn(row, "getBoundingClientRect").mockReturnValue(
      new DOMRect(48, y, 259, 23),
    );
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 340, 40),
    );
  }

  const transform = async (): Promise<string> => {
    rest();
    const pill = document.querySelector<HTMLElement>('[role="tooltip"]')!;
    await vi.waitFor(() => expect(pill.style.opacity).toBe("1"));
    return pill.style.transform;
  };

  describe("placement", () => {
    it("goes under the row when the viewport has no room beside it", async () => {
      crowd(clipped, 640);
      hover(clipped);
      expect(await transform()).toBe("translate3d(48px, 58px, 0px)");
    });

    it("goes beside the row, 8px from its right edge, when the viewport has room", async () => {
      crowd(clipped, 1000);
      hover(clipped);
      expect(await transform()).toMatch(/^translate3d\(315px, /);
    });

    it("stays beside a row at the bottom edge when the viewport has room", async () => {
      crowd(clipped, 1000, 457);
      hover(clipped);
      expect(await transform()).toBe("translate3d(315px, 432px, 0px)");
    });
  });

  // A label that is up was placed when it appeared and on scroll only. jsdom has no ResizeObserver and
  // no layout, so the two observers floating-ui's `autoUpdate` builds are fakes here, and `fire()` is
  // the browser reporting to one of them; the window's `resize` is the real event.
  describe("after a layout change", () => {
    class FakeIntersectionObserver {
      static instances: FakeIntersectionObserver[] = [];
      readonly observed = new Set<Element>();
      constructor(private readonly callback: IntersectionObserverCallback) {
        FakeIntersectionObserver.instances.push(this);
      }
      disconnect(): void {
        this.observed.clear();
      }
      fire(): void {
        const entries = [...this.observed].map(
          (target) =>
            ({ intersectionRatio: 0, target }) as IntersectionObserverEntry,
        );
        this.callback(entries, this as unknown as IntersectionObserver);
      }
      observe(el: Element): void {
        this.observed.add(el);
      }
      takeRecords(): IntersectionObserverEntry[] {
        return [];
      }
      unobserve(el: Element): void {
        this.observed.delete(el);
      }
    }

    class FakeResizeObserver {
      static instances: FakeResizeObserver[] = [];
      readonly observed = new Set<Element>();
      constructor(private readonly callback: ResizeObserverCallback) {
        FakeResizeObserver.instances.push(this);
      }
      disconnect(): void {
        this.observed.clear();
      }
      fire(): void {
        const entries = [...this.observed].map(
          (target) => ({ target }) as ResizeObserverEntry,
        );
        this.callback(entries, this as unknown as ResizeObserver);
      }
      observe(el: Element): void {
        this.observed.add(el);
      }
      unobserve(el: Element): void {
        this.observed.delete(el);
      }
    }

    beforeEach(() => {
      FakeIntersectionObserver.instances = [];
      FakeResizeObserver.instances = [];
      vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
      vi.stubGlobal("ResizeObserver", FakeResizeObserver);
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    /** The observers of one kind that watch `el` now. */
    const watching = <T extends { observed: Set<Element> }>(
      all: T[],
      el: Element,
    ): T[] => all.filter((o) => o.observed.has(el));

    /** Give `row` another box: `width` wide and 23 high at (`x`, `y`). */
    const box = (
      row: HTMLElement,
      x: number,
      y: number,
      width: number,
    ): void => {
      vi.spyOn(row, "getBoundingClientRect").mockReturnValue(
        new DOMRect(x, y, width, 23),
      );
    };

    /** The controller reads a report once the reporter has returned — a microtask later. */
    const read = (): Promise<void> => Promise.resolve();

    /** The browser reporting that `row` is no longer where its position observer was built for. */
    const moved = async (row: HTMLElement): Promise<void> => {
      for (const o of watching(FakeIntersectionObserver.instances, row)) {
        o.fire();
      }
      await read();
    };

    /** The browser reporting that `row`'s box changed size. */
    const resized = async (row: HTMLElement): Promise<void> => {
      for (const o of watching(FakeResizeObserver.instances, row)) o.fire();
      await read();
    };

    const windowResized = async (): Promise<void> => {
      fireEvent(window, new Event("resize"));
      await read();
    };

    const placedAt = async (where: string): Promise<void> => {
      await vi.waitFor(() =>
        expect(
          document.querySelector<HTMLElement>('[role="tooltip"]')?.style
            .transform,
        ).toBe(where),
      );
    };

    /** A row whose name is cut and that a plugin marked, focused by an arrow key. */
    const focusDecorated = (): { name: HTMLElement; row: HTMLElement } => {
      const row = addRow(tree, "long.md", {
        clipped: true,
        decoration: "A: 1",
      });
      crowd(row, 1000);
      fireEvent.focusIn(row);
      return { name: row.querySelector<HTMLElement>(".file-tree-name")!, row };
    };

    it("puts a focus label under its row when the window becomes too narrow to hold it beside", async () => {
      crowd(clipped, 1000);
      fireEvent.focusIn(clipped);
      expect(await transform()).toBe("translate3d(315px, 19px, 0px)");
      vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(
        640,
      );
      await windowResized();
      await placedAt("translate3d(48px, 58px, 0px)");
    });

    it("moves a focus label down with its row when rows above push the row down", async () => {
      crowd(clipped, 1000);
      fireEvent.focusIn(clipped);
      expect(await transform()).toBe("translate3d(315px, 19px, 0px)");
      const pill = document.querySelector('[role="tooltip"]');
      box(clipped, 48, 50, 259);
      await moved(clipped);
      await placedAt("translate3d(315px, 42px, 0px)");
      expect(document.querySelector('[role="tooltip"]')).toBe(pill); // moved, not made again
    });

    it("moves a focus label back when its row returns to where it was", async () => {
      crowd(clipped, 1000);
      fireEvent.focusIn(clipped);
      expect(await transform()).toBe("translate3d(315px, 19px, 0px)");
      box(clipped, 48, 50, 259);
      await moved(clipped);
      await placedAt("translate3d(315px, 42px, 0px)");
      box(clipped, 48, 27, 259);
      await moved(clipped);
      await placedAt("translate3d(315px, 19px, 0px)");
    });

    it("moves a focus label out with the row's right edge when the row gets wider", async () => {
      crowd(clipped, 1000);
      fireEvent.focusIn(clipped);
      expect(await transform()).toBe("translate3d(315px, 19px, 0px)");
      box(clipped, 48, 27, 400);
      await resized(clipped);
      await placedAt("translate3d(456px, 19px, 0px)");
    });

    it("takes a pointer label away when its row moves, and keeps it through a report of no change", async () => {
      crowd(clipped, 1000);
      hover(clipped);
      rest();
      expect(pills()).toHaveLength(1);
      await windowResized(); // the row and the window are as they were
      await resized(clipped);
      expect(pills()).toHaveLength(1);
      box(clipped, 48, 50, 259);
      await moved(clipped);
      expect(pills()).toEqual([]);
    });

    it("takes a pointer label away when the window changes size around a row that stayed", async () => {
      crowd(clipped, 1000);
      hover(clipped);
      rest();
      expect(pills()).toHaveLength(1);
      vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(
        400,
      );
      await windowResized();
      expect(pills()).toEqual([]);
    });

    it("takes a focus label away when its name comes to fit", async () => {
      crowd(clipped, 1000);
      fireEvent.focusIn(clipped);
      rest();
      expect(pills()).toHaveLength(1);
      delete clipped.querySelector<HTMLElement>(".file-tree-name")!.dataset
        .clipped;
      box(clipped, 48, 27, 400);
      await resized(clipped);
      expect(pills()).toEqual([]);
    });

    it("keeps the plugin line alone when a marked row's name comes to fit", async () => {
      const { name, row } = focusDecorated();
      rest();
      expect(pills()).toEqual(["long.md\nA: 1"]);
      delete name.dataset.clipped;
      box(row, 48, 27, 400);
      await resized(row);
      expect(pills()).toEqual(["A: 1"]);
    });

    it("a focus label whose words changed still follows its row", async () => {
      const { name, row } = focusDecorated();
      rest();
      delete name.dataset.clipped;
      box(row, 48, 27, 400);
      await resized(row);
      expect(pills()).toEqual(["A: 1"]);
      box(row, 48, 50, 400);
      await moved(row);
      expect(pills()).toEqual(["A: 1"]);
      await placedAt("translate3d(456px, 42px, 0px)");
    });

    it("changes a focus label's words without building its watch again", async () => {
      const { name, row } = focusDecorated();
      rest();
      const built = FakeResizeObserver.instances.length;
      delete name.dataset.clipped;
      box(row, 48, 27, 400);
      await resized(row);
      expect(pills()).toEqual(["A: 1"]);
      expect(FakeResizeObserver.instances).toHaveLength(built);
      expect(watching(FakeResizeObserver.instances, row)).toHaveLength(1);
    });

    it("labels the row again when the pointer comes to it after its focus label went because the name fit", async () => {
      crowd(clipped, 1000);
      fireEvent.focusIn(clipped);
      rest();
      const name = clipped.querySelector<HTMLElement>(".file-tree-name")!;
      delete name.dataset.clipped;
      box(clipped, 48, 27, 400);
      await resized(clipped);
      expect(pills()).toEqual([]);
      name.dataset.clipped = "true"; // narrowed back
      hover(clipped);
      rest();
      expect(pills()).toEqual(["a very long name.md"]);
    });

    it("does not bring back a focus label that Escape closed", async () => {
      const { name, row } = focusDecorated();
      rest();
      expect(pills()).toEqual(["long.md\nA: 1"]);
      fireEvent.keyDown(document, { key: "Escape" });
      expect(pills()).toEqual([]);
      delete name.dataset.clipped;
      box(row, 48, 27, 400);
      await resized(row);
      expect(pills()).toEqual([]);
    });

    it("does not let the row a press closed be labelled again by a small move on it", async () => {
      crowd(clipped, 1000);
      hover(clipped);
      rest();
      expect(pills()).toHaveLength(1);
      fireEvent.pointerDown(clipped, { buttons: 1 });
      vi.advanceTimersByTime(0); // the press is over
      expect(pills()).toEqual([]);
      box(clipped, 48, 27, 400);
      await resized(clipped);
      hover(clipped, newPosition());
      rest();
      expect(pills()).toEqual([]);
    });

    it("a label still waiting out the delay appears with the words that are true by then", async () => {
      const { name, row } = focusDecorated(); // cold: nothing shows yet
      expect(pills()).toEqual([]);
      delete name.dataset.clipped;
      box(row, 48, 27, 400);
      await resized(row);
      rest();
      expect(pills()).toEqual(["A: 1"]);
    });

    it("a pointer label still waiting out the delay never appears once its row has moved", async () => {
      crowd(clipped, 1000);
      hover(clipped); // cold
      box(clipped, 48, 50, 259);
      await moved(clipped);
      rest();
      expect(pills()).toEqual([]);
    });

    it("takes a focus label away when its row is pushed out of the box that scrolls it", async () => {
      scroller.style.overflowY = "auto";
      crowd(clipped, 1000, 300);
      vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(
        2000,
      );
      place(scroller, 0, 600);
      fireEvent.focusIn(clipped);
      rest();
      expect(pills()).toHaveLength(1);
      box(clipped, 48, 400, 259);
      await moved(clipped);
      expect(pills()).toHaveLength(1); // still inside the scroller
      box(clipped, 48, 620, 259);
      await moved(clipped);
      expect(pills()).toEqual([]);
    });

    it("takes a focus label away when its row is pushed below the window", async () => {
      crowd(clipped, 1000);
      fireEvent.focusIn(clipped);
      rest();
      expect(pills()).toHaveLength(1);
      box(clipped, 48, 480, 259);
      await moved(clipped);
      expect(pills()).toEqual([]);
    });

    it("does not watch a row that has nothing to say", () => {
      const added = vi.spyOn(window, "addEventListener");
      crowd(fits, 1000);
      hover(fits);
      rest();
      expect(pills()).toEqual([]);
      expect(watching(FakeResizeObserver.instances, fits)).toEqual([]);
      expect(watching(FakeIntersectionObserver.instances, fits)).toEqual([]);
      expect(added.mock.calls.filter(([type]) => type === "resize")).toEqual(
        [],
      );
      hover(clipped, newPosition()); // the same reading finds a watcher on a row that has a label
      expect(watching(FakeResizeObserver.instances, clipped)).toHaveLength(1);
    });

    it("reads nothing from a report that was still queued when the tree let go", async () => {
      crowd(clipped, 1000);
      fireEvent.focusIn(clipped);
      rest();
      expect(pills()).toHaveLength(1);
      box(clipped, 48, 50, 259);
      for (const o of watching(FakeIntersectionObserver.instances, clipped)) {
        o.fire();
      }
      detach();
      await read();
      expect(pills()).toEqual([]);
      expect(watching(FakeIntersectionObserver.instances, clipped)).toEqual([]);
    });

    it("stops watching the row and the window when the label goes", () => {
      const added = vi.spyOn(window, "addEventListener");
      const removed = vi.spyOn(window, "removeEventListener");
      const resizes = (calls: unknown[][]): unknown[] =>
        calls.filter(([type]) => type === "resize").map((c) => c[1]);
      crowd(clipped, 1000);
      hover(clipped);
      rest();
      expect(watching(FakeResizeObserver.instances, clipped)).toHaveLength(1);
      expect(
        watching(FakeIntersectionObserver.instances, clipped),
      ).toHaveLength(1);
      expect(resizes(added.mock.calls).length).toBeGreaterThan(0);
      fireEvent.pointerLeave(tree);
      expect(watching(FakeResizeObserver.instances, clipped)).toEqual([]);
      expect(watching(FakeIntersectionObserver.instances, clipped)).toEqual([]);
      expect(resizes(removed.mock.calls)).toEqual(resizes(added.mock.calls));
    });

    // floating-ui builds its next position observer AFTER it reports a move (`observeMove`'s
    // `refresh`, read in 1.8.0). A label that stopped its watch inside the report would leave that
    // observer on the row.
    it("leaves no observer on a row whose label a position report took away", async () => {
      crowd(clipped, 1000);
      hover(clipped);
      rest();
      box(clipped, 48, 50, 259);
      await moved(clipped);
      expect(pills()).toEqual([]);
      expect(watching(FakeIntersectionObserver.instances, clipped)).toEqual([]);
    });

    it("asks the box that scrolls the row for no scroll or resize events", () => {
      const onDocument = vi.spyOn(document, "addEventListener");
      scroller.style.overflowY = "auto";
      const onScroller = vi.spyOn(scroller, "addEventListener");
      crowd(clipped, 1000);
      hover(clipped);
      expect(
        onDocument.mock.calls.filter(([type]) => type === "scroll"),
      ).toHaveLength(1); // the controller's own, which is how it hears that box scroll
      expect(onScroller.mock.calls).toEqual([]);
    });
  });
});
