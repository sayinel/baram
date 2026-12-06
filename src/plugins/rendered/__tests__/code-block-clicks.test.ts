// §394 spec 0073 D11 ③ · spec 0081 D2 — a rendered code block's click handlers: a `data-action`
// press becomes an action that carries the clicked block's token and text.
import { afterEach, describe, expect, it, vi } from "vitest";

const { openUrl } = vi.hoisted(() => ({
  openUrl: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl }));
// `dispatchRenderedAction` wrapped in a `vi.fn` that calls the real one, so a row can count its calls.
vi.mock("../code-blocks-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../code-blocks-api")>();
  return {
    ...actual,
    dispatchRenderedAction: vi.fn(actual.dispatchRenderedAction),
  };
});

import type { PluginManifest, RenderedAction } from "../../types";

import { resetPromptGate } from "../../prompt-gate";
import { codeBlockClickHandlers } from "../code-block-clicks";
import {
  __resetCodeBlockRegistry,
  codeBlockRendererFor,
} from "../code-block-registry";
import {
  claimCodeBlocks,
  createCodeBlocksAPI,
  dispatchRenderedAction,
} from "../code-blocks-api";
import { blockEditor, resetBlockEditor } from "./block-editor";

const MANIFEST: PluginManifest = {
  author: "a",
  capabilities: ["codeblocks"],
  contributions: { codeBlocks: [{ lang: "x" }] },
  description: "d",
  engines: { baram: ">=0.7.7" },
  id: "a",
  license: "MIT",
  main: "index.mjs",
  name: "A",
  trust: "trusted",
  version: "1.0.0",
};

afterEach(() => {
  vi.mocked(dispatchRenderedAction).mockClear();
  __resetCodeBlockRegistry();
  resetPromptGate();
  resetBlockEditor();
});

/** The ```x renderer registered by plugin `a`, and the actions its handler receives. */
function registered(): RenderedAction[] {
  const api = createCodeBlocksAPI(
    "a",
    claimCodeBlocks(MANIFEST, "trusted"),
    [],
  );
  api.register("x", async () => ({ html: "<p>x</p>" }));
  const received: RenderedAction[] = [];
  api.onAction((action) => {
    received.push(action);
  });
  return received;
}

describe("codeBlockClickHandlers (spec 0081 D2)", () => {
  /** What fails this: an action without `block`/`source`, or a dispatch that bypasses
   *  `dispatchRenderedAction`. */
  it("turns a click on data-action into an action with the clicked block's token and text", async () => {
    const {
      blocks: [at],
      editor,
    } = blockEditor("```x\nsrc\n```\n");
    const received = registered();
    codeBlockClickHandlers(
      { binding: codeBlockRendererFor("x")!, editor, getPos: () => at },
      () => "X",
    ).action("go");
    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(received[0]).toEqual({
      action: "go",
      block: expect.stringMatching(/^[0-9a-f]{32}$/u),
      context: null,
      lang: "x",
      path: "/v/a.md",
      source: "src",
    });
  });

  /** What fails this: dispatching with no position — the view's node is gone from the document.
   *  The pair is the row above: with a position, the same press dispatches. */
  it("dispatches nothing while the view has no position", async () => {
    const { editor } = blockEditor("```x\nsrc\n```\n");
    const received = registered();
    codeBlockClickHandlers(
      {
        binding: codeBlockRendererFor("x")!,
        editor,
        getPos: () => undefined,
      },
      () => "X",
    ).action("go");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(dispatchRenderedAction).not.toHaveBeenCalled();
    expect(received).toEqual([]);
  });
});
