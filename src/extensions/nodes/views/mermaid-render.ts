// §5.5 Mermaid Block — shared async rendering logic (moved out of
// mermaid-block-view.tsx §perf-large-file file-size split). mermaid itself is
// loaded by utils/markdown/mermaid-turn.ts; vi.mock("mermaid") in tests matches
// by module specifier, so mocking is unaffected by which file does the import.

import type { Locale } from "../../../i18n";

import { t } from "../../../i18n";
import { useSettingsStore } from "../../../stores/settings/store";
import { renderMermaidSvg } from "../../../utils/markdown/mermaid-turn";
import {
  mermaidEditorAppearance,
  normalizeMermaidSvgSize,
  sanitizeMermaidSvg,
  withMermaidShadowFilter,
} from "../../../utils/markdown/mermaid-utils";

// §perf-large-file C3.4: use randomUUID so concurrent editor instances never
// share an ID. The old module-level counter would generate colliding IDs when
// two MermaidBlockView instances across two editors rendered simultaneously.
function newMermaidId(): string {
  // crypto.randomUUID() is available in all modern browsers and WKWebView.
  // Mermaid requires IDs starting with a letter.
  return `mermaid-${crypto.randomUUID()}`;
}

/** Shared rendering logic */
export async function renderMermaid(
  source: string,
  onSuccess: (svg: string) => void,
  onError: (msg: string) => void,
): Promise<void> {
  if (!source.trim()) {
    onSuccess("");
    return;
  }
  try {
    const id = newMermaidId();
    const config = {
      startOnLoad: false,
      // The fixed palette (MERMAID_THEME's note: it deliberately ignores the
      // app theme) in the neo look, with a shadow that points at this
      // diagram's own filter.
      ...mermaidEditorAppearance(id),
      // "antiscript" allows inline HTML in labels (e.g. <br>, <b>, <i>) while
      // stripping <script>. "strict" would HTML-encode every tag, breaking <br>.
      securityLevel: "antiscript",
    } as const;
    const svg = await renderMermaidSvg(config, id, source);
    // foreignObject hosts HTML labels (flowchart node text). DOMPurify must
    // treat it as an HTML integration point or the label markup is stripped —
    // see sanitizeMermaidSvg. <script>/event handlers stay forbidden.
    // normalizeMermaidSvgSize strips Mermaid's `width="100%"` + inline
    // `max-width` cap so the resize frame controls the size (§5.5).
    onSuccess(
      normalizeMermaidSvgSize(
        sanitizeMermaidSvg(withMermaidShadowFilter(svg, id)),
      ),
    );
  } catch (err) {
    onError(
      err instanceof Error
        ? err.message
        : t(
            "mermaidBlock.renderError",
            useSettingsStore.getState().locale as Locale,
          ),
    );
  }
}
