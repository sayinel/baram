// §4.3 — `createPill`: one imperative hover-label pill, driven by hand.
import type { Pill } from "../tooltip-core";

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

  it("hides: the pill leaves and the next show is warm", () => {
    pill.show(a, () => "first");
    vi.advanceTimersByTime(SHOW_DELAY_MS);
    pill.hide();
    expect(pills()).toHaveLength(0);
    pill.show(b, () => "second");
    expect(pills().map((p) => p.textContent)).toEqual(["second"]);
  });
});
