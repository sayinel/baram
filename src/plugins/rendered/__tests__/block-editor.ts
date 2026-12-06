// §394 spec 0081 — a real editor for the code block write tests, published the way
// `useTabSwitching` publishes the shared editor (`documentSurfaceAccess` with `loadedTabId`), and
// the reset that leaves none of that module state to the next test.
import type { EditorTab } from "../../../stores/editor/editor";
import type { Editor } from "@tiptap/core";

import { useEditorStore } from "../../../stores/editor/editor";
import {
  forgetLoadedTab,
  markContentLoaded,
  setTabLoading,
} from "../../../utils/editor/programmatic-update";
import { realEditor } from "../../__tests__/real-editor";
import { setEditorSurfaceBlocked } from "../../plugin-host-registry";

/** The tab ids `blockEditor` opens, which `resetBlockEditor` clears. */
const TAB_IDS = ["t1", "t2"] as const;

const made: Editor[] = [];

/**
 * `editor` published as tab t1's shared editor: tabs t1 (`/v/a.md`, active) and t2 (`/v/b.md`),
 * t1 installed in it, the surface gate clear. `blocks` is `blocksOf(editor)`.
 */
export function blockEditor(markdown: string): {
  blocks: number[];
  editor: Editor;
} {
  const editor = mountedEditor(markdown);
  useEditorStore.setState({
    activeTabId: "t1",
    tabs: [tab("t1", "/v/a.md"), tab("t2", "/v/b.md")],
  });
  useEditorStore.getState().registerDocumentSurfaceAccess({
    editor,
    editorStateCache: new Map(),
    isKeepaliveComplete: () => true,
    keepaliveEditor: () => null,
  });
  markContentLoaded("t1");
  setEditorSurfaceBlocked(null);
  return { blocks: blocksOf(editor), editor };
}

/** The positions of the code blocks in `editor`'s document, in document order. */
export function blocksOf(editor: Editor): number[] {
  const at: number[] = [];
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name !== "codeBlock") return true;
    at.push(pos);
    return false;
  });
  return at;
}

/** `realEditor(markdown).editor`, which `resetBlockEditor` destroys. No tab holds it. */
export function mountedEditor(markdown: string): Editor {
  const { editor } = realEditor(markdown);
  made.push(editor);
  return editor;
}

/**
 * Destroy the editors made since the last reset, and clear what `blockEditor` set: the store's
 * surfaces and tabs, and three module variables a row can leave behind — `setTabLoading`'s set,
 * the loaded tab `markContentLoaded` records (cleared by `forgetLoadedTab`), and the surface gate's
 * reason.
 */
export function resetBlockEditor(): void {
  for (const editor of made.splice(0)) {
    if (!editor.isDestroyed) editor.destroy();
  }
  const store = useEditorStore.getState();
  store.registerDocumentSurfaceAccess(null);
  store.registerCaptureDropAccess(null);
  useEditorStore.setState({ activeTabId: null, tabs: [] });
  for (const id of TAB_IDS) {
    setTabLoading(id, false);
    forgetLoadedTab(id);
  }
  setEditorSurfaceBlocked(null);
}

function tab(id: string, filePath: string): EditorTab {
  return {
    contextId: "",
    filePath,
    id,
    isDirty: false,
    isPinned: false,
    title: id,
  };
}
