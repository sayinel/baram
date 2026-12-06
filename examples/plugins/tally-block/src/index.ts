import type {
  RenderedAction,
  RenderedContent,
  SandboxContext,
} from "../../plugin-api";

/**
 * §394 — the reference of writing back from a click (spec 0081 D11).
 *
 * A ```tally block holds `name: number` lines. Each such line is drawn with a minus and a plus
 * button; a click calls `ctx.codeBlocks.setSource` with the block's text where that line's number
 * is one more or one less, written without leading zeros (`007` becomes `8`), and every other byte
 * is unchanged. A number that is not a safe integer (`Number.isSafeInteger`), or would not be one
 * after the step, is left as it is: the click writes nothing. The action's `block` token names the
 * block and `action.source` is its text at the click. A refusal carries a `code` (the block changed
 * after the click, its note is not the active tab, ...); the block on screen is then stale, so the
 * plugin draws it again and says nothing more. A failure without a `code` is not a refusal and is
 * thrown on, so it reaches the plugin's log.
 */

const LANG = "tally";

/** A counted line: a name, a colon, a whole number at the end. Group 2 is the number. */
const LINE_RE = /^(.*\S)\s*:\s*(-?\d+)$/u;

const CSS = [
  "div{display:flex;align-items:center;gap:.5em;margin:.2em 0;color:var(--color-text-primary)}",
  ".name{flex:1}",
  ".n{min-width:2em;text-align:right;font-variant-numeric:tabular-nums}",
  "button{cursor:pointer;color:var(--color-text-primary)}",
  "p{margin:.2em 0;color:var(--color-text-muted)}",
].join("");

/** Text as HTML text or attribute value. The host sanitizes the result anyway; this keeps it right. */
function escape(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** The block's lines drawn: a counted line with its two buttons, any other line as text. */
function draw(source: string): RenderedContent {
  const rows = source.split("\n").map((line, i) => {
    const counted = LINE_RE.exec(line);
    if (counted === null) return `<p>${escape(line)}</p>`;
    return (
      `<div><span class="name">${escape(counted[1])}</span>` +
      `<button data-action="dec:${i}">\u2212</button>` +
      `<span class="n">${escape(counted[2])}</span>` +
      `<button data-action="inc:${i}">+</button></div>`
    );
  });
  return { css: CSS, html: rows.join("") };
}

/**
 * `source` with line `index`'s number moved by `by`; null when that line is not a counted one, or
 * when the number or the result is not a safe integer — above `Number.MAX_SAFE_INTEGER` a number
 * cannot hold every whole number, so `String` would write another one.
 */
function step(source: string, index: number, by: 1 | -1): null | string {
  const lines = source.split("\n");
  const counted = LINE_RE.exec(lines[index] ?? "");
  if (counted === null) return null;
  const number = counted[2];
  const value = Number(number);
  if (!Number.isSafeInteger(value) || !Number.isSafeInteger(value + by)) return null;
  lines[index] = lines[index].slice(0, -number.length) + String(value + by);
  return lines.join("\n");
}

/** A rejection `setSource` made on purpose: it carries a string `code`. */
function isRefusal(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    typeof (error as { code?: unknown }).code === "string"
  );
}

export function activate(ctx: SandboxContext): void {
  ctx.codeBlocks.register(LANG, (source) => draw(source));
  ctx.codeBlocks.onAction(async (action: RenderedAction) => {
    const [kind, at] = action.action.split(":");
    if (action.lang !== LANG || (kind !== "inc" && kind !== "dec")) return;
    const next = step(action.source, Number(at), kind === "inc" ? 1 : -1);
    if (next === null) return;
    try {
      await ctx.codeBlocks.setSource(action.block, next);
    } catch (error) {
      if (!isRefusal(error)) throw error;
      ctx.codeBlocks.invalidate(LANG);
    }
  });
}

// No `deactivate` export: the sandboxed tier never calls one — teardown destroys the webview.
