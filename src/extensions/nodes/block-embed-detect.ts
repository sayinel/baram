// §30b When a paragraph is an embed — the judgement the typing and paste rules of `block-embed.ts`
// share, and where its caret goes after the swap.
//
// The reader makes an embed of a paragraph whose whole text matches `BLOCK_EMBED_RE`
// (`md-to-pm.ts`). While the user types, the `((…))` inside has usually become a block reference
// node already (its own input rule fires on `))`), so the paragraph is text, a node, text. This
// module spells a block reference the way saving does — through `serializeBlockRef`, which
// `pm-to-md.ts` uses for it — and text as it stands, and reads that spelling with the reader's
// regex. For the paragraphs `block-embed-rules.test.ts` saves and reopens, a line converts exactly
// when reopening would make it an embed; that is a list of cases, not a proof for every
// paragraph. One exception is pinned there: a reference whose target holds markdown syntax
// (`((_draft_#^b1))`). Saving writes the target as it is, so reopening the unconverted line reads
// the syntax and leaves a paragraph, while the converted embed saves escaped and stays an embed.
import type { Node as PMNode } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";

import { TextSelection } from "@tiptap/pm/state";

import {
  BLOCK_EMBED_RE,
  parseBlockEmbedMatch,
  serializeBlockRef,
} from "../../pipeline/block-id";

/**
 * The embed `paragraph` stands for, or `null`. Only unmarked text and block references are
 * spelled; any other inline content — or a mark on the text — makes the answer `null`, which is
 * the safe side: such a paragraph stays one until the note is read again, as it did before these
 * rules existed. `block-embed-rules.test.ts` compares the answer with saving and re-reading.
 *
 * A paragraph with a block id is never an embed: it saves as `{{embed …}} ^id`, and the reader
 * tests the embed regex on the paragraph's text before it takes the trailing `^id` off
 * (`md-to-pm.ts`, §30b before §30a), so the line reads back as a paragraph that keeps its id.
 * Converting it would drop the id, and the references to it with it.
 */
export function embedAttrsOfParagraph(
  paragraph: PMNode,
): null | { blockId: string; target: string } {
  if (paragraph.type.name !== "paragraph" || paragraph.attrs.blockId) {
    return null;
  }
  let spelled = "";
  let spellable = true;
  paragraph.forEach((child) => {
    if (!spellable) return;
    if (child.isText && child.marks.length === 0) {
      spelled += child.text ?? "";
    } else if (child.type.name === "blockReference") {
      spelled += serializeBlockRef(
        child.attrs as Parameters<typeof serializeBlockRef>[0],
      );
    } else {
      spellable = false;
    }
  });
  if (!spellable) return null;
  const match = BLOCK_EMBED_RE.exec(spelled);
  return match ? parseBlockEmbedMatch(match) : null;
}

/**
 * Replace the paragraph at `[from, to)` with `embed`; `false`, changing nothing, where the parent
 * does not take an embed there (a list item's first child must be a paragraph).
 *
 * With `moveCaret`, the caret goes to the start of the textblock right after the embed, and to a
 * new empty paragraph there when none follows. It must not stay on the embed: a selected embed
 * opens an editor of the REFERENCED block's text (`block-embed-view.tsx`), so the user's next
 * keystrokes would change another note.
 */
export function replaceParagraphWithEmbed(
  tr: Transaction,
  from: number,
  to: number,
  embed: PMNode,
  moveCaret: boolean,
): boolean {
  const $from = tr.doc.resolve(from);
  const index = $from.index();
  if (!$from.parent.canReplaceWith(index, index + 1, embed.type)) return false;
  tr.replaceWith(from, to, embed);
  if (!moveCaret) return true;
  const after = from + embed.nodeSize;
  const $after = tr.doc.resolve(after);
  if ($after.nodeAfter?.isTextblock) {
    tr.setSelection(TextSelection.create(tr.doc, after + 1));
    return true;
  }
  const paragraph = tr.doc.type.schema.nodes.paragraph;
  if ($after.parent.canReplaceWith($after.index(), $after.index(), paragraph)) {
    tr.insert(after, paragraph.create());
    tr.setSelection(TextSelection.create(tr.doc, after + 1));
  }
  return true;
}
