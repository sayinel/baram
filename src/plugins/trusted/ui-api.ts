// §69 Plugin UI API (TRUSTED tier only) — the one module in the plugin system that
// touches the DOM: status-bar items, sidebar panels, settings tabs, injected styles,
// and file viewers all go through `document.head` / the plugin UI store from here.
//
// Split out of `extension-context.ts` (§298 review) alongside `plugin-host-registry.ts`
// and `plugin-ai-policy.ts` so the §259 SECURITY LIMITATION comment in
// `extension-context.ts` covers exactly the trusted-tier assembly it is about, rather
// than also shadowing tier-neutral code the sandboxed tier legitimately depends on.
import type {
  Disposable,
  PluginCapability,
  StatusBarItem,
  UIAPI,
} from "../types";

import { dropAnchors } from "../../extensions/plugins/selection-anchors";
import { useUIStore } from "../../stores/ui/ui";
import {
  clearFileDecorationsFor,
  defineFileIconFor,
  releaseFileTree,
  setFileDecorationsFor,
} from "../file-decorations/decoration-host";
import { RELEASED_MESSAGE, trustedLocate } from "../file-decorations/validate";
import { pluginSourceLabel } from "../plugin-text";
import { usePluginUIStore } from "../plugin-ui-store";
import { clearPromptGate } from "../prompt-gate";
import { dropBlockTokens } from "../rendered/code-block-write";
import { releaseCodeBlocks } from "../rendered/code-blocks-api";
import { releasePanels } from "../rendered/panel-contents";
import { UI_CAPABILITIES } from "../types";

let uiItemCounter = 0;

/**
 * §395 spec 0074 D15 — per plugin id, the "released" switch of every `createUIAPI` instance made for it.
 * `unregisterPluginUI` flips and drops them, so a late file tree call on an unloaded instance's
 * `ctx.ui` is rejected instead of opening a new line for a plugin that is gone (or landing in a
 * re-loaded instance's map, both being keyed by plugin id).
 */
const releaseSwitches = new Map<string, Set<() => void>>();

export function createUIAPI(
  pluginId: string,
  capabilities: Set<PluginCapability>,
  disposables: Disposable[],
  /**
   * §260 Phase 4a security re-review — the trusted tier attributes its toasts too, or
   * "no badge" would not actually mean "the app is speaking": a trusted plugin's message
   * would read as the app's own. Out of §260's boundary scope (a trusted plugin can call
   * the store directly), but it is what makes the badge a usable signal for the user.
   */
  displayName?: string,
): UIAPI {
  const require = (cap: PluginCapability, method: string) => {
    if (!capabilities.has(cap)) {
      throw new Error(
        `Plugin requires "${cap}" capability to call ui.${method}. ` +
          `Add "${cap}" to the capabilities array in baram-plugin.json.`,
      );
    }
  };
  // §395 plan 0127 P25 — `filetree` opens `ctx.ui` too (`extension-context.ts`), but not the surfaces the
  // object used to stand for: the toast and injected styles keep needing one of `UI_CAPABILITIES`, the
  // rule the sandboxed `ui_notify` gate and the docs' table state.
  const requireUISurface = (method: string) => {
    if (UI_CAPABILITIES.some((cap) => capabilities.has(cap))) return;
    throw new Error(
      `Plugin requires one of ${UI_CAPABILITIES.map((cap) => `"${cap}"`).join(", ")} capability to call ui.${method}. ` +
        `Add one to the capabilities array in baram-plugin.json.`,
    );
  };
  const label = pluginSourceLabel(displayName, pluginId);
  // §395 D15 — the three file tree methods only; the other surfaces keep their behaviour after unload.
  let released = false;
  const switches = releaseSwitches.get(pluginId) ?? new Set<() => void>();
  switches.add(() => {
    released = true;
  });
  releaseSwitches.set(pluginId, switches);
  // The capability refusal comes first (§6, P24): a plugin without `filetree` meets that sentence
  // whether or not it was released.
  const fileTreeGate = (method: string) => {
    require("filetree", method);
    if (released) throw new Error(RELEASED_MESSAGE);
  };
  return {
    // §395 spec 0074 §5.3 — judged, paced and applied by the tier-neutral host (`decoration-host.ts`).
    // Async, so a missing `filetree` rejects the call's promise, as the sandboxed bridge's refusal does
    // (§6 — the same sentence, `fileTreeCapabilityMessage`).
    async clearFileDecorations(): Promise<void> {
      fileTreeGate("clearFileDecorations");
      return clearFileDecorationsFor(pluginId);
    },
    async defineFileIcon(name: string, svg: string): Promise<void> {
      fileTreeGate("defineFileIcon");
      return defineFileIconFor(pluginId, name, svg);
    },
    async setFileDecorations(updates): Promise<void> {
      fileTreeGate("setFileDecorations");
      return setFileDecorationsFor(pluginId, label, updates, trustedLocate);
    },
    showNotification(
      message: string,
      type?: "error" | "info" | "warning",
    ): void {
      requireUISurface("showNotification");
      useUIStore.getState().showToast(message, type, label);
    },
    showStatusBarItem(
      text: string,
      align: "left" | "right" = "right",
    ): StatusBarItem {
      require("statusbar", "showStatusBarItem");
      const itemId = `${pluginId}:sb:${++uiItemCounter}`;
      usePluginUIStore
        .getState()
        .registerStatusBarItem({ align, itemId, pluginId, text });
      const item: StatusBarItem = {
        setText: (t) =>
          usePluginUIStore.getState().updateStatusBarItem(itemId, t),
        dispose: () => usePluginUIStore.getState().removeStatusBarItem(itemId),
      };
      disposables.push({ dispose: item.dispose });
      return item;
    },
    addSidebarPanel(opts) {
      require("sidebar", "addSidebarPanel");
      const panelId = `${pluginId}:${opts.id}`;
      usePluginUIStore.getState().registerSidebarPanel({
        icon: opts.icon,
        kind: "dom",
        onMount: opts.onMount,
        onUnmount: opts.onUnmount,
        panelId,
        pluginId,
        title: opts.title,
      });
      const disposable: Disposable = {
        dispose: () => usePluginUIStore.getState().removeSidebarPanel(panelId),
      };
      disposables.push(disposable);
      return disposable;
    },
    addSettingsTab(opts) {
      require("settings", "addSettingsTab");
      const tabId = `${pluginId}:${opts.id}`;
      usePluginUIStore.getState().registerSettingsTab({
        onMount: opts.onMount,
        onUnmount: opts.onUnmount,
        pluginId,
        tabId,
        title: opts.title,
      });
      const disposable: Disposable = {
        dispose: () => usePluginUIStore.getState().removeSettingsTab(tabId),
      };
      disposables.push(disposable);
      return disposable;
    },
    // Injects into document.head (light DOM); does NOT reach Shadow-DOM panel
    // content — plugins style shadow content from inside onMount(el).
    addStyle(css: string): Disposable {
      requireUISurface("addStyle");
      const el = document.createElement("style");
      el.setAttribute("data-baram-plugin", pluginId);
      el.textContent = css;
      document.head.appendChild(el);
      const disposable: Disposable = { dispose: () => el.remove() };
      disposables.push(disposable);
      return disposable;
    },
    registerFileViewer(opts) {
      require("viewer", "registerFileViewer");
      // §392 spec 0071 §4 — refused here, at registration, so a viewer that cannot hand its
      // text back never gets an editing mount. Thrown inside `activate`, either refusal fails
      // the plugin's whole load.
      if (opts.editable === true) {
        if (typeof opts.getText !== "function") {
          throw new Error(
            `ui.registerFileViewer("${opts.id}"): an editable viewer needs getText(el). ` +
              "The host calls it to take the viewer's text when it saves or switches away.",
          );
        }
        // Consent, not a boundary (spec D6): `files` is what the install prompt words as
        // "read and write files". `capabilities` is the set narrowed to that consent.
        if (!capabilities.has("files")) {
          throw new Error(
            `Plugin requires "files" capability to register an editable viewer ("${opts.id}"). ` +
              `Add "files" to the capabilities array in baram-plugin.json.`,
          );
        }
      }
      const viewerId = `${pluginId}:${opts.id}`;
      usePluginUIStore.getState().registerFileViewer({
        // §392 Only an editable registration carries these two keys, so every other viewer is
        // stored exactly as before.
        ...(opts.editable === true
          ? { editable: true, getText: opts.getText }
          : {}),
        // Normalize once at the boundary so matching never re-parses
        extensions: opts.extensions.map((e) =>
          e.replace(/^\./, "").toLowerCase(),
        ),
        onMount: opts.onMount,
        onUnmount: opts.onUnmount,
        onUpdate: opts.onUpdate,
        pluginId,
        viewerId,
      });
      const disposable: Disposable = {
        dispose: () => usePluginUIStore.getState().removeFileViewer(viewerId),
      };
      disposables.push(disposable);
      return disposable;
    },
  };
}

/**
 * Unregister the per-plugin host state a plugin leaves behind: status-bar items, injected
 * styles, an open prompt and its gate state (§385), its code block languages, renderers and
 * cached renders (§394 — plan 0125 P24), its sandboxed panels' content (§394 — plan 0126 P9), its file decorations, file icons and their rules, rejecting its waiting file tree calls and every later one on its old `ctx.ui` (§395 — spec 0074 D15), and the refs it read (§388 — spec 0067 §7.4). Called
 * on every unload path (`plugin-loader.ts`, `plugin-lifecycle.ts`).
 */
export function unregisterPluginUI(pluginId: string): void {
  clearPromptGate(pluginId);
  releaseCodeBlocks(pluginId);
  releasePanels(pluginId);
  // Flip the old instances' switches BEFORE the sweep, so no call slips in between.
  for (const flip of releaseSwitches.get(pluginId) ?? []) flip();
  releaseSwitches.delete(pluginId);
  releaseFileTree(pluginId);
  dropAnchors(pluginId);
  // The `codeblock:` namespace, which `dropAnchors(pluginId)` does not match (spec 0081 D5).
  dropBlockTokens(pluginId);
  usePluginUIStore.getState().unregisterPlugin(pluginId);
  document.head
    .querySelectorAll(`style[data-baram-plugin="${pluginId}"]`)
    .forEach((n) => n.remove());
}
