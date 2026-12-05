// §260 Phase 3c-2a — the host end of the sandbox transport. Sends over the
// host-only `plugin_sandbox_send` command; receives the `plugin:s2h` event Rust
// re-emits, filtered to THIS plugin's id.
import type { PluginContributions } from "../../types";
import type { SandboxToHost } from "../protocol";

import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
const listen = vi.fn();

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invoke(...args),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: (...args: unknown[]) => listen(...args),
}));

import {
  MAX_DECORATION_UPDATES,
  MAX_FILE_ICON_NAME_CHARS,
  MAX_FILE_ICON_SVG_BYTES,
} from "../../file-decorations/limits";
import { CODE_BLOCK_LANG } from "../../manifest-code-blocks";
import {
  MAX_CODE_BLOCK_LANG_CHARS,
  MAX_FRAME_ID_CHARS,
  MAX_PANEL_ID_CHARS,
  MAX_RENDER_ERROR_CHARS,
  MAX_RENDERED_CSS_BYTES,
  MAX_RENDERED_HTML_BYTES,
} from "../../rendered/limits";
import { SandboxSession } from "../sandbox-session";
import { createHostTransport } from "../tauri-host-transport";

const DECLARED: PluginContributions = {
  commands: [{ id: "ping", title: "Ping" }],
};

let deliver: (payload: unknown) => void;
let unlisten: ReturnType<typeof vi.fn>;

beforeEach(() => {
  invoke.mockReset().mockResolvedValue(undefined);
  // The real unlisten is async (it invokes `plugin:event|unlisten`), so the mock
  // must be too — otherwise a missing `.catch()` in close() would go unnoticed.
  unlisten = vi.fn().mockResolvedValue(undefined);
  listen
    .mockReset()
    .mockImplementation(
      async (_event: string, handler: (e: { payload: unknown }) => void) => {
        deliver = (payload) => handler({ payload });
        return unlisten;
      },
    );
});

describe("createHostTransport (§260 host end)", () => {
  it("sends through the host-only plugin_sandbox_send command", async () => {
    const transport = await createHostTransport("alpha");
    transport.send({ type: "deactivate" });
    expect(invoke).toHaveBeenCalledWith("plugin_sandbox_send", {
      pluginId: "alpha",
      msg: { type: "deactivate" },
    });
  });

  it("delivers only s2h messages stamped with this plugin's id", async () => {
    const transport = await createHostTransport("alpha");
    const seen: SandboxToHost[] = [];
    transport.onMessage((m) => seen.push(m));

    deliver({ pluginId: "beta", msg: { type: "activateError", error: "no" } });
    expect(seen).toEqual([]); // another plugin's report must not leak in

    deliver({
      pluginId: "alpha",
      msg: { type: "ready", registered: { commands: [], events: [] } },
    });
    expect(seen).toEqual([
      { type: "ready", registered: { commands: [], events: [] } },
    ]);
  });

  it("ignores malformed payloads instead of throwing into the listener", async () => {
    const transport = await createHostTransport("alpha");
    const seen: SandboxToHost[] = [];
    transport.onMessage((m) => seen.push(m));
    expect(() => deliver(null)).not.toThrow();
    expect(() => deliver({ pluginId: "alpha" })).not.toThrow();
    expect(() => deliver("nonsense")).not.toThrow();
    expect(seen).toEqual([]);
  });

  // `msg` is attacker-controlled (Rust forwards an unvalidated Value), so a frame
  // with a valid discriminant but a broken payload must not reach the session —
  // `{type:"ready",registered:null}` would throw on `report.commands`.
  it("drops frames whose inner shape does not match their discriminant", async () => {
    const transport = await createHostTransport("alpha");
    const seen: SandboxToHost[] = [];
    transport.onMessage((m) => seen.push(m));

    for (const msg of [
      { type: "ready", registered: null },
      { type: "ready", registered: { commands: "nope", events: [] } },
      { type: "ready" },
      { type: "callResult", ok: true }, // no callId
      { type: "callResult", callId: "c1", ok: false }, // no error string
      { type: "emitEvent", event: "e" }, // no args array
      { type: "activateError" }, // no error string
      { type: "somethingElse" },
    ]) {
      expect(() => deliver({ pluginId: "alpha", msg })).not.toThrow();
    }
    expect(seen).toEqual([]);

    // …and a well-formed frame of each kind still gets through.
    deliver({
      pluginId: "alpha",
      msg: { type: "ready", registered: { commands: [], events: [] } },
    });
    deliver({
      pluginId: "alpha",
      msg: { type: "callResult", callId: "c1", ok: true, value: 1 },
    });
    // A handler that returns nothing produces `value: undefined`, which JSON drops —
    // so the frame legitimately arrives with no `value` key at all. Pinned so a
    // future tightening to `"value" in m` fails loudly instead of silently dropping
    // every void command result (3c-2a re-review N7).
    deliver({
      pluginId: "alpha",
      msg: { type: "callResult", callId: "c2", ok: true },
    });
    deliver({
      pluginId: "alpha",
      msg: { type: "emitEvent", event: "e", args: [] },
    });
    deliver({ pluginId: "alpha", msg: { type: "activateError", error: "x" } });
    expect(seen).toHaveLength(5);
  });

  // §260 3c-2c security review (F1) — this suite's whole purpose, and it did not
  // cover the frame the phase added: `hostRequest` had no validator, so every
  // `ctx.ai.*` call was dropped here and failed 150s later on the sandbox's own
  // timeout. The machinery suites all drive the in-memory pair, which has no
  // validator, so they passed. The validator is now a discriminant-keyed record that
  // TypeScript will not let anyone extend the union without updating — this test
  // pins the runtime half of that.
  it("delivers a well-formed hostRequest and drops broken ones", async () => {
    const transport = await createHostTransport("alpha");
    const seen: SandboxToHost[] = [];
    transport.onMessage((m) => seen.push(m));

    for (const msg of [
      { type: "hostRequest", request: { kind: "ai_complete", prompt: "p" } }, // no requestId
      { type: "hostRequest", requestId: "r1" }, // no request
      { type: "hostRequest", requestId: "r1", request: null },
      { type: "hostRequest", requestId: "r1", request: { kind: "ai_dream" } },
      // `host-ai-bridge` dereferences `prompt`; without this check an `ai_complete`
      // with none would reach `llmComplete` as `undefined`.
      {
        type: "hostRequest",
        requestId: "r1",
        request: { kind: "ai_complete" },
      },
      {
        type: "hostRequest",
        requestId: "r1",
        request: { kind: "ai_stream", prompt: 42 },
      },
      {
        type: "hostRequest",
        requestId: "r1",
        request: { kind: "ai_complete", prompt: "p", opts: { maxTokens: "8" } },
      },
      // Indexing a plain object with an attacker-chosen discriminant would reach
      // Object.prototype and hand back a truthy function; the lookup is a Map.
      { type: "constructor" },
      { type: "toString" },
      {
        type: "hostRequest",
        requestId: "r1",
        request: { kind: "constructor" },
      },
    ]) {
      expect(() => deliver({ pluginId: "alpha", msg })).not.toThrow();
    }
    expect(seen).toEqual([]);

    for (const request of [
      { kind: "ai_complete", prompt: "p" },
      { kind: "ai_complete", prompt: "p", opts: { maxTokens: 10 } },
      { kind: "ai_complete", prompt: "p", opts: { systemPrompt: "s" } },
      { kind: "ai_list_models" },
      { kind: "ai_stream", prompt: "p" },
    ]) {
      deliver({
        pluginId: "alpha",
        msg: { type: "hostRequest", requestId: "r", request },
      });
    }
    expect(seen).toHaveLength(5);
  });

  // §260 Phase 4a — the same coverage for the frames THIS phase adds, written in the
  // same commit as the union members. That ordering is the lesson from F1: a member
  // without its validator entry ships the feature dead, and no other suite can see it.
  it("delivers well-formed ui requests and drops broken ones", async () => {
    const transport = await createHostTransport("alpha");
    const seen: SandboxToHost[] = [];
    transport.onMessage((m) => seen.push(m));

    for (const request of [
      { kind: "ui_notify" }, // no message
      { kind: "ui_notify", message: 42 },
      { kind: "ui_notify", message: "m", type: "fatal" }, // not a toast kind
      { kind: "ui_notify", message: "m", type: 1 },
      { kind: "ui_status_bar", text: "t" }, // no id
      { kind: "ui_status_bar", id: "s" }, // no text
      { kind: "ui_status_bar", id: 1, text: "t" },
      { kind: "ui_status_bar", id: "s", text: null },
    ]) {
      expect(() =>
        deliver({
          pluginId: "alpha",
          msg: { type: "hostRequest", requestId: "r", request },
        }),
      ).not.toThrow();
    }
    expect(seen).toEqual([]);

    for (const request of [
      { kind: "ui_notify", message: "m" },
      { kind: "ui_notify", message: "m", type: "error" },
      { kind: "ui_notify", message: "m", type: "info" },
      { kind: "ui_notify", message: "m", type: "warning" },
      { kind: "ui_status_bar", id: "s", text: "t" },
      // An empty string is legitimate: it is how a plugin clears its own item.
      { kind: "ui_status_bar", id: "s", text: "" },
    ]) {
      deliver({
        pluginId: "alpha",
        msg: { type: "hostRequest", requestId: "r", request },
      });
    }
    expect(seen).toHaveLength(6);
  });

  it("§385 delivers well-formed prompt requests and drops broken ones", async () => {
    const transport = await createHostTransport("alpha");
    const seen: SandboxToHost[] = [];
    transport.onMessage((m) => seen.push(m));
    for (const request of [
      { kind: "prompt_quick_pick" },
      { items: [], kind: "prompt_quick_pick" },
      { items: [{ id: 1, label: "A" }], kind: "prompt_quick_pick" },
      { items: [{ id: "a", label: "A" }], kind: "prompt_quick_pick", opts: 3 },
      { kind: "prompt_input_box", opts: { value: "x".repeat(1001) } },
    ]) {
      deliver({
        msg: { request, requestId: "r", type: "hostRequest" },
        pluginId: "alpha",
      });
    }
    expect(seen).toEqual([]);
    for (const request of [
      { items: [{ id: "a", label: "A" }], kind: "prompt_quick_pick" },
      { kind: "prompt_input_box" },
      {
        kind: "prompt_input_box",
        opts: { placeholder: "p", title: "t", value: "v" },
      },
    ]) {
      deliver({
        msg: { request, requestId: "r", type: "hostRequest" },
        pluginId: "alpha",
      });
    }
    expect(seen).toHaveLength(3);
  });

  // §394 spec 0073 D13 — the F1 lesson above, for the render frames: `sandbox-code-blocks.test.ts`
  // drives the in-memory pair, which has no validator, so only this row sees a well-formed render
  // frame or request that the record drops, or a broken one it lets through. Each bound is met at
  // its value and refused one past it; the language bound is the manifest's (`CODE_BLOCK_LANG`).
  it("§394 delivers well-formed render frames and requests and drops broken ones", async () => {
    const transport = await createHostTransport("alpha");
    const seen: SandboxToHost[] = [];
    transport.onMessage((m) => seen.push(m));
    const asked = (request: unknown) => ({
      request,
      requestId: "r",
      type: "hostRequest",
    });
    for (const msg of [
      { id: "render-1", ok: true, type: "renderResult" }, // no html
      {
        html: "x".repeat(MAX_RENDERED_HTML_BYTES + 1),
        id: "render-1",
        ok: true,
        type: "renderResult",
      },
      { css: 1, html: "", id: "render-1", ok: true, type: "renderResult" },
      { id: "render-1", ok: false, type: "renderResult" }, // no error
      {
        error: "e".repeat(MAX_RENDER_ERROR_CHARS * 4 + 1),
        id: "render-1",
        ok: false,
        type: "renderResult",
      },
      {
        html: "",
        id: "r".repeat(MAX_FRAME_ID_CHARS + 1),
        ok: true,
        type: "renderResult",
      },
      { ok: true, type: "actionResult" }, // no id
      {
        id: "r".repeat(MAX_FRAME_ID_CHARS + 1),
        ok: true,
        type: "actionResult",
      },
      { id: "action-1", ok: false, type: "actionResult" }, // no error
      {
        error: "e".repeat(MAX_RENDER_ERROR_CHARS * 4 + 1),
        id: "action-1",
        ok: false,
        type: "actionResult",
      },
      {
        registered: { codeBlocks: [1], commands: [], events: [] },
        type: "ready",
      },
      asked({ kind: "render_get_source" }),
      asked({
        id: "r".repeat(MAX_FRAME_ID_CHARS + 1),
        kind: "render_get_source",
      }),
      asked({ kind: "render_invalidate", lang: 3 }),
      asked({
        kind: "render_invalidate",
        lang: "x".repeat(MAX_CODE_BLOCK_LANG_CHARS + 1),
      }),
    ]) {
      deliver({ msg, pluginId: "alpha" });
    }
    expect(seen).toEqual([]);
    for (const msg of [
      { html: "", id: "render-1", ok: true, type: "renderResult" },
      {
        html: "",
        id: "r".repeat(MAX_FRAME_ID_CHARS),
        ok: true,
        type: "renderResult",
      },
      { css: "", html: "", id: "render-1", ok: true, type: "renderResult" },
      { error: "e", id: "render-1", ok: false, type: "renderResult" },
      { id: "action-1", ok: true, type: "actionResult" },
      { error: "e", id: "action-1", ok: false, type: "actionResult" },
      {
        error: "e".repeat(MAX_RENDER_ERROR_CHARS * 4),
        id: "r".repeat(MAX_FRAME_ID_CHARS),
        ok: false,
        type: "actionResult",
      },
      {
        registered: { codeBlocks: ["chart"], commands: [], events: [] },
        type: "ready",
      },
      asked({ id: "render-1", kind: "render_get_source" }),
      asked({ kind: "render_invalidate" }),
      asked({
        kind: "render_invalidate",
        lang: "x".repeat(MAX_CODE_BLOCK_LANG_CHARS),
      }),
    ]) {
      deliver({ msg, pluginId: "alpha" });
    }
    expect(seen).toHaveLength(11);
    // The bound above is the longest language a manifest may declare, and no longer.
    expect(CODE_BLOCK_LANG.test("x".repeat(MAX_CODE_BLOCK_LANG_CHARS))).toBe(
      true,
    );
    expect(
      CODE_BLOCK_LANG.test("x".repeat(MAX_CODE_BLOCK_LANG_CHARS + 1)),
    ).toBe(false);
  });

  /** §394 plan 0126 P8 — `ui_set_panel` has its validator (`isSetPanel`): an id of at most
   *  `MAX_PANEL_ID_CHARS`, `html`, an optional `css`, each within the UTF-16 floor of its byte cap.
   *  What fails this: a validator that skips one of the fields or the id's bound (its broken request
   *  below is then delivered), or a bound below the longest id a manifest may declare (the max-length
   *  id is then dropped). The record is a mapped type, so a missing entry does not compile. */
  it("§394 plan 0126 delivers a well-formed ui_set_panel and drops broken ones", async () => {
    const transport = await createHostTransport("alpha");
    const seen: SandboxToHost[] = [];
    transport.onMessage((m) => seen.push(m));
    const asked = (request: unknown) => ({
      msg: { request, requestId: "r", type: "hostRequest" },
      pluginId: "alpha",
    });
    for (const request of [
      { html: "", kind: "ui_set_panel" }, // no id
      { html: "", id: 1, kind: "ui_set_panel" },
      {
        html: "",
        id: "p".repeat(MAX_PANEL_ID_CHARS + 1),
        kind: "ui_set_panel",
      },
      { id: "p", kind: "ui_set_panel" }, // no html
      { css: 1, html: "", id: "p", kind: "ui_set_panel" },
      {
        html: "x".repeat(MAX_RENDERED_HTML_BYTES + 1),
        id: "p",
        kind: "ui_set_panel",
      },
      {
        css: "x".repeat(MAX_RENDERED_CSS_BYTES + 1),
        html: "",
        id: "p",
        kind: "ui_set_panel",
      },
    ]) {
      deliver(asked(request));
    }
    expect(seen).toEqual([]);
    for (const request of [
      { html: "", id: "p", kind: "ui_set_panel" },
      { html: "", id: "p".repeat(MAX_PANEL_ID_CHARS), kind: "ui_set_panel" },
      {
        css: "",
        html: "x".repeat(MAX_RENDERED_HTML_BYTES),
        id: "p",
        kind: "ui_set_panel",
      },
    ]) {
      deliver(asked(request));
    }
    expect(seen).toHaveLength(3);
  });

  /** §395 plan 0127 P10 — the three filetree requests have validators: shapes and the UTF-16 floor of
   *  their caps; the bridge judges every field. What fails this: a kind missing from
   *  `HOST_REQUEST_VALIDATORS` (the well-formed batch would be dropped — the record is a mapped type,
   *  so that one is a compile error too) or a validator that skips a field (a broken one delivered). */
  it("§395 delivers well-formed filetree requests and drops broken ones", async () => {
    const transport = await createHostTransport("alpha");
    const seen: SandboxToHost[] = [];
    transport.onMessage((m) => seen.push(m));
    const asked = (request: unknown) => ({
      msg: { request, requestId: "r", type: "hostRequest" },
      pluginId: "alpha",
    });
    for (const request of [
      { kind: "filetree_set_decorations" },
      { kind: "filetree_set_decorations", updates: {} },
      {
        kind: "filetree_set_decorations",
        updates: Array.from({ length: MAX_DECORATION_UPDATES + 1 }, () => ({})),
      },
      { kind: "filetree_define_icon", svg: "<svg/>" },
      { kind: "filetree_define_icon", name: "a" },
      { kind: "filetree_define_icon", name: "a", svg: ["<svg/>"] },
      {
        kind: "filetree_define_icon",
        name: "a".repeat(MAX_FILE_ICON_NAME_CHARS + 1),
        svg: "<svg/>",
      },
      {
        kind: "filetree_define_icon",
        name: "a",
        svg: "x".repeat(MAX_FILE_ICON_SVG_BYTES + 1),
      },
    ]) {
      deliver(asked(request));
    }
    expect(seen).toEqual([]);
    for (const request of [
      { kind: "filetree_clear_decorations" },
      { kind: "filetree_define_icon", name: "a", svg: "<svg/>" },
      { kind: "filetree_set_decorations", updates: [] },
    ]) {
      deliver(asked(request));
    }
    expect(seen).toHaveLength(3);
  });

  it("caps the document a plugin may install, at the frame", async () => {
    // §260 Phase 4b security review (MEDIUM-2) — `editor_set_markdown` is parsed and then
    // replaces the whole document in one transaction (a full re-render with NodeView
    // construction, measured in tens of seconds for a large document). Deferring to Rust's
    // 8 MiB report cap let one frame hang the app, 150 times a second. Refused HERE, before
    // the parse and the transaction, like any other malformed frame.
    const transport = await createHostTransport("alpha");
    const seen: SandboxToHost[] = [];
    transport.onMessage((m) => seen.push(m));

    const send = (markdown: string) =>
      deliver({
        pluginId: "alpha",
        msg: {
          type: "hostRequest",
          requestId: "r",
          request: { kind: "editor_set_markdown", markdown },
        },
      });

    // Comfortably larger than the project's own 10,000-line target, so a real document is
    // never the thing this refuses.
    send("x".repeat(2 * 1024 * 1024));
    expect(seen).toHaveLength(1);

    send("x".repeat(2 * 1024 * 1024 + 1));
    expect(seen).toHaveLength(1);
  });

  it("gives insertText its own bound, not the one written for UI strings", async () => {
    // §260 Phase 4b code review (I2) — `isRenderableText`'s 4096 is the limit for one-line
    // toast and status-bar text; inserting a template, a generated paragraph or a table is
    // ordinarily larger, and silently inheriting that bound made an ordinary call fail.
    const transport = await createHostTransport("alpha");
    const seen: SandboxToHost[] = [];
    transport.onMessage((m) => seen.push(m));

    const send = (text: string) =>
      deliver({
        pluginId: "alpha",
        msg: {
          type: "hostRequest",
          requestId: "r",
          request: { kind: "editor_insert_text", text },
        },
      });

    send("x".repeat(4097)); // would have been refused
    send("x".repeat(64 * 1024));
    expect(seen).toHaveLength(2);

    send("x".repeat(64 * 1024 + 1));
    expect(seen).toHaveLength(2);
  });

  // §388 spec 0067 §8 · §11-11 — the frame half of the new write: the same 64 KiB cap as
  // insertText (a larger write replaces the document, which is setMarkdown's job), and a
  // `replace` that is absent or exactly what `issueAnchor` mints.
  const REF = "0123456789abcdef0123456789abcdef";
  const sendEditorRequest = (request: Record<string, unknown>) =>
    deliver({
      pluginId: "alpha",
      msg: { type: "hostRequest", requestId: "r", request },
    });

  it("§388 gives insertMarkdown insertText's bound, at the frame", async () => {
    const transport = await createHostTransport("alpha");
    const seen: SandboxToHost[] = [];
    transport.onMessage((m) => seen.push(m));

    sendEditorRequest({
      kind: "editor_insert_markdown",
      markdown: "x".repeat(64 * 1024),
    });
    expect(seen).toHaveLength(1);

    for (const markdown of ["x".repeat(64 * 1024 + 1), 42, undefined, null]) {
      sendEditorRequest({ kind: "editor_insert_markdown", markdown });
    }
    expect(seen).toHaveLength(1);
  });

  it.each([
    ["editor_insert_markdown", { markdown: "x" }],
    ["editor_insert_text", { text: "x" }],
  ] as const)(
    "§388 admits %s's replace only as 32 lowercase hex digits",
    async (kind, body) => {
      const transport = await createHostTransport("alpha");
      const seen: SandboxToHost[] = [];
      transport.onMessage((m) => seen.push(m));

      for (const replace of [
        "abc",
        REF.toUpperCase(),
        42,
        null,
        "g".repeat(32), // not hex
        REF.slice(1), // 31 digits
        `${REF}0`, // 33 digits
        `${REF}\n`, // `$` without the m flag ends the string, not the line
        { toString: () => REF },
      ]) {
        sendEditorRequest({ kind, ...body, replace });
      }
      expect(seen).toEqual([]);

      sendEditorRequest({ kind, ...body });
      sendEditorRequest({ kind, ...body, replace: REF });
      expect(seen).toHaveLength(2);
    },
  );

  /** spec 0081 D10. What fails this: no `render_set_source` validator (the first frame is dropped
   *  too), a source cap other than insertText's, or a `block` that skips `REF_PATTERN`. */
  it("§394 bounds setSource's source at insertText's cap and its block at the ref shape", async () => {
    const transport = await createHostTransport("alpha");
    const seen: SandboxToHost[] = [];
    transport.onMessage((m) => seen.push(m));

    sendEditorRequest({
      block: REF,
      kind: "render_set_source",
      source: "x".repeat(64 * 1024),
    });
    expect(seen).toHaveLength(1);

    for (const request of [
      { block: REF, source: "x".repeat(64 * 1024 + 1) },
      { block: REF, source: 42 },
      { block: "ABC", source: "x" },
      { source: "x" },
    ]) {
      sendEditorRequest({ kind: "render_set_source", ...request });
    }
    expect(seen).toHaveLength(1);
  });

  it("§388 answers a malformed ref with a refusal that carries no code", async () => {
    // Spec 0067 §5 · §10: a frame-check refusal is not an editor refusal, so a plugin
    // branching on `code` does not mistake it for one. The coded half — a handler refusal
    // arriving with its code — is `editor-end-to-end.test.ts`.
    await createHostTransport("alpha");
    invoke.mockClear();

    deliver({
      pluginId: "alpha",
      msg: {
        type: "hostRequest",
        requestId: "req-9",
        request: {
          kind: "editor_insert_markdown",
          markdown: "x",
          replace: "abc",
        },
      },
    });

    const [, args] = invoke.mock.calls[0] as [string, { msg: unknown }];
    expect(args.msg).toEqual({
      error: expect.stringContaining("rejected"),
      ok: false,
      requestId: "req-9",
      type: "hostResponse",
    });
    expect(args.msg).not.toHaveProperty("code");
  });

  it("REFUSES a rejected hostRequest instead of leaving the plugin waiting", async () => {
    // §260 Phase 4b code review (I2) — a dropped frame is right for protocol noise, but a
    // `hostRequest` is awaited: with no answer the plugin's promise stays pending until
    // its own ~150 s stall timer, so an over-cap call looks like the app hung.
    const transport = await createHostTransport("alpha");
    const seen: SandboxToHost[] = [];
    transport.onMessage((m) => seen.push(m));
    invoke.mockClear();

    deliver({
      pluginId: "alpha",
      msg: {
        type: "hostRequest",
        requestId: "req-7",
        request: { kind: "editor_set_markdown", markdown: "x".repeat(3e6) },
      },
    });

    expect(seen).toEqual([]); // still not delivered to the host
    const [command, args] = invoke.mock.calls[0] as [
      string,
      { msg: unknown; pluginId: string },
    ];
    expect(command).toBe("plugin_sandbox_send");
    expect(args.pluginId).toBe("alpha");
    expect(args.msg).toEqual({
      error: expect.stringContaining("rejected"),
      ok: false,
      requestId: "req-7",
      type: "hostResponse",
    });

    // Protocol noise with nobody waiting is still dropped silently — answering an
    // uncorrelatable frame would just be more traffic.
    invoke.mockClear();
    deliver({ pluginId: "alpha", msg: { type: "ready", registered: null } });
    deliver({ pluginId: "alpha", msg: { type: "hostRequest", requestId: 7 } });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("does not answer an id the session is still working on", async () => {
    // §260 Phase 4b code review (M3) — the session refuses a replayed id because answering
    // one twice corrupts its bookkeeping, but this refusal runs BEFORE the session sees
    // anything and cannot consult it. The transport sees both halves, so it answers the
    // question locally: a malformed frame reusing a live id is dropped, leaving the real
    // answer to arrive.
    const transport = await createHostTransport("alpha");
    const seen: SandboxToHost[] = [];
    transport.onMessage((m) => seen.push(m));

    // A legitimate request, forwarded and still unanswered.
    deliver({
      pluginId: "alpha",
      msg: {
        type: "hostRequest",
        requestId: "req-live",
        request: { kind: "editor_get_markdown" },
      },
    });
    expect(seen).toHaveLength(1);
    invoke.mockClear();

    // The same id, now in a frame the validator rejects.
    deliver({
      pluginId: "alpha",
      msg: {
        type: "hostRequest",
        requestId: "req-live",
        request: { kind: "editor_insert_text", text: 42 },
      },
    });
    expect(invoke).not.toHaveBeenCalled();

    // Once the real answer has gone out, the id is no longer live and a later malformed
    // frame reusing it is refused normally rather than leaving the plugin waiting.
    transport.send({
      type: "hostResponse",
      ok: true,
      requestId: "req-live",
      value: 1,
    });
    await new Promise((r) => setTimeout(r, 0)); // plan 0127 P31 — let the chain settle that send
    invoke.mockClear();
    deliver({
      pluginId: "alpha",
      msg: {
        type: "hostRequest",
        requestId: "req-live",
        request: { kind: "editor_insert_text", text: 42 },
      },
    });
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("swallows a rejected send — the sandbox may not have connected yet", async () => {
    const transport = await createHostTransport("alpha");
    invoke.mockRejectedValueOnce(new Error("sandbox is not connected"));
    expect(() => transport.send({ type: "deactivate" })).not.toThrow();
    // let the rejection settle; an unhandled rejection would fail the run
    await Promise.resolve();
    await Promise.resolve();
  });

  it("close() unlistens and stops delivering", async () => {
    const transport = await createHostTransport("alpha");
    const seen: SandboxToHost[] = [];
    transport.onMessage((m) => seen.push(m));
    transport.close();
    expect(unlisten).toHaveBeenCalled();
    deliver({ pluginId: "alpha", msg: { type: "activateError", error: "x" } });
    expect(seen).toEqual([]);
  });

  // §260 3c-2a review (M5) — the handshake property, composed rather than in
  // pieces: `plugin_sandbox_send` rejects until the sandbox calls
  // `plugin_sandbox_connect`, and the session's retry is what makes activate land
  // anyway. Tested through the REAL transport so a `send` that stopped swallowing,
  // or a dropped retry, fails here.
  it("activate still lands when early sends are rejected until the sandbox connects", async () => {
    vi.useFakeTimers();
    try {
      const sent: unknown[] = [];
      let sandboxConnected = false;
      invoke.mockImplementation(async (cmd: string, args: { msg: unknown }) => {
        if (cmd !== "plugin_sandbox_send") return undefined;
        if (!sandboxConnected) throw new Error("sandbox is not connected");
        sent.push(args.msg);
        return undefined;
      });

      const transport = await createHostTransport("alpha");
      const session = new SandboxSession(transport);
      const activated = session.activate("alpha", DECLARED);

      await vi.advanceTimersByTimeAsync(300); // every send so far rejected
      expect(sent).toEqual([]);

      sandboxConnected = true; // the sandbox has now registered its channel
      await vi.advanceTimersByTimeAsync(300); // the retry re-sends and lands
      expect(sent.length).toBeGreaterThan(0);

      // The sandbox answers over the s2h path; activate resolves with the manifest.
      deliver({
        pluginId: "alpha",
        msg: { type: "ready", registered: { commands: ["ping"], events: [] } },
      });
      await expect(activated).resolves.toBe(DECLARED);
    } finally {
      vi.useRealTimers();
    }
  });

  // `unlisten()` invokes an IPC command, which can reject while the app is tearing
  // down; the mock rejects so an unhandled rejection would fail this run.
  it("close() swallows a rejected unlisten", async () => {
    unlisten.mockRejectedValueOnce(new Error("window gone"));
    const transport = await createHostTransport("alpha");
    expect(() => transport.close()).not.toThrow();
    await Promise.resolve();
    await Promise.resolve();
  });
});
