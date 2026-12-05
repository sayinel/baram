// §394 spec 0073 D3 · D13 · §7 — the sandboxed tier's `ctx.codeBlocks`, run through the real client
// and session over the in-memory channel pair: a small source rides the frame, a large one is
// pulled through staging (measured in UTF-8 bytes), a result over a cap never leaves the sandbox,
// late and unknown answers are dropped, an action's target is checked, and the two tiers draw the
// same output for the same renderer.

import { afterEach, describe, expect, it, vi } from "vitest";

const { openUrl } = vi.hoisted(() => ({
  openUrl: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl }));

import type { ClaimedLang } from "../../rendered/code-blocks-api";
import type {
  CodeBlockRenderer,
  PromptsAPI,
  RenderedAction,
  SandboxContext,
} from "../../types";
import type { PluginOp } from "../plugin-op";

import { setTabLoading } from "../../../utils/editor/programmatic-update";
import { serializeLiveDoc } from "../../../utils/editor/serialize-live-doc";
import { promptRefusal, resetPromptGate } from "../../prompt-gate";
import {
  blockEditor,
  resetBlockEditor,
} from "../../rendered/__tests__/block-editor";
import {
  __resetCodeBlockRegistry,
  codeBlockRendererFor,
} from "../../rendered/code-block-registry";
import {
  claimCodeBlocks,
  dispatchRenderedAction,
  invalidateDeclared,
  wireSandboxCodeBlocks,
} from "../../rendered/code-blocks-api";
import {
  INLINE_SOURCE_MAX_FRAME_BYTES,
  MAX_RENDER_ERROR_CHARS,
  MAX_RENDERED_HTML_BYTES,
  RENDER_TIMEOUT_MS,
} from "../../rendered/limits";
import { __resetRenderQueue, requestRender } from "../../rendered/render-queue";
import { createHostRequestHandler } from "../host-request-router";
import { CALL_TIMEOUT_MS } from "../sandbox-calls";
import { startSandboxClient } from "../sandbox-client";
import { SandboxSession } from "../sandbox-session";
import { createChannelPair } from "./channel-pair";

const MANIFEST = {
  author: "a",
  capabilities: ["codeblocks"] as const,
  contributions: {
    codeBlocks: [{ lang: "chart" }, { lang: "idle" }, { lang: "taken" }],
  },
  description: "d",
  engines: { baram: ">=0.7.7" },
  id: "sb",
  license: "MIT",
  main: "index.mjs",
  name: "SB",
  trust: "sandboxed" as const,
  version: "1.0.0",
};

const INFO = { context: "ctx-1", lang: "chart", path: "notes/a.md" };

/** The claim `plugin-loader.ts` makes before the sandbox starts. */
const claim = (): ClaimedLang[] =>
  claimCodeBlocks(
    { ...MANIFEST, capabilities: [...MANIFEST.capabilities] },
    "sandboxed",
  );

/**
 * Start a sandbox whose plugin runs `activate`, wired the way `plugin-loader.ts` wires one.
 * `langs: null` is a plugin without `codeblocks` — no table in `activate`, nothing wired.
 * `prompts` stands in for the host-drawn prompts (`host-prompt-bridge.ts`); absent, the real ones.
 */
async function start(
  activate: (ctx: SandboxContext) => void,
  langs: ClaimedLang[] | null = claim(),
  prompts?: PromptsAPI,
) {
  const staged: string[] = [];
  let slot = "";
  const invalidated: Array<string | undefined> = [];
  const broker = async (op: PluginOp) => {
    if (op.kind === "source_read") return "// injected";
    if (op.kind === "staged_read") return slot;
    throw new Error(`unexpected op ${op.kind}`);
  };
  const { host, sandbox } = createChannelPair();
  startSandboxClient(sandbox, async () => ({ activate }), broker);
  // `renderSource` reads `session` when a render asks, long after this initializer has run.
  const session: SandboxSession = new SandboxSession(
    host,
    createHostRequestHandler({
      capabilities: MANIFEST.capabilities,
      declaredSettings: [],
      declaredStatusBarIds: [],
      // Recorded, then applied by the loader's rule (`plugin-loader.ts` passes `invalidateDeclared`).
      invalidate: (lang) => {
        invalidated.push(lang);
        invalidateDeclared(MANIFEST.id, langs ?? [], lang);
      },
      pluginId: MANIFEST.id,
      pluginName: MANIFEST.name,
      prompts,
      renderSource: (id) => session.renderSource(id),
      stage: async (_pluginId, payload) => {
        staged.push(payload);
        slot = payload;
      },
    }),
  );
  await session.activate(
    MANIFEST.id,
    MANIFEST.contributions,
    langs ?? undefined,
  );
  const disposables: Array<{ dispose(): void }> = [];
  if (langs !== null)
    wireSandboxCodeBlocks(MANIFEST.id, langs, session, disposables);
  return { disposables, invalidated, sandbox, session, staged };
}

afterEach(() => {
  __resetCodeBlockRegistry();
  __resetRenderQueue();
  resetPromptGate();
  resetBlockEditor();
  vi.useRealTimers();
});

/**
 * The ```chart block of a published editor, as a click hands it to `dispatchRenderedAction`. The
 * block is not drawn: `MockIntersectionObserver` reports no intersection until a test asks it to, so
 * no render stages a source beside the action's.
 */
function chartBlock(source: string) {
  const {
    blocks: [at],
    editor,
  } = blockEditor("```chart\n" + source + "\n```\n");
  return (action: string) => ({ action, editor, info: INFO, pos: at });
}

describe("register and invalidate in the sandbox (§4 · §6 · D17)", () => {
  /** What fails this: a sandbox that registers what the host refused to claim (the error list), or
   *  a host that binds a language it holds but the sandbox never registered (`idle`). `chart` is
   *  the pair: held and registered, so bound. The messages are the trusted tier's. */
  it("binds what activate registered, and refuses an undeclared or lost language by the same sentences", async () => {
    const errors: string[] = [];
    // `taken` was claimed by another plugin before this one loaded.
    claimCodeBlocks(
      {
        ...MANIFEST,
        capabilities: ["codeblocks"],
        contributions: { codeBlocks: [{ lang: "taken" }] },
        id: "first",
        name: "First",
      },
      "trusted",
    );
    await start((ctx) => {
      ctx.codeBlocks.register("chart", (s) => ({ html: `<p>${s}</p>` }));
      for (const lang of ["taken", "nope"]) {
        try {
          ctx.codeBlocks.register(lang, () => ({ html: "" }));
        } catch (e) {
          errors.push((e as Error).message);
        }
      }
    });
    expect(errors).toEqual([
      "codeBlocks.register: ```taken is drawn by First",
      'codeBlocks.register: "nope" is not declared in contributions.codeBlocks',
    ]);
    expect(codeBlockRendererFor("chart")?.pluginId).toBe("sb");
    expect(codeBlockRendererFor("idle")).toBeNull();
    expect(codeBlockRendererFor("taken")).toBeNull();
  });

  /** P11 — `invalidate` crosses as `render_invalidate`; a lost language never leaves the sandbox. */
  it("sends invalidate for its own language and not for a lost one", async () => {
    claimCodeBlocks(
      {
        ...MANIFEST,
        capabilities: ["codeblocks"],
        contributions: { codeBlocks: [{ lang: "taken" }] },
        id: "first",
        name: "First",
      },
      "trusted",
    );
    let api!: SandboxContext["codeBlocks"];
    const { invalidated } = await start((ctx) => {
      api = ctx.codeBlocks;
    });
    api.invalidate("taken");
    api.invalidate("chart");
    api.invalidate();
    await vi.waitFor(() => expect(invalidated).toEqual(["chart", undefined]));
    expect(() => api.invalidate("nope")).toThrow(
      'codeBlocks.invalidate: "nope" is not declared',
    );
  });

  /** D6 · D7 — the trusted tier's `register` over a bound language goes through
   *  `bindCodeBlockRenderer`, which drops that language's cached answers. What fails this: a
   *  sandboxed replacement that only swaps the function — nothing crosses, and the host keeps
   *  serving the old function's cached result. The pair: the first draw is the old function's. */
  it("drops the cached answers when register replaces a bound language's renderer", async () => {
    let api!: SandboxContext["codeBlocks"];
    const { invalidated } = await start((ctx) => {
      api = ctx.codeBlocks;
      api.register("chart", () => ({ html: "<p>old</p>" }));
    });
    const binding = codeBlockRendererFor("chart")!;
    const drawn = async () => {
      const outcome = await requestRender(binding, "s", INFO);
      if (outcome.kind !== "drawn") return `(${outcome.kind})`;
      const div = document.createElement("div");
      div.append(outcome.content.fragment.cloneNode(true));
      return div.innerHTML;
    };
    expect(await drawn()).toBe("<p>old</p>");
    api.register("chart", () => ({ html: "<p>new</p>" }));
    await vi.waitFor(() => expect(invalidated).toEqual(["chart"]));
    expect(await drawn()).toBe("<p>new</p>");
  });

  /** §4 — without `codeblocks` the sandbox's `codeBlocks` refuses like the trusted denied proxy:
   *  all four methods, `invalidate` with and without a language, each naming its own method. */
  it("refuses every call without the capability", async () => {
    const failures: string[] = [];
    await start((ctx) => {
      const calls = [
        () => ctx.codeBlocks.register("chart", () => ({ html: "" })),
        () => ctx.codeBlocks.invalidate("chart"),
        () => ctx.codeBlocks.invalidate(),
        () => ctx.codeBlocks.onAction(() => {}),
        () => ctx.codeBlocks.setSource("b", "s"),
      ];
      for (const call of calls) {
        try {
          call();
          failures.push("(no throw)");
        } catch (e) {
          failures.push((e as Error).message);
        }
      }
    }, null);
    expect(failures).toEqual(
      ["register", "invalidate", "invalidate", "onAction", "setSource"].map(
        (method) =>
          expect.stringContaining(
            `requires "codeblocks" capability to access codeBlocks.${method}.`,
          ),
      ),
    );
  });
});

describe("the source (D13)", () => {
  /** What fails this: always staging (two renders would fight over the one slot), or measuring
   *  `.length` — 2,500 Hangul syllables are 2,500 UTF-16 units and 7,500 UTF-8 bytes. */
  it("rides the frame when small and is pulled through staging when its bytes are large", async () => {
    const seen: string[] = [];
    const { session, staged } = await start((ctx) => {
      ctx.codeBlocks.register("chart", (source) => {
        seen.push(source);
        return { html: "<p>ok</p>" };
      });
    });
    await session.renderCodeBlock("chart", "small", INFO);
    expect(staged).toEqual([]);
    const korean = "한".repeat(2_500);
    // Under the threshold by `.length`, over it by UTF-8 bytes: a `.length` check would inline it.
    expect(korean.length).toBeLessThan(INLINE_SOURCE_MAX_FRAME_BYTES);
    expect(new TextEncoder().encode(korean).length).toBeGreaterThan(
      INLINE_SOURCE_MAX_FRAME_BYTES,
    );
    await session.renderCodeBlock("chart", korean, INFO);
    expect(staged).toEqual([korean]);
    expect(seen).toEqual(["small", korean]);
  });
});

describe("results and answers (D13 · §6)", () => {
  /** What fails this: no pre-send check — the result would resolve here. Past the in-memory pair,
   *  the host's `isRenderResult` drops a result whose UTF-16 length is over the cap (the block shows
   *  a timeout) and the queue refuses one under it by bytes; the sandbox sends the fixed failure
   *  instead, so the plugin meets the sentence either way. */
  it("fails an over-cap result in the sandbox with the fixed sentence", async () => {
    const { session } = await start((ctx) => {
      ctx.codeBlocks.register("chart", () => ({
        html: "a".repeat(MAX_RENDERED_HTML_BYTES + 1),
      }));
    });
    await expect(session.renderCodeBlock("chart", "s", INFO)).rejects.toThrow(
      `rendered output exceeds ${MAX_RENDERED_HTML_BYTES} bytes of HTML`,
    );
  });

  /** plan 0125 P30 — the error text crosses Rust's `serde_json::Value`, which refuses a lone
   *  surrogate: a frame holding one would vanish and the host would see a timeout instead of the
   *  error. What fails this: `failure()` cutting by UTF-16 units — the first message would end on
   *  `\uD83D`, the first half of the emoji at the cut — or passing a half the renderer wrote itself.
   *  A JSON round trip in JS keeps a lone half, so the regex is the check that can fail. The pair
   *  is the row above: a short error crosses whole. */
  it("cuts a long error at a whole character and never sends a lone surrogate", async () => {
    const { session } = await start((ctx) => {
      ctx.codeBlocks.register("chart", (source) => {
        throw new Error(
          source === "cut"
            ? `${"x".repeat(MAX_RENDER_ERROR_CHARS - 1)}😀tail`
            : "half \uD83D",
        );
      });
    });
    const crossed = (source: string) =>
      session.renderCodeBlock("chart", source, INFO).then(
        () => "(drawn)",
        (err: Error) => err.message,
      );
    const cut = await crossed("cut");
    const half = await crossed("half");
    expect(cut).toBe("x".repeat(MAX_RENDER_ERROR_CHARS - 1));
    expect(half).toBe("half �");
    for (const message of [cut, half]) {
      expect(JSON.parse(JSON.stringify({ error: message })).error).toBe(
        message,
      );
      expect(message).not.toMatch(/[\uD800-\uDFFF]/u);
    }
  });

  /** What fails this: `failure()` reading `message` unguarded — the getter's throw escapes the
   *  `catch`, no frame goes and the block waits out the timeout — or `String(err)`, which shows
   *  "42" where a trusted renderer throwing 42 shows the fixed sentence. */
  it("answers a thrown value without a message as the trusted tier does", async () => {
    const getter = new Error("x");
    Object.defineProperty(getter, "message", {
      get() {
        throw new Error("getter");
      },
    });
    const renderer: CodeBlockRenderer = (source) => {
      throw source === "getter" ? getter : 42;
    };
    await start((ctx) => {
      ctx.codeBlocks.register("chart", renderer);
    });
    const failed = { kind: "failed", message: "the renderer failed" };
    for (const source of ["number", "getter"]) {
      await expect(
        requestRender(codeBlockRendererFor("chart")!, source, INFO),
      ).resolves.toEqual(failed);
    }
    await expect(
      requestRender(
        { lang: "chart", pluginId: "t", render: renderer, version: "1.0.0" },
        "number",
        INFO,
      ),
    ).resolves.toEqual(failed);
  });

  /** §7 — a late answer is dropped. What fails this: a session timer that keeps the render (its
   *  source stays stageable), no timer at all (the render never settles), or a `settle` that does
   *  not match ids — the late answer for `render-1` crosses while `render-2` waits, and would hand
   *  it `slow`. */
  it("forgets a render at RENDER_TIMEOUT_MS, drops its late answer, and settles the next", async () => {
    let release!: () => void;
    const late = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { session } = await start((ctx) => {
      ctx.codeBlocks.register("chart", async (source) => {
        if (source === "slow") await late;
        return { html: `<p>${source}</p>` };
      });
    });
    vi.useFakeTimers();
    const slow = session.renderCodeBlock("chart", "slow", INFO).then(
      () => "(drawn)",
      (err: Error) => err.message,
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(session.renderSource("render-1")).toBe("slow");
    await vi.advanceTimersByTimeAsync(RENDER_TIMEOUT_MS);
    await expect(slow).resolves.toBe(
      `the renderer did not answer in ${RENDER_TIMEOUT_MS / 1000} s`,
    );
    expect(session.renderSource("render-1")).toBeUndefined();
    release();
    await expect(
      session.renderCodeBlock("chart", "fast", INFO),
    ).resolves.toEqual({ html: "<p>fast</p>" });
  });

  /** An id that never existed is dropped; the real answer still settles its own render. */
  it("ignores a renderResult or actionResult for an id it does not wait for", async () => {
    const { sandbox, session } = await start((ctx) => {
      ctx.codeBlocks.register("chart", () => ({ html: "<p>real</p>" }));
    });
    sandbox.send({
      html: "<p>forged</p>",
      id: "render-999",
      ok: true,
      type: "renderResult",
    });
    sandbox.send({ id: "action-999", ok: true, type: "actionResult" });
    await expect(session.renderCodeBlock("chart", "s", INFO)).resolves.toEqual({
      html: "<p>real</p>",
    });
  });

  /** D3 — one string API for both tiers: the same renderer draws the same sanitized markup. What
   *  fails this: a sandboxed result that differs, or one that fails — `kind` and the kept text are
   *  the pair that keeps two equal failures from passing. */
  it("draws the same output as the trusted tier for the same renderer", async () => {
    const renderer: CodeBlockRenderer = (source) => ({
      css: "p{color:red}",
      html: `<p data-note="n.md">${source}</p><script>x()</script><img src="https://e.com/p.png">`,
    });
    await start((ctx) => {
      ctx.codeBlocks.register("chart", renderer);
    });
    const sandboxed = await requestRender(
      codeBlockRendererFor("chart")!,
      "src",
      INFO,
    );
    const trusted = await requestRender(
      { lang: "chart", pluginId: "t", render: renderer, version: "1.0.0" },
      "src",
      INFO,
    );
    const html = (o: typeof trusted) => {
      if (o.kind !== "drawn") return `(${o.kind})`;
      const div = document.createElement("div");
      div.append(o.content.fragment.cloneNode(true));
      return `${o.content.css}|${div.innerHTML}`;
    };
    expect(sandboxed.kind).toBe("drawn");
    expect(html(sandboxed)).toBe(html(trusted));
    expect(html(trusted)).toContain("src</p>");
    expect(html(trusted)).not.toMatch(/script|https:/);
  });
});

describe("actions (D11 ③ · D13 · §6)", () => {
  /** The second entrance across the boundary: rights hold while the sandbox's handler runs and end
   *  when its `actionResult` arrives — `ok: false` included, with no toast (logged). */
  it("holds prompt rights while the sandbox handles the action, and ends them on failure too", async () => {
    const during: Array<null | string> = [];
    await start((ctx) => {
      ctx.codeBlocks.register("chart", () => ({ html: "" }));
      ctx.codeBlocks.onAction((action) => {
        during.push(promptRefusal("sb"));
        if (action.action === "fail") throw new Error("handler failed");
      });
    });
    const binding = codeBlockRendererFor("chart")!;
    const click = chartBlock("a");
    await dispatchRenderedAction(binding, click("go"));
    await dispatchRenderedAction(binding, click("fail"));
    expect(during).toEqual([null, null]);
    expect(promptRefusal("sb")).toMatch(/commands is running/);
  });

  /** D11 ③ — the trusted dispatch's rule across the boundary. What fails this: `Promise.all` in
   *  the sandbox's `act`, which answers on the first rejection and ends the rights while the slow
   *  handler still runs. The pair is the row above: rights end once everything has settled. */
  it("keeps the rights until every handler settles when one rejects first", async () => {
    let release!: () => void;
    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });
    let slowStarted = false;
    await start((ctx) => {
      ctx.codeBlocks.register("chart", () => ({ html: "" }));
      ctx.codeBlocks.onAction(() => {
        throw new Error("fast");
      });
      ctx.codeBlocks.onAction(async () => {
        slowStarted = true;
        await slow;
      });
    });
    const running = dispatchRenderedAction(
      codeBlockRendererFor("chart")!,
      chartBlock("a")("go"),
    );
    await vi.waitFor(() => expect(slowStarted).toBe(true));
    // Room for a premature answer to cross the pair and settle the dispatch.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(promptRefusal("sb")).toBeNull();
    release();
    await running;
    expect(promptRefusal("sb")).toMatch(/commands is running/);
  });

  /** D13 — a target outside the two kinds is refused by the sandbox's check. */
  it("refuses an action whose target is neither a code block nor a panel", async () => {
    const { session } = await start(() => {});
    await expect(
      session.invokeAction({ kind: "nope" } as never, "x"),
    ).rejects.toThrow(/malformed action target/);
  });

  /** spec 0081 D10 — a code block target names its token, and its text when it rides the frame.
   *  What fails this: an `isActionTarget` that reads no `block` or `source`. The pair is the row
   *  below that hands the handler both. */
  it("refuses a code block target without a block or with a non-string source", async () => {
    const { session } = await start(() => {});
    const target = {
      context: null,
      kind: "codeBlock",
      lang: "chart",
      path: null,
    };
    await expect(session.invokeAction(target as never, "x")).rejects.toThrow(
      /malformed action target/,
    );
    await expect(
      session.invokeAction(
        { ...target, block: "0".repeat(32), source: 42 } as never,
        "x",
      ),
    ).rejects.toThrow(/malformed action target/);
  });

  /** D13 — the action ends at `CALL_TIMEOUT_MS`, and the rights with it. */
  it("ends rights when the sandbox never answers", async () => {
    let started = false;
    await start((ctx) => {
      ctx.codeBlocks.register("chart", () => ({ html: "" }));
      ctx.codeBlocks.onAction(() => {
        started = true;
        return new Promise<void>(() => {});
      });
    });
    const click = chartBlock("a");
    vi.useFakeTimers();
    const running = dispatchRenderedAction(
      codeBlockRendererFor("chart")!,
      click("go"),
    );
    await vi.waitFor(() => expect(started).toBe(true));
    expect(promptRefusal("sb")).toBeNull();
    await vi.advanceTimersByTimeAsync(CALL_TIMEOUT_MS);
    await running;
    expect(promptRefusal("sb")).toMatch(/commands is running/);
  });
});

describe("the action's block and source (spec 0081 D2 · D10)", () => {
  /** What fails this: a target that drops `block` or `source` on the way — `wireSandboxCodeBlocks`
   *  or the sandbox's `act` — or a small source sent through staging. */
  it("hands the handler the clicked block's token and its text inline when small", async () => {
    const received: RenderedAction[] = [];
    const { staged } = await start((ctx) => {
      ctx.codeBlocks.register("chart", () => ({ html: "" }));
      ctx.codeBlocks.onAction((action) => {
        received.push(action);
      });
    });
    await dispatchRenderedAction(
      codeBlockRendererFor("chart")!,
      chartBlock("a")("go"),
    );
    expect(received).toEqual([
      {
        action: "go",
        block: expect.stringMatching(/^[0-9a-f]{32}$/u),
        ...INFO,
        source: "a",
      },
    ]);
    expect(staged).toEqual([]);
  });

  /** spec 0081 §5-1, the staging road. What fails this: an action frame that keeps a source over
   *  the threshold inline (`staged` stays empty), a sandbox that reads `source` from the frame
   *  alone (`seen` holds `undefined`), or a session that keeps the staged source after the action
   *  ends. 2,500 Hangul syllables are 7,500 UTF-8 bytes — the render row's value. */
  it("pulls a text over INLINE_SOURCE_MAX_FRAME_BYTES through staging, and forgets it when the action ends", async () => {
    const korean = "한".repeat(2_500);
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const seen: string[] = [];
    const { session, staged } = await start((ctx) => {
      ctx.codeBlocks.register("chart", () => ({ html: "" }));
      ctx.codeBlocks.onAction(async (action) => {
        seen.push(action.source);
        await gate;
      });
    });
    const running = dispatchRenderedAction(
      codeBlockRendererFor("chart")!,
      chartBlock(korean)("go"),
    );
    await vi.waitFor(() => expect(seen).toEqual([korean]));
    expect(staged).toEqual([korean]);
    // A new session's first call: `SandboxCalls` raises its seq in `start` only, so this is `action-1`.
    expect(session.renderSource("action-1")).toBe(korean);
    open();
    await running;
    expect(session.renderSource("action-1")).toBeUndefined();
  });
});

describe("setSource (spec 0081 D2 · D8 · D10)", () => {
  /** A refusal as a handler sees it: the `code` it can branch on and the error's `name`. */
  const refusalOf = (err: unknown) => ({
    code: (err as { code?: string }).code,
    name: (err as Error).name,
  });

  /** spec 0081 §5-3 · §5-11. What fails this: a host gate on `editor` (the manifest holds
   *  `codeblocks` alone), or a token that ends before the handler's first `await` resumes. The
   *  pair: the note holds the handler's text. */
  it("writes the clicked block with codeblocks alone, after the handler awaited", async () => {
    expect(MANIFEST.capabilities).toEqual(["codeblocks"]);
    const {
      blocks: [at],
      editor,
    } = blockEditor("```chart\na\n```\n");
    await start((ctx) => {
      ctx.codeBlocks.register("chart", () => ({ html: "" }));
      ctx.codeBlocks.onAction(async (a) => {
        await Promise.resolve();
        await ctx.codeBlocks.setSource(a.block, `${a.source}!`);
      });
    });
    await dispatchRenderedAction(codeBlockRendererFor("chart")!, {
      action: "go",
      editor,
      info: INFO,
      pos: at,
    });
    expect(serializeLiveDoc(editor)).toBe("```chart\na!\n```\n");
  });

  /** spec 0081 D9 · D10. What fails this: a session that forwards no code for the `render` service
   *  (both rows lose `code`), or a client that names a refusal by its code alone — `surface-blocked`
   *  is in the editor's list too, and the second row would be an `EditorRefusal`. */
  it("crosses a refusal with its code, named CodeBlockRefusal as in the trusted tier", async () => {
    const {
      blocks: [at],
      editor,
    } = blockEditor("```chart\na\n```\n");
    let open!: () => void;
    let gate!: Promise<void>;
    const arm = () => {
      gate = new Promise<void>((resolve) => {
        open = resolve;
      });
    };
    let started = 0;
    const caught: Array<{ code?: string; name: string }> = [];
    await start((ctx) => {
      ctx.codeBlocks.register("chart", () => ({ html: "" }));
      ctx.codeBlocks.onAction(async (a) => {
        const waiting = gate;
        started += 1;
        await waiting;
        try {
          await ctx.codeBlocks.setSource(a.block, "new");
          caught.push({ name: "(wrote)" });
        } catch (err) {
          caught.push(refusalOf(err));
        }
      });
    });
    const click = () =>
      dispatchRenderedAction(codeBlockRendererFor("chart")!, {
        action: "go",
        editor,
        info: INFO,
        pos: at,
      });

    arm();
    const first = click();
    await vi.waitFor(() => expect(started).toBe(1));
    editor.view.dispatch(editor.state.tr.insertText("x", at + 1));
    open();
    await first;

    arm();
    const second = click();
    await vi.waitFor(() => expect(started).toBe(2));
    setTabLoading("t1", true);
    open();
    await second;

    expect(caught).toEqual([
      { code: "block-changed", name: "CodeBlockRefusal" },
      { code: "surface-blocked", name: "CodeBlockRefusal" },
    ]);
  });

  /** spec 0081 §5-11. What fails this: a token that outlives the action's call timer — released
   *  only when the sandbox answers, which this handler does after the timer has run out. The pair:
   *  "writes the clicked block with codeblocks alone, after the handler awaited" writes from a
   *  handler that answers in time. */
  it("refuses block-expired to a sandboxed handler whose action timed out", async () => {
    const {
      blocks: [at],
      editor,
    } = blockEditor("```chart\na\n```\n");
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    let started = false;
    const caught: Array<{ code?: string; name: string }> = [];
    await start((ctx) => {
      ctx.codeBlocks.register("chart", () => ({ html: "" }));
      ctx.codeBlocks.onAction(async (a) => {
        started = true;
        await gate;
        try {
          await ctx.codeBlocks.setSource(a.block, "late");
          caught.push({ name: "(wrote)" });
        } catch (err) {
          caught.push(refusalOf(err));
        }
      });
    });
    vi.useFakeTimers();
    const running = dispatchRenderedAction(codeBlockRendererFor("chart")!, {
      action: "go",
      editor,
      info: INFO,
      pos: at,
    });
    await vi.waitFor(() => expect(started).toBe(true));
    await vi.advanceTimersByTimeAsync(CALL_TIMEOUT_MS);
    await running;
    open();
    await vi.waitFor(() =>
      expect(caught).toEqual([
        { code: "block-expired", name: "CodeBlockRefusal" },
      ]),
    );
    expect(serializeLiveDoc(editor)).toBe("```chart\na\n```\n");
  });

  /** spec 0081 §5-11. What fails this: a token bound to the call's first 30 s rather than to the
   *  action, or an action call whose timer runs while the prompt is open (either way the write
   *  after the answer is block-expired). The pair: the quick pick really opened (`answer` is set)
   *  and its answer reached the handler. */
  it("writes after a quick pick held open past CALL_TIMEOUT_MS", async () => {
    const {
      blocks: [at],
      editor,
    } = blockEditor("```chart\na\n```\n");
    let answer: ((id: string | undefined) => void) | undefined;
    const picked: Array<string | undefined> = [];
    await start(
      (ctx) => {
        ctx.codeBlocks.register("chart", () => ({ html: "" }));
        ctx.codeBlocks.onAction(async (a) => {
          const id = await ctx.prompts.showQuickPick([{ id: "b", label: "B" }]);
          picked.push(id);
          await ctx.codeBlocks.setSource(a.block, `${a.source}${id}`);
        });
      },
      claim(),
      {
        showInputBox: vi.fn(),
        showQuickPick: () =>
          new Promise<string | undefined>((resolve) => {
            answer = resolve;
          }),
      },
    );
    vi.useFakeTimers();
    const running = dispatchRenderedAction(codeBlockRendererFor("chart")!, {
      action: "go",
      editor,
      info: INFO,
      pos: at,
    });
    await vi.waitFor(() => expect(answer).toBeDefined());
    await vi.advanceTimersByTimeAsync(CALL_TIMEOUT_MS + 1_000);
    answer!("b");
    await running;
    expect(picked).toEqual(["b"]);
    expect(serializeLiveDoc(editor)).toBe("```chart\nab\n```\n");
  });
});
