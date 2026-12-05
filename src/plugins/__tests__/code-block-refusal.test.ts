import type { CodeBlockRefusalCode } from "../types";

// §394 spec 0081 D9 — the code block refusal codes: the union and the runtime list must not drift.
import { describe, expect, it } from "vitest";

import { isCodeBlockRefusalCode } from "../sandbox/protocol";
import { CODE_BLOCK_REFUSAL_CODES } from "../types";

// A missing or extra key here is a type error, so the union cannot grow without this file.
const all: Record<CodeBlockRefusalCode, true> = {
  "block-changed": true,
  "block-expired": true,
  "not-editable": true,
  "other-document": true,
  "surface-blocked": true,
};

describe("code block refusal codes", () => {
  it("the runtime list is exactly the union", () => {
    expect(Object.keys(all).sort()).toEqual(
      [...CODE_BLOCK_REFUSAL_CODES].sort(),
    );
  });

  /** What fails this: a judge that reads the editor's list — it would take `ref-unknown`. */
  it("isCodeBlockRefusalCode accepts each code and nothing else", () => {
    for (const code of CODE_BLOCK_REFUSAL_CODES) {
      expect(isCodeBlockRefusalCode(code)).toBe(true);
    }
    expect(isCodeBlockRefusalCode("ref-unknown")).toBe(false);
    expect(isCodeBlockRefusalCode("nope")).toBe(false);
    expect(isCodeBlockRefusalCode(undefined)).toBe(false);
    expect(isCodeBlockRefusalCode(42)).toBe(false);
  });
});
