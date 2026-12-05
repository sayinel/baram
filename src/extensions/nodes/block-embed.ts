// §30b Block Embed Extension — {{embed ((target#^blockId))}}
// §30c adds NodeView, onNavigate option
// §30b adds an input rule and a paste rule so a typed or pasted embed line becomes the block at once
import { InputRule, mergeAttributes, Node, PasteRule } from "@tiptap/core";
import { ReactNodeViewRenderer } from "@tiptap/react";

import {
  embedAttrsOfParagraph,
  replaceParagraphWithEmbed,
} from "./block-embed-detect";
import { BlockEmbedView } from "./block-embed-view";

export interface BlockEmbedOptions {
  HTMLAttributes: Record<string, string>;
  onNavigate: (target: string, blockId: string) => void;
}

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    blockEmbed: {
      insertBlockEmbed: (attrs: {
        blockId: string;
        target: string;
      }) => ReturnType;
    };
  }
}

export const BlockEmbed = Node.create<BlockEmbedOptions>({
  name: "blockEmbed",
  group: "block",
  atom: true,

  addOptions() {
    return {
      HTMLAttributes: {},
      onNavigate: () => {},
    };
  },

  addAttributes() {
    return {
      target: { default: "" },
      blockId: { default: "" },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-type="block-embed"]' }];
  },

  renderHTML({ node, HTMLAttributes }) {
    return [
      "div",
      mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, {
        "data-type": "block-embed",
        "data-target": node.attrs.target,
        "data-block-id": node.attrs.blockId,
        class: "block-embed",
      }),
      `{{embed ((${node.attrs.target}#^${node.attrs.blockId}))}}`,
    ];
  },

  addNodeView() {
    // trackNodeViewPosition: keep the cached NodeView position fresh when an
    // edit above shifts this atom (e.g. merging table cells / typing above).
    // Without it, @tiptap/react's stale currentPos makes handleSelectionUpdate
    // reject a valid NodeSelection, so the block can't enter edit mode on click
    // until the doc is reopened. See math-block.ts for the full explanation.
    return ReactNodeViewRenderer(BlockEmbedView, {
      trackNodeViewPosition: true,
    });
  },

  // The closing `}}` of a paragraph that is an embed and nothing else. The regex only spots the
  // keystroke; `embedAttrsOfParagraph` judges the whole paragraph.
  addInputRules() {
    const type = this.type;
    return [
      new InputRule({
        find: /\}\}$/,
        handler: ({ range, state }) => {
          // The paragraph already ends with the closing `}}`: a keystroke is put in the
          // document before the handler runs (`createRuleTransaction` in Tiptap's
          // `InputRule.ts`), and IME input (`compositionend`) runs the rules after it landed.
          const $caret = state.doc.resolve(range.to);
          const paragraph = $caret.parent;
          if ($caret.parentOffset !== paragraph.content.size) return null;
          const attrs = embedAttrsOfParagraph(paragraph);
          if (!attrs) return null;
          const replaced = replaceParagraphWithEmbed(
            state.tr,
            $caret.before(),
            $caret.after(),
            type.create(attrs),
            true,
          );
          return replaced ? undefined : null;
        },
      }),
    ];
  },

  // A pasted paragraph that may be an embed — with its `((…))` still text, or already a block
  // reference node if that rule ran first. The caret moves off the embed only when it was in that
  // paragraph.
  //
  // A line this rule does not convert is left alone, never answered with `null`: Tiptap drops the
  // paste rule's whole transaction when any of its handlers answers `null` (`run` in `PasteRule.ts`
  // returns `handlers.every(h => h !== null)`), so one such line would stop every embed of the
  // same paste from converting.
  addPasteRules() {
    const type = this.type;
    return [
      new PasteRule({
        find: /^\{\{embed .+\}\}$/g,
        handler: ({ range, state }) => {
          const $at = state.doc.resolve(range.from);
          if ($at.depth === 0) return;
          const attrs = embedAttrsOfParagraph($at.parent);
          if (!attrs) return;
          const from = $at.before();
          const to = $at.after();
          const { selection } = state;
          replaceParagraphWithEmbed(
            state.tr,
            from,
            to,
            type.create(attrs),
            selection.from >= from && selection.to <= to,
          );
        },
      }),
    ];
  },

  addCommands() {
    return {
      insertBlockEmbed:
        (attrs) =>
        ({ commands }) =>
          commands.insertContent({
            type: this.name,
            attrs,
          }),
    };
  },
});
