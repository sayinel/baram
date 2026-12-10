import { afterEach, describe, expect, it, vi } from "vitest";

import { isTextClipped } from "../text-clipped";

afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

/** A span whose text measures `content` px wide inside a border box of `box` px. */
function span(
  content: number,
  box: number,
  style: Partial<CSSStyleDeclaration> = {},
): HTMLElement {
  const el = document.createElement("span");
  el.textContent = "name";
  Object.assign(el.style, style);
  document.body.append(el);
  vi.spyOn(el, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, box, 16),
  );
  vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, content, 16),
  );
  return el;
}

describe("isTextClipped", () => {
  it("is clipped when the text is wider than the box", () => {
    expect(isTextClipped(span(240, 200))).toBe(true);
  });
  it("is not clipped when the text fits, or exactly fills the box", () => {
    expect(isTextClipped(span(180, 200))).toBe(false);
    expect(isTextClipped(span(200, 200))).toBe(false);
  });
  it("is clipped by less than a pixel — where the integer widths agree", () => {
    expect(isTextClipped(span(200.00012, 200))).toBe(true);
  });
  it("takes padding and border out of the box", () => {
    // The box's content width is 200 − 8 − 8 − 1 − 1 = 182. The 183 case is clipped only when both
    // borders are counted: ignoring either border raises the threshold to 183 or 184, so 183 is not clipped.
    const style = {
      borderLeft: "1px solid",
      borderRight: "1px solid",
      paddingLeft: "8px",
      paddingRight: "8px",
    };
    expect(isTextClipped(span(190, 200, style))).toBe(true);
    expect(isTextClipped(span(183, 200, style))).toBe(true);
    expect(isTextClipped(span(182, 200, style))).toBe(false);
  });
  it("sees a clipped block inside the element", () => {
    // The filter result's shape: the name fits, the path block inside it is cut. Every character
    // measures 10px here, so only a range that also covers the inner block is wider than the box.
    const el = document.createElement("span");
    el.append(
      "b.md",
      Object.assign(document.createElement("span"), {
        textContent: "notes/deep/path",
      }),
    );
    document.body.append(el);
    vi.spyOn(el, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 100, 16),
    );
    vi.spyOn(Range.prototype, "getBoundingClientRect").mockImplementation(
      function (this: Range) {
        return new DOMRect(0, 0, this.toString().length * 10, 16);
      },
    );
    const nameOnly = document.createRange();
    nameOnly.selectNodeContents(el.firstChild as Node);
    expect(nameOnly.getBoundingClientRect().width).toBe(40); // the name alone fits the 100px box
    expect(isTextClipped(el)).toBe(true);
  });
});
