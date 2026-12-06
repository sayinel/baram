// §260 Phase 4a — routes one sandboxed plugin's host-mediated requests to the bridge
// that owns each service. Split from the bridges themselves because 3c-2c's single
// handler put ONE capability check (`ai`) ahead of the switch: adding a second service
// there would have made `ui` require the `ai` grant. Each bridge now owns its own gate,
// and this file owns only the routing.

import type { HostRequestHandlerOptions } from "./host-ai-bridge";
import type { EditorRequestHandlerOptions } from "./host-editor-bridge";
import type { FileTreeRequestHandlerOptions } from "./host-file-tree-bridge";
import type { PromptRequestHandlerOptions } from "./host-prompt-bridge";
import type { RenderRequestHandlerOptions } from "./host-render-bridge";
import type { SettingsRequestHandlerOptions } from "./host-settings-bridge";
import type { UIRequestHandlerOptions } from "./host-ui-bridge";
import type { SandboxHostRequest } from "./protocol";
import type { HostRequestHandler } from "./sandbox-session";

import { createAIRequestHandler } from "./host-ai-bridge";
import { createEditorRequestHandler } from "./host-editor-bridge";
import { createFileTreeRequestHandler } from "./host-file-tree-bridge";
import { createPromptRequestHandler } from "./host-prompt-bridge";
import { createRenderRequestHandler } from "./host-render-bridge";
import { createSettingsRequestHandler } from "./host-settings-bridge";
import { createUIRequestHandler } from "./host-ui-bridge";

export type HostServicesOptions = HostRequestHandlerOptions &
  Omit<EditorRequestHandlerOptions, "capabilities" | "pluginId"> &
  Omit<
    FileTreeRequestHandlerOptions,
    "capabilities" | "pluginId" | "pluginName"
  > &
  Omit<PromptRequestHandlerOptions, "pluginId" | "pluginName"> &
  Omit<RenderRequestHandlerOptions, "capabilities" | "pluginId"> &
  Omit<SettingsRequestHandlerOptions, "capabilities" | "pluginId"> &
  Omit<UIRequestHandlerOptions, "capabilities" | "pluginId">;

/**
 * The `HostRequestHandler` for one sandboxed plugin.
 *
 * The `default` branch's `never` assignment is load-bearing: it makes `tsc` fail when
 * `SandboxHostRequest` gains a member that nothing routes, which is the compile-time
 * half of the lesson from 3c-2c F1 (`hostRequest` shipped dead because a runtime
 * allowlist was missed). The other half lives in `tauri-host-transport`'s validator
 * record — a request type needs BOTH to actually work.
 */
export function createHostRequestHandler(
  options: HostServicesOptions,
): HostRequestHandler {
  const ai = createAIRequestHandler(options);
  const editor = createEditorRequestHandler(options);
  const fileTree = createFileTreeRequestHandler(options);
  const prompt = createPromptRequestHandler(options);
  const render = createRenderRequestHandler(options);
  const settings = createSettingsRequestHandler(options);
  const ui = createUIRequestHandler(options);
  return async (request: SandboxHostRequest, onToken) => {
    switch (request.kind) {
      case "ai_complete":
      case "ai_list_models":
      case "ai_stream":
        return ai(request, onToken);
      case "editor_get_markdown":
      case "editor_get_selection":
      case "editor_get_text":
      case "editor_insert_markdown":
      case "editor_insert_text":
      case "editor_set_markdown":
        return editor(request);
      case "filetree_clear_decorations":
      case "filetree_define_icon":
      case "filetree_set_decorations":
        return fileTree(request);
      case "prompt_input_box":
      case "prompt_quick_pick":
        return prompt(request, onToken);
      case "render_get_source":
      case "render_invalidate":
      case "render_set_source":
        return render(request);
      case "settings_read":
        return settings(request);
      case "ui_notify":
      case "ui_set_panel":
      case "ui_status_bar":
        return ui(request);
      default: {
        // A newer sandbox bundle against an older host: a clear error beats an
        // `undefined` the plugin would mistake for a result.
        const unknown: never = request;
        throw new Error(`unsupported host request: ${JSON.stringify(unknown)}`);
      }
    }
  };
}
