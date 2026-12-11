// §4.3 — 요소가 자기 글을 자르는지 잰다. 글의 폭을 요소 안쪽 폭과 비교한다.
// 왜 scrollWidth > clientWidth 를 쓰지 않는가: 두 값은 정수라서 1px 미만의 넘침을 놓치고,
// 안쪽 블록이 잘린 것(이름은 맞는데 경로 블록이 잘림)도 놓친다. macOS 26.6.2 WKWebView 에서
// 잰 것이다 (2026-12-10): "…" 를 그린 16행 중 scrollWidth > clientWidth 가 false 를 준 행은 11개였다 —
// 10행은 1px 미만으로 넘쳤고, 1행은 이름이 맞고 안쪽 블록이 잘렸다.
// 왜 허용 오차를 두지 않는가: 측정은 macOS 26.6.2 WKWebView 에서 했다 (2026-12-10). 0.00012px
// 넘친 행도 "…" 를 그렸고, 같은 날 같은 웹뷰에서 한 두 번째 측정에서 "…" 를 그린 8행 중 6행을
// 0.01px 허용치는 놓쳤다.
export function isTextClipped(el: HTMLElement): boolean {
  const range = document.createRange();
  range.selectNodeContents(el);
  const style = getComputedStyle(el);
  const frame =
    px(style.paddingLeft) +
    px(style.paddingRight) +
    px(style.borderLeftWidth) +
    px(style.borderRightWidth);
  return (
    range.getBoundingClientRect().width >
    el.getBoundingClientRect().width - frame
  );
}

const px = (value: string): number => Number.parseFloat(value) || 0;
