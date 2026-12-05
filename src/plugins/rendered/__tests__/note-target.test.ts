// §394 spec 0080 D2–D4 — the pure reader of the destination a `data-note` element carries.

import { describe, expect, it } from "vitest";

import { noteTargetOf } from "../note-target";

const attrs = (o: Record<string, string>) => (n: string) => o[n] ?? null;

describe("noteTargetOf", () => {
  /** What fails this: reversing the precedence block > heading > line. */
  it("prefers data-block, then data-heading, then data-line", () => {
    const all = {
      "data-block": "abc",
      "data-heading": "Intro",
      "data-line": "12",
    };
    expect(noteTargetOf(attrs(all))).toEqual({ kind: "blockId", value: "abc" });
    expect(
      noteTargetOf(attrs({ "data-heading": "Intro", "data-line": "12" })),
    ).toEqual({ kind: "heading", value: "Intro" });
    expect(noteTargetOf(attrs({ "data-line": "12" }))).toEqual({
      kind: "line",
      value: 12,
    });
  });

  /** What fails this: stopping at the first attribute that is present but fails its check (D4). */
  it("falls through an attribute that fails its check to the next one", () => {
    expect(
      noteTargetOf(
        attrs({
          "data-block": "bad id!",
          "data-heading": "Intro",
          "data-line": "7",
        }),
      ),
    ).toEqual({ kind: "heading", value: "Intro" });
    expect(
      noteTargetOf(attrs({ "data-block": "bad id!", "data-line": "7" })),
    ).toEqual({ kind: "line", value: 7 });
    expect(
      noteTargetOf(attrs({ "data-heading": "", "data-line": "3" })),
    ).toEqual({ kind: "line", value: 3 });
    expect(
      noteTargetOf(attrs({ "data-heading": "x".repeat(65), "data-line": "3" })),
    ).toEqual({ kind: "line", value: 3 });
  });

  /** What fails this: reading data-line loosely with `Number()` or `parseInt`. */
  it("reads data-line as a decimal integer from 1 to 9999999 and nothing else", () => {
    for (const bad of [
      "0",
      "-1",
      "+3",
      "3.0",
      "1e3",
      " 3",
      "03",
      "12345678",
      "",
    ]) {
      expect(noteTargetOf(attrs({ "data-line": bad })), bad).toBeNull();
    }
    expect(noteTargetOf(attrs({ "data-line": "1" }))).toEqual({
      kind: "line",
      value: 1,
    });
    expect(noteTargetOf(attrs({ "data-line": "9999999" }))).toEqual({
      kind: "line",
      value: 9999999,
    });
  });

  /** What fails this: an off-by-one in the heading length bound (64 allowed, 65 refused above). */
  it("takes a heading up to 64 characters", () => {
    expect(noteTargetOf(attrs({ "data-heading": "x".repeat(64) }))).toEqual({
      kind: "heading",
      value: "x".repeat(64),
    });
  });

  /** What fails this: returning a target (or throwing) when no destination attribute exists. */
  it("returns null when no destination attribute is present", () => {
    expect(noteTargetOf(attrs({}))).toBeNull();
  });
});
