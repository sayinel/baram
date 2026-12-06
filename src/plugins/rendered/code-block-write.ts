// §394 spec 0081 D4–D8 — a plugin rewrites the body of a code block the user clicked. The click
// mints a block token: a node anchor on the block (spec 0067's anchor table, issued for a
// `NodeSelection` on the block — the user's selection stays), owned by `codeblock:<pluginId>`,
// and a row here naming the editor that drew the block and the tab it held then (D6). A write
// passes D8's gates in order, then replaces the node's content — not the node, so its language
// stays — as one undo step (D7). The redraw and the autosave take no code here: the block view's
// `update()` and Tiptap's `update` event see the transaction as they see typing.
//
// A token ends on `releaseBlockToken` (a successful write calls it), on `dropBlockTokens` (plugin
// unload, from `unregisterPluginUI`), and when the plugin's 17th token evicts the oldest anchor
// (`MAX_ANCHORS_PER_OWNER`) — that token's row stays here and the anchor check refuses it. The
// rows leave this table in `releaseBlockToken` and `dropBlockTokens` only.
//
// The owner cannot equal `ctx.editor`'s, the bare plugin id (`trusted/editor-api.ts` ·
// `host-editor-bridge.ts`), since a plugin id has no `:` — the loader's `validateManifest`
// (`manifest.ts`) refuses an id that is not `^[a-z0-9-]+$`, and `BUILTIN_PLUGINS` holds one
// plugin, `baram-media-viewer`. So a token passed to `ctx.editor` as a `ref` is `ref-unknown` (D5).
import type { AnchorFailure } from "../../extensions/plugins/selection-anchors";
import type { CodeBlockRefusalCode } from "../types";
import type { BlockSurface } from "./code-block-info";
import type { Editor } from "@tiptap/core";

import { NodeSelection } from "@tiptap/pm/state";

import {
  dropAnchors,
  issueAnchor,
  releaseAnchor,
  verifyAnchor,
} from "../../extensions/plugins/selection-anchors";
import { canUseEditorChrome } from "../../extensions/plugins/vim/vim-keys";
import { useEditorStore } from "../../stores/editor/editor";
import { dispatchAsUndoStep } from "../editor-ops";
import { editorSurfaceBlocked } from "../plugin-host-registry";
import { editorOfTab, heldSurface } from "./code-block-info";
import { CodeBlockRefusalError } from "./code-block-refusal";

interface HeldToken {
  editor: Editor;
  pluginId: string;
  /** The surface at the click; `null` for an editor no tab holds, which the write refuses. */
  surface: BlockSurface | null;
}

/**
 * A code refused with a fixed sentence: all but `surface-blocked`, which gives
 * `editorSurfaceBlocked()`'s.
 */
type FixedRefusal = Exclude<CodeBlockRefusalCode, "surface-blocked">;

/** The refusal sentences (spec 0081 D9). */
const REASONS: Record<FixedRefusal, string> = {
  "block-changed": "the block changed after the click",
  "block-expired":
    "the block's token is unknown or has ended — its action is over, it was used, the plugin unloaded, the plugin's 17th live token ended it, or it is another plugin's",
  "not-editable": "the block's editor cannot be edited",
  "other-document":
    "the block's note is not the active tab, or the note was loaded again after the click",
};

/** D8 ④ — the code for each way the anchor check fails. */
const ANCHOR_REFUSALS: Record<AnchorFailure, FixedRefusal> = {
  "other-document": "other-document",
  "range-changed": "block-changed",
  // An anchor evicted past the per-plugin cap: its row here outlives it. A released or dropped
  // token has no row, so gate ① refuses it first.
  unknown: "block-expired",
};

const held = new Map<string, HeldToken>();

/** End every token `pluginId` holds — on plugin unload. */
export function dropBlockTokens(pluginId: string): void {
  dropAnchors(ownerOf(pluginId));
  for (const [block, token] of held) {
    if (token.pluginId === pluginId) held.delete(block);
  }
}

/**
 * A token for the code block at `pos` in `editor`, and the block's source — or `null` when no
 * ```` ```lang ```` block starts at `pos` (another language, a position inside a block or past
 * the document's end).
 */
export function issueBlockToken(
  pluginId: string,
  editor: Editor,
  pos: number,
  lang: string,
): null | { block: string; source: string } {
  const { state } = editor;
  if (pos < 0 || pos >= state.doc.content.size) return null;
  const node = state.doc.nodeAt(pos);
  if (node?.type.name !== "codeBlock" || node.attrs.language !== lang) {
    return null;
  }
  const block = issueAnchor(ownerOf(pluginId), state, {
    selection: NodeSelection.create(state.doc, pos),
  });
  held.set(block, { editor, pluginId, surface: heldSurface(editor) });
  return { block, source: node.textContent };
}

/** End one token. */
export function releaseBlockToken(block: string): void {
  releaseAnchor(block);
  held.delete(block);
}

/**
 * `codeBlocks.setSource` — replace the body of the token's block with `source` (D7), once D8's
 * gates pass in order:
 *
 * 1. the token is in the table and `pluginId`'s — else `block-expired`
 * 2. for a tab's editor (a quick-capture editor skips this), `editorSurfaceBlocked()` — else
 *    `surface-blocked`; then the token's tab is the active one and the editor holding it is the
 *    token's — else `other-document`
 * 3. the token names a surface and its editor can be edited (`canUseEditorChrome`) — else
 *    `not-editable`
 * 4. the anchor still covers the block as it was at the click (`verifyAnchor`) — else
 *    `block-changed`, `other-document`, or `block-expired` for an anchor no longer in the table
 *
 * Throws a `TypeError` for a `source` that is not a string, and a `CodeBlockRefusalError` for a
 * refusal. A write that lands ends the token.
 */
export function writeCodeBlockSource(
  pluginId: string,
  block: string,
  source: string,
): void {
  if (typeof source !== "string") {
    throw new TypeError("codeBlocks.setSource: source must be a string");
  }
  const token = held.get(block);
  if (token === undefined || token.pluginId !== pluginId) {
    refuse("block-expired");
  }
  const { editor, surface } = token;
  if (surface?.kind === "tab") {
    const blocked = editorSurfaceBlocked();
    if (blocked !== null) {
      throw new CodeBlockRefusalError("surface-blocked", blocked);
    }
    if (
      useEditorStore.getState().activeTabId !== surface.tabId ||
      editorOfTab(surface.tabId) !== editor
    ) {
      refuse("other-document");
    }
  }
  if (surface === null || !canUseEditorChrome(editor)) refuse("not-editable");
  const at = verifyAnchor(ownerOf(pluginId), block, editor.state.doc);
  if (!at.ok) refuse(ANCHOR_REFUSALS[at.reason]);
  const { state } = editor;
  dispatchAsUndoStep(
    editor,
    state.tr.replaceWith(
      at.from + 1,
      at.to - 1,
      source === "" ? [] : state.schema.text(source),
    ),
  );
  releaseBlockToken(block);
}

function ownerOf(pluginId: string): string {
  return `codeblock:${pluginId}`;
}

function refuse(code: FixedRefusal): never {
  throw new CodeBlockRefusalError(code, REASONS[code]);
}
