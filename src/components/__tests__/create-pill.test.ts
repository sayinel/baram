// §4.3 — `createPill`: one imperative hover-label pill, driven by hand.
import type { Pill } from "../tooltip-core";
import type { Placement } from "@floating-ui/dom";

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

import { createPill, SHOW_DELAY_MS } from "../tooltip-core";

const pills = (): HTMLElement[] => [
  ...document.querySelectorAll<HTMLElement>('[role="tooltip"]'),
];

describe("createPill", () => {
  let pill: Pill;
  let a: HTMLElement;
  let b: HTMLElement;

  beforeAll(() => {
    vi.useFakeTimers();
  });

  afterAll(() => {
    vi.useRealTimers();
  });

  beforeEach(() => {
    // Leave any warm window an earlier test started.
    vi.setSystemTime(Date.now() + 60_000);
    pill = createPill();
    a = document.createElement("div");
    b = document.createElement("div");
    document.body.append(a, b);
  });

  afterEach(() => {
    pill.hide();
    a.remove();
    b.remove();
    vi.restoreAllMocks();
  });

  it("says a show is pending only while it waits out the delay", () => {
    expect(pill.isPending()).toBe(false);
    pill.show(a, () => "full name.md");
    expect(pill.isPending()).toBe(true);
    vi.advanceTimersByTime(SHOW_DELAY_MS);
    expect(pill.isPending()).toBe(false);
    expect(pill.isShowing()).toBe(true);
    pill.show(b, () => "other.md"); // warm: opens at once
    expect(pill.isPending()).toBe(false);
    pill.hide();
    vi.setSystemTime(Date.now() + 60_000); // cold again
    pill.show(a, () => "full name.md");
    expect(pill.isPending()).toBe(true);
    pill.hide();
    expect(pill.isPending()).toBe(false);
  });

  it("waits out the delay, then shows the words with the extra class", () => {
    pill.show(a, () => "full name.md", {
      className: "tooltip-multiline",
      placement: "right",
    });
    expect(pill.isShowing()).toBe(false);
    expect(pills()).toHaveLength(0);
    vi.advanceTimersByTime(SHOW_DELAY_MS);
    expect(pill.isShowing()).toBe(true);
    expect(pills().map((p) => p.textContent)).toEqual(["full name.md"]);
    expect(pills()[0].className).toBe("tooltip tooltip-multiline");
  });

  it("shows nothing for empty words", () => {
    pill.show(a, () => "");
    vi.advanceTimersByTime(SHOW_DELAY_MS);
    expect(pills()).toHaveLength(0);
    expect(pill.isShowing()).toBe(false);
  });

  it("moves to a second anchor at once — one pill, the second words", () => {
    pill.show(a, () => "first");
    vi.advanceTimersByTime(SHOW_DELAY_MS);
    pill.show(b, () => "second");
    expect(pills().map((p) => p.textContent)).toEqual(["second"]);
  });

  it("places the pill again on reposition", async () => {
    let left = 0;
    vi.spyOn(a, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(left, 100, 200, 20),
    );
    pill.show(a, () => "x", { placement: "right" });
    vi.advanceTimersByTime(SHOW_DELAY_MS);
    await vi.waitFor(() => expect(pills()[0].style.opacity).toBe("1"));
    const before = pills()[0].style.transform;
    left = 60;
    pill.reposition();
    await vi.waitFor(() => expect(pills()[0].style.transform).not.toBe(before));
  });

  describe("when nothing fits beside the anchor", () => {
    const fallbackPlacements: Placement[] = [
      "left",
      "bottom-start",
      "top-start",
    ];

    /** A 640x480 viewport, the anchor at x 48 and y 27 (259x23), and a 340x40 pill. */
    function crowd(anchor: HTMLElement, anchorX: () => number): void {
      vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(
        640,
      );
      vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(
        480,
      );
      vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(
        340,
      );
      vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(
        40,
      );
      vi.spyOn(anchor, "getBoundingClientRect").mockImplementation(
        () => new DOMRect(anchorX(), 27, 259, 23),
      );
      vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
        () => new DOMRect(0, 0, 340, 40),
      );
    }

    const shown = async (): Promise<string> => {
      vi.advanceTimersByTime(SHOW_DELAY_MS);
      await vi.waitFor(() => expect(pills()[0].style.opacity).toBe("1"));
      return pills()[0].style.transform;
    };

    it("goes under the anchor", async () => {
      crowd(a, () => 48);
      pill.show(a, () => "x", { fallbackPlacements, placement: "right" });
      expect(await shown()).toBe("translate3d(48px, 58px, 0px)");
    });

    it("stays under the anchor after it moves and the pill is placed again", async () => {
      let x = 48;
      crowd(a, () => x);
      pill.show(a, () => "x", { fallbackPlacements, placement: "right" });
      await shown();
      x = 60;
      pill.reposition();
      await vi.waitFor(() =>
        expect(pills()[0].style.transform).toBe("translate3d(60px, 58px, 0px)"),
      );
    });

    it("stays to the right when no fallbacks are given", async () => {
      crowd(a, () => 48);
      pill.show(a, () => "x", { placement: "right" });
      expect(await shown()).toMatch(/^translate3d\(315px, /);
    });
  });

  describe("at the bottom edge", () => {
    const fallbackPlacements: Placement[] = [
      "left",
      "bottom-start",
      "top-start",
    ];

    /** A 480px-high viewport, the anchor at x 48 and y 457 (259x23), and a 340x40 pill. */
    function bottomRow(width: number): void {
      vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(
        width,
      );
      vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(
        480,
      );
      vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(
        340,
      );
      vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(
        40,
      );
      vi.spyOn(a, "getBoundingClientRect").mockReturnValue(
        new DOMRect(48, 457, 259, 23),
      );
      vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(
        new DOMRect(0, 0, 340, 40),
      );
    }

    const shown = async (): Promise<string> => {
      vi.advanceTimersByTime(SHOW_DELAY_MS);
      await vi.waitFor(() => expect(pills()[0].style.opacity).toBe("1"));
      return pills()[0].style.transform;
    };

    it("stays beside the anchor when there is room beside it", async () => {
      bottomRow(1000);
      pill.show(a, () => "x", { fallbackPlacements, placement: "right" });
      expect(await shown()).toBe("translate3d(315px, 432px, 0px)");
    });

    it("goes above the anchor when there is no room beside it", async () => {
      bottomRow(640);
      pill.show(a, () => "x", { fallbackPlacements, placement: "right" });
      expect(await shown()).toBe("translate3d(48px, 409px, 0px)");
    });
  });

  it("hides: the pill leaves and the next show is warm", () => {
    pill.show(a, () => "first");
    vi.advanceTimersByTime(SHOW_DELAY_MS);
    pill.hide();
    expect(pills()).toHaveLength(0);
    pill.show(b, () => "second");
    expect(pills().map((p) => p.textContent)).toEqual(["second"]);
  });
});
