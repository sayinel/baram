// §5.5 Mermaid — the one module in the app that loads mermaid and renders with
// it. `mermaid-turn.test.ts` fails on a second file under src/ that loads it,
// as far as its scan sees: `import("mermaid")` and value imports
// `import … from "mermaid"`. It does not see `export … from`, `mermaid/…`
// subpaths or a computed specifier, and it strips comments as text, so a `/*`
// inside a string can hide code from it.
//
// mermaid 11.17.2 keeps ONE global config. `initialize` replaces it at once,
// while `render` joins mermaid's own queue, reads the config when the queued
// call starts, and the diagram renderers read it again while they draw
// (dist/mermaid.core.mjs: `initialize2`; `render2` → `executeQueue`; `render`
// calls `getConfig()` before its first await). So when two blocks each called
// `initialize` and then `render`, the render that waited in that queue drew
// with the other block's config. In the app (plan 0137 Task 1) a flowchart and
// a class diagram pointed their shadow at an ER diagram's filter, and the class
// diagram's boxes were not drawn until that diagram reached the page; the PNG
// path's classic config could leak into an editor render the same way.
//
// So every initialize + render pair runs here, one pair at a time, and keeps
// its turn until the render settles. mermaid's queue already ran renders one at
// a time; this only stops another pair's `initialize` from landing in between.

import type { MermaidConfig } from "mermaid";

let turn: Promise<unknown> = Promise.resolve();

/** Render `source` as `id` with `config`, once no other render is in flight. */
export function renderMermaidSvg(
  config: MermaidConfig,
  id: string,
  source: string,
): Promise<string> {
  const run = turn.then(async () => {
    const mermaid = (await import("mermaid")).default;
    mermaid.initialize(config);
    const { svg } = await mermaid.render(id, source);
    return svg;
  });
  // A render that fails gives up its turn like one that succeeds.
  turn = run.catch(() => undefined);
  return run;
}
