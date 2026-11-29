// §3.6 The conflict modal answers one file's conflict at a time (#789 B).
//
// A conflict is being answered from the moment its modal opens until it is answered: "Reload External
// Changes" or "Keep Local Edits" in the modal, or a merge written from the merge view. Going on to the
// merge view does not answer it — the view takes the modal's place on screen, and a merge that is not
// written brings the modal back while there is still something to ask (`askAboutConflictAgain`).
// Meanwhile a conflict reported for another file waits in `conflictsWaiting`, and is asked once the one
// being answered is answered — if there is still something to ask then (`conflictNow`).
//
// Before, every conflict went into the modal's one slot (`conflictModal`). A second file's conflict
// took the first one's place, and nothing asked about the first again until the watcher reported
// another change to it (or, for a keep-alive tab, the tab was shown again); until then its auto-saves
// stayed held off (`shouldDeferSave`). The merge view emptied the slot, so a conflict reported while it
// was open showed its modal over it, and that modal's Merge replaced the merge on screen.
import type { ConflictModalState } from "../stores/ui/ui";

import { useEditorStore } from "../stores/editor/editor";
import { useFileStore } from "../stores/file/file";
import { useUIStore } from "../stores/ui/ui";
import { mergeBaseOf } from "../utils/editor/conflict-merge";
import { shouldDeferSave } from "./use-auto-save";

/**
 * §3.6 `filePath` changed outside while its tab had unsaved edits (`isTabUnsaved`): asked now when no
 * conflict is being answered, else once it is. A newer change to the file on screen updates the
 * conflict its modal asks about. One to another file waits, and so does one to the file in the merge
 * view; a file waits once, in the place of its first report.
 */
export function askAboutConflict(
  filePath: string,
  externalMtime: number,
  base: null | string,
): void {
  const { conflictModal, conflictsWaiting } = useUIStore.getState();
  if (conflictModal?.filePath === filePath || !answering()) {
    show({ base, externalMtime, filePath });
    return;
  }
  if (conflictsWaiting.includes(filePath)) return;
  useUIStore.setState({ conflictsWaiting: [...conflictsWaiting, filePath] });
}

/**
 * §3.6 Brings the conflict modal back for `filePath` after a merge that was not written — it could not
 * start, it was cancelled, the file changed again before it was applied, or its write failed. Until the
 * conflict is answered the file's auto-saves stay held off (`shouldDeferSave`), and with no modal there
 * is no way to answer it. It is still the conflict being answered, so it comes back ahead of the ones
 * that waited. With nothing left to ask (`conflictNow`) the next waiting one is asked instead.
 */
export function askAboutConflictAgain(filePath: string): void {
  if (useUIStore.getState().conflictMerging === filePath) {
    useUIStore.setState({ conflictMerging: null });
  }
  const conflict = conflictNow(filePath);
  if (conflict === null) {
    askNextConflict();
    return;
  }
  askAboutConflict(filePath, conflict.externalMtime, conflict.base);
}

/**
 * §3.6 Asks about `filePath`'s conflict as it stands now (`conflictNow`), if there is still one to ask.
 * For a caller that finds the tab unsaved some time after the change was reported: an auto-reload whose
 * read ended after the tab was edited (`triggerAutoReload`). The change that reload read may be older
 * than one the watcher has asked about since, and asked with its mtime the modal would answer that older
 * change: Reload would record it as the last save, and the newer one would hold the file's auto-saves
 * off with nothing left to ask. The conflict may also have been answered during the read — Keep Local
 * lowers the guard at once, before its save makes the tab clean.
 *
 * A lowered guard reads as an answered conflict. Not covered: a change reported with mtime 0 (the
 * backend could not read the file's mtime, `mtime_ms`) never raises the guard, so this asks nothing
 * about it, and nothing holds the tab's saves back from writing over it (`shouldDeferSave`).
 */
export function askAboutConflictNow(filePath: string): void {
  const conflict = conflictNow(filePath);
  if (conflict === null) return;
  askAboutConflict(filePath, conflict.externalMtime, conflict.base);
}

/**
 * §3.6 `filePath`'s conflict was answered: Reload or Keep Local in the modal, or its merge written. The
 * conflict that has waited longest, of those still to ask, is asked next.
 */
export function conflictAnswered(filePath: string): void {
  const { conflictMerging, conflictModal } = useUIStore.getState();
  useUIStore.setState({
    conflictMerging: conflictMerging === filePath ? null : conflictMerging,
    conflictModal: conflictModal?.filePath === filePath ? null : conflictModal,
  });
  askNextConflict();
}

/**
 * §3.6 The conflict on screen goes on to a merge. Its modal leaves the screen, but the conflict is still
 * being answered — while the merge is worked out, on screen, and written: the others keep waiting until
 * the merge is written (`conflictAnswered`) or the modal is back (`askAboutConflictAgain`).
 */
export function mergeConflictOnScreen(): void {
  const { conflictModal } = useUIStore.getState();
  if (conflictModal === null) return;
  useUIStore.setState({
    conflictMerging: conflictModal.filePath,
    conflictModal: null,
  });
}

/** A conflict is being answered: its modal is on screen, or its merge is under way. */
function answering(): boolean {
  const { conflictMerging, conflictModal } = useUIStore.getState();
  return conflictModal !== null || conflictMerging !== null;
}

/**
 * Asks the conflict that has waited longest among those still to ask. The ones before it are dropped:
 * there was nothing left to ask about them.
 */
function askNextConflict(): void {
  const { conflictsWaiting } = useUIStore.getState();
  if (answering() || conflictsWaiting.length === 0) return;
  let next: ConflictModalState | null = null;
  let at = 0;
  for (; at < conflictsWaiting.length && next === null; at++) {
    next = conflictNow(conflictsWaiting[at]);
  }
  useUIStore.setState({
    conflictModal: next,
    conflictsWaiting: conflictsWaiting.slice(at),
  });
}

/**
 * `filePath`'s conflict as it stands now, read when it is asked: the mtime of its newest change and the
 * disk text its tab descends from. `null` with nothing left to ask — no tab shows the file any more, or
 * its auto-saves are no longer held off, so the conflict was answered meanwhile (a manual save writes
 * without that hold).
 */
function conflictNow(filePath: string): ConflictModalState | null {
  const entry = useFileStore.getState().getFileMtime(filePath);
  if (!shownInATab(filePath) || !entry || !shouldDeferSave(entry)) return null;
  return {
    base: mergeBaseOf(filePath),
    externalMtime: entry.canReloadMtime,
    filePath,
  };
}

/** Puts `conflict` on screen. Its file no longer waits — this is its turn. */
function show(conflict: ConflictModalState): void {
  useUIStore.setState((state) => ({
    conflictModal: conflict,
    conflictsWaiting: state.conflictsWaiting.filter(
      (path) => path !== conflict.filePath,
    ),
  }));
}

const shownInATab = (filePath: string) =>
  useEditorStore.getState().tabs.some((t) => t.filePath === filePath);
