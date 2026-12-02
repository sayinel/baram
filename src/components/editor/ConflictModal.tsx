// §Phase5: External file change conflict modal
// Shown when a cached/open tab's file was modified externally while the tab had unsaved edits
// (`isTabUnsaved`).
// Diff/compare is folded into Merge (the merge view doubles as a diff view).
import type { MouseEvent } from "react";
import { useEffect, useRef } from "react";

import { TriangleAlert } from "lucide-react";

import {
  conflictAnswered,
  mergeConflictOnScreen,
} from "../../hooks/conflict-turns";
import { useTranslation } from "../../i18n/useTranslation";
import { useUIStore } from "../../stores/ui/ui";
import { basename } from "../../utils/path-utils";

interface ConflictModalProps {
  filePath: string;
  onKeepLocal: () => void;
  onMerge: () => void;
  onReload: () => void;
}

/**
 * §3.6 Answering one conflict puts the next waiting one's dialog in its place at once (#789 B), under
 * the same pointer and keys. So no button is focused when a dialog opens — the dialog itself is, and
 * Enter pressed again (or held) after answering one file answers nothing for the next. Reload and Keep
 * Local each give up one side's text. Mounted once per conflict (`key` in the wrapper).
 */
export function ConflictModal({
  filePath,
  onReload,
  onKeepLocal,
  onMerge,
}: ConflictModalProps) {
  const { t } = useTranslation();
  const fileName = basename(filePath);
  const dialogRef = useRef<HTMLDivElement>(null);
  // The file name is set in bold inside a translated sentence, and a translation may put it anywhere in
  // that sentence, so the sentence is cut at its `{name}` placeholder rather than built around the name.
  const [beforeName, afterName = ""] = t("conflict.dialog.modified").split(
    "{name}",
  );

  useEffect(() => {
    dialogRef.current?.focus();
  }, []);

  return (
    <div className="conflict-modal-overlay">
      <div
        aria-labelledby="conflict-modal-title"
        aria-modal="true"
        className="conflict-modal"
        ref={dialogRef}
        role="dialog"
        tabIndex={-1}
      >
        <div aria-hidden="true" className="conflict-modal-icon">
          <TriangleAlert className="icon-inline" size="1em" />
        </div>
        <h2 className="conflict-modal-title" id="conflict-modal-title">
          {t("conflict.dialog.title")}
        </h2>
        <p className="conflict-modal-message">
          {beforeName}
          <strong>{fileName}</strong>
          {afterName}
          <br />
          {t("conflict.dialog.question")}
        </p>
        <div className="conflict-modal-actions">
          <button
            className="conflict-modal-btn conflict-modal-btn-reload"
            onClick={firstClickOnly(onReload)}
          >
            {t("conflict.dialog.reload")}
          </button>
          <button
            className="conflict-modal-btn conflict-modal-btn-keep"
            onClick={firstClickOnly(onKeepLocal)}
          >
            {t("conflict.dialog.keepLocal")}
          </button>
          <button
            className="conflict-modal-btn conflict-modal-btn-merge"
            onClick={firstClickOnly(onMerge)}
          >
            {t("conflict.dialog.merge")}
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * §3.6 A click that is not the first of its click sequence (`detail > 1`) does not answer: the second
 * click of a double-click that answered one conflict lands on the next one's dialog, which took that
 * dialog's place under the pointer. Keyboard activation clicks with `detail` 0.
 */
function firstClickOnly(answer: () => void) {
  return (event: MouseEvent<HTMLButtonElement>) => {
    if (event.detail > 1) return;
    answer();
  };
}

/**
 * §Phase5: Connected wrapper — reads from UIStore and supplies callbacks.
 * Mounted once in AppDialogs.tsx; shows/hides based on conflictModal store state.
 * §3.6 Reload and Keep Local answer the conflict, and the next waiting one is asked; Merge leaves it
 * being answered in the merge view (`hooks/conflict-turns.ts`).
 */
export function ConflictModalWrapper({
  onReload,
  onKeepLocal,
  onMerge,
}: {
  onKeepLocal: (filePath: string) => void;
  onMerge: (
    filePath: string,
    base: null | string,
    externalMtime: number,
  ) => void;
  onReload: (filePath: string, externalMtime: number) => void;
}) {
  const conflictModal = useUIStore((s) => s.conflictModal);

  if (!conflictModal) return null;

  const { base, externalMtime, filePath } = conflictModal;

  return (
    <ConflictModal
      filePath={filePath}
      key={filePath}
      onKeepLocal={() => {
        conflictAnswered(filePath);
        onKeepLocal(filePath);
      }}
      onMerge={() => {
        mergeConflictOnScreen();
        onMerge(filePath, base, externalMtime);
      }}
      onReload={() => {
        conflictAnswered(filePath);
        onReload(filePath, externalMtime);
      }}
    />
  );
}
