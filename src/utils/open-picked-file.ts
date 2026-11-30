// issue 779 — the app's "Open File": `useFileOperations().handleOpenFile` (the menu,
// Cmd+O, the home screen and the command palette) and the "+" menu (`ContextAddMenu`).
//
// The picker (§332) only records the file's approval; it registers no context. The
// registration — which is what lets Rust read the file (`check_vault`), and also what
// grants its asset scope — comes from `add_context`, after checking that approval. So
// the read has to go through `openFileByPath`, which makes sure a registered context
// covers the file first (§89). Both entries call this one function: the "+" menu already
// opened through `openFileByPath` while the hook read on its own, and with nothing
// open that read was refused.
import type { Locale } from "../i18n";

import { t } from "../i18n";
import { pickApprovedFile } from "../ipc/approval";
import { useSettingsStore } from "../stores/settings/store";
import { useUIStore } from "../stores/ui/ui";
import { logger } from "./logger";
import { openFileByPath } from "./open-file";
import { basename } from "./path-utils";

/**
 * Ask for a file and open it. A cancelled picker does nothing. A failure is shown as
 * well as logged: the dialog has closed, and nothing else on screen says why. A
 * refused context switch is not a failure — `openFileByPath` resolves "refused" and
 * `switchContext` has already told the user (§333).
 *
 * Takes no argument, and must not: the home screen hands it to `onClick` as it is, so
 * React calls it with the click event.
 */
export async function openPickedFile(): Promise<void> {
  let selected: null | string = null;
  try {
    selected = await pickApprovedFile();
    if (selected) await openFileByPath(selected);
  } catch (err) {
    logger.error("[openPickedFile] failed:", err);
    const locale = useSettingsStore.getState().locale as Locale;
    useUIStore
      .getState()
      .showToast(
        selected
          ? t("fileOpen.failed", locale, { name: basename(selected) })
          : t("fileOpen.failedUnnamed", locale),
        "error",
      );
  }
}
