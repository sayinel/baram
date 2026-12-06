// block-spans.ts — §313/§5.1 PM 블록이 마크다운의 어느 구간에서 왔는가
//
// 줄 번호 → PM 위치(`utils/editor/cursor-line-mapper.ts`)가 블록의 마크다운 구간을 PM
// 텍스트로 재면, 텍스트가 닿지 않는 줄(닫는 펜스, setext 밑줄, atom 블록의 내용 줄)이
// 다음 블록의 줄이 된다. 그 구간은 파서가 이미 알고 있다 — mdast 노드의 `position`.
// 그래서 실제 변환이 블록을 넣는 자리에서 그 블록을 낳은 mdast 노드의 위치를 적는다.
// 적는 곳은 둘이다: 블록 워커 `convertBlockChildren`(md-to-pm.ts — 목록 항목·인용문·
// 콜아웃·토글·각주 정의의 몸도 이 워커가 변환한다. 표의 행과 셀은 아니다)과 목록 항목을
// 만드는 `convertListItemChildren`(convert-list.ts).
// 변환을 따로 흉내 내면 흉내가 변환과 어긋나는 순간 구간이 틀린다.
//
// 기록은 `collectBlockSpans` 가 도는 동안에만 켜진다. 변환은 동기이고 그 사이 다른 변환이
// 끼어들 수 없으므로, 켜고 끄는 것을 try/finally 하나로 감쌀 수 있다. 평소 열기 경로에서는
// `recordBlockSpans` 가 첫 줄의 null 검사에서 돌아간다.
import type { Node as PmNode } from "@tiptap/pm/model";
import type { Content } from "mdast";

/** 마크다운 원문에서의 구간 — `start` 는 첫 글자, `end` 는 마지막 글자 다음의 오프셋. */
export interface BlockSpan {
  end: number;
  start: number;
}

let recording: null | WeakMap<PmNode, BlockSpan> = null;

/**
 * `convert` 를 돌리면서 그 안에서 만들어진 블록의 구간을 모은다. `convert` 는 PM 노드를
 * 동기로 만들어 돌려주는 함수여야 한다 — 비동기 변환의 뒷부분은 기록 밖에서 돈다.
 */
export function collectBlockSpans(convert: () => PmNode): {
  doc: PmNode;
  spans: WeakMap<PmNode, BlockSpan>;
} {
  const spans = new WeakMap<PmNode, BlockSpan>();
  const outer = recording;
  recording = spans;
  try {
    return { doc: convert(), spans };
  } finally {
    recording = outer;
  }
}

/**
 * `nodes[from..]` 이 mdast 노드 `first` 부터 `last` 까지에서 왔다고 적는다. 둘 중 하나라도
 * 위치가 없으면(파서가 아니라 변환 단계가 지어낸 노드) 적지 않는다 — 구간이 없는 노드를 줄
 * 매퍼가 어떻게 다루는지는 `cursor-line-mapper.ts` 의 `pickBySpan` 에 있다.
 */
export function recordBlockSpans(
  nodes: readonly PmNode[],
  from: number,
  first: Content,
  last: Content,
): void {
  if (recording === null) return;
  const start = first.position?.start.offset;
  const end = last.position?.end.offset;
  if (start === undefined || end === undefined) return;
  for (let k = from; k < nodes.length; k++) {
    recording.set(nodes[k], { end, start });
  }
}
