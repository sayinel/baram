// §394 spec 0073 §4 · D5 · D11 ③ · D17 · §6 — the trusted tier's ctx.codeBlocks and the claim both
// tiers make at load; spec 0081 D2 · D4 — the block token an action carries, and when it ends.
import { afterEach, describe, expect, it, vi } from "vitest";

const { openUrl } = vi.hoisted(() => ({
  openUrl: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl }));

import type { PluginManifest, RenderedAction } from "../../types";
import type { Editor } from "@tiptap/core";

import { serializeLiveDoc } from "../../../utils/editor/serialize-live-doc";
import { codeOf } from "../../__tests__/real-editor";
import { createExtensionContext } from "../../extension-context";
import { promptRefusal, resetPromptGate } from "../../prompt-gate";
import { CALL_TIMEOUT_MS } from "../../sandbox/sandbox-calls";
import { unregisterPluginUI } from "../../trusted/ui-api";
import {
  __resetCodeBlockRegistry,
  codeBlockRendererFor,
  onCodeBlockRegistryChange,
} from "../code-block-registry";
import { writeCodeBlockSource } from "../code-block-write";
import {
  claimCodeBlocks,
  createCodeBlocksAPI,
  dispatchRenderedAction,
} from "../code-blocks-api";
import {
  __resetRenderQueue,
  onRendersInvalidated,
  requestRender,
} from "../render-queue";
import { blockEditor, resetBlockEditor } from "./block-editor";

function manifest(
  id: string,
  langs: string[],
  capabilities = ["codeblocks"],
): PluginManifest {
  return {
    author: "a",
    capabilities: capabilities as PluginManifest["capabilities"],
    contributions: { codeBlocks: langs.map((lang) => ({ lang })) },
    description: "d",
    engines: { baram: ">=0.7.7" },
    id,
    license: "MIT",
    main: "index.mjs",
    name: id.toUpperCase(),
    trust: "trusted",
    version: "1.0.0",
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  __resetCodeBlockRegistry();
  __resetRenderQueue();
  resetPromptGate();
  resetBlockEditor();
});

const html = async () => ({ html: "<p>x</p>" });

/** A judged click on `data-action` in the block at `at` of `editor`, drawn by the binding of ```x. */
const click = (action: string, at: number, editor: Editor) =>
  dispatchRenderedAction(codeBlockRendererFor("x")!, {
    action,
    editor,
    info: { context: "c", lang: "x", path: "/v/a.md" },
    pos: at,
  });

describe("claims and register (D5 · §6)", () => {
  /** What fails this: last-wins ownership, or a register that does not check the claim. The
   *  messages carry the language and the drawing plugin's name (fixed sentences, §6). */
  it("lets the first loaded plugin draw and refuses the later one's register by name", () => {
    const first = createCodeBlocksAPI(
      "a",
      claimCodeBlocks(manifest("a", ["x"]), "trusted"),
      [],
    );
    const second = createCodeBlocksAPI(
      "b",
      claimCodeBlocks(manifest("b", ["x", "y"]), "trusted"),
      [],
    );
    first.register("x", html);
    expect(() => second.register("x", html)).toThrow(
      "codeBlocks.register: ```x is drawn by A",
    );
    second.register("y", html);
    expect(codeBlockRendererFor("x")?.pluginId).toBe("a");
    expect(codeBlockRendererFor("y")?.pluginId).toBe("b");
  });

  it("refuses a language the manifest did not declare", () => {
    const api = createCodeBlocksAPI(
      "a",
      claimCodeBlocks(manifest("a", ["x"]), "trusted"),
      [],
    );
    expect(() => api.register("z", html)).toThrow(
      'codeBlocks.register: "z" is not declared in contributions.codeBlocks',
    );
  });

  /** The registry tells listeners which languages changed — Task 10's editors listen. */
  it("announces register and dispose with the language, and forgets on dispose", () => {
    const changes: string[][] = [];
    const stop = onCodeBlockRegistryChange((langs) => changes.push([...langs]));
    const api = createCodeBlocksAPI(
      "a",
      claimCodeBlocks(manifest("a", ["x"]), "trusted"),
      [],
    );
    const registration = api.register("x", html);
    registration.dispose();
    stop();
    expect(changes).toEqual([["x"], ["x"]]);
    expect(codeBlockRendererFor("x")).toBeNull();
  });

  /** P24 — the unload sweep gives the languages back; another plugin may then claim them. */
  it("releases claims and bindings in unregisterPluginUI", () => {
    createCodeBlocksAPI(
      "a",
      claimCodeBlocks(manifest("a", ["x"]), "trusted"),
      [],
    ).register("x", html);
    unregisterPluginUI("a");
    expect(codeBlockRendererFor("x")).toBeNull();
    expect(claimCodeBlocks(manifest("b", ["x"]), "trusted")).toEqual([
      { drawnBy: null, lang: "x" },
    ]);
  });

  /** What fails this: a release that announces nothing — the editors would keep drawing with a
   *  renderer that is gone — or one that also announces a language claimed and never bound, which
   *  draws as a CodeMirror block before and after. A plugin that lost every language announces
   *  nothing at all. */
  it("announces on release the languages that were bound, and only those", () => {
    createCodeBlocksAPI(
      "a",
      claimCodeBlocks(manifest("a", ["x", "y"]), "trusted"),
      [],
    ).register("x", html);
    claimCodeBlocks(manifest("b", ["x", "y"]), "trusted");
    const changes: string[][] = [];
    const stop = onCodeBlockRegistryChange((langs) => changes.push([...langs]));
    unregisterPluginUI("b");
    unregisterPluginUI("a");
    stop();
    expect(changes).toEqual([["x"]]);
  });
});

describe("invalidate (§4 · D17 · §6)", () => {
  /** What fails this: invalidating another plugin's language (D17 — a lost language is a no-op),
   *  or accepting an undeclared one silently. */
  it("throws for an undeclared language, does nothing for a lost one, and invalidates its own", () => {
    vi.useFakeTimers();
    const seen: Array<[string, null | string[]]> = [];
    onRendersInvalidated((id, langs) => seen.push([id, langs && [...langs]]));
    createCodeBlocksAPI(
      "a",
      claimCodeBlocks(manifest("a", ["x"]), "trusted"),
      [],
    );
    const b = createCodeBlocksAPI(
      "b",
      claimCodeBlocks(manifest("b", ["x", "y"]), "trusted"),
      [],
    );
    expect(() => b.invalidate("z")).toThrow(
      'codeBlocks.invalidate: "z" is not declared in contributions.codeBlocks',
    );
    b.invalidate("x");
    vi.advanceTimersByTime(1_000);
    expect(seen).toEqual([]);
    b.invalidate("y");
    vi.advanceTimersByTime(1_000);
    expect(seen).toEqual([["b", ["y"]]]);
  });
});

describe("onAction — the second entrance of prompt rights (D11 ③)", () => {
  /** What fails this: dispatching outside `runPluginAction` — the handler would run without
   *  rights; the pair asserts they end with it. The action is asserted out here, on what the
   *  handler captured: `runPluginAction` logs a handler's throw and never rejects, so an `expect`
   *  inside the handler could not fail this row. */
  it("runs the handler with prompt rights and ends them when it settles", async () => {
    const {
      blocks: [at],
      editor,
    } = blockEditor("```x\nsrc\n```\n");
    const api = createCodeBlocksAPI(
      "a",
      claimCodeBlocks(manifest("a", ["x"]), "trusted"),
      [],
    );
    api.register("x", html);
    const during: Array<null | string> = [];
    const received: RenderedAction[] = [];
    api.onAction((action) => {
      during.push(promptRefusal("a"));
      received.push(action);
    });
    await click("go", at, editor);
    expect(received).toEqual([
      {
        action: "go",
        block: expect.stringMatching(/^[0-9a-f]{32}$/u),
        context: "c",
        lang: "x",
        path: "/v/a.md",
        source: "src",
      },
    ]);
    expect(during).toEqual([null]);
    expect(promptRefusal("a")).toMatch(/commands is running/);
  });

  /** D11 ③ — rights last until the handler is done; with two handlers, until both are. What fails
   *  this: `Promise.all` — the first rejection would settle the dispatch and end the rights while
   *  the second handler still runs. The pair: the rejection still reaches the log. */
  it("keeps the rights until every handler settles when one rejects", async () => {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    const {
      blocks: [at],
      editor,
    } = blockEditor("```x\nsrc\n```\n");
    const api = createCodeBlocksAPI(
      "a",
      claimCodeBlocks(manifest("a", ["x"]), "trusted"),
      [],
    );
    api.register("x", html);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let refusal: null | string | undefined;
    api.onAction(async () => {
      throw new Error("first");
    });
    api.onAction(async () => {
      await gate;
      refusal = promptRefusal("a");
    });
    const dispatched = click("go", at, editor);
    // A task boundary: the first handler has rejected by now.
    await new Promise((resolve) => setTimeout(resolve, 0));
    release();
    await dispatched;
    expect(refusal).toBeNull();
    expect(warned).toHaveBeenCalledTimes(1);
  });
});

describe("the action's block token (spec 0081 D2 · D4)", () => {
  /** What fails this: releasing before the handler settles (the write after `await` is
   *  block-expired), or never releasing (the write after the action passes). The handler's `await`
   *  stands for an open prompt (spec 0081 §5-11). */
  it("keeps the token alive while the handler awaits, and ends it when the action does", async () => {
    const {
      blocks: [at],
      editor,
    } = blockEditor("```x\nsrc\n```\n");
    const api = createCodeBlocksAPI(
      "a",
      claimCodeBlocks(manifest("a", ["x"]), "trusted"),
      [],
    );
    api.register("x", html);
    let wrote: string | undefined = "(not run)";
    let kept = "";
    api.onAction(async (a) => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (a.action === "write")
        wrote = codeOf(() => writeCodeBlockSource("a", a.block, "new"));
      else kept = a.block;
    });
    await click("write", at, editor);
    expect(wrote).toBeUndefined();
    expect(serializeLiveDoc(editor)).toBe("```x\nnew\n```\n");
    await click("keep", at, editor);
    expect(codeOf(() => writeCodeBlockSource("a", kept, "late"))).toBe(
      "block-expired",
    );
  });

  /** What fails this: a token that outlives `runPluginAction`'s timeout — released only when the
   *  handler itself settles, which this one never does (spec 0081 §5-11). The pair is the row above:
   *  a handler that settles in time writes. */
  it("lets a trusted handler that outlived CALL_TIMEOUT_MS write nothing", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const {
      blocks: [at],
      editor,
    } = blockEditor("```x\nsrc\n```\n");
    const api = createCodeBlocksAPI(
      "a",
      claimCodeBlocks(manifest("a", ["x"]), "trusted"),
      [],
    );
    api.register("x", html);
    let kept = "";
    api.onAction((a) => {
      kept = a.block;
      return new Promise<void>(() => {});
    });
    vi.useFakeTimers();
    const running = click("go", at, editor);
    await vi.waitFor(() => expect(kept).not.toBe(""));
    await vi.advanceTimersByTimeAsync(CALL_TIMEOUT_MS);
    await running;
    expect(codeOf(() => writeCodeBlockSource("a", kept, "late"))).toBe(
      "block-expired",
    );
    expect(serializeLiveDoc(editor)).toBe("```x\nsrc\n```\n");
  });

  /** What fails this: dispatching without a token — the handler would run for a click whose
   *  position names no block of the binding's language. The pair: the ```x block's own position
   *  dispatches once. */
  it("dispatches nothing for a position that holds no block of the binding's language", async () => {
    const {
      blocks: [y, x],
      editor,
    } = blockEditor("```y\nsrc\n```\n\n```x\nsrc\n```\n");
    const api = createCodeBlocksAPI(
      "a",
      claimCodeBlocks(manifest("a", ["x"]), "trusted"),
      [],
    );
    api.register("x", html);
    const handler = vi.fn();
    api.onAction(handler);
    await click("go", y, editor);
    await click("go", x + 1, editor);
    expect(handler).toHaveBeenCalledTimes(0);
    await click("go", x, editor);
    expect(handler).toHaveBeenCalledTimes(1);
  });
});

describe("setSource in the trusted tier (spec 0081 D2 · D8 · D9)", () => {
  /** spec 0081 §5-3. What fails this: gating setSource on `editor`. The pair: ctx.editor is a
   *  denied proxy here. */
  it("writes the clicked block with codeblocks alone — ctx.editor stays denied", async () => {
    const {
      blocks: [at],
      editor,
    } = blockEditor("```x\nsrc\n```\n");
    const ctx = createExtensionContext(manifest("a", ["x"]), "/p");
    ctx.codeBlocks.register("x", html);
    ctx.codeBlocks.onAction((a) =>
      ctx.codeBlocks.setSource(a.block, `${a.source}!`),
    );
    expect(() => ctx.editor.getMarkdown).toThrow(/capability/);
    await click("go", at, editor);
    expect(serializeLiveDoc(editor)).toBe("```x\nsrc!\n```\n");
  });

  /** spec 0081 §5-11. What fails this: a trusted setSource that throws synchronously (no promise
   *  to reject), a refusal that is not a `CodeBlockRefusal`, or the sandboxed tier's 64 KiB cap
   *  applied here. The pair: the first write, inside the action, lands whole and uses the token
   *  the second call passes. */
  it("rejects a CodeBlockRefusal once its token is used, and takes a source past the sandboxed cap", async () => {
    const {
      blocks: [at],
      editor,
    } = blockEditor("```x\nsrc\n```\n");
    const ctx = createExtensionContext(manifest("a", ["x"]), "/p");
    ctx.codeBlocks.register("x", html);
    let kept = "";
    ctx.codeBlocks.onAction(async (a) => {
      kept = a.block;
      await ctx.codeBlocks.setSource(a.block, "y".repeat(64 * 1024 + 1));
    });
    await click("go", at, editor);
    expect(editor.state.doc.nodeAt(at)!.textContent).toHaveLength(
      64 * 1024 + 1,
    );
    await expect(ctx.codeBlocks.setSource(kept, "z")).rejects.toMatchObject({
      code: "block-expired",
      message: expect.stringMatching(/^codeBlocks\.setSource: /u),
      name: "CodeBlockRefusal",
    });
  });
});

describe("register again (D6 · D7)", () => {
  const info = { context: "c", lang: "x", path: "/v/a.md" };

  /** What fails this: a bind that leaves the language's epoch and cache where they were — the
   *  cache key names no renderer, so a renderer registered over another is served the previous
   *  one's answer. The pair is "calls the renderer once per key" (render-queue.test.ts): a renderer
   *  that stays bound keeps its cache. */
  it("drops the previous renderer's cached answers when another is registered over it", async () => {
    const api = createCodeBlocksAPI(
      "a",
      claimCodeBlocks(manifest("a", ["x"]), "trusted"),
      [],
    );
    api.register("x", async () => ({ html: "<p>first</p>" }));
    await requestRender(codeBlockRendererFor("x")!, "s", info);
    api.register("x", async () => ({ html: "<p>second</p>" }));
    const drawn = await requestRender(codeBlockRendererFor("x")!, "s", info);
    expect(drawn.kind === "drawn" && drawn.content.fragment.textContent).toBe(
      "second",
    );
  });

  /** What fails this: a dispose that leaves the language's epoch where it was — an answer the
   *  disposed renderer was still computing would land as current, and be cached for whatever is
   *  registered next. */
  it("drops an answer a renderer gives after it is disposed", async () => {
    const api = createCodeBlocksAPI(
      "a",
      claimCodeBlocks(manifest("a", ["x"]), "trusted"),
      [],
    );
    let answer: ((html: string) => void) | undefined;
    const slow = api.register(
      "x",
      () =>
        new Promise((resolve) => {
          answer = (h) => resolve({ html: h });
        }),
    );
    const late = requestRender(codeBlockRendererFor("x")!, "s", info);
    await vi.waitFor(() => expect(answer).toBeDefined());
    slow.dispose();
    answer!("<p>first</p>");
    expect(await late).toEqual({ kind: "stale" });
  });
});

describe("ExtensionContext.codeBlocks (§4)", () => {
  /** What fails this: exposing the API without the capability. The pair: with it, `register`
   *  works. */
  it("is a denied proxy without codeblocks and the API with it", () => {
    const denied = createExtensionContext(manifest("a", [], []), "/p");
    expect(() => denied.codeBlocks.register("x", html)).toThrow(
      /requires "codeblocks" capability/,
    );
    expect(() => denied.codeBlocks.setSource).toThrow(
      /requires "codeblocks" capability/,
    );
    const granted = createExtensionContext(manifest("b", ["x"]), "/p");
    granted.codeBlocks.register("x", html);
    expect(codeBlockRendererFor("x")?.pluginId).toBe("b");
  });
});
