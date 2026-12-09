// §5.5 Every Mermaid render draws with the config it was started with.
//
// mermaid 11.17.2 keeps ONE global config. `initialize` replaces it at once,
// while `render` joins mermaid's own queue, reads the config when the queued
// call STARTS, and the diagram renderers read it again while they draw
// (dist/mermaid.core.mjs: `initialize2`; `render2` → `executeQueue`; `render`
// calls `getConfig()` before its first await). Each block renders by calling
// `initialize` and then `render`, so a render that waited in that queue drew
// with the LAST block's config — in the app (plan 0137 Task 1) a flowchart and
// a class diagram pointed their shadow at an ER diagram's filter, and the class
// diagram's boxes were not drawn until that diagram reached the page.
//
// The mock below models those three facts, and a render that rejects when its
// source contains "FAIL".
import { readdirSync, readFileSync, statSync } from "node:fs";
import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: (p: string) => `asset://localhost/${encodeURIComponent(p)}`,
  invoke: vi.fn(async () => undefined),
}));

const mermaidModel = vi.hoisted(() => {
  interface Config {
    htmlLabels?: boolean;
    look?: string;
    themeVariables?: { dropShadow?: string };
  }
  let live: Config = {};
  const queue: (() => Promise<void>)[] = [];
  let running = false;
  const pump = async () => {
    if (running) return;
    running = true;
    while (queue.length > 0) await queue.shift()?.();
    running = false;
  };
  const mark = (c: Config) =>
    `${c.themeVariables?.dropShadow ?? "none"}|${c.look ?? "classic"}|${c.htmlLabels === false ? "svg-labels" : "html-labels"}`;
  return {
    initialize: vi.fn((config: Config) => {
      live = config;
    }),
    render: vi.fn(
      (id: string, source: string) =>
        new Promise<{ svg: string }>((resolve, reject) => {
          queue.push(async () => {
            const atStart = live;
            // A diagram chunk loading: other blocks run in the meantime.
            await new Promise((r) => setTimeout(r, 1));
            const whileDrawing = live;
            if (source.includes("FAIL")) {
              reject(new Error("Parse error"));
              return;
            }
            resolve({
              svg: `<svg id="${id}" viewBox="0 0 10 10"><g data-at-start="${mark(atStart)}" data-while-drawing="${mark(whileDrawing)}"></g></svg>`,
            });
          });
          void pump();
        }),
    ),
  };
});
vi.mock("mermaid", () => ({ default: mermaidModel }));

import { renderMermaid } from "../../../extensions/nodes/views/mermaid-render";
import { renderMermaidRasterSvg } from "../mermaid-utils";

function editorRender(source: string): Promise<string> {
  return new Promise((resolve, reject) => {
    void renderMermaid(source, resolve, (message) =>
      reject(new Error(message)),
    );
  });
}

function marks(svg: string) {
  const g = new DOMParser()
    .parseFromString(svg, "text/html")
    .querySelector("g[data-at-start]");
  return {
    atStart: g?.getAttribute("data-at-start"),
    id: /<svg\b[^>]*\bid="([^"]+)"/.exec(svg)?.[1],
    whileDrawing: g?.getAttribute("data-while-drawing"),
  };
}

beforeAll(async () => {
  // Load the mocked module once, so a later `import("mermaid")` does not wait
  // on a module load that the blocks would otherwise all queue behind.
  await import("mermaid");
});

describe("rendering Mermaid while other renders are in flight", () => {
  it("draws every render with the config it was started with", async () => {
    const [flow, klass, png, er] = await Promise.all([
      editorRender("flowchart LR\n  A --> B"),
      editorRender("classDiagram\n  class A"),
      renderMermaidRasterSvg("flowchart LR\n  C --> D"),
      editorRender("erDiagram\n  A ||--o{ B : has"),
    ]);
    // Premise: four initialize + render pairs ran through the model.
    expect(mermaidModel.initialize).toHaveBeenCalledTimes(4);
    for (const svg of [flow, klass, er]) {
      const m = marks(svg);
      const own = `url(#${m.id}-shadow)|neo|html-labels`;
      expect(`${m.id} at start: ${m.atStart}`).toBe(`${m.id} at start: ${own}`);
      expect(`${m.id} while drawing: ${m.whileDrawing}`).toBe(
        `${m.id} while drawing: ${own}`,
      );
    }
    const p = marks(png);
    expect(p.atStart).toBe("none|classic|svg-labels");
    expect(p.whileDrawing).toBe("none|classic|svg-labels");
  });

  it("starts the next render after one fails", async () => {
    const failed = editorRender("FAIL").then(
      () => "resolved",
      (e: Error) => `rejected: ${e.message}`,
    );
    const next = editorRender("flowchart LR\n  A --> B");
    expect(await failed).toBe("rejected: Parse error");
    expect(marks(await next).atStart).toMatch(
      /^url\(#mermaid-[0-9a-f-]+-shadow\)\|neo\|/,
    );
  });
});

describe("where the app loads mermaid", () => {
  it("loads it in one module, so no render can skip the turn", () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = `${dir}/${name}`;
        if (statSync(path).isDirectory()) {
          if (name !== "__tests__") walk(path);
        } else if (/\.tsx?$/.test(name)) {
          files.push(path);
        }
      }
    };
    walk("src");
    // Premise: the walk saw the app, not an empty folder.
    expect(files.length).toBeGreaterThan(500);
    const loaders = files.filter((path) => {
      const code = readFileSync(path, "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/(^|[^:])\/\/.*$/gm, "$1");
      return (
        /\bimport\(\s*["']mermaid["']\s*\)/.test(code) ||
        /^\s*import\s+(?!type\b)[^;]*?\bfrom\s+["']mermaid["']/m.test(code)
      );
    });
    expect(loaders).toEqual(["src/utils/markdown/mermaid-turn.ts"]);
  });
});
