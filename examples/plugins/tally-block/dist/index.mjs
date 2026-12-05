// src/index.ts
var LANG = "tally";
var LINE_RE = /^(.*\S)\s*:\s*(-?\d+)$/u;
var CSS = [
  "div{display:flex;align-items:center;gap:.5em;margin:.2em 0;color:var(--color-text-primary)}",
  ".name{flex:1}",
  ".n{min-width:2em;text-align:right;font-variant-numeric:tabular-nums}",
  "button{cursor:pointer;color:var(--color-text-primary)}",
  "p{margin:.2em 0;color:var(--color-text-muted)}"
].join("");
function escape(text) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function draw(source) {
  const rows = source.split("\n").map((line, i) => {
    const counted = LINE_RE.exec(line);
    if (counted === null) return `<p>${escape(line)}</p>`;
    return `<div><span class="name">${escape(counted[1])}</span><button data-action="dec:${i}">\u2212</button><span class="n">${escape(counted[2])}</span><button data-action="inc:${i}">+</button></div>`;
  });
  return { css: CSS, html: rows.join("") };
}
function step(source, index, by) {
  const lines = source.split("\n");
  const counted = LINE_RE.exec(lines[index] ?? "");
  if (counted === null) return null;
  const number = counted[2];
  const value = Number(number);
  if (!Number.isSafeInteger(value) || !Number.isSafeInteger(value + by)) return null;
  lines[index] = lines[index].slice(0, -number.length) + String(value + by);
  return lines.join("\n");
}
function isRefusal(error) {
  return typeof error === "object" && error !== null && typeof error.code === "string";
}
function activate(ctx) {
  ctx.codeBlocks.register(LANG, (source) => draw(source));
  ctx.codeBlocks.onAction(async (action) => {
    const [kind, at] = action.action.split(":");
    if (action.lang !== LANG || kind !== "inc" && kind !== "dec") return;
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
export {
  activate
};
