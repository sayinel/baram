// §394 spec 0073 D13 · plan 0125 P11 — the host side of `render_*`: gated on `codeblocks` like the
// ai, editor, settings and ui bridges on their own grants.
import type { PluginCapability } from "../../types";

import { describe, expect, it, vi } from "vitest";

import { createRenderRequestHandler } from "../host-render-bridge";

/** A token's shape (`issueAnchor` mints 32 lowercase hex digits); no table holds this one. */
const REF = "0123456789abcdef0123456789abcdef";

function handler(capabilities: PluginCapability[]) {
  const invalidate = vi.fn();
  const stage = vi.fn(async (_pluginId: string, _payload: string) => {});
  const call = createRenderRequestHandler({
    capabilities,
    invalidate,
    pluginId: "p",
    renderSource: (id) => (id === "render-1" ? "src" : undefined),
    stage,
  });
  return { call, invalidate, stage };
}

describe("createRenderRequestHandler", () => {
  /** What fails this: no `codeblocks` gate — both requests would reach the code-blocks API. The
   *  pair: with the grant, the same two requests stage the source and invalidate. Refused BEFORE
   *  the work, as the settings bridge refuses: nothing staged, nothing invalidated. */
  it("refuses both requests without codeblocks, and serves them with it", async () => {
    const denied = handler(["commands"]);
    for (const request of [
      { id: "render-1", kind: "render_get_source" },
      { kind: "render_invalidate", lang: "chart" },
    ] as const) {
      await expect(denied.call(request)).rejects.toThrow(
        /requires the "codeblocks" capability/,
      );
    }
    expect(denied.stage).not.toHaveBeenCalled();
    expect(denied.invalidate).not.toHaveBeenCalled();

    const granted = handler(["codeblocks"]);
    await expect(
      granted.call({ id: "render-1", kind: "render_get_source" }),
    ).resolves.toBeUndefined();
    await expect(
      granted.call({ kind: "render_invalidate", lang: "chart" }),
    ).resolves.toBeUndefined();
    expect(granted.stage).toHaveBeenCalledWith("p", "src");
    expect(granted.invalidate).toHaveBeenCalledWith("chart");
  });

  /** spec 0081 D2 · D10. What fails this: a `render_set_source` case outside the `codeblocks`
   *  gate, or one that drops `block` or `source` on the way to `setSource`. The pair: with the
   *  grant, the spy receives both. */
  it("hands render_set_source to setSource behind the codeblocks gate", async () => {
    const request = {
      block: REF,
      kind: "render_set_source",
      source: "s",
    } as const;
    const deniedSpy = vi.fn();
    const denied = createRenderRequestHandler({
      capabilities: [],
      pluginId: "p",
      setSource: deniedSpy,
    });
    await expect(denied(request)).rejects.toThrow(
      /requires the "codeblocks" capability/,
    );
    expect(deniedSpy).toHaveBeenCalledTimes(0);

    const setSource = vi.fn();
    const granted = createRenderRequestHandler({
      capabilities: ["codeblocks"],
      pluginId: "p",
      setSource,
    });
    await expect(granted(request)).resolves.toBeUndefined();
    expect(setSource.mock.calls).toEqual([[REF, "s"]]);
  });

  /** spec 0081 D9. What fails this: a default `setSource` that does nothing, or one that writes
   *  for no plugin — a token this table never issued would then pass. */
  it("writes through writeCodeBlockSource for its own plugin by default", async () => {
    const call = createRenderRequestHandler({
      capabilities: ["codeblocks"],
      pluginId: "p",
    });
    await expect(
      call({ block: REF, kind: "render_set_source", source: "s" }),
    ).rejects.toMatchObject({ code: "block-expired" });
  });
});
