// §313/§5.1 마크다운 줄 번호 → PM 위치.
//
// 오프셋 매퍼(`cursor-mapper.ts`)와 갈라져 있는 이유: 저쪽은 "이 글자가 어느 자리인가"를
// 묻고 이쪽은 "이 **줄**이 어느 자리인가"를 묻는다. 줄은 블록보다 잘다 — 목록 하나는 여러
// 줄이고, 코드 펜스 하나도 여러 줄이다 — 그래서 이쪽만이 컨테이너 안으로 내려간다.
import type { BlockSpan } from "../../pipeline/block-spans";
import type { Node as PMNode } from "@tiptap/pm/model";

import { markdownToProsemirrorWithSpans } from "../../pipeline/md-to-pm";
import {
  advancePastBlock,
  blockMatchText,
  textPosToPmOffset,
} from "./cursor-match";

/**
 * 마크다운 줄 번호(1-based) → 그 줄이 만든 내용의 PM 위치.
 *
 * ‼️ 계약은 "그 줄을 품은 **최상위** 블록의 시작"이 아니라 "그 줄 자체"다. 목록·인용문·
 * 표·코드 펜스는 여러 줄이면서 최상위 노드는 하나라, 블록 시작으로는 "이 목록의 세 번째
 * 항목"을 표현할 수 없다 — 항목 세 개가 전부 첫 항목으로 접혔다. 그래서 컨테이너 안으로
 * **내려간다**: 최상위에서 시작해 목표 줄을 품은 자식으로 한 단계씩 들어가 잎 텍스트블록에
 * 닿으면 그 안에서의 문자 위치까지 짚는다.
 *
 * 자식이 마크다운의 어디부터 어디까지인지는 **파서가 정한다.** `content` 를 다시 변환하며
 * 블록마다 그 블록을 낳은 mdast 노드의 구간을 받고(`markdownToProsemirrorWithSpans`), 그
 * 새 문서와 `doc` 을 자식 번호로 나란히 걷는다. 호출마다 `content` 를 한 번 변환한다.
 * ‼️ 구간을 PM 텍스트로 재던 때에는 텍스트가 닿지 않는 줄 — 닫는 펜스, setext 밑줄,
 * 프론트매터를 닫는 `---`, 수식·html 처럼 PM 텍스트가 없는 atom 블록의 내용 줄 — 이 남아
 * 다음 블록의 줄이 됐다. 다음이 embed 같은 atom 이면 남은 줄을 자기 줄로 가져갔고, 그 뒤의
 * atom 은 전부 같은 수만큼 밀렸다.
 *
 * 돌려주는 위치는 `doc` 의 것이다. `doc` 은 새로 변환한 문서와 다를 수 있고, 그래서 구간은 두
 * 노드의 모양이 맞는 단계에서만 쓴다 — 어디서 옛 걸음으로 가는지는 `descendBySpans` 에 있다.
 * 다른 것을 확인한 경로는 둘이다:
 * - 같은 탭 점프(`takeSameTabScroll`). 그 `content` 는 `openFiles` 의 글이다
 *   (`use-editor-effects.ts`). 자동 저장은 쓰기를 마친 뒤에야 그 글을 바꾸므로
 *   (`use-auto-save.ts`) 그 전까지 `doc` 은 그 글에 없는 편집을 들 수 있다. 또 점진 로딩이 최상위
 *   블록 덩어리를 붙이는 도중일 수 있다. 덩어리로 나뉘는 것은 최상위 블록이
 *   `FIRST_CHUNK_BLOCKS`(80)개를 넘는 노트뿐이고, 탭을 여는 콜드 로드는 마지막 덩어리 뒤에
 *   부른다(`load-tab-content.ts` 의 `finishLoad`).
 * - keep-alive 탭으로 돌아오기(`resume-keepalive-tab.ts`). 그 `content` 도 `openFiles` 의 글인데,
 *   keep-alive 탭(최상위 블록 `LARGE_DOC_BLOCK_THRESHOLD`(500)개 이상)은 떠날 때 문서를 글로
 *   바꿔 두지 않으므로(`save-outgoing-tab.ts`) 저장하지 않은 편집을 든 채 떠난 탭은 그 편집을
 *   자동 저장이 쓰기 전까지 `doc` 에만 갖는다.
 * 최상위 블록 수가 다르면 `topLevelPair` 가 두 문서의 같은 앞부분을 찾는다.
 *
 * 표만은 행에서 멈춘다. 마크다운의 한 줄은 셀이 아니라 **행** 하나이므로, 셀까지 내려가는
 * 것은 없는 정보를 지어내는 일이다.
 */
export function mdLineToPmPos(
  doc: PMNode,
  content: string,
  line: number,
): number {
  if (doc.childCount === 0) return 0;

  const lines = content.split("\n");

  // Character offset of the start of the target line
  let targetOffset = 0;
  for (let i = 0; i < Math.min(Math.max(line - 1, 0), lines.length); i++) {
    targetOffset += lines[i].length + 1;
  }

  const fresh = markdownToProsemirrorWithSpans(content, doc.type.schema);
  const pair = topLevelPair(doc, fresh.doc, fresh.spans, targetOffset);
  return descendBySpans(
    pair.live,
    pair.fresh,
    fresh.spans,
    0,
    content,
    { end: content.length, start: 0 },
    targetOffset,
    false,
  );
}

/**
 * `live` 와 `fresh`(같은 마크다운을 새로 변환한 노드)를 나란히 놓고, `fresh` 자식의 구간으로
 * `target` 을 품은 자식을 골라(`pickBySpan`) `live` 의 같은 번호 자식으로 내려간다.
 *
 * 옛 걸음(`descendToOffset`)으로 가는 경우와 그 범위:
 * - 최상위 블록 수가 다르고 줄이 두 문서의 같은 앞부분 뒤에 있는데, `live` 가 그 앞부분만으로
 *   이뤄지지 않았다 — 문서 전체(`topLevelPair` 참조). 앞부분은 두 문서의 최상위 자식이 앞에서부터
 *   `eq` 인 데까지이고, 그 뒤는 `fresh` 의 그 앞부분에서 구간 있는 마지막 블록이 끝난 뒤다.
 * - 아래 단계에서 `live` 의 타입이나 자식 수가 `fresh` 와 다르다 — 그 노드의 구간 안. 컨테이너
 *   안에서 블록을 더하거나 뺀 편집, 컨테이너 타입을 바꾼 편집(글머리 목록 → 번호 목록)이다.
 *   최상위에서 블록 수가 같으면 최상위는 구간으로 고르고, 바뀐 컨테이너에 들어가서야 옛 걸음이다.
 * - `pickBySpan` 이 `null` 을 준다 — 그 노드의 구간 안. 표의 행, 정의 목록의 용어·설명, 그리고
 *   자식이 없거나 전부 구간 없는 빈 텍스트블록인 단계(`pickBySpan` 참조).
 * 고른 자식이 잎이나 텍스트블록이면 그 타입은 보지 않는다 — 문단이 제목으로 바뀐 편집처럼
 * 타입이 달라도 `live` 안의 유효한 위치다. 컨테이너면 그 타입은 다음 단계가 본다.
 *
 * 옛 걸음은 블록의 구간을 PM 텍스트로 재므로 위에 적은 결함을 그대로 가진다 — 다만
 * `region`(이 노드의 구간) 안에 갇혀서, 이 노드의 줄이 이 노드 밖의 블록으로 새지 않는다.
 * 최상위에서 모양이 다르면 `region` 은 문서 전체다.
 */
function descendBySpans(
  live: PMNode,
  fresh: PMNode,
  spans: WeakMap<PMNode, BlockSpan>,
  contentStart: number,
  markdown: string,
  region: BlockSpan,
  target: number,
  inTable: boolean,
): number {
  const sameShape =
    live.type === fresh.type && live.childCount === fresh.childCount;
  const picked = sameShape
    ? pickBySpan(fresh, spans, markdown, region, target)
    : null;
  if (picked === null) {
    return descendToOffset(
      live,
      contentStart,
      markdown,
      region.start,
      region.end,
      target,
      inTable,
    );
  }

  let childPos = contentStart;
  for (let i = 0; i < picked.index; i++) childPos += live.child(i).nodeSize;
  const child = live.child(picked.index);
  const childContentStart = childPos + (child.isLeaf ? 0 : 1);
  if (child.isTextblock) {
    return offsetWithinTextblock(
      child,
      childContentStart,
      markdown,
      picked.span.start,
      target,
    );
  }
  // 표는 행에서 멈춘다 — 줄 하나가 행 하나이지 셀 하나가 아니다.
  if (child.isLeaf || child.type.name === "tableRow") return childContentStart;
  return descendBySpans(
    child,
    fresh.child(picked.index),
    spans,
    childContentStart,
    markdown,
    picked.span,
    target,
    inTable || child.type.name === "table",
  );
}

/**
 * `target` 을 품은 자식과 그 자식이 차지하는 구간.
 *
 * 구간이 있는 자식은 `target <= span.end` 인 첫 자식이 고른다. 그래서 블록 사이의 줄 — 빈
 * 줄, 그리고 PM 노드가 없는 참조 정의 줄 `[r]: url` — 은 **뒤** 블록의 것이다. 모든 구간
 * 뒤면 구간이 있는 마지막 자식이다.
 *
 * 구간이 없는 자식은 둘로 나뉜다:
 * - 빈 텍스트블록은 줄을 갖지 않는다(`isSpanlessBlank`). 예: `enrichWithEmptyParagraphs` 가
 *   블록 사이의 남는 빈 줄을 지키려고 넣는 빈 문단 — 그 빈 줄은 위 규칙대로 뒤 블록에 간다.
 * - 내용이 있는 자식은 앞 형제의 구간 끝(없으면 `region` 의 시작)부터 갖는다. 그 뒤로 빈
 *   텍스트블록을 건너 줄을 가진 형제가 구간을 갖고 오면 그 형제의 구간이 시작하는 줄 전까지,
 *   그런 형제가 없으면 `region` 의 끝까지다 — 몸이 빈 토글의 빈 줄과 `</details>` 는 요약의
 *   것이다. 옛 걸음은 남은 구간을 마지막 자식에게 주므로, 맡기면 요약 뒤의 빈 문단이 그 줄을
 *   가져간다(시험이 고정한다).
 *   2026-12-06 에 `src/pipeline` 의 PM 노드를 만드는 자리와 위치 없는 mdast 노드를 짓는 자리를
 *   훑어 찾은 이런 자식은 둘이고, 둘 다 그 단계의 첫 자식이다: 콜아웃의 본문 문단(본문이 머리
 *   다음 `>` 줄에 바로 오면 remark 가 둘을 한 문단으로 읽고, 콜아웃 변환기가 본문을 위치 없는
 *   mdast 문단으로 지어 넘긴다 — 콜아웃의 흔한 모양이다)과 토글의 요약(`tryConvertToggle` 이
 *   여는 html 에서 직접 만든다).
 *
 * `null` 을 주는 경우는 둘이다(호출자가 이 단계부터 옛 걸음으로 내려간다):
 * - 내용 있는 구간 없는 자식 뒤에 줄을 가진 형제가 또 구간 없이 온다 — 둘 사이의 경계를 모른다.
 *   위 훑기에서 이런 단계는 표(행)와 정의 목록(용어·설명)이고, 둘 다 자식에 구간이 하나도 없다.
 * - 자식이 없거나 전부 구간 없는 빈 텍스트블록이다. 후자는 빈 목록 항목·빈 콜아웃·빈 각주
 *   정의·빈 문서가 넣는 빈 문단 하나이고, 옛 걸음도 그 문단을 고른다.
 */
function pickBySpan(
  parent: PMNode,
  spans: WeakMap<PMNode, BlockSpan>,
  markdown: string,
  region: BlockSpan,
  target: number,
): null | { index: number; span: BlockSpan } {
  let last: null | { index: number; span: BlockSpan } = null;
  let prevEnd = region.start;
  for (let i = 0; i < parent.childCount; i++) {
    const child = parent.child(i);
    const span = spans.get(child);
    if (span !== undefined) {
      if (target <= span.end) return { index: i, span };
      last = { index: i, span };
      prevEnd = span.end;
      continue;
    }
    if (isSpanlessBlank(child, spans)) continue;

    let next = i + 1;
    while (
      next < parent.childCount &&
      isSpanlessBlank(parent.child(next), spans)
    ) {
      next++;
    }
    if (next === parent.childCount) {
      return { index: i, span: { end: region.end, start: prevEnd } };
    }
    const nextSpan = spans.get(parent.child(next));
    if (nextSpan === undefined) return null;
    // 컨테이너 안 블록의 구간은 줄 머리(`> `, 목록 들여쓰기) 뒤에서 시작한다 — 그 줄의 머리도
    // 다음 형제의 것이다.
    const nextLine = markdown.lastIndexOf("\n", nextSpan.start - 1) + 1;
    if (target < nextLine) {
      return { index: i, span: { end: nextLine, start: prevEnd } };
    }
  }
  return last;
}

/** 구간이 없는 빈 텍스트블록 — 마크다운의 어느 줄도 갖지 않는다. */
function isSpanlessBlank(
  node: PMNode,
  spans: WeakMap<PMNode, BlockSpan>,
): boolean {
  return (
    node.isTextblock && node.content.size === 0 && spans.get(node) === undefined
  );
}

/**
 * 최상위에서 나란히 걸을 짝. 블록 수가 같으면 그대로 돌려준다.
 *
 * 수가 다르면 두 문서의 같은 앞부분 — 최상위 자식이 앞에서부터 `eq` 인 데까지 — 을 찾는다.
 * 줄이 `fresh` 의 그 앞부분에서 구간 있는 마지막 블록이 끝나는 자리를 넘지 않으면 두 문서를 그
 * 앞부분으로 잘라 수를 맞춘다. 그 뒤에서 무엇을 고쳤든 앞부분의 블록과 위치는 두 문서에서 같다.
 * 통째로 남는 자식은 `Fragment.cut` 이 같은 노드 객체로 옮기므로 구간을 그대로 읽고, 잘린 `live`
 * 의 위치는 `live` 의 위치와 같다. 예: 점진 로딩이 덩어리를 붙이는 도중, 끝 블록을 지운 편집,
 * `doc` 끝에 블록을 더한 편집, 끝 블록을 고치고 블록을 더한 편집(끝에 쓰다가 Enter).
 *
 * 줄이 그 뒤면:
 * - `live` 가 그 앞부분만으로 이뤄졌다(점진 로딩 도중, 끝 블록을 지운 편집): `fresh` 만 잘라,
 *   `live` 에 없는 블록의 줄은 앞부분의 구간 있는 마지막 블록에 내린다(`pickBySpan` 의 "모든
 *   구간 뒤"). 앞부분이 빈 줄을 지키는 빈 문단으로 끝나도 그렇다(시험이 고정한다).
 * - 그 밖에는 자르지 않고, 모양이 달라 문서 전체를 옛 걸음으로 걷는다. `fresh` 가 앞부분만으로
 *   이뤄진 경우(`doc` 끝에 블록을 더한 편집)의 끝의 빈 줄·범위 밖 줄 번호가 그렇고 — 끝에 문단
 *   하나를 더한 문서에서는 그 문단에 내린다(시험이 고정한다) — 앞부분 뒤에서 두 문서가 갈린
 *   경우가 그렇다.
 */
function topLevelPair(
  live: PMNode,
  fresh: PMNode,
  spans: WeakMap<PMNode, BlockSpan>,
  target: number,
): { fresh: PMNode; live: PMNode } {
  if (live.childCount === fresh.childCount) return { fresh, live };
  const count = Math.min(live.childCount, fresh.childCount);
  let common = 0;
  let size = 0;
  let commonEnd = -1;
  while (common < count && live.child(common).eq(fresh.child(common))) {
    const child = fresh.child(common);
    size += child.nodeSize;
    commonEnd = spans.get(child)?.end ?? commonEnd;
    common++;
  }
  const cut = (node: PMNode) => node.copy(node.content.cut(0, size));
  if (target <= commonEnd) return { fresh: cut(fresh), live: cut(live) };
  if (common === live.childCount) return { fresh: cut(fresh), live };
  return { fresh, live };
}

/**
 * 노드가 차지하는 마크다운 구간의 끝 — 구간을 파서에서 읽을 수 없는 단계의 옛 걸음
 * (`descendToOffset`)이 쓴다.
 *
 * ‼️ 글자 맞추기만으로는 부족하다. 그것은 노드의 **PM 텍스트**가 끝난 자리를 줄 뿐이라,
 * 텍스트보다 마크다운이 긴 노드 — 내용이 전부 인라인 atom인 항목(`- [ ] #work`), 위키링크만
 * 든 항목 — 은 구간이 첫 줄에서 끝나고 나머지 줄이 **다음 형제**로 새어 나간다. 사용자가
 * 본 "세 번째 항목을 눌렀더니 목록 아래 문단으로 갔다"가 정확히 이것이다.
 *
 * 그래서 바닥을 깐다: 노드가 가진 "줄을 차지하는 잎"의 수만큼은 내용 줄을 반드시 먹는다.
 */
function advanceRegion(
  markdown: string,
  start: number,
  node: PMNode,
  inTable: boolean,
): number {
  // 표 안에서는 셀 경계가 줄바꿈이 아니다 — 구분자를 넣으면 행 텍스트가 마크다운에
  // 없는 "\n"을 찾아 문서 끝까지 달린다.
  const sep = inTable || node.type.name === "table" ? "" : "\n";
  const matched = advancePastBlock(markdown, start, blockMatchText(node, sep));
  return Math.max(matched, nthLineEnd(markdown, start, lineOwningLeaves(node)));
}

/**
 * 옛 걸음: `parent`의 자식들을 마크다운 구간과 나란히 걸으며 `target`을 품은 자식으로
 * 내려간다. 자식의 구간은 `advanceRegion`으로 잰다. `descendBySpans`가 구간으로 고를 수
 * 없는 단계에서만 부른다.
 *
 * `parentContentStart`는 `parent`의 **내용 시작** PM 위치이고, `[regionStart, regionEnd]`는
 * 그 내용이 차지하는 마크다운 구간이다. 마지막 자식은 남은 구간을 전부 가져간다 —
 * 구간 계산이 조금 짧게 끝났을 때 목표가 아무 자식에도 속하지 않는 일을 막는다.
 */
function descendToOffset(
  parent: PMNode,
  parentContentStart: number,
  markdown: string,
  regionStart: number,
  regionEnd: number,
  target: number,
  inTable: boolean,
): number {
  let childPos = parentContentStart;
  let cursor = regionStart;

  for (let i = 0; i < parent.childCount; i++) {
    const child = parent.child(i);
    const isLast = i === parent.childCount - 1;
    const childEnd = isLast
      ? regionEnd
      : Math.min(advanceRegion(markdown, cursor, child, inTable), regionEnd);

    if (target <= childEnd || isLast) {
      const contentStart = childPos + (child.isLeaf ? 0 : 1);
      if (child.isTextblock) {
        return offsetWithinTextblock(
          child,
          contentStart,
          markdown,
          cursor,
          target,
        );
      }
      // 표는 행에서 멈춘다 — 줄 하나가 행 하나이지 셀 하나가 아니다.
      if (child.isLeaf || child.type.name === "tableRow") return contentStart;
      return descendToOffset(
        child,
        contentStart,
        markdown,
        cursor,
        childEnd,
        target,
        inTable || child.type.name === "table",
      );
    }

    cursor = childEnd;
    childPos += child.nodeSize;
  }

  return parentContentStart;
}

/** 이 노드가 반드시 차지하는 마크다운 **내용 줄**의 수(하한). */
function lineOwningLeaves(node: PMNode): number {
  // 표 = 행들 + 구분자 줄 하나. 셀까지 세면 한 줄에 여러 개가 앉아 과대 계산된다.
  if (node.type.name === "table") return node.childCount + 1;
  if (node.type.name === "tableRow") return 1;
  if (node.isTextblock) return node.content.size > 0 ? 1 : 0;
  if (node.isLeaf) return 1;
  let count = 0;
  node.forEach((child) => {
    count += lineOwningLeaves(child);
  });
  return count;
}

/**
 * `start`에서 시작해 빈 줄을 건너뛰고 내용 줄 `count`개를 지난 지점(그 마지막 줄의 끝).
 *
 * `start`가 줄 중간일 걱정은 하지 않는다. 앞 형제의 구간 끝도 같은 바닥을 지나 왔고
 * (줄을 가진 노드는 자기 마지막 줄 끝까지 먹는다), 줄을 하나도 갖지 않는 노드는 커서를
 * 움직이지 않는다 — 그래서 `start`는 늘 줄 경계이거나 그 줄의 "\n" 위다.
 */
function nthLineEnd(markdown: string, start: number, count: number): number {
  if (count <= 0) return start;

  let i = start;
  let seen = 0;
  let end = start;
  while (i <= markdown.length && seen < count) {
    let lineEnd = i;
    while (lineEnd < markdown.length && markdown[lineEnd] !== "\n") lineEnd++;
    if (markdown.slice(i, lineEnd).trim().length > 0) {
      seen++;
      end = lineEnd;
    }
    if (lineEnd >= markdown.length) break;
    i = lineEnd + 1;
  }

  return Math.max(end, start);
}

/**
 * 잎 텍스트블록 안에서의 위치. 블록 구간의 시작부터 목표까지 마크다운을 걸으며 이 블록의
 * 텍스트와 맞은 글자 수를 세고, 그 텍스트 위치를 PM 오프셋으로 되돌린다. 코드 펜스나
 * 소프트 줄바꿈이 든 문단처럼 **한 텍스트블록이 여러 줄**인 경우에 그 줄로 내려 준다.
 */
function offsetWithinTextblock(
  block: PMNode,
  contentStart: number,
  markdown: string,
  regionStart: number,
  target: number,
): number {
  const text = blockMatchText(block, "\n");
  if (text.length === 0) return contentStart;

  let pmCount = 0;
  for (let i = regionStart; i < target && i < markdown.length; i++) {
    if (pmCount < text.length && markdown[i] === text[pmCount]) pmCount++;
  }
  if (pmCount === 0) return contentStart;

  const offset = textPosToPmOffset(block, pmCount, false, true);
  return Math.min(contentStart + offset, contentStart + block.content.size);
}
