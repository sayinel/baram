// §30b A typed or pasted `{{embed ((target#^id))}}` becomes an embed block at once, the way a
// file holding that line reads — before this it stayed a paragraph (`{{embed `, a block reference
// chip, `}}`) until the note was reopened or went through source mode.
import type { Node as PmNode, Schema } from "@tiptap/pm/model";

import { Editor } from "@tiptap/core";
import { NodeSelection, TextSelection } from "@tiptap/pm/state";
import { afterEach, describe, expect, it } from "vitest";

import { markdownToProsemirror } from "../../pipeline/md-to-pm";
import { prosemirrorToMarkdown } from "../../pipeline/pm-to-md";
import { createBaramExtensions } from "../index";
import { embedAttrsOfParagraph } from "../nodes/block-embed-detect";

class MockClipboardEvent extends Event {
  readonly clipboardData: DataTransfer | null;
  constructor(type: string, eventInit?: { clipboardData?: DataTransfer }) {
    super(type);
    this.clipboardData = eventInit?.clipboardData ?? null;
  }
}

// jsdom has neither `ClipboardEvent` nor `DataTransfer`, and Tiptap's simulated paste
// (`insertContentAt`'s `applyPasteRules`) builds a `ClipboardEvent` — the polyfill of
// block-reference-rules.test.ts.
class MockDataTransfer {
  private store = new Map<string, string>();
  getData(format: string): string {
    return this.store.get(format) ?? "";
  }
  setData(format: string, data: string): void {
    this.store.set(format, data);
  }
}

if (typeof globalThis.DataTransfer === "undefined") {
  globalThis.DataTransfer = MockDataTransfer as unknown as typeof DataTransfer;
}
if (typeof globalThis.ClipboardEvent === "undefined") {
  globalThis.ClipboardEvent =
    MockClipboardEvent as unknown as typeof ClipboardEvent;
}

let editor: Editor | null = null;
afterEach(() => {
  editor?.destroy();
  editor = null;
});

function open(html = "<p></p>"): Editor {
  editor = new Editor({ extensions: createBaramExtensions(), content: html });
  return editor;
}

/**
 * Type `text` at the caret one keystroke at a time: each character goes through the
 * `handleTextInput` prop as a real keystroke does, so every input rule of the app — the block
 * reference's on `))` among them — runs exactly when it would; a character no rule takes is
 * inserted as ProseMirror's default input would.
 */
function typeChars(ed: Editor, text: string): void {
  for (const ch of text) {
    const { from, to } = ed.state.selection;
    const handled = ed.view.someProp("handleTextInput", (f) =>
      f(ed.view, from, to, ch, () => ed.state.tr.insertText(ch, from, to)),
    );
    if (!handled) ed.view.dispatch(ed.state.tr.insertText(ch, from, to));
  }
}

function types(doc: PmNode): string[] {
  const out: string[] = [];
  doc.forEach((n) => out.push(n.type.name));
  return out;
}

describe("§30b typing an embed", () => {
  /** What fails this: no rule on the closing `}}` — the line stays a paragraph holding `{{embed `,
   *  a block reference and `}}` until the note is read again. */
  it("turns the paragraph into an embed block when the closing }} is typed", () => {
    const ed = open();
    typeChars(ed, "{{embed ((A#^b1))}}");
    const first = ed.state.doc.firstChild!;
    expect(first.type.name).toBe("blockEmbed");
    expect(first.attrs).toMatchObject({ blockId: "b1", target: "A" });
  });

  /** The embed's selected state edits the REFERENCED block's text, so a caret left on it would
   *  send the next keystrokes into another note — the caret goes to a paragraph after it. */
  it("puts the caret in a new paragraph after an embed that ends the document", () => {
    const ed = open();
    typeChars(ed, "{{embed ((A#^b1))}}");
    expect(types(ed.state.doc)).toEqual(["blockEmbed", "paragraph"]);
    const sel = ed.state.selection;
    expect(sel).toBeInstanceOf(TextSelection);
    expect(sel.$from.parent).toBe(ed.state.doc.lastChild);
    expect(ed.state.doc.lastChild!.content.size).toBe(0);
  });

  it("puts the caret at the start of the paragraph that already follows", () => {
    const ed = open("<p></p><p>next</p>");
    ed.commands.setTextSelection(1);
    typeChars(ed, "{{embed ((A#^b1))}}");
    expect(types(ed.state.doc)).toEqual(["blockEmbed", "paragraph"]);
    const sel = ed.state.selection;
    expect(sel).toBeInstanceOf(TextSelection);
    expect(sel.$from.parent.textContent).toBe("next");
    expect(sel.$from.parentOffset).toBe(0);
  });

  /** The reader turns a paragraph into an embed only when the paragraph is the embed and nothing
   *  else; a rule that converted here would show what reopening the note undoes. */
  it("leaves a paragraph that holds other text alone", () => {
    const ed = open();
    typeChars(ed, "see {{embed ((A#^b1))}}");
    expect(types(ed.state.doc)).toEqual(["paragraph"]);
    expect(ed.state.doc.firstChild!.textContent).toContain("see {{embed ");
  });

  it("leaves a reference with a display label alone", () => {
    const ed = open();
    typeChars(ed, "{{embed ((A#^b1|label))}}");
    expect(types(ed.state.doc)).toEqual(["paragraph"]);
  });

  it("gives the typed text back on Backspace right after the conversion", () => {
    const ed = open();
    typeChars(ed, "{{embed ((A#^b1))}}");
    expect(ed.state.doc.firstChild!.type.name).toBe("blockEmbed");
    expect(ed.commands.undoInputRule()).toBe(true);
    expect(ed.state.doc.firstChild!.type.name).toBe("paragraph");
    expect(prosemirrorToMarkdown(ed.state.doc).trim()).toBe(
      "{{embed ((A#^b1))}}",
    );
    // The empty paragraph the conversion added is gone and the caret is back where the typing
    // ended. (With a text block after the line, Tiptap's `undoInputRule` leaves the caret at
    // that block's start — it maps the selection and does not restore it; the image line's rule
    // shares that.)
    expect(types(ed.state.doc)).toEqual(["paragraph"]);
    expect(ed.state.selection.from).toBe(ed.state.doc.firstChild!.nodeSize - 1);
  });

  /** What fails this: judging the text alone — the paragraph's block id is dropped with it, and
   *  the references to that id dangle after the next save. Reopening the saved line keeps a
   *  paragraph with its id; the rule must give the same. */
  it("leaves a paragraph that carries a block id alone", () => {
    const ed = open();
    ed.commands.updateAttributes("paragraph", { blockId: "xyz" });
    typeChars(ed, "{{embed ((A#^b1))}}");
    expect(types(ed.state.doc)).toEqual(["paragraph"]);
    expect(ed.state.doc.firstChild!.attrs.blockId).toBe("xyz");
    expect(prosemirrorToMarkdown(ed.state.doc).trim()).toBe(
      "{{embed ((A#^b1))}} ^xyz",
    );
  });
});

describe("§30b pasting an embed", () => {
  // `view.pasteText` runs the editor's real paste: the `handlePaste` props, then a transaction
  // marked `uiEvent: "paste"`, whose changed range Tiptap's paste rules take from the documents.
  // Not `insertContentAt`'s `applyPasteRules`: that path ends the range at `from` plus the
  // STRING's length, so once one paste rule has shrunk the pasted text to fewer positions (this
  // one turns the line into one node), the next rule's range runs past the end of the document —
  // a harness fault no app code meets (nothing under `src` outside tests passes
  // `applyPasteRules`).
  function paste(ed: Editor, text: string): void {
    ed.view.pasteText(text);
  }

  it("turns a pasted line of embed syntax into an embed block", () => {
    const ed = open();
    paste(ed, "{{embed ((A#^b1))}}");
    const first = ed.state.doc.firstChild!;
    expect(first.type.name).toBe("blockEmbed");
    expect(first.attrs).toMatchObject({ blockId: "b1", target: "A" });
    expect(ed.state.selection).not.toBeInstanceOf(NodeSelection);
  });

  it("converts only the pasted paragraph that is embed syntax", () => {
    const ed = open();
    paste(ed, "x\n{{embed ((A#^b1))}}\ny");
    expect(types(ed.state.doc)).toEqual([
      "paragraph",
      "blockEmbed",
      "paragraph",
    ]);
  });

  /** What fails this: answering `null` for a line the rule finds but does not convert — Tiptap
   *  then drops the paste rule's whole transaction, and the embed line beside it stays text. */
  it("still converts the embed line when another pasted line only looks like one", () => {
    const ed = open();
    paste(
      ed,
      "{{embed ((A#^b1))}}\n{{embed ((B#^b2|label))}}\n{{embed [[page]]}}",
    );
    expect(types(ed.state.doc)).toEqual([
      "blockEmbed",
      "paragraph",
      "paragraph",
    ]);
    expect(ed.state.doc.firstChild!.attrs).toMatchObject({
      blockId: "b1",
      target: "A",
    });
  });

  /** A list item's first child must be a paragraph, so the first line stays one; the refusal
   *  must not stop the second line, which the item can take as an embed. The paste ended in that
   *  line, so the rule adds a paragraph after the embed for the caret. Where the caret ends is
   *  not asserted: the block reference rule then turns line one's `((A#^b1))` into a node and
   *  moves the caret behind it (`nodePasteRule` inserts with `insertContentAt`, which moves the
   *  selection) — its own defect, which pasting `see ((A#^b1)) and more` shows too. */
  it("converts the lines a list item can take when the first cannot", () => {
    const ed = open("<ul><li><p></p></li></ul>");
    ed.commands.setTextSelection(3);
    paste(ed, "{{embed ((A#^b1))}}\n{{embed ((B#^b2))}}");
    const item = ed.state.doc.firstChild!.firstChild!;
    expect(types(item)).toEqual(["paragraph", "blockEmbed", "paragraph"]);
    expect(item.child(1).attrs).toMatchObject({ blockId: "b2", target: "B" });
  });

  it("leaves a line pasted into a paragraph that carries a block id alone", () => {
    const ed = open();
    ed.commands.updateAttributes("paragraph", { blockId: "xyz" });
    paste(ed, "{{embed ((A#^b1))}}");
    expect(types(ed.state.doc)).toEqual(["paragraph"]);
    expect(ed.state.doc.firstChild!.attrs.blockId).toBe("xyz");
  });
});

describe("§30b embedAttrsOfParagraph agrees with reading the file back", () => {
  /** What fails this: a judgement of its own that drifts from the reader's — a rule that
   *  converts a line reopening leaves as a paragraph (or the reverse). Each case is saved with the
   *  real serializer and read with the real parser; the predicate must answer what the reader did. */
  it("answers what saving and reopening the paragraph gives, case by case", () => {
    const schema: Schema = open().schema;
    const ref = (attrs: Record<string, unknown>) =>
      schema.nodes.blockReference.create(attrs);
    const t = (s: string) => schema.text(s);
    const bold = (s: string) => schema.text(s, [schema.marks.bold.create()]);
    const withId = (content: PmNode[]) => ({ blockId: "xyz", content });
    const cases: (PmNode[] | { blockId: string; content: PmNode[] })[] = [
      [t("{{embed ((A#^b1))}}")],
      withId([t("{{embed ((A#^b1))}}")]),
      withId([t("{{embed "), ref({ blockId: "b1", target: "A" }), t("}}")]),
      [t("{{embed "), ref({ blockId: "b1", target: "A" }), t("}}")],
      [t("{{embed "), ref({ blockId: "b-1", target: "dir/A" }), t("}}")],
      [t("{{embed ((#^b1))}}")],
      [
        t("{{embed "),
        ref({ blockId: "b1", display: "x", target: "A" }),
        t("}}"),
      ],
      [t("{{embed "), ref({ blockId: "b1", target: "A", width: 50 }), t("}}")],
      [t("see {{embed "), ref({ blockId: "b1", target: "A" }), t("}}")],
      [bold("{{embed "), ref({ blockId: "b1", target: "A" }), t("}}")],
      [t("{{embed "), ref({ blockId: "b1", target: "A" }), t("}} more")],
    ];
    let embeds = 0;
    let paragraphs = 0;
    for (const c of cases) {
      const para = Array.isArray(c)
        ? schema.nodes.paragraph.create(null, c)
        : schema.nodes.paragraph.create({ blockId: c.blockId }, c.content);
      const doc = schema.nodes.doc.create(null, [para]);
      const back = markdownToProsemirror(
        prosemirrorToMarkdown(doc),
        schema,
      ).firstChild!;
      const expected =
        back.type.name === "blockEmbed"
          ? { blockId: back.attrs.blockId, target: back.attrs.target }
          : null;
      if (expected) embeds++;
      else paragraphs++;
      expect(
        embedAttrsOfParagraph(para),
        JSON.stringify(para.toJSON()),
      ).toEqual(expected);
    }
    // The comparison is not vacuous: both answers occur.
    expect(embeds).toBeGreaterThanOrEqual(3);
    expect(paragraphs).toBeGreaterThanOrEqual(3);
  });

  /** The exception `block-embed-detect.ts` names: a reference target holding markdown syntax.
   *  Saving writes the target as it is, so reopening the unconverted line reads `_draft_` as
   *  emphasis and keeps a paragraph; the rule converts it, and that embed saves and reopens as
   *  the same embed. */
  it("converts a line whose reference target holds markdown syntax, and the embed keeps", () => {
    const schema: Schema = open().schema;
    const reread = (node: PmNode) =>
      markdownToProsemirror(
        prosemirrorToMarkdown(schema.nodes.doc.create(null, [node])),
        schema,
      ).firstChild!;
    const para = schema.nodes.paragraph.create(null, [
      schema.text("{{embed "),
      schema.nodes.blockReference.create({ blockId: "b1", target: "_draft_" }),
      schema.text("}}"),
    ]);
    expect(reread(para).type.name).toBe("paragraph");
    const attrs = embedAttrsOfParagraph(para);
    expect(attrs).toEqual({ blockId: "b1", target: "_draft_" });
    const back = reread(schema.nodes.blockEmbed.create(attrs));
    expect(back.type.name).toBe("blockEmbed");
    expect(back.attrs).toMatchObject({ blockId: "b1", target: "_draft_" });
  });
});
