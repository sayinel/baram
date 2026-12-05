// §394 spec 0073 D11 — where a judged click in a rendered code block goes: the view's handlers, as
// `panelClickHandlers` (`panels-host.ts`) is a panel's. The block view hands them to
// `handleRenderedClicks` (`rendered-code-block-view.ts`). An action names the clicked block by the
// view's position, and `dispatchRenderedAction` mints that block's token (spec 0081 D2).

import { openUrl } from "@tauri-apps/plugin-opener";

import type { RendererBinding } from "./code-block-registry";
import type { RenderedClickHandlers } from "./rendered-clicks";
import type { Editor } from "@tiptap/core";

import { logger } from "../../utils/logger";
import { codeBlockInfo } from "./code-block-info";
import { dispatchRenderedAction } from "./code-blocks-api";
import { openPluginNoteLink } from "./note-link";

/**
 * The destinations of a judged click in the block `site` draws: `binding`'s block at `getPos()` in
 * `editor`. `label` gives the block's `Plugin · {name}` at the click — the badge of a refused note
 * link's toast.
 *
 * A click lands on a block on screen, whose editor holds a nameable note; while it does not
 * (`codeBlockInfo` → `null`), or the view has no position, an action dispatches nothing, and a note
 * link without a context is refused (`openPluginNoteLink`).
 */
export function codeBlockClickHandlers(
  site: {
    binding: RendererBinding;
    editor: Editor;
    getPos: () => number | undefined;
  },
  label: () => string,
): RenderedClickHandlers {
  const { binding, editor, getPos } = site;
  const info = () => codeBlockInfo(editor, binding.lang, binding.tier);
  return {
    action: (name) => {
      const at = info();
      const pos = getPos();
      if (at === null || pos === undefined) return;
      void dispatchRenderedAction(binding, {
        action: name,
        editor,
        info: at,
        pos,
      });
    },
    link: (href) => {
      openUrl(href).catch((err: unknown) => {
        logger.error("[PluginBlock] opening a link failed:", err);
      });
    },
    note: (path, target) => {
      void openPluginNoteLink(info()?.context ?? null, path, label(), target);
    },
  };
}
