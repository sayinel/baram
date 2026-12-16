import katex from "katex";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { preprocessNotionFormula } from "../notion-katex-compat";

const KATEX_SRC = resolve(__dirname, "../../../../node_modules/katex/src");

/** Every `"\\name"` string literal in KaTeX's own source, without the backslash. */
function katexControlWords(): Set<string> {
  const words = new Set<string>();
  for (const file of readdirSync(KATEX_SRC, {
    encoding: "utf8",
    recursive: true,
  })) {
    if (!/\.(?:js|ts)$/.test(file)) continue;
    const source = readFileSync(join(KATEX_SRC, file), "utf8");
    for (const match of source.matchAll(/["'`]\\\\([a-zA-Z@]+)["'`]/g)) {
      words.add(match[1]);
    }
  }
  return words;
}

describe("preprocessNotionFormula — substitutions outside protected regions", () => {
  it("replaces bare Greek letters", () => {
    expect(preprocessNotionFormula("alpha + beta")).toBe("\\alpha + \\beta");
  });

  it("replaces Notion shortcuts", () => {
    expect(preprocessNotionFormula("oo")).toBe("\\infty");
    expect(preprocessNotionFormula("a <= b")).toBe("a \\leq b");
    expect(preprocessNotionFormula("x xx y")).toBe("x \\times y");
  });

  it("prefers longest shortcut match", () => {
    expect(preprocessNotionFormula("a <=> b")).toBe("a \\Leftrightarrow b");
    expect(preprocessNotionFormula("a <-> b")).toBe("a \\leftrightarrow b");
  });

  it("skips substitution when preceded by backslash", () => {
    expect(preprocessNotionFormula("\\alpha")).toBe("\\alpha");
    expect(preprocessNotionFormula("\\infty")).toBe("\\infty");
  });
});

describe("preprocessNotionFormula — a shortcut spelled in letters is a word of its own", () => {
  it("renders the floor formula that showed `Unknown command: \\lfl`", () => {
    const html = katex.renderToString(
      preprocessNotionFormula("\\lfloor a/256 \\rfloor"),
      { throwOnError: true },
    );
    expect(html).toContain("⌊");
    expect(html).toContain("⌋");
  });

  it.each([
    "\\lfloor x \\rfloor",
    "\\liminf_{n} a_n",
    "A \\rightleftharpoons B",
    "n \\choose k",
    "a \\hookrightarrow b",
    "\\includegraphics{a.png}",
    // The shortcut is the whole control word: only the backslash guards it.
    "\\inf_{x} f(x)",
    "\\deg p",
    // KaTeX's lexer reads `@` as part of a control word.
    "\\newcommand{\\x@oo}{1}",
    // Not a KaTeX command, but nothing here can tell it from `\liminf`.
    "\\toinf",
  ])("leaves the control words of %s alone", (input) => {
    expect(preprocessNotionFormula(input)).toBe(input);
  });

  it.each([
    "foo(x)",
    "\\color{maroon} x",
    "\\href{https://google.com}{x}",
    "degree",
    "info",
    "axx2",
  ])("leaves the longer word in %s alone", (input) => {
    expect(preprocessNotionFormula(input)).toBe(input);
  });

  it.each([
    ["x -> oo", "x \\to \\infty"],
    // The space is the one a letter after `->` gets; `oo` is a letter there.
    ["\\lim_{n->oo}", "\\lim_{n\\to \\infty}"],
    ["\\sum_{i=1}^oo", "\\sum_{i=1}^\\infty"],
    ["x_oo", "x_\\infty"],
    ["90deg", "90\\degree"],
    ["2xx3", "2\\times3"],
  ])("still replaces the shortcut in %s", (input, want) => {
    expect(preprocessNotionFormula(input)).toBe(want);
  });

  it("leaves every control word in KaTeX's own source alone", () => {
    const words = katexControlWords();
    // The scan reached KaTeX's tables, not an empty or moved directory.
    expect(words.size).toBeGreaterThan(500);
    expect(words).toContain("lfloor");

    const changed = [...words].filter(
      (word) => preprocessNotionFormula(`\\${word}`) !== `\\${word}`,
    );
    expect(changed).toEqual([]);
  });
});

describe("preprocessNotionFormula — a replacement does not swallow the letter after it", () => {
  it.each([
    ["a<=b", "a\\leq b"],
    ["A->B", "A\\to B"],
    ["a!=b", "a\\neq b"],
    ["x=>y", "x\\Rightarrow y"],
    ["p<=>q", "p\\Leftrightarrow q"],
    // `\leqq` is a real command: this one drew the wrong symbol, no error.
    ["x<=q", "x\\leq q"],
    // KaTeX's lexer reads `@` as part of a control word.
    ["a->@", "a\\to @"],
  ])("separates the control word from what follows in %s", (input, want) => {
    expect(preprocessNotionFormula(input)).toBe(want);
  });

  it("draws a<=b the way `a \\leq b` is drawn", () => {
    const draw = (tex: string) =>
      katex.renderToString(tex, { output: "html", throwOnError: true });
    expect(draw(preprocessNotionFormula("a<=b"))).toBe(draw("a \\leq b"));
  });

  it.each([
    ["x>=0", "x\\geq0"],
    ["a<=(b)", "a\\leq(b)"],
    ["a<=\\beta", "a\\leq\\beta"],
    // `\|` is a control symbol: it ends at the bar, whatever follows.
    ["a||b", "a\\|b"],
  ])("adds no space where nothing would be swallowed in %s", (input, want) => {
    expect(preprocessNotionFormula(input)).toBe(want);
  });
});

describe("preprocessNotionFormula — \\text{...} protects content (regression)", () => {
  it("does not rewrite `oo` inside \\text{headroom}", () => {
    const input = "\\text{headroom}_i(t)";
    expect(preprocessNotionFormula(input)).toBe(input);
  });

  it("does not rewrite shortcuts inside \\text{}", () => {
    expect(preprocessNotionFormula("\\text{max xx min}")).toBe(
      "\\text{max xx min}",
    );
    expect(preprocessNotionFormula("\\text{a <= b}")).toBe("\\text{a <= b}");
  });

  it("does not rewrite bare Greek words inside \\text{}", () => {
    expect(preprocessNotionFormula("\\text{the alpha release}")).toBe(
      "\\text{the alpha release}",
    );
  });

  it("protects common text-mode variants", () => {
    expect(preprocessNotionFormula("\\textrm{room}")).toBe("\\textrm{room}");
    expect(preprocessNotionFormula("\\textbf{book}")).toBe("\\textbf{book}");
    expect(preprocessNotionFormula("\\textit{too}")).toBe("\\textit{too}");
    expect(preprocessNotionFormula("\\texttt{pool}")).toBe("\\texttt{pool}");
  });

  it("protects mathrm and operatorname identifier wrappers", () => {
    expect(preprocessNotionFormula("\\mathrm{headroom}")).toBe(
      "\\mathrm{headroom}",
    );
    expect(preprocessNotionFormula("\\operatorname{loo}")).toBe(
      "\\operatorname{loo}",
    );
  });

  it("handles nested braces inside \\text{}", () => {
    const input = "\\text{a {inner oo} b}";
    expect(preprocessNotionFormula(input)).toBe(input);
  });

  it("handles escaped braces inside \\text{}", () => {
    const input = "\\text{oo \\{ oo \\} oo}";
    expect(preprocessNotionFormula(input)).toBe(input);
  });

  it("tolerates whitespace between command and opening brace", () => {
    const input = "\\text {headroom}";
    expect(preprocessNotionFormula(input)).toBe(input);
  });
});

describe("preprocessNotionFormula — mixed contexts", () => {
  it("substitutes outside while preserving inside \\text{}", () => {
    expect(preprocessNotionFormula("alpha + \\text{headroom}_i(t)")).toBe(
      "\\alpha + \\text{headroom}_i(t)",
    );
  });

  it("handles multiple \\text{} blocks independently", () => {
    expect(
      preprocessNotionFormula("\\text{foo oo}_\\alpha + \\text{bar xx}_\\beta"),
    ).toBe("\\text{foo oo}_\\alpha + \\text{bar xx}_\\beta");
  });

  it("substitutes outside a \\text{} that is followed by shortcuts", () => {
    expect(preprocessNotionFormula("\\text{room} + oo")).toBe(
      "\\text{room} + \\infty",
    );
  });

  it("substitutes before and after without touching protected region", () => {
    expect(preprocessNotionFormula("oo + \\text{headroom} + xx")).toBe(
      "\\infty + \\text{headroom} + \\times",
    );
  });

  it("protects tail when braces are unbalanced (mid-typing)", () => {
    // Missing closing brace — user is likely mid-typing. We protect from the
    // opening command through end-of-string so partial content isn't mangled;
    // KaTeX still surfaces the missing-brace error to the user.
    expect(preprocessNotionFormula("alpha + \\text{headroom + oo")).toBe(
      "\\alpha + \\text{headroom + oo",
    );
  });

  it("protects full document example from the bug report", () => {
    expect(preprocessNotionFormula("\\text{headroom}_i(t)")).toBe(
      "\\text{headroom}_i(t)",
    );
  });
});
