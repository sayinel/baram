// §4.3 — 이름이 잘린 파일 트리 행에 전체 이름을 보이는 라벨. 컨테이너 하나에 한 번 묶는다.
// 왜 행마다 `<Tooltip>` 이 아닌가: `<Tooltip>` 은 트리거에 `aria-label` 을 써서 행의 접근 가능한 이름을
// 바꾸고, 보이는 행이 전부 mount 되어 있어 행 수만큼 트리거가 생긴다. 여기서는 행 아래 아무 속성도 쓰지 않고,
// 들어간 행 하나만 `createPill` 로 구동한다.
// 왜 포커스로 뜬 라벨은 스크롤에 지지 않는가: 화살표 이동은 `scrollIntoView` 를 먼저 부르므로(`FileTree.tsx`
// 의 roving focus effect) 라벨이 뜨기 전이나 뜬 직후에 스크롤 이벤트가 온다. 행이 스크롤된 요소의 세로 범위
// 안에 있으면 자리만 다시 잡고, 범위 밖으로 밀려났을 때만 떠난다.
// 왜 행이 아닌 곳으로 간 포커스는 포커스가 띄운 라벨만 끝내는가: 행을 클릭하면 `FileTree.tsx` 의 `handleDirClick` 과
// `handleFileClick` 이 `treeRef.current?.focus()` 로 트리 컨테이너에 포커스를 준다. 그 포커스가 포인터가 눌러 둔 행까지
// 잊게 하면, 같은 행 위에서 포인터가 조금만 움직여도 방금 클릭한 행에 라벨이 다시 뜬다. 포인터가 들어간 행은 그대로
// 기억한다.
// 왜 `pointerover`·`pointermove` 를 자리로 거르는가: 직전 포인터 이벤트와 같은 자리(`clientX`·`clientY`)에서 온
// 이벤트는 사용자가 가리킨 것이 아니라 내용이 움직이지 않는 포인터 밑으로 밀려온 것이다. 스크롤 약 100ms 뒤에 WebKit 이
// 포인터가 그대로인 자리에서 지금 그 밑에 있는 행으로 `pointerover` 와 `pointermove` 를 보낸다. 그래서 자리가 같으면
// 자리만 적고 멈춘다(첫 이벤트도 자리만 적는다). 근거의 경계: 2026-12-11 macOS 26 의 WKWebView 에서 창이 활성인
// 채로, 포인터는 눌렀다 떼서 놓고 스크롤은 `scrollTop` 과 `scrollIntoView` 로 냈을 때 쟀다 — 휠 스크롤이나
// Windows · Linux 웹뷰에서는 재지 않았다.
// 왜 라벨은 행 오른쪽에 먼저 놓고, 자리가 없으면 행 아래로 가는가: 눈이 "…" 에서 오른쪽으로 가므로 오른쪽이 먼저다.
// 트리는 창의 왼쪽 가장자리에 활동 표시줄 뒤로 붙어 있어 왼쪽 후보에는 자리가 없을 수 있으므로, 그 뒤에 행 아래와 위를 둔다.
// 근거의 경계: 2026-12-11 WKWebView 에서 앱 스타일시트로, 활동 표시줄 48px 뒤에 사이드바 260px 인 640px 폭 창에서
// 쟀다 — 오른쪽에 놓은 340px 라벨이 창 가장자리를 15px 넘었다.
import { isTextClipped } from "../../utils/text-clipped";
import { createPill } from "../tooltip-core";

export interface NameLabelOptions {
  /** How a row's name is judged cut. Tests pass their own: jsdom has no layout. Defaults to `isTextClipped`. */
  isClipped?: (el: HTMLElement) => boolean;
}

type Cause = "focus" | "pointer";

/** Label the rows of `tree` (the `.file-tree` container) on hover and keyboard focus. Returns the detach. */
export function attachFileTreeNameLabels(
  tree: HTMLElement,
  { isClipped = isTextClipped }: NameLabelOptions = {},
): () => void {
  const pill = createPill();
  /** The row the pointer or focus is in, and what put it there. Kept while its pill is hidden by Escape or a press. */
  let row: HTMLElement | null = null;
  let cause: Cause | null = null;
  /** Bound only while the current row has label text. */
  let unbindRow: (() => void) | null = null;
  /** Suppresses the focus a press delivers. Dropped by the next task, like `attachTooltip`'s `pressed`. */
  let pressed = false;
  let pressTimer: null | ReturnType<typeof setTimeout> = null;
  let detached = false;
  /** Where the last pointer event on the tree was. Null until the first one. */
  let pointer: null | { x: number; y: number } = null;

  const leave = () => {
    pill.hide();
    unbindRow?.();
    unbindRow = null;
    row = null;
    cause = null;
  };

  const onScroll = (event: Event) => {
    if (!row) return;
    const target = event.target;
    let top: number;
    let bottom: number;
    if (target instanceof Element) {
      if (!target.contains(row)) return;
      ({ bottom, top } = target.getBoundingClientRect());
    } else if (target instanceof Document) {
      if (!row.isConnected) return;
      top = 0;
      bottom = window.innerHeight;
    } else {
      return;
    }
    if (cause === "pointer") {
      leave();
      return;
    }
    const rect = row.getBoundingClientRect();
    if (rect.bottom > top && rect.top < bottom) pill.reposition();
    else leave();
  };

  const observer = new MutationObserver(() => {
    if (
      row &&
      (!row.isConnected || row.querySelector(".file-tree-rename-input"))
    ) {
      leave();
    }
  });

  const enter = (next: HTMLElement, why: Cause) => {
    leave();
    row = next;
    cause = why;
    const text = rowLabel(next, isClipped);
    if (!text) return;
    pill.show(next, () => text, {
      className: "tooltip-multiline",
      fallbackPlacements: ["left", "bottom-start", "top-start"],
      placement: "right",
    });
    document.addEventListener("scroll", onScroll, true);
    observer.observe(tree, { childList: true, subtree: true });
    unbindRow = () => {
      document.removeEventListener("scroll", onScroll, true);
      observer.disconnect();
    };
  };

  const rowOf = (target: EventTarget | null): HTMLElement | null => {
    if (!(target instanceof Element)) return null;
    const found = target.closest<HTMLElement>(".file-tree-item");
    return found && found !== tree && tree.contains(found) ? found : null;
  };

  const onPointer = (event: PointerEvent) => {
    const pointing =
      pointer !== null &&
      (pointer.x !== event.clientX || pointer.y !== event.clientY);
    pointer = { x: event.clientX, y: event.clientY };
    if (!pointing) return;
    if (event.buttons !== 0) return;
    const next = rowOf(event.target);
    if (next && next === row) {
      cause = "pointer";
    } else if (next) {
      enter(next, "pointer");
    } else if (cause === "pointer") {
      leave();
    }
  };

  const onPointerLeave = () => {
    if (cause === "pointer") leave();
  };

  const onPointerDown = () => {
    pressed = true;
    if (pressTimer !== null) clearTimeout(pressTimer);
    pressTimer = setTimeout(() => {
      pressTimer = null;
      pressed = false;
    }, 0);
    pill.hide();
  };

  const onFocusIn = (event: FocusEvent) => {
    if (pressed) return;
    const target = event.target;
    if (
      target instanceof HTMLElement &&
      target.classList.contains("file-tree-item") &&
      rowOf(target) === target
    ) {
      enter(target, "focus");
    } else if (cause === "focus") {
      leave();
    }
  };

  const onFocusOut = () => {
    if (cause === "focus") leave();
  };

  tree.addEventListener("pointerover", onPointer);
  tree.addEventListener("pointermove", onPointer);
  tree.addEventListener("pointerleave", onPointerLeave);
  tree.addEventListener("pointerdown", onPointerDown);
  tree.addEventListener("focusin", onFocusIn);
  tree.addEventListener("focusout", onFocusOut);

  return () => {
    if (detached) return;
    detached = true;
    tree.removeEventListener("pointerover", onPointer);
    tree.removeEventListener("pointermove", onPointer);
    tree.removeEventListener("pointerleave", onPointerLeave);
    tree.removeEventListener("pointerdown", onPointerDown);
    tree.removeEventListener("focusin", onFocusIn);
    tree.removeEventListener("focusout", onFocusOut);
    if (pressTimer !== null) clearTimeout(pressTimer);
    pressTimer = null;
    leave();
  };
}

/** The label's lines for a row, joined with a newline; empty when the row has nothing to say. */
function rowLabel(
  row: HTMLElement,
  isClipped: (el: HTMLElement) => boolean,
): string {
  if (row.querySelector(".file-tree-rename-input")) return "";
  const name = row.querySelector<HTMLElement>(".file-tree-name");
  const resultPath = name?.querySelector(".file-tree-result-path");
  if (name && resultPath) {
    const first = [...name.childNodes].find(
      (n) => n.nodeType === Node.TEXT_NODE,
    );
    if (!isClipped(name)) return "";
    const shown = first?.textContent ?? "";
    const where = resultPath.textContent ?? "";
    // A file at the vault root has its name as its path: one line, not the same text twice.
    return where === shown ? shown : `${shown}\n${where}`;
  }
  const lines: string[] = [];
  if (name && isClipped(name) && name.textContent) lines.push(name.textContent);
  const decoration = row.querySelector<HTMLElement>(".file-tree-row-body")
    ?.dataset.decorationTitle;
  if (decoration) lines.push(decoration);
  return lines.join("\n");
}
