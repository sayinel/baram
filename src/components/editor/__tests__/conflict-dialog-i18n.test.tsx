// §3.6 The conflict dialog and the merge view render in the app's language.
//
// Both hardcoded their text: the dialog in English, the merge view's side buttons in Korean, so
// one of the two was in the wrong language under either locale, and a Korean doc describing them
// had to quote English button names. The scan is `i18n/__tests__/prose-scanner.ts`, which reports
// Hangul as well as English.
import type { MergeResult } from "../../../ipc/types";

import { render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";

import { scanForProse } from "../../../i18n/__tests__/prose-scanner";
import en from "../../../i18n/en.json";
import ko from "../../../i18n/ko.json";
import { useSettingsStore } from "../../../stores/settings/store";
import { ConflictModal } from "../ConflictModal";
import { MergeView } from "../MergeView";

const KEYS = new Set(Object.keys(en));

const FILES = [
  "src/components/editor/ConflictModal.tsx",
  "src/components/editor/MergeView.tsx",
];

/** Literals that are neither prose nor a form worth a rule. Named, so each is a choice. */
const ALLOWED = new Set([
  "merge-change merge-change-", // className prefix: `merge-change-${tone}`
]);

describe("no conflict dialog or merge view file hardcodes user-facing text", () => {
  it("read both files, so the scan below is not empty", () => {
    for (const file of FILES) {
      expect(readFileSync(file, "utf8").length).toBeGreaterThan(1000);
    }
  });

  it.each(FILES)("%s", (file) => {
    expect(scanForProse(readFileSync(file, "utf8"), KEYS, ALLOWED)).toEqual({
      children: [],
      literals: [],
    });
  });
});

/**
 * The scan finds string literals and JSX text that stands alone between two tags. It does not see
 * text that shares an element with a `{…}` expression — the merge view's title written back into the
 * JSX as `Merge — {filePath}` would pass it, and only the Korean render case below would fail. Nor can
 * the scan prove the keys that replaced the text resolve — `t()` returns the key itself for one that
 * exists in neither locale. Matched by key shape, not by `t(`, because the merge view's side labels
 * are keys in a table handed to `t()` later.
 */
function keysAskedFor(source: string): string[] {
  return [...source.matchAll(/"((?:common|conflict)\.[^"]+)"/gu)].map(
    (m) => m[1],
  );
}

describe("every key the two files ask for resolves", () => {
  const asked = FILES.flatMap((file) =>
    keysAskedFor(readFileSync(file, "utf8")),
  );

  it("found the keys, so the checks below are not vacuous", () => {
    expect(asked.length).toBeGreaterThanOrEqual(11);
  });

  it.each([
    ["en", en as Record<string, string>],
    ["ko", ko as Record<string, string>],
  ])("in %s", (_name, locale) => {
    expect(asked.filter((key) => !(key in locale))).toEqual([]);
  });
});

const MERGE: MergeResult = {
  finalNewline: true,
  lineEnding: "\n",
  segments: [{ base: ["a"], external: ["b"], kind: "conflict", local: ["c"] }],
};

const noop = () => {};

describe.each([
  ["en", en as Record<string, string>],
  ["ko", ko as Record<string, string>],
] as const)("in %s", (locale, table) => {
  afterEach(() => {
    useSettingsStore.setState({ locale: "en" });
  });

  it("the dialog names the file in bold inside the translated sentence", () => {
    useSettingsStore.setState({ locale });
    render(
      <ConflictModal
        filePath="/v/note.md"
        onKeepLocal={noop}
        onMerge={noop}
        onReload={noop}
      />,
    );

    // The literals, not the keys: a missing key would render the key itself and still match a
    // check that only asks whether `t()` was called.
    expect(
      screen.getByRole("heading", { name: table["conflict.dialog.title"] }),
    ).toBeTruthy();
    for (const key of [
      "conflict.dialog.reload",
      "conflict.dialog.keepLocal",
      "conflict.dialog.merge",
    ]) {
      expect(screen.getByRole("button", { name: table[key] })).toBeTruthy();
    }
    const message = document.querySelector(".conflict-modal-message");
    expect(message?.querySelector("strong")?.textContent).toBe("note.md");
    expect(message?.textContent).toBe(
      table["conflict.dialog.modified"].replace("{name}", "note.md") +
        table["conflict.dialog.question"],
    );
  });

  it("the merge view labels its title, actions and sides", () => {
    useSettingsStore.setState({ locale });
    render(
      <MergeView
        filePath="/v/note.md"
        merge={MERGE}
        onApply={noop}
        onCancel={noop}
      />,
    );

    expect(
      screen.getByText(
        table["conflict.mergeView.title"].replace("{path}", "/v/note.md"),
      ),
    ).toBeTruthy();
    for (const key of [
      "conflict.mergeView.apply",
      "common.cancel",
      "conflict.mergeView.local",
      "conflict.mergeView.external",
      "conflict.mergeView.both",
    ]) {
      expect(screen.getByRole("button", { name: table[key] })).toBeTruthy();
    }
  });
});
