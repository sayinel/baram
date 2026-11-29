// §3.6 One conflict is answered at a time (#789 B) — the turns themselves, on the real stores.
//
// `conflict-merge-background-tab.test.tsx` drives the turns through the watcher, the modal and the
// merge view. Here are the ones its harness reaches only slowly: a file reported again while its
// conflict is on screen, waiting, or in a merge; a waiting file whose tab was closed or whose saves are
// no longer held; and a merged file that needs no asking again.
import type { EditorTab } from "../../stores/editor/editor";

import { beforeEach, describe, expect, it } from "vitest";

import { useEditorStore } from "../../stores/editor/editor";
import { useFileStore } from "../../stores/file/file";
import { useUIStore } from "../../stores/ui/ui";
import {
  askAboutConflict,
  askAboutConflictAgain,
  conflictAnswered,
  mergeConflictOnScreen,
} from "../conflict-turns";

const A = "/v/a.md";
const B = "/v/b.md";
const C = "/v/c.md";

const tab = (id: string, filePath: string): EditorTab => ({
  contextId: "c",
  filePath,
  id,
  isDirty: true,
  isPinned: false,
  title: id,
});

/** What the watcher records before it reports `path`'s conflict: the tab's saves are held off. */
const changed = (path: string, mtime: number) => {
  useFileStore.getState().updateCanReloadMtime(path, mtime);
};

const onScreen = () => useUIStore.getState().conflictModal;

beforeEach(() => {
  useEditorStore.setState({ tabs: [tab("a", A), tab("b", B), tab("c", C)] });
  useFileStore.setState({
    diskTexts: new Map([
      [A, "a"],
      [B, "b"],
      [C, "c"],
    ]),
    fileMtimes: new Map(),
  });
  useUIStore.setState({
    conflictMerging: null,
    conflictModal: null,
    conflictsWaiting: [],
  });
});

describe("conflict turns", () => {
  // What fails this: a file's newer change put in line behind its own conflict — it would be asked
  // about twice, the second time for a change the first answer already covered.
  it("updates the conflict on screen with the same file's newer change", () => {
    askAboutConflict(A, 1, "a");
    askAboutConflict(A, 2, "a");

    expect(onScreen()).toEqual({ base: "a", externalMtime: 2, filePath: A });
    expect(useUIStore.getState().conflictsWaiting).toEqual([]);
  });

  // What fails this: one wait per report. Answering B's conflict answers both of its changes; a
  // second wait would ask again about a file whose answer is already given.
  it("asks once about a waiting file reported twice, at its newest change", () => {
    askAboutConflict(A, 1, "a");
    changed(B, 1);
    askAboutConflict(B, 1, "b");
    changed(B, 2);
    askAboutConflict(B, 2, "b");

    conflictAnswered(A);
    expect(onScreen()).toEqual({ base: "b", externalMtime: 2, filePath: B });

    conflictAnswered(B);
    expect(onScreen()).toBeNull();
  });

  // What fails this: asking about a file no tab shows any more — there are no edits left to keep, and
  // the modal would hold the next file's turn for nothing.
  it("passes over a waiting file whose tab was closed", () => {
    askAboutConflict(A, 1, "a");
    changed(B, 1);
    askAboutConflict(B, 1, "b");
    changed(C, 1);
    askAboutConflict(C, 1, "c");
    useEditorStore.setState({ tabs: [tab("a", A), tab("c", C)] });

    conflictAnswered(A);

    expect(onScreen()?.filePath).toBe(C);
    expect(useUIStore.getState().conflictsWaiting).toEqual([]);
  });

  // What fails this: asking about a conflict answered while it waited — a manual save writes without
  // the hold (`handleSave`), and the tab's text is then the file's. The modal would say there are
  // unsaved edits where there are none.
  it("passes over a waiting file whose saves are no longer held", () => {
    askAboutConflict(A, 1, "a");
    changed(B, 1);
    askAboutConflict(B, 1, "b");
    useFileStore.getState().updateLastSaveMtime(B, 2, "b saved");

    conflictAnswered(A);

    expect(onScreen()).toBeNull();
    expect(useUIStore.getState().conflictsWaiting).toEqual([]);
  });

  // What fails this: stopping when the merged file is not asked again. Its conflict was answered
  // meanwhile, and B, which waited for it, would never be asked — its saves held off for good.
  it("asks the next waiting file when the merged file needs no asking again", () => {
    changed(A, 5);
    askAboutConflict(A, 5, "a");
    mergeConflictOnScreen();
    changed(B, 1);
    askAboutConflict(B, 1, "b");
    expect(onScreen()).toBeNull();
    useFileStore.getState().updateLastSaveMtime(A, 5, null);

    askAboutConflictAgain(A);

    expect(onScreen()?.filePath).toBe(B);
  });

  // What fails this: leaving the merged file in line once its modal is back. Its newer change, reported
  // during the merge, is the one the modal now asks about; in line too, it would be asked a second time.
  it("asks the merged file again at its newer change, and takes it out of line", () => {
    changed(A, 5);
    askAboutConflict(A, 5, "a");
    mergeConflictOnScreen();
    changed(A, 6);
    askAboutConflict(A, 6, "a");
    expect(useUIStore.getState().conflictsWaiting).toEqual([A]);

    askAboutConflictAgain(A);

    expect(onScreen()).toEqual({ base: "a", externalMtime: 6, filePath: A });
    expect(useUIStore.getState().conflictsWaiting).toEqual([]);
  });
});
