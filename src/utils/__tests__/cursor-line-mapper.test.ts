// §313/§5.1 "그 줄로 가라"가 **그 줄**에 내린다.
//
// 결함의 형태: `mdLineToPmPos`의 옛 이름(`mdLineToPmBlockStart`)이 그대로 계약이었다 —
// **최상위 블록의 시작**만 돌려줬다. 목록 하나는 여러 줄이지만 최상위 노드는 하나이므로
// 항목 세 개가 전부 첫 항목으로 접혔고, 블록의 마크다운 구간을 그 블록의 PM **텍스트**로
// 재던 탓에 텍스트가 없는 항목(태그·위키링크만 든 태스크)이 든 목록은 구간이 첫 줄에서
// 끝나 나머지 줄이 **다음 블록**으로 새어 나갔다 — 사용자가 본 "세 번째 항목을 눌렀더니
// 목록 아래 문단으로 갔다"가 그것이다.
//
// 그래서 이 파일은 배선이 아니라 **착지점**만 본다: 커서가 앉은 블록의 텍스트, 또는
// 그 자리에서 시작하는 문서 텍스트.
import type { Node as PmNode } from "@tiptap/pm/model";
import type { Selection } from "@tiptap/pm/state";

import { Editor } from "@tiptap/core";
import { NodeSelection, TextSelection } from "@tiptap/pm/state";
import { afterAll, describe, expect, it } from "vitest";

import { createBaramExtensions } from "../../extensions";
import { markdownToProsemirror } from "../../pipeline/md-to-pm";
import { mdLineToPmPos } from "../editor/cursor-line-mapper";

const editor = new Editor({ extensions: createBaramExtensions(), content: "" });
afterAll(() => editor.destroy());

function doc(md: string): PmNode {
  return markdownToProsemirror(md, editor.schema);
}

/** 커서가 앉은 블록의 텍스트 — 어느 항목에 내렸는지를 말해 준다. */
function landedIn(md: string, line: number): string {
  const d = doc(md);
  const pos = Math.min(mdLineToPmPos(d, md, line), d.content.size);
  return d.resolve(pos).parent.textContent;
}

/** 표에서는 줄 하나가 행 하나다 — 착지한 행의 텍스트를 본다. */
function landedRow(md: string, line: number): string {
  const d = doc(md);
  const $pos = d.resolve(Math.min(mdLineToPmPos(d, md, line), d.content.size));
  for (let depth = $pos.depth; depth > 0; depth--) {
    const node = $pos.node(depth);
    if (node.type.name === "tableRow") return node.textContent;
  }
  return `(no row) ${$pos.parent.textContent}`;
}

/** 착지 지점에서 시작하는 문서 텍스트 — 블록 **안**의 어느 줄인지를 말해 준다. */
function textFrom(md: string, line: number, take: number): string {
  const d = doc(md);
  const pos = Math.min(mdLineToPmPos(d, md, line), d.content.size);
  return d.textBetween(pos, Math.min(pos + take, d.content.size), "\n");
}

describe("mdLineToPmPos — 여러 줄짜리 블록 안으로 내려간다", () => {
  const TASKS = [
    "# Title",
    "",
    "- [ ] first task 📅 2026-08-30",
    "- [ ] second task 📅 2026-08-31",
    "- [ ] third task 📅 2026-09-01",
    "",
    "After the list.",
    "",
  ].join("\n");

  it("태스크 목록의 각 항목이 자기 항목에 내린다", () => {
    expect(landedIn(TASKS, 3)).toBe("first task 📅 2026-08-30");
    expect(landedIn(TASKS, 4)).toBe("second task 📅 2026-08-31");
    expect(landedIn(TASKS, 5)).toBe("third task 📅 2026-09-01");
  });

  it("목록 다음 줄은 목록 밖으로 나간다", () => {
    expect(landedIn(TASKS, 7)).toBe("After the list.");
  });

  it("문서의 첫 줄과 마지막 줄", () => {
    expect(landedIn(TASKS, 1)).toBe("Title");
    expect(landedIn(TASKS, 8)).toBe("After the list.");
  });

  // 사용자가 본 "세 번째를 눌렀더니 목록 아래 문단으로 갔다" — 항목의 내용이 전부
  // 인라인 atom(태그)이라 PM 텍스트가 비어 있고, 블록 구간이 첫 줄에서 끝난다.
  it("PM 텍스트가 없는 항목들(태그만)도 자기 줄에 내린다", () => {
    const md =
      "# T\n\n- [ ] #work\n- [ ] #home\n- [ ] #done\n\nAfter the list.\n";
    const d = doc(md);
    const inList = (line: number) => {
      const $p = d.resolve(
        Math.min(mdLineToPmPos(d, md, line), d.content.size),
      );
      for (let depth = $p.depth; depth > 0; depth--) {
        if ($p.node(depth).type.name === "taskItem") return depth;
      }
      return -1;
    };
    expect(inList(3)).toBeGreaterThan(0);
    expect(inList(4)).toBeGreaterThan(0);
    expect(inList(5)).toBeGreaterThan(0);
    // 세 항목이 서로 다른 자리에 내린다
    const p3 = mdLineToPmPos(d, md, 3);
    const p4 = mdLineToPmPos(d, md, 4);
    const p5 = mdLineToPmPos(d, md, 5);
    expect(new Set([p3, p4, p5]).size).toBe(3);
    expect(landedIn(md, 7)).toBe("After the list.");
  });

  it("글머리 목록", () => {
    const md = "Intro\n\n- one\n- two\n- three\n\nEnd.\n";
    expect(landedIn(md, 3)).toBe("one");
    expect(landedIn(md, 4)).toBe("two");
    expect(landedIn(md, 5)).toBe("three");
    expect(landedIn(md, 7)).toBe("End.");
  });

  it("번호 목록", () => {
    const md = "Intro\n\n1. one\n2. two\n3. three\n\nEnd.\n";
    expect(landedIn(md, 3)).toBe("one");
    expect(landedIn(md, 4)).toBe("two");
    expect(landedIn(md, 5)).toBe("three");
  });

  it("중첩 목록 — 안쪽 항목까지", () => {
    const md = "Intro\n\n- one\n  - one-a\n  - one-b\n- two\n\nEnd.\n";
    expect(landedIn(md, 3)).toBe("one");
    expect(landedIn(md, 4)).toBe("one-a");
    expect(landedIn(md, 5)).toBe("one-b");
    expect(landedIn(md, 6)).toBe("two");
    expect(landedIn(md, 8)).toBe("End.");
  });

  it("여러 줄짜리 인용문 — 블록 안의 그 줄에서 시작한다", () => {
    const md = "Intro\n\n> line A\n> line B\n> line C\n\nEnd.\n";
    expect(textFrom(md, 3, 6)).toBe("line A");
    expect(textFrom(md, 4, 6)).toBe("line B");
    expect(textFrom(md, 5, 6)).toBe("line C");
    expect(landedIn(md, 7)).toBe("End.");
  });

  it("코드 펜스 — 블록 안의 그 줄에서 시작한다", () => {
    const md = "Intro\n\n```js\nconst a = 1;\nconst b = 2;\n```\n\nEnd.\n";
    expect(textFrom(md, 3, 12)).toBe("const a = 1;");
    expect(textFrom(md, 4, 12)).toBe("const a = 1;");
    expect(textFrom(md, 5, 12)).toBe("const b = 2;");
    expect(landedIn(md, 8)).toBe("End.");
  });

  it("표 — 줄 하나가 행 하나다", () => {
    const md =
      "Intro\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |\n\nEnd.\n";
    expect(landedRow(md, 3)).toBe("ab");
    expect(landedRow(md, 5)).toBe("12");
    expect(landedRow(md, 6)).toBe("34");
    expect(landedIn(md, 8)).toBe("End.");
  });

  // 셀이 비어 있으면 표의 PM 텍스트는 머리글뿐이다 — 글자 맞추기는 첫 줄에서 끝나므로
  // 나머지 줄은 바닥(행 수 + 구분자 줄 하나)만이 붙잡는다.
  it("셀이 빈 표에서도 각 줄이 자기 행에 내린다", () => {
    const md = "Intro\n\n| a | b |\n| --- | --- |\n|  |  |\n|  |  |\n\nEnd.\n";
    expect(landedRow(md, 5)).not.toContain("no row");
    expect(landedRow(md, 6)).not.toContain("no row");
    expect(landedIn(md, 8)).toBe("End.");
  });

  // 앞 블록의 글자 맞추기가 **줄 중간**에서 끝나는 경우(제목 끝의 태그처럼 PM 텍스트가
  // 없는 꼬리가 남는다). 그 줄은 다음 블록의 것이 아니므로 바닥 계산에서 세면 안 된다 —
  // 세면 목록이 자기 줄을 하나 덜 먹고 마지막 항목이 다음 블록으로 샌다.
  it("앞 블록이 줄 중간에서 끝나도 목록이 자기 줄을 다 먹는다", () => {
    const md =
      "# Today #work\n\n- [ ] #a\n- [ ] #b\n- [ ] #c\n\nAfter the list.\n";
    const d = doc(md);
    const inTaskItem = (line: number) => {
      const $p = d.resolve(
        Math.min(mdLineToPmPos(d, md, line), d.content.size),
      );
      for (let depth = $p.depth; depth > 0; depth--) {
        if ($p.node(depth).type.name === "taskItem") return true;
      }
      return false;
    };
    expect(inTaskItem(3)).toBe(true);
    expect(inTaskItem(4)).toBe(true);
    expect(inTaskItem(5)).toBe(true);
    expect(landedIn(md, 7)).toBe("After the list.");
  });

  it("빈 문서와 범위 밖 줄 번호에서도 유효한 위치를 준다", () => {
    const md = "Only line.\n";
    const d = doc(md);
    expect(mdLineToPmPos(d, md, 0)).toBeGreaterThanOrEqual(0);
    expect(mdLineToPmPos(d, md, 99)).toBeLessThanOrEqual(d.content.size);
    expect(landedIn(md, 1)).toBe("Only line.");
    expect(landedIn(md, 99)).toBe("Only line.");
  });
});

// 사용자 문서 A11y-chip.md 의 바이트 그대로(줄 79 개 = 78 줄 + 끝 줄바꿈). 시험 입력이다.
const A11Y_CHIP = [
  "- [ ] x ➕2026-11-01",
  "",
  "#solo",
  "",
  "",
  "",
  "",
  "",
  "[[A11y-plain]]",
  "",
  "",
  "",
  "",
  "",
  "",
  "",
  "",
  "",
  "",
  "",
  "",
  "",
  "",
  "",
  "((A11y-plain#^3786093a))",
  "",
  "",
  "",
  "",
  "",
  "",
  "",
  "",
  "",
  "{{embed ((A11y-plain#^3786093a))}}",
  "",
  "{{embed ((A11y-plain#^3786093a))}}",
  "",
  "",
  "",
  "",
  "",
  "{{embed ((A11y-plain#^3786093a))}}",
  "",
  "",
  "",
  "",
  "",
  "{{embed ((A11y-plain#^3786093a))}}",
  "",
  "",
  "",
  "```backlinks",
  "```",
  "",
  "",
  "",
  "[[A11y-chip]]",
  "",
  "",
  "",
  "{{embed ((A11y-plain#^3786093a))}}",
  "",
  "",
  "",
  "{{embed ((A11y-plain #^3786093a))}}",
  "",
  "",
  "",
  "",
  "",
  "hello",
  "",
  "",
  "",
  "",
  "",
  "world",
  "",
].join("\n");

// 블록이 마크다운에서 어디까지인지를 PM 텍스트로 재면, 텍스트가 닿지 않는 줄 — 닫는 펜스,
// setext 밑줄, 프론트매터를 닫는 `---`, PM 텍스트가 없는 atom 블록(수식·svg·query·html)의
// 내용 줄 — 이 남아 **다음** 블록의 줄이 된다. 다음이 텍스트 블록이면 그 글자 맞추기가 남은
// 줄을 건너뛰어 가려지지만, atom 블록(embed 등)이 오면 남은 줄을 자기 줄로 가져가고, 그 뒤의
// atom 은 전부 같은 수만큼 밀린다. 그래서 여기서는 `scrollToTarget` 이 하듯
// `TextSelection.near` 로 고른 선택이 **어느 노드**를 잡는지를 본다.
describe("mdLineToPmPos — 블록이 차지하는 줄은 파서가 정한다", () => {
  const EMBED = "{{embed ((A#^b1))}}";

  /** `scrollToTarget` 과 같은 방식으로 고른 선택. */
  function landing(md: string, line: number): Selection {
    const d = doc(md);
    const pos = Math.min(
      Math.max(mdLineToPmPos(d, md, line), 0),
      d.content.size,
    );
    return TextSelection.near(d.resolve(pos));
  }

  /** 선택이 잡은 노드 — atom 이면 `타입@위치`, 아니면 커서가 앉은 블록의 텍스트. */
  function landedOn(md: string, line: number): string {
    const sel = landing(md, line);
    if (sel instanceof NodeSelection) {
      return `${sel.node.type.name}@${sel.from}`;
    }
    return `text:${sel.$from.parent.textContent}`;
  }

  function landsOnEmbed(md: string, line: number): boolean {
    const sel = landing(md, line);
    return sel instanceof NodeSelection && sel.node.type.name === "blockEmbed";
  }

  /** 앞 블록의 줄들 뒤에 embed 를 두고, 그 뒤에 문단 하나를 둔다. */
  function probe(sample: string, atDocStart = false) {
    const md = `${atDocStart ? "" : "text\n\n"}${sample}\n\n${EMBED}\n\nafter\n`;
    const first = atDocStart ? 1 : 3;
    const sampleLines = sample.split("\n").map((_, i) => first + i);
    const embedLine = first + sampleLines.length + 1;
    return { afterLine: embedLine + 2, embedLine, md, sampleLines };
  }

  /** 앞 블록의 어느 줄도 뒤의 embed 에 내리지 않는다 — 실패하면 그 줄 번호가 보인다. */
  function expectNoSampleLineOnEmbed(md: string, sampleLines: number[]) {
    const onEmbed = sampleLines.filter((line) => landsOnEmbed(md, line));
    expect(onEmbed).toEqual([]);
  }

  // 고치기 전에는 전부 embed 줄이 embed 에 닿지 않았다.
  const LEFTOVER_LINE_SHAPES = [
    "```js\nx\n```",
    "```js\n```",
    "~~~\nx\n~~~",
    "```\na\n\nb\n```",
    "$$\nx^2\n$$",
    "```mermaid\ngraph TD\nA-->B\n```",
    '```svg\n<svg xmlns="http://www.w3.org/2000/svg"></svg>\n```',
    "```query\ntag:x\n```",
    "<div>\nhi\n</div>",
    "<details>\n<summary>T</summary>\n\nbody\n\n</details>",
    "Title\n=====",
    "- a\n\n  ```\n  x\n  ```",
  ];

  it.each(LEFTOVER_LINE_SHAPES)(
    "%j 뒤의 embed 줄이 그 embed 에 내린다",
    (sample) => {
      const { afterLine, embedLine, md } = probe(sample);
      expect(landsOnEmbed(md, embedLine)).toBe(true);
      expect(landedIn(md, afterLine)).toBe("after");
    },
  );

  it.each(LEFTOVER_LINE_SHAPES)(
    "%j 의 줄(닫는 문법 포함)은 뒤의 embed 에 내리지 않는다",
    (sample) => {
      const { md, sampleLines } = probe(sample);
      expectNoSampleLineOnEmbed(md, sampleLines);
    },
  );

  it("문서 첫머리 프론트매터 뒤의 embed 줄이 그 embed 에 내린다", () => {
    const { afterLine, embedLine, md, sampleLines } = probe(
      "---\ntags: [x]\n---",
      true,
    );
    expect(embedLine).toBe(5);
    expect(landsOnEmbed(md, embedLine)).toBe(true);
    expectNoSampleLineOnEmbed(md, sampleLines);
    expect(landedIn(md, afterLine)).toBe("after");
  });

  // 고치기 전에도 embed 에 닿던 모양 — 구간을 파서에서 읽게 바꾼 뒤에도 그대로여야 한다.
  it.each([
    "    x\n    y",
    "$$x^2$$",
    "> [!note] Title\n> body",
    "> [!note]\n> body",
    "## Title",
    "[TOC]",
    "| a | b |\n|---|---|\n| 1 | 2 |",
    "[^1]: note",
    "Term\n: desc",
    "---",
    "![alt](a.png)",
    "> a\n>\n> b",
    "- [[x]]\n- #tag",
  ])("%j 뒤의 embed 줄은 여전히 그 embed 에 내린다", (sample) => {
    const { afterLine, embedLine, md, sampleLines } = probe(sample);
    expect(landsOnEmbed(md, embedLine)).toBe(true);
    expectNoSampleLineOnEmbed(md, sampleLines);
    expect(landedIn(md, afterLine)).toBe("after");
  });

  // 정의 줄 `[r]: …` 에는 PM 노드가 없다 — 그 줄이 남아 embed 의 줄이 되면 embed 줄이 밀린다.
  it("참조 정의 뒤의 embed 줄이 그 embed 에 내린다", () => {
    const { afterLine, embedLine, md } = probe("[a][r]\n\n[r]: https://x.y");
    expect(landsOnEmbed(md, embedLine)).toBe(true);
    expect(landedIn(md, 3)).toBe("a");
    expect(landedIn(md, afterLine)).toBe("after");
  });

  it("목록 항목 안의 펜스 뒤 — atom 만 든 다음 항목의 줄이 그 항목에 내린다", () => {
    const md = "- a\n\n  ```\n  x\n  ```\n- [[y]]\n- z\n";
    const d = doc(md);
    const itemIndexAt = (line: number) => {
      const $p = d.resolve(
        Math.min(mdLineToPmPos(d, md, line), d.content.size),
      );
      for (let depth = $p.depth; depth > 0; depth--) {
        if ($p.node(depth).type.name === "listItem") return $p.index(depth - 1);
      }
      return -1;
    };
    expect(itemIndexAt(5)).toBe(0); // 닫는 펜스는 첫 항목의 줄이다
    expect(itemIndexAt(6)).toBe(1);
    expect(itemIndexAt(7)).toBe(2);
  });

  it("콜아웃 안의 코드 블록 뒤 — embed 줄이 그 embed 에 내린다", () => {
    const md = `text\n\n> [!note] T\n> \`\`\`\n> x\n> \`\`\`\n> ${EMBED}\n>\n> tail\n\nafter\n`;
    expect(landsOnEmbed(md, 7)).toBe(true);
    expect(landsOnEmbed(md, 6)).toBe(false);
    expect(landedIn(md, 9)).toBe("tail");
    expect(landedIn(md, 11)).toBe("after");
  });

  // 구간이 없는 자식(변환기가 지어낸 문단)이 있는 단계는 구간으로 고르지 않는다 — 고르면
  // 그 자식의 줄이 구간이 있는 이웃에게 간다.
  it("콜아웃 머리 줄에 이어 쓴 본문과 토글의 요약이 자기 줄에 내린다", () => {
    const callout = "> [!note] T\n> body\n>\n> more\n";
    expect(landedIn(callout, 2)).toBe("body");
    expect(landedIn(callout, 4)).toBe("more");
    const toggle = "<details>\n<summary>T</summary>\n\nbody\n\n</details>\n";
    expect(landedIn(toggle, 2)).toBe("T");
    expect(landedIn(toggle, 4)).toBe("body");
  });

  // 점진 로딩이 첫 덩어리만 올린 문서 — 새로 변환한 문서와 자식 수가 달라 옛 걸음으로 간다.
  it("에디터 문서가 마크다운의 앞부분만 들고 있어도 그 안의 줄에 내린다", () => {
    const md = "# A\n\npara one\n\npara two\n";
    const live = doc("# A\n\npara one\n");
    const landed = (line: number) =>
      live.resolve(mdLineToPmPos(live, md, line)).parent.textContent;
    expect(landed(3)).toBe("para one");
    // 아직 올라오지 않은 블록의 줄 — 올라온 마지막 블록에 내린다(새 문서의 번호로 고르면
    // `live` 에 없는 자식을 찾는다).
    expect(landed(5)).toBe("para one");
  });

  // 사용자가 본 문서 그대로(A11y-chip.md) — 53~54 줄의 빈 펜스가 남긴 닫는 줄이 뒤의 atom 을
  // 하나씩 밀었다: 66 → `hello`(86), 62 → `hello`(86), 58 → 62 줄의 embed(80).
  it("사용자 문서: 빈 펜스 뒤의 atom 들이 자기 줄에 내린다", () => {
    expect(landedOn(A11Y_CHIP, 66)).toBe("blockEmbed@80");
    expect(landedOn(A11Y_CHIP, 62)).toBe("blockEmbed@77");
    const d = doc(A11Y_CHIP);
    expect(mdLineToPmPos(d, A11Y_CHIP, 58)).toBe(73);
    expect(d.resolve(73).parent.firstChild?.type.name).toBe("wikilink");
    expect(landedIn(A11Y_CHIP, 72)).toBe("hello");
    expect(landedIn(A11Y_CHIP, 78)).toBe("world");
  });
});
