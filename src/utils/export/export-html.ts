import type { CodeBlockInfo } from "./export-html-code-block";
import type { ExportImageReport } from "./export-html-image-policy";
// §5.12 HTML Export — Standalone HTML document generator
import type { Editor } from "@tiptap/core";

import { withVirtualizationSuspendedAsync } from "../../extensions/plugins/viewport-virtualize";
import { useContextStore } from "../../stores/context/context";
import { useSettingsStore } from "../../stores/settings/store";
import { imageOriginalsOf } from "../image-originals";
import { isAuthoredMarkup } from "./export-authored-markup";
import { exportFontVariables } from "./export-font-embed";
import { settleHeavyBlocks } from "./export-heavy-blocks";
import { linkInternalReferences } from "./export-html-anchors";
import {
  cleanupBlockEditingArtifacts,
  expandCollapsedContent,
  hideAtomBlockEditingUI,
  stripEditingChrome,
} from "./export-html-chrome";
import {
  buildCodeBlockExport,
  collectCodeBlockInfo,
  escapeHTML,
} from "./export-html-code-block";
import { exportImageScope, readScopedImage } from "./export-html-image-policy";
import { stripDisallowedLinkHrefs } from "./export-html-links";
import {
  convertImagesToDataURIs,
  resolveVideoEmbeds,
  resolveVideoSources,
  stripMediaChrome,
} from "./export-html-media";
import {
  embedPluginBlocks,
  type LivePluginBlock,
} from "./export-html-plugin-blocks";
import { buildExportStylesheet } from "./export-html-styles";
import { embedJournalPhotos, photoCellsOf } from "./export-journal-photos";

export interface CaptureEditorHTMLOptions {
  /**
   * §5.12: the saved note's absolute path, or null for a note never saved.
   * Local images are inlined only from the vault or folder that holds it — or
   * the folder of a note opened on its own (export-html-image-policy.ts).
   * Omitted means no scope: every local image becomes its alt text.
   */
  documentPath?: null | string;
  /**
   * §301: PDF rendering can never play video — a headless-Chrome print of a
   * `<video>` element is an inert box with no poster frame, worse than
   * useless. When true, every video (local file AND provider embed) is
   * replaced with a plain link to its resolved src instead of `controls`.
   */
  forPdf?: boolean;
}

/** The cleaned editor HTML, and what the image policy left out of it (§5.12). */
export interface CapturedEditor {
  html: string;
  images: ExportImageReport;
}

export interface ExportHTMLOptions {
  /** §353 — the user's chosen body font. Empty/omitted leaves the stylesheet default. */
  bodyFont?: string;
  /** §353 — the user's chosen code (mono) font. Empty/omitted leaves the stylesheet default. */
  codeFont?: string;
  /**
   * §353 — `@font-face` CSS for the bundled faces among `bodyFont`/`codeFont`,
   * pre-built by `buildFontFaceCSS` (async — it fetches the asset). Built by the
   * caller rather than here, so this function stays synchronous: KaTeX-font and
   * CSP tests below call it without `await`, and the default `""` keeps every
   * existing call site's output unchanged.
   */
  fontFaceCSS?: string;
  /**
   * §5.12 — KaTeX's stylesheet with its fonts embedded (`exportedKatexCSS` in
   * export-katex-fonts.ts). Required when `needsKatexStylesheet` says the
   * document has math; `generateStandaloneHTML` throws without it rather than
   * ship formulas in fallback fonts. The caller loads it with a dynamic
   * `import()` (`export.ts`): the 20 fonts are ~400KB the app must not read
   * before an export runs (issue 799).
   */
  katexCSS?: string;
  /**
   * §362 — the active theme's `:root` block, built by `themeTokensBlock` and
   * resolved by the caller (`export.ts`'s two entry points, gated on
   * `themeInExport === "tokens"`). Forwarded straight into
   * `buildExportStylesheet`, which places it right after `exportTokensCSS()`
   * so it overrides the semantic tokens rather than being overridden by them.
   */
  themeTokens?: string;
}

/**
 * Capture the editor's live DOM (with rendered KaTeX, Mermaid SVG, images)
 * and return a cleaned HTML string suitable for export.
 *
 * Unlike editor.getHTML() which uses renderHTML() (producing empty divs for
 * NodeView-based nodes), this captures the actual rendered content including
 * KaTeX math, Mermaid SVGs, and properly resolved images.
 *
 * For code blocks, reads computed styles from the live DOM BEFORE cloning
 * to preserve syntax highlighting as inline styles.
 */
export async function captureEditorHTML(
  editor: Editor,
  options?: CaptureEditorHTMLOptions,
): Promise<string> {
  return (await captureEditorExport(editor, options)).html;
}

/**
 * `captureEditorHTML`, with the count of images the policy left out — what
 * the export entry points (export.ts) tell the user about.
 */
export async function captureEditorExport(
  editor: Editor,
  options?: CaptureEditorHTMLOptions,
): Promise<CapturedEditor> {
  const forPdf = options?.forPdf ?? false;
  const imageScope = exportImageScope(
    options?.documentPath ?? null,
    useContextStore.getState().contexts,
  );
  const dom = editor.view.dom;

  // ── Wake the deferred blocks, then collect + clone ────────────────
  // Two independent mechanisms hide content from a naive clone, and BOTH have
  // to be lifted before the DOM is read:
  //
  //   1. §perf-large-file C4 windowing puts off-screen blocks at display:none.
  //      `withVirtualizationSuspendedAsync` reveals them all, then re-windows.
  //      (No-op when no large-doc windowing controller is active.)
  //   2. Heavy blocks — code, math, Mermaid — defer their CONTENT until they
  //      near the viewport, revealed or not. `settleHeavyBlocks` mounts them
  //      and waits for the renders to land. Without it, every block the reader
  //      had not scrolled to exported as its placeholder: raw text under a
  //      language `<select>`, an empty formula, a missing diagram.
  //
  // The reveal has to hold across the wait, which is why the async variant
  // exists: re-windowing before the renders land would hide them again.
  //
  // getComputedStyle() only works on elements in the live DOM, so the code
  // blocks' syntax colours are collected here, before the clone.
  const { clone, codeBlockInfos, imageOriginals, photoCells, pluginBlocks } =
    await withVirtualizationSuspendedAsync(async () => {
      const unsettled = await settleHeavyBlocks(dom);
      if (unsettled.length > 0) {
        // Not fatal: each block kind has a fallback below. Worth saying out
        // loud, because a silently degraded export is what this whole path
        // exists to stop being.
        console.warn(
          `[export] ${unsettled.length} block(s) did not finish rendering and were exported in fallback form:`,
          unsettled.map((b) => b.kind),
        );
      }
      const lineNumbers = useSettingsStore.getState().codeBlockLineNumbers;
      // ‼️ The block's text comes from the DOCUMENT, not from the DOM. A mounted
      // CodeMirror renders only its viewport, and a lazily-woken off-screen
      // block therefore has a fraction of its lines in the DOM (38 of 500,
      // measured). Walking the doc gives every block's full text; the two
      // sequences line up because `descendants` and `querySelectorAll` are both
      // document order — and because a node counts only when its DOM is a
      // `.code-block-wrapper`. A `journal-*` fence is a codeBlock node drawn by
      // JournalBlockNodeView, with no wrapper; counting it shifted every later
      // block onto the text before it.
      const codeTexts: string[] = [];
      // §394 spec 0073 D12 — a rendered block is told by the SAME DOM mark on
      // both sides: here by its node's DOM (`nodeDOM`), in the queries below by
      // `[data-plugin-block]`. Judging by the registry would disagree with the
      // DOM for a block built before its renderer came. Its fallback — the
      // code block it exports as if it never drew — is read here, from the
      // LIVE wrapper it holds, the way an ordinary block's is.
      const pluginBlocks: LivePluginBlock[] = [];
      editor.state.doc.descendants((node, pos) => {
        if (node.type.name !== "codeBlock") return;
        const nodeDom = editor.view.nodeDOM(pos);
        if (!(nodeDom instanceof HTMLElement)) return;
        if (nodeDom.hasAttribute("data-plugin-block")) {
          // Every root holds the wrapper it wraps; the root itself would only
          // lose the block style.
          const wrapper = nodeDom.querySelector(".code-block-wrapper");
          pluginBlocks.push({
            fallback: collectCodeBlockInfo(
              wrapper ?? nodeDom,
              node.textContent,
              lineNumbers,
            ),
            live: nodeDom,
          });
        } else if (nodeDom.classList.contains("code-block-wrapper")) {
          codeTexts.push(node.textContent);
        }
      });
      // ‼️ `isAuthoredMarkup` is what keeps the two sequences aligned, not just
      // a courtesy to the author. An HTML block can contain a literal
      // `<div class="code-block-wrapper">` — nothing stops someone writing one
      // — and it has no ProseMirror codeBlock behind it. Counting it here would
      // shift every later block onto the wrong text, so each one would print
      // some OTHER block's code. Excluding it also means the export leaves that
      // markup exactly as written, which is the same rule the control strip
      // follows. `isOrdinaryCodeBlock` also leaves out a rendered block's
      // wrapped CodeMirror (§394).
      const wrappers = [...dom.querySelectorAll(".code-block-wrapper")].filter(
        isOrdinaryCodeBlock,
      );
      if (wrappers.length !== codeTexts.length) {
        console.warn(
          `[export] ${wrappers.length} code block element(s) but ${codeTexts.length} in the document — falling back to unhighlighted text`,
        );
      }
      const infos: CodeBlockInfo[] = wrappers.map((wrapper, i) =>
        collectCodeBlockInfo(wrapper, codeTexts[i] ?? "", lineNumbers),
      );
      const clone = dom.cloneNode(true) as HTMLElement;
      return {
        clone,
        codeBlockInfos: infos,
        // In the cloning task: each pairing holds only while the two trees are identical.
        imageOriginals: imageOriginalsOf(dom, clone),
        photoCells: photoCellsOf(dom, clone),
        pluginBlocks,
      };
    });

  hideAtomBlockEditingUI(clone);

  // Before the general conversion: the photos it embeds are already data URIs, which
  // that pass leaves alone.
  // §5.12: every local image's bytes come through the export's image boundary — the
  // photos' and, below, the `<img>`s' (export-html-image-policy.ts).
  const photos = await embedJournalPhotos(photoCells, (path, px) =>
    readScopedImage(path, imageScope, px),
  );
  if (photos.fallback > 0) {
    // Same reason as the warning above: a degraded export should not pass for a whole one.
    console.warn(
      `[export] ${photos.fallback} of ${photoCells.length} journal photo(s) were exported as their names: outside the note's vault or folder, unreadable, or past the deadline`,
    );
  }
  const leftOut =
    photos.refused +
    (await convertImagesToDataURIs(clone, imageScope, imageOriginals));
  resolveVideoSources(clone, forPdf);
  resolveVideoEmbeds(clone, forPdf);
  stripMediaChrome(clone);

  // ── Code blocks: replace with pre-collected highlighted HTML ──────
  // Unconditionally — an empty code block exports as an empty frame. The old
  // `highlightedLines.length === 0 → skip` left the LIVE wrapper in place, so
  // the one case that most needed replacing (a block that never mounted) was
  // the one case that kept its `<select>` and its AI button.
  // Same filter as the collection loop above, so index i means the same block
  // in both — and an authored `.code-block-wrapper` is left untouched.
  const cloneCodeBlocks = [
    ...clone.querySelectorAll(".code-block-wrapper"),
  ].filter(isOrdinaryCodeBlock);
  cloneCodeBlocks.forEach((wrapper, i) => {
    const info = codeBlockInfos[i];
    if (!info) return;
    wrapper.replaceWith(buildCodeBlockExport(info));
  });

  // §394 spec 0073 D12 — rendered blocks as declarative shadow DOM (or, never
  // drawn, as code). Before the chrome strip and the link scrub below: those
  // walk the light DOM, and this pass scrubs each template's content itself.
  embedPluginBlocks(clone, pluginBlocks, isAuthoredMarkup);

  cleanupBlockEditingArtifacts(clone);

  // ── Everything interactive, and anything collapsed ───────────────
  stripEditingChrome(clone, isAuthoredMarkup);
  expandCollapsedContent(clone);
  linkInternalReferences(clone, isAuthoredMarkup);

  // ── Remove contenteditable attributes ────────────────────────────
  clone.removeAttribute("contenteditable");
  for (const el of clone.querySelectorAll("[contenteditable]")) {
    el.removeAttribute("contenteditable");
  }

  // ── Remove draggable attributes ──────────────────────────────────
  for (const el of clone.querySelectorAll("[draggable]")) {
    el.removeAttribute("draggable");
  }

  // ── Remove data-node-view-wrapper wrappers ────────────────────────
  for (const wrapper of clone.querySelectorAll("[data-node-view-wrapper]")) {
    wrapper.removeAttribute("data-node-view-wrapper");
    wrapper.removeAttribute("data-node-view-content");
    // Keep inline styles on image-related elements (width %)
    if (
      !wrapper.classList.contains("image-figure") &&
      !wrapper.classList.contains("image-node-view")
    ) {
      wrapper.removeAttribute("style");
    }
  }

  // ── Last: no anchor leaves with a refused destination (issue 499) ─────
  // ‼️ Position matters more than the call. `resolveVideoSources` above
  // creates a fresh `<a href>` for a remote/data video, and an authored HTML
  // block brings its own anchors — this pass has to see all of them, so it
  // runs after every step that can add or rewrite an href, right before the
  // markup is read out. Pinned by export-link-policy.test.tsx.
  stripDisallowedLinkHrefs(clone);

  return {
    html: clone.innerHTML,
    images: { leftOut, scoped: imageScope !== null },
  };
}

/**
 * Content-Security-Policy for the exported document (issue 499).
 *
 * The export is a static page: no `<script>` is ever emitted, and every
 * formula, diagram and highlight is pre-rendered. `script-src 'none'` therefore
 * costs nothing and also refuses `javascript:` navigation — CSP3's navigation
 * check ("Should navigation request of type be blocked by Content Security
 * Policy?") runs a `javascript:` URL through the inline-script check, and only
 * `'unsafe-inline'` would let it through. This is the second layer behind the
 * anchor scrub in `captureEditorHTML`, for the case where an href gets past
 * it or the file is edited by hand afterwards.
 *
 * Deliberately narrow. No `default-src`: the page relies on inline `<style>`,
 * `style=""` on image wrappers, `data:` images and fonts, and remote images —
 * and the same file is what headless Chrome prints for PDF, so a broad policy
 * would be a silent regression there. `object-src 'none'` matches what the
 * HTML-block sanitizer already strips; `base-uri 'none'` because nothing
 * emits a `<base>`. Delivered as `<meta>`, which CSP permits for these
 * directives, right after the charset declaration (the HTML spec wants the
 * encoding first) and before anything the policy governs.
 *
 * §5.12: `img-src data: http: https:` is the last gate of the image boundary
 * (export-html-image-policy.ts), for the loads no pass over the DOM sees. PDF
 * is printed from a temporary `file://` page (`generate_pdf`), so any image
 * reference left in the markup that names a local path is read by Chrome and
 * drawn into the PDF: a `srcset` (an HTML block keeps it unresolved), a CSS
 * `url()`, an SVG `<image href>`, whatever a plugin block's shadow root holds.
 * Measured on Chrome 158 printing a `file://` page: all four of those drew a
 * local file without this directive and drew nothing with it, while a `data:`
 * image still drew. Every image an export means to show is `data:` (inlined)
 * or remote, so nothing it means to show is lost. In the HTML file such a path
 * was never part of what the export carries: it names a file on whichever
 * machine opens the page.
 */
const EXPORT_CSP =
  "script-src 'none'; object-src 'none'; base-uri 'none'; img-src data: http: https:";

/**
 * Generate a standalone HTML document from editor HTML output.
 * Includes inline CSS for typography, KaTeX math, and print layout.
 */
export function generateStandaloneHTML(
  editorHTML: string,
  title: string,
  options?: ExportHTMLOptions,
): string {
  const safeTitle = escapeHTML(title);

  // §353 — the article's inline font-variable declaration.
  //
  // ‼️ escapeHTML, not quoteFamily, guards this attribute. quoteFamily escapes
  // for a CSS <string> (backslash-escapes `"`); this value lands inside an
  // HTML attribute delimited by `"`, a different grammar entirely. A family
  // name is free text — the settings row accepts anything — so an unescaped
  // `"` here would close the attribute early and inject markup into a document
  // handed to someone else (§353 review R10). The attribute is double-quoted,
  // so `'` needs no escaping.
  const fontVars = exportFontVariables(
    options?.bodyFont ?? "",
    options?.codeFont ?? "",
  );
  const articleStyleAttr =
    fontVars === "" ? "" : ` style="${escapeHTML(fontVars)}"`;

  return `<!DOCTYPE html>
<html lang="ko">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="${EXPORT_CSP}">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="generator" content="Baram">
  <title>${safeTitle}</title>
  ${katexStyles(editorHTML, options?.katexCSS)}
  <style>${buildExportStylesheet(options?.fontFaceCSS, options?.themeTokens)}</style>
</head>
<body>
  <article class="baram-export"${articleStyleAttr}>${editorHTML}</article>
</body>
</html>`;
}

/**
 * A `.code-block-wrapper` that stands for an ordinary code block node — the
 * filter BOTH code-block loops in `captureEditorHTML` apply, which is what
 * keeps them index-aligned (see the note on `wrappers`). Authored markup is not
 * one, and neither is the CodeMirror a rendered block wraps (§394 spec 0073
 * D12): that node is collected as a plugin block instead, and
 * `embedPluginBlocks` replaces the root the wrapper sits in when it can pair it.
 */
function isOrdinaryCodeBlock(el: Element): boolean {
  return !isAuthoredMarkup(el) && el.closest("[data-plugin-block]") === null;
}

/**
 * Whether an export of `editorHTML` ships KaTeX's stylesheet — the caller asks
 * this before loading it (see `katexStyles` for the test itself).
 */
export function needsKatexStylesheet(editorHTML: string): boolean {
  return editorHTML.includes("katex");
}

/**
 * KaTeX's stylesheet — fonts embedded — or nothing at all.
 *
 * The 20 inlined woff2 faces are ~400KB of base64 and a document with no
 * formula has nothing to spend them on. But the answer for that document is to
 * ship NO KaTeX block, not the stylesheet without the fonts: every `@font-face`
 * in it points at `fonts/KaTeX_*.woff2` relative to the page, and in an export
 * that directory does not exist — so the lighter version is 23KB of rules
 * nothing matches plus twenty requests that 404.
 *
 * `katex` is KaTeX's own class prefix and appears on every rendered formula,
 * inline or block. The test errs toward INCLUDING: `.math-block-katex` (the
 * preview host, present even when the formula did not render) also matches, so
 * a document with math keeps the stylesheet even if something went wrong
 * upstream.
 */
function katexStyles(editorHTML: string, katexCSS: string | undefined): string {
  if (!needsKatexStylesheet(editorHTML)) return "";
  if (katexCSS === undefined) {
    throw new Error(
      "generateStandaloneHTML: the document has math but no katexCSS was given",
    );
  }
  return `<style>${katexCSS}</style>`;
}
