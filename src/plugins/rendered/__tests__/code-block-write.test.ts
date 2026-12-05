// §394 spec 0081 §5 — a plugin rewrites the body of the code block the user clicked: the block
// token minted for the click, D8's gates in order, and D7's write of the node's content as one
// undo step — on the shared editor.
import type { Node as PmNode } from "@tiptap/pm/model";

import { undo } from "@tiptap/pm/history";
import { EditorState } from "@tiptap/pm/state";
import { afterEach, describe, expect, it, vi } from "vitest";

const { openUrl } = vi.hoisted(() => ({
  openUrl: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl }));

import type { PluginEditorHandle } from "../../plugin-host-registry";
import type { Editor } from "@tiptap/core";

import {
  anchorCount,
  MAX_ANCHORS_PER_OWNER,
} from "../../../extensions/plugins/selection-anchors";
import { getSyntaxRevealExpanded } from "../../../extensions/plugins/syntax-reveal";
import { collapseExpanded } from "../../../extensions/plugins/syntax-reveal-collapse";
import { expandMediaAtom } from "../../../extensions/plugins/syntax-reveal-expand";
import { markdownToProsemirror } from "../../../pipeline/md-to-pm";
import { useEditorStore } from "../../../stores/editor/editor";
import {
  markContentLoaded,
  setTabLoading,
} from "../../../utils/editor/programmatic-update";
import { serializeLiveDoc } from "../../../utils/editor/serialize-live-doc";
import { codeOf } from "../../__tests__/real-editor";
import { insertTextAt } from "../../editor-ops";
import { unregisterPluginUI } from "../../trusted/ui-api";
import {
  dropBlockTokens,
  issueBlockToken,
  releaseBlockToken,
  writeCodeBlockSource,
} from "../code-block-write";
import {
  blockEditor,
  blocksOf,
  mountedEditor,
  resetBlockEditor,
} from "./block-editor";

const TWO = "```tally\na: 1\n```\n\n```tally\na: 1\n```\n";
const SECOND_IS_2 = "```tally\na: 1\n```\n\n```tally\na: 2\n```\n";
const mint = (editor: Editor, at: number, id = "p") =>
  issueBlockToken(id, editor, at, "tally")!.block;
const write = (block: string, source = "a: 2", id = "p") =>
  codeOf(() => writeCodeBlockSource(id, block, source));

afterEach(() => {
  dropBlockTokens("p");
  dropBlockTokens("q");
  resetBlockEditor();
});

describe("writeCodeBlockSource (spec 0081 D4–D8)", () => {
  /** What fails this: finding the block by its text (the first twin would change), replacing the
   *  node (the language goes), or a write that is not one undo step and one `update` — sent
   *  without `closeHistory`, the typing right after it in the same block joins its undo group. */
  it("rewrites the clicked block's body only — its twin and its language stay, and one undo takes it back", () => {
    const {
      blocks: [, second],
      editor,
    } = blockEditor(TWO);
    const before = editor.state.selection;
    const updates = vi.fn();
    editor.on("update", updates);
    const minted = issueBlockToken("p", editor, second, "tally");
    expect(minted).toEqual({
      block: expect.stringMatching(/^[0-9a-f]{32}$/u),
      source: "a: 1",
    });
    expect(editor.state.selection.eq(before)).toBe(true);
    expect(write(minted!.block)).toBeUndefined();
    expect(serializeLiveDoc(editor)).toBe(SECOND_IS_2);
    expect(updates).toHaveBeenCalledTimes(1);
    const end = second + editor.state.doc.nodeAt(second)!.nodeSize - 1;
    editor.view.dispatch(editor.state.tr.insertText("!", end));
    undo(editor.state, editor.view.dispatch);
    expect(serializeLiveDoc(editor)).toBe(SECOND_IS_2);
    undo(editor.state, editor.view.dispatch);
    expect(serializeLiveDoc(editor)).toBe(TWO);
  });

  /** What fails this: a stale position writing another block, another plugin's language, or a
   *  RangeError. */
  it("mints nothing where no block of that language is — another language, inside a block, past the end", () => {
    const {
      blocks: [other, mine],
      editor,
    } = blockEditor("```other\nx\n```\n\n```tally\na: 1\n```\n");
    expect(issueBlockToken("p", editor, other, "tally")).toBeNull();
    expect(issueBlockToken("p", editor, mine + 1, "tally")).toBeNull();
    expect(
      issueBlockToken("p", editor, editor.state.doc.content.size, "tally"),
    ).toBeNull();
    expect(issueBlockToken("p", editor, mine, "tally")).not.toBeNull();
  });

  /** Review Focus 3. What fails this: a text hash only (a language change keeps the text), or a
   *  mapping that loses the block when an edit before it moves it. */
  it("refuses block-changed after the user edits, retypes the language of, or deletes the block — and writes after an edit to another block", () => {
    const edits: Array<(e: Editor, at: number) => void> = [
      (e, at) => e.view.dispatch(e.state.tr.insertText("x", at + 1)),
      (e, at) =>
        e.view.dispatch(
          e.state.tr.setNodeMarkup(at, undefined, { language: "other" }),
        ),
      (e, at) =>
        e.view.dispatch(
          e.state.tr.delete(at, at + e.state.doc.nodeAt(at)!.nodeSize),
        ),
    ];
    for (const edit of edits) {
      const {
        blocks: [, second],
        editor,
      } = blockEditor(TWO);
      const block = mint(editor, second);
      edit(editor, second);
      expect(write(block)).toBe("block-changed");
      resetBlockEditor();
    }
    const {
      blocks: [first, second],
      editor,
    } = blockEditor(TWO);
    const block = mint(editor, second);
    editor.view.dispatch(editor.state.tr.insertText("zz", first + 1));
    expect(write(block)).toBeUndefined();
    expect(serializeLiveDoc(editor)).toBe(
      "```tally\nzza: 1\n```\n\n```tally\na: 2\n```\n",
    );
  });

  /** What fails this: `schema.text("")`, which throws for an empty string, or a replace that takes
   *  the node with its content. */
  it('empties the block for "" and keeps it a tally code block', () => {
    const {
      blocks: [first],
      editor,
    } = blockEditor(TWO);
    expect(write(mint(editor, first), "")).toBeUndefined();
    const node = editor.state.doc.nodeAt(first)!;
    expect([node.type.name, node.attrs.language, node.textContent]).toEqual([
      "codeBlock",
      "tally",
      "",
    ]);
    expect(editor.state.doc.childCount).toBe(2);
  });

  /** §5-5 on the shared editor. The tab check and the anchor check both refuse this row (the
   *  document the user left is not in the anchor's position table); the row that only the tab
   *  check refuses — a keep-alive editor, which keeps its document — is not on the shared editor.
   *  What fails this: a write into whatever document the editor holds now. */
  it("refuses other-document once the user leaves the note's tab, and writes once back on it", () => {
    const {
      blocks: [first],
      editor,
    } = blockEditor(TWO);
    const block = mint(editor, first);
    const own = editor.state;
    editor.view.updateState(
      EditorState.create({
        doc: markdownToProsemirror("other\n", editor.schema),
        plugins: editor.state.plugins,
      }),
    );
    useEditorStore.setState({ activeTabId: "t2" });
    markContentLoaded("t2");
    expect(write(block)).toBe("other-document");
    editor.view.updateState(own);
    useEditorStore.setState({ activeTabId: "t1" });
    markContentLoaded("t1");
    expect(write(block)).toBeUndefined();
    expect(serializeLiveDoc(editor)).toBe(
      "```tally\na: 2\n```\n\n```tally\na: 1\n```\n",
    );
  });

  /** §5-7, the first four ends. What fails this: `dropAnchors(pluginId)` alone on unload — the
   *  `codeblock:` namespace survives and the count stays 1. */
  it("ends a token on a successful write, on release, for another plugin, and when the plugin unloads", () => {
    const {
      blocks: [first, second],
      editor,
    } = blockEditor(TWO);
    const used = mint(editor, first);
    expect(write(used)).toBeUndefined();
    expect(write(used)).toBe("block-expired");
    const released = mint(editor, first);
    releaseBlockToken(released);
    expect(write(released)).toBe("block-expired");
    const theirs = mint(editor, second, "q");
    expect(write(theirs, "x", "p")).toBe("block-expired");
    const mine = mint(editor, second);
    expect(anchorCount("codeblock:p")).toBe(1);
    unregisterPluginUI("p");
    expect(anchorCount("codeblock:p")).toBe(0);
    expect(write(mine)).toBe("block-expired");
    expect(write(theirs, "a: 9", "q")).toBeUndefined();
  });

  /** What fails this: a cap the namespace escapes, or an evicted token that still writes. */
  it("keeps 16 tokens per plugin: minting a 17th leaves the first block-expired", () => {
    const {
      blocks: [first],
      editor,
    } = blockEditor(TWO);
    const tokens = Array.from({ length: MAX_ANCHORS_PER_OWNER + 1 }, () =>
      mint(editor, first),
    );
    expect(write(tokens[0])).toBe("block-expired");
    expect(write(tokens.at(-1)!)).toBeUndefined();
  });

  /** §5-8. What fails this: a token issued under the plugin's own id, the owner `ctx.editor`
   *  checks refs against. */
  it("is not a ref: ctx.editor's insertText refuses it ref-unknown", () => {
    const {
      blocks: [first],
      editor,
    } = blockEditor(TWO);
    const block = mint(editor, first);
    expect(
      codeOf(() =>
        insertTextAt(
          { live: () => editor as unknown as PluginEditorHandle, owner: "p" },
          { ref: block, text: "x" },
        ),
      ),
    ).toBe("ref-unknown");
    expect(write(block)).toBeUndefined();
  });

  /** §5-9. What fails this: the gates in another order, or a surface gate that is not the real
   *  `editorSurfaceBlocked`. */
  it("refuses in D8's order — block-expired, then surface-blocked, then not-editable — and not-editable for an editor no tab holds", () => {
    const {
      blocks: [first],
      editor,
    } = blockEditor(TWO);
    const block = mint(editor, first);
    const dropped = mint(editor, first);
    releaseBlockToken(dropped);
    editor.setEditable(false);
    expect(write(block)).toBe("not-editable");
    setTabLoading("t1", true);
    expect(write(block)).toBe("surface-blocked");
    expect(write(dropped)).toBe("block-expired");
    setTabLoading("t1", false);
    editor.setEditable(true);
    expect(write(block)).toBeUndefined();
    const stray = mountedEditor(TWO);
    expect(write(mint(stray, blocksOf(stray)[0]))).toBe("not-editable");
  });

  /** Review Focus 5, §5-10. What fails this: a fence the saved note closes early, which splits the
   *  block when the note is read again. */
  it("round-trips a source holding runs of three and four backticks as one block with that source", () => {
    const {
      blocks: [, second],
      editor,
    } = blockEditor(TWO);
    const src = "x\n```\ny\n````\nz";
    expect(write(mint(editor, second), src)).toBeUndefined();
    const reread = markdownToProsemirror(
      serializeLiveDoc(editor),
      editor.schema,
    );
    const blocks: PmNode[] = [];
    reread.descendants((node) => {
      if (node.type.name === "codeBlock") blocks.push(node);
    });
    expect(blocks).toHaveLength(2);
    expect(blocks[1].textContent).toBe(src);
    expect(blocks[1].attrs.language).toBe("tally");
  });

  /** What fails this: a write that has to collapse the expansion first, or one the expansion's
   *  shifted positions send into the paragraph. */
  it("writes past a syntax-reveal expansion the caret opened before the block (spec §6-1)", () => {
    const { editor } = blockEditor("a **bold** b\n\n```tally\na: 1\n```\n");
    editor.commands.setTextSelection(5);
    expect(getSyntaxRevealExpanded(editor.state)).not.toBeNull();
    expect(write(mint(editor, blocksOf(editor)[0]))).toBeUndefined();
    expect(serializeLiveDoc(editor)).toBe(
      "a **bold** b\n\n```tally\na: 2\n```\n",
    );
  });

  /** What fails this: a mapping that reads an anchor start at the end of the changed range as
   *  deleted (`mapRange` looking at `deletedBefore` instead of `deletedAcross` gives
   *  `block-changed`). */
  it("writes after an expanded image right before the block collapses between the click and the write (spec §6-1)", () => {
    const { editor } = blockEditor("![a](x.png)\n\n```tally\na: 1\n```\n");
    let img = -1;
    editor.state.doc.forEach((n, off) => {
      if (n.type.name === "image") img = off;
    });
    expect(
      expandMediaAtom(editor.view, editor.state.doc.nodeAt(img)!, img),
    ).toBe(true);
    const exp = getSyntaxRevealExpanded(editor.state)!;
    // The collapse replaces [exp.from - 1, exp.to + 1): its end is the block's position.
    expect(exp.to + 1).toBe(blocksOf(editor)[0]);
    const block = mint(editor, blocksOf(editor)[0]);
    collapseExpanded(editor.view, exp);
    expect(getSyntaxRevealExpanded(editor.state)).toBeNull();
    expect(editor.state.doc.firstChild!.type.name).toBe("image");
    expect(write(block)).toBeUndefined();
    expect(editor.state.doc.nodeAt(blocksOf(editor)[0])!.textContent).toBe(
      "a: 2",
    );
  });

  /** What fails this: a source that is not a string reaching `schema.text`, or a refusal code on
   *  a caller's type error. */
  it("throws a plain TypeError for a source that is not a string", () => {
    const {
      blocks: [first],
      editor,
    } = blockEditor(TWO);
    const block = mint(editor, first);
    const call = () =>
      writeCodeBlockSource("p", block, 42 as unknown as string);
    expect(codeOf(call)).toBe("(no code)");
    expect(call).toThrow(TypeError);
    expect(call).toThrow(/codeBlocks\.setSource: source must be a string/);
    expect(write(block)).toBeUndefined();
  });
});
