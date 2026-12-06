// §394 spec 0081 D11 — `examples/plugins/tally-block`, the reference of writing back from a click:
// a sandboxed plugin that draws a ```tally block of `name: number` lines with + and minus buttons,
// each rewriting its own line through `ctx.codeBlocks.setSource`. This pins what an author copies:
// the manifest, a `dist/` rebuilt from its source, and the behaviour through the real client,
// session and queue.
import type { PluginManifest, SandboxContext } from "../types";

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { validateManifest } from "../manifest";
import { pluginTrustOf } from "../plugin-trust";
import { CodeBlockRefusalError } from "../rendered/code-block-refusal";
import {
  __resetCodeBlockRegistry,
  codeBlockRendererFor,
} from "../rendered/code-block-registry";
import {
  claimCodeBlocks,
  invalidateDeclared,
  wireSandboxCodeBlocks,
} from "../rendered/code-blocks-api";
import { __resetRenderQueue, requestRender } from "../rendered/render-queue";
import { createChannelPair } from "../sandbox/__tests__/channel-pair";
import { createHostRequestHandler } from "../sandbox/host-request-router";
import { startSandboxClient } from "../sandbox/sandbox-client";
import { SandboxSession } from "../sandbox/sandbox-session";

const DIR = resolve(__dirname, "../../../examples/plugins/tally-block");
const manifest = JSON.parse(
  readFileSync(resolve(DIR, "baram-plugin.json"), "utf8"),
) as PluginManifest;
const built = readFileSync(resolve(DIR, manifest.main), "utf8");

const REF = "0123456789abcdef0123456789abcdef";
const target = {
  block: REF,
  context: "ctx-1",
  kind: "codeBlock",
  lang: "tally",
  path: "notes/a.md",
  source: "apples: 3\npears: 5\nnote",
} as const;

afterEach(() => {
  __resetCodeBlockRegistry();
  __resetRenderQueue();
});

/** The example loaded through the real client, session and queue, with `setSource` and `invalidate`
 *  recorded on the host side. */
async function wired() {
  const writes: [string, string][] = [];
  const invalidated: (string | undefined)[] = [];
  const hooks: { refuse?: () => void } = {};
  const mod = (await import(
    pathToFileURL(resolve(DIR, manifest.main)).href
  )) as {
    activate: (ctx: SandboxContext) => void;
  };
  const langs = claimCodeBlocks(manifest, "sandboxed");
  const { host, sandbox } = createChannelPair();
  startSandboxClient(
    sandbox,
    async () => mod,
    async (op) => {
      if (op.kind === "source_read") return "// module injected directly";
      throw new Error(`unexpected op ${op.kind}`);
    },
  );
  const session: SandboxSession = new SandboxSession(
    host,
    createHostRequestHandler({
      capabilities: manifest.capabilities,
      declaredSettings: [],
      declaredStatusBarIds: [],
      invalidate: (lang) => {
        invalidated.push(lang);
        invalidateDeclared(manifest.id, langs, lang);
      },
      pluginId: manifest.id,
      pluginName: manifest.name,
      renderSource: (id) => session.renderSource(id),
      setSource: (block, source) => {
        writes.push([block, source]);
        hooks.refuse?.();
      },
    }),
  );
  await session.activate(manifest.id, manifest.contributions ?? {}, langs);
  wireSandboxCodeBlocks(manifest.id, langs, session, []);
  return { hooks, invalidated, session, writes };
}

describe("baram-tally-block — the reference of writing back from a click (§394)", () => {
  /** What fails this: a manifest asking for more than `codeblocks` (`setSource` needs no other
   *  capability, spec 0081 D3), or a lang other than `tally`. */
  it("is a valid sandboxed manifest holding codeblocks alone", () => {
    const result = validateManifest(manifest);
    expect(
      result.valid ? [] : result.errors.map((e) => `${e.field}: ${e.message}`),
    ).toEqual([]);
    expect(pluginTrustOf(manifest)).toBe("sandboxed");
    expect([...manifest.capabilities]).toEqual(["codeblocks"]);
    expect(manifest.contributions?.codeBlocks).toEqual([{ lang: "tally" }]);
  });

  /** What fails this: a source edit committed without rebuilding `dist/`. */
  it("ships a dist/ that was rebuilt from the current source", () => {
    const pkg = JSON.parse(
      readFileSync(resolve(DIR, "package.json"), "utf8"),
    ) as { scripts: { build: string } };
    const args = pkg.scripts.build.trim().split(/\s+/);
    expect(args[0]).toBe("esbuild");
    const out = join(mkdtempSync(join(tmpdir(), "baram-tally-")), "index.mjs");
    const result = spawnSync(
      resolve(__dirname, "../../../node_modules/esbuild/bin/esbuild"),
      args
        .slice(1)
        .map((a) => (a.startsWith("--outfile=") ? `--outfile=${out}` : a)),
      { cwd: DIR, encoding: "utf8" },
    );
    if (result.error) throw result.error;
    expect(result.status, result.stderr).toBe(0);
    expect(
      readFileSync(out, "utf8"),
      "dist/index.mjs is stale — run the example's build and commit dist/",
    ).toBe(built);
  });

  /** What fails this: a button with the wrong `data-action` or line index, a button glyph other
   *  than + and the minus sign (U+2212), a non-matching line drawn with buttons, or a line's text
   *  drawn as markup. */
  it("draws a name: number line with \u2212 and +, and any other line as text", async () => {
    await wired();
    const outcome = await requestRender(
      codeBlockRendererFor("tally")!,
      "apples: 3\n<b>: 1\nnote",
      { context: "ctx-1", lang: "tally", path: "notes/a.md" },
    );
    if (outcome.kind !== "drawn") throw new Error(outcome.kind);
    const div = document.createElement("div");
    div.append(outcome.content.fragment.cloneNode(true));
    const html = div.innerHTML;
    expect(html).toContain('data-action="inc:0"');
    expect(html).toContain('data-action="dec:1"');
    expect(html).toContain(">+</button>");
    expect(html).toContain(">\u2212</button>");
    expect(html).toContain("&lt;b&gt;");
    expect(html).not.toContain('data-action="inc:2"');
  });

  /** What fails this (spec 0081 §5-13): an action that rewrites a line other than the clicked one,
   *  that touches the other lines' bytes, or that sends the old source instead of the new one. */
  it("rewrites only the clicked line through setSource", async () => {
    const { session, writes } = await wired();
    await session.invokeAction(target, "inc:1");
    await session.invokeAction(target, "dec:0");
    expect(writes).toEqual([
      [REF, "apples: 3\npears: 6\nnote"],
      [REF, "apples: 2\npears: 5\nnote"],
    ]);
    session.dispose();
  });

  /** What fails this: a step without the `Number.isSafeInteger` check — `9007199254740993` reads
   *  as `9007199254740992`, and adding one gives the same number, so the click would write
   *  `big: 9007199254740992`, one less than the line holds. The pair is the row above: a small
   *  number's line is written. */
  it("writes nothing for a number past the safe integer range", async () => {
    const { session, writes } = await wired();
    await session.invokeAction(
      { ...target, source: "big: 9007199254740993" },
      "inc:0",
    );
    expect(writes).toEqual([]);
    session.dispose();
  });

  /** What fails this: drawing again on an uncoded failure, a refusal with a code that is not
   *  followed by `invalidate("tally")`, or an uncoded failure swallowed instead of reaching the log. */
  it("only draws again on a coded refusal, and leaves an uncoded failure to the log", async () => {
    const { hooks, invalidated, session } = await wired();
    hooks.refuse = () => {
      throw new CodeBlockRefusalError(
        "block-changed",
        "the block changed after the click",
      );
    };
    await session.invokeAction(target, "inc:0");
    await vi.waitFor(() => expect(invalidated).toEqual(["tally"]), {
      timeout: 2_000,
    });
    hooks.refuse = () => {
      throw new Error("disk full");
    };
    await expect(session.invokeAction(target, "inc:0")).rejects.toThrow(
      /disk full/,
    );
    expect(invalidated).toEqual(["tally"]);
    session.dispose();
  });
});
