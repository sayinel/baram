// §4.3 — 이름이 잘린 파일 트리 행에 전체 이름을 보이는 라벨. 컨테이너 하나에 한 번 묶는다.
// 왜 행마다 `<Tooltip>` 이 아닌가: `<Tooltip>` 은 트리거에 `aria-label` 을 써서 행의 접근 가능한 이름을
// 바꾸고, 보이는 행이 전부 mount 되어 있어 행 수만큼 트리거가 생긴다. 여기서는 행 아래 아무 속성도 쓰지 않고,
// 들어간 행 하나만 `createPill` 로 구동한다.
// 왜 포커스로 뜬 라벨은 스크롤에 지지 않는가: 화살표 이동은 `scrollIntoView` 를 먼저 부르므로(`FileTree.tsx`
// 의 roving focus effect) 라벨이 뜨기 전이나 뜬 직후에 스크롤 이벤트가 온다. 행이 스크롤된 요소의 세로 범위
// 안에 있으면 자리만 다시 잡고, 범위 밖으로 밀려났을 때만 떠난다.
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

  const onPointerOver = (event: PointerEvent) => {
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
    } else {
      leave();
    }
  };

  const onFocusOut = () => {
    if (cause === "focus") leave();
  };

  tree.addEventListener("pointerover", onPointerOver);
  tree.addEventListener("pointerleave", onPointerLeave);
  tree.addEventListener("pointerdown", onPointerDown);
  tree.addEventListener("focusin", onFocusIn);
  tree.addEventListener("focusout", onFocusOut);

  return () => {
    if (detached) return;
    detached = true;
    tree.removeEventListener("pointerover", onPointerOver);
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
    return isClipped(name)
      ? `${first?.textContent ?? ""}\n${resultPath.textContent ?? ""}`
      : "";
  }
  const lines: string[] = [];
  if (name && isClipped(name) && name.textContent) lines.push(name.textContent);
  const decoration = row.querySelector<HTMLElement>(".file-tree-row-body")
    ?.dataset.decorationTitle;
  if (decoration) lines.push(decoration);
  return lines.join("\n");
}
