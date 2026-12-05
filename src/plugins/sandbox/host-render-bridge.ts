// §394 spec 0073 D13 · plan 0125 P11 — the host side of a sandboxed plugin's `render_*` requests:
// stage a waiting render's source — or a running action's, spec 0081 D10 — for the sandbox to
// pull, apply `invalidate`, and write a clicked block's source (`setSource`, spec 0081 D2). Gated
// on `codeblocks`, as the ai, editor, settings and ui bridges are on their own grants (the prompt
// bridge is gated on invocation rights instead).

import type { PluginCapability } from "../types";
import type { SandboxHostRequest } from "./protocol";

import { pluginSandboxStage } from "../../ipc/plugin-invoke";
import { writeCodeBlockSource } from "../rendered/code-block-write";
import { createRequiredCapabilityGate } from "./capability-gate";

export interface RenderRequestHandlerOptions {
  capabilities: readonly PluginCapability[];
  /** `ctx.codeBlocks.invalidate` for this plugin, by the code-blocks API's rule. Absent: nothing to invalidate. */
  invalidate?: (lang?: string) => void;
  pluginId: string;
  /**
   * The source of a waiting render, or of a running action whose frame went without it —
   * `SandboxSession.renderSource`. Absent: no render waits and no action's source is held.
   */
  renderSource?: (id: string) => string | undefined;
  /**
   * `ctx.codeBlocks.setSource` for this plugin; its throw is the request's refusal. Injectable for
   * tests; defaults to `writeCodeBlockSource` under this plugin's id, the trusted tier's write.
   */
  setSource?: (block: string, source: string) => void;
  /** Injectable for tests; defaults to the host-only staging command. */
  stage?: (pluginId: string, payload: string) => Promise<void>;
}

type RenderRequest = Extract<SandboxHostRequest, { kind: `render_${string}` }>;

export function createRenderRequestHandler(
  options: RenderRequestHandlerOptions,
): (request: RenderRequest) => Promise<unknown> {
  const {
    capabilities,
    invalidate = () => {},
    pluginId,
    renderSource = () => undefined,
    setSource = (block, source) =>
      writeCodeBlockSource(pluginId, block, source),
    stage = pluginSandboxStage,
  } = options;
  const requireCodeBlocks = createRequiredCapabilityGate(
    pluginId,
    capabilities,
    "codeblocks",
  );
  return async (request) => {
    requireCodeBlocks();
    switch (request.kind) {
      case "render_get_source": {
        const source = renderSource(request.id);
        if (source === undefined) {
          throw new Error(
            `no render "${request.id}" is waiting for its source`,
          );
        }
        // Staged, never answered inline (`plugin/staging.rs`): AWAITED before the answer, which is
        // what tells the sandbox to pull.
        await stage(pluginId, source);
        return undefined;
      }
      case "render_invalidate":
        invalidate(request.lang);
        return undefined;
      case "render_set_source":
        setSource(request.block, request.source);
        return undefined;
    }
  };
}
