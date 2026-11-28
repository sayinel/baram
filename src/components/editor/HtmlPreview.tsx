// HTML file preview — renders the saved .html file in a sandboxed iframe.
// The file is loaded through the `baramhtml:` scheme as its own document (own
// origin, no app-CSP inheritance), so the page's inline/external scripts run and
// relative assets resolve. sandbox="allow-scripts" WITHOUT allow-same-origin
// keeps the document in an opaque origin: it can mutate its own DOM, but can
// never reach the host webview, the parent document, or the Tauri IPC bridge.
//
// Zoom is painted HERE, by scaling the frame (see html-preview.css) — the host
// owns the pixels and the document is never restyled. The bridge inside the frame
// forwards zoom INPUT and never a level, so the level never makes a round trip to
// be applied: it lands in the same commit as any other zoom in the app, and it
// still lands in a document whose bridge is gone.
//
// The containment cuts both ways — the host cannot read the document, and the
// document's clicks and keystrokes never reach the host's listeners. So the
// protocol handler injects a bridge (html-preview-shim.js) that posts out the four
// things the preview needs — the four message types the handler below takes:
//
//   external links  the frame must not navigate to a remote page, so http/https
//                   anchors are handed to the system browser instead
//   zoom input      Cmd+= / Cmd+- / Cmd+0 and Ctrl+wheel die inside the frame
//                   once it has focus; forwarded, they drive the shared level
//   scroll position §291 the frame's own vertical position, the one the host hands
//                   back when the frame has lost it
//   loaded          §291 a new document is in the frame: the URL it was loaded from and
//                   where it stands. Only the first document of the file the host put
//                   there gets the tab's place back (see `restore`)
//
// Everything arriving from the bridge is page-controlled input and is re-checked
// here — see `externalUrlToOpen` and `documentMatch`.

import type { CSSProperties } from "react";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
} from "react";

import { openUrl } from "@tauri-apps/plugin-opener";

import { zoomByWheel, zoomIn, zoomOut, zoomReset } from "../../hooks/use-zoom";
import { useSettingsStore } from "../../stores/settings/store";
import { logger } from "../../utils/logger";
import {
  BRIDGE_TAG,
  documentMatch,
  externalUrlToOpen,
  htmlPreviewUrl,
} from "./html-preview-url";

interface HtmlPreviewProps {
  /**
   * §288 규칙 1 — 이 프리뷰가 지금 화면에 보이는가. 기본값 true.
   *
   * 보이지 않는 동안 브릿지 메시지를 처리하지 않는다. 이유는 아래 effect의 주석 참조. 예외는
   * `loaded` 하나다 — 이 탭의 위치 기록과 기다리는 문서의 표시만 고치고, 프레임에 보내지 않으며,
   * 줌 · URL 열기에는 닿지 않는다(같은 effect의 `loaded` 주석).
   */
  active?: boolean;
  /** Absolute path of the .html file (must be inside an opened context). */
  filePath: string;
  /**
   * §291 이 탭의 마지막 위치를 읽고 쓴다. **컴포넌트 밖에 산다** — 상한을 넘겨 축출되면
   * 이 컴포넌트는 사라지지만 자리는 남아야 한다. 생략하면 컴포넌트 수명만큼만 기억한다.
   */
  getScrollY?: () => number;
  onScrollY?: (y: number) => void;
  /** Bumped on every save — forces the iframe to reload the file from disk. */
  refreshKey?: number;
  /** Accessible title for the iframe (file path or name). */
  title?: string;
}

export const HtmlPreview = memo(function HtmlPreview({
  active = true,
  filePath,
  getScrollY,
  onScrollY,
  refreshKey,
  title,
}: HtmlPreviewProps) {
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  /**
   * §291 프레임이 마지막으로 알려 온 세로 위치.
   *
   * ‼️ 호스트가 직접 잴 수 없다. 래퍼는 `overflow: auto hidden`이라 세로로 스크롤하지 않고,
   * 실제 스크롤은 opaque-origin 중첩 문서 안에 있다. 그래서 값은 bridge로만 들어온다.
   */
  const scrollYRef = useRef(0);
  // 호출부가 인라인으로 만드는 콜백이라 매 렌더 참조가 바뀐다. deps에 넣으면 그때마다
  // 리스너를 다시 달게 되므로 ref로 미러링한다(use-tab-scroll-memory.ts와 같은 이유).
  const onScrollYRef = useRef(onScrollY);
  onScrollYRef.current = onScrollY;
  // getScrollY도 같은 이유로 미러링한다 — 그리고 여기서는 비용이 아니라 **동작**이다. 이걸
  // deps로 받으면 `restore`의 정체성이 렌더마다 바뀌어 아래 "다시 보이게 될 때" effect가 앱의
  // 아무 재렌더에나 다시 돌고, 문서가 방금 간 곳을 마지막 보고 위치로 당긴다.
  const getScrollYRef = useRef(getScrollY);
  getScrollYRef.current = getScrollY;
  const zoomLevel = useSettingsStore((s) => s.zoomLevel);
  const src = useMemo(
    () => htmlPreviewUrl(filePath, refreshKey),
    [filePath, refreshKey],
  );

  /**
   * §291 호스트가 프레임에 넣은 문서 — 그 URL(`src`)과, 그 문서가 아직 `loaded`를 알리지
   * 않았는가(`awaiting`).
   *
   * 호스트는 마운트할 때와 `src`가 바뀔 때(`filePath`나 `refreshKey`가 바뀔 때 — 저장 리로드
   * 등) 문서를 넣는다. `loaded`를 어느 갈래로 읽는지는 아래 message 핸들러가 열거한다.
   *
   * ‼️ layout effect에서 고친다 — `src`가 DOM에 들어간 바로 그 커밋 안이라, 새 문서의
   * `loaded`(scheme handler를 거친 로드 뒤의 task)보다 늦을 수 없다. jsdom은 이 순서를 고정하지
   * 못한다 — `useEffect`로 바꿔도 시험이 통과한다.
   */
  const hostDocumentRef = useRef({ awaiting: true, src });
  useLayoutEffect(() => {
    hostDocumentRef.current = { awaiting: true, src };
  }, [src]);

  // §291 프레임에 위치를 돌려준다.
  //
  // 프레임이 자리를 **잃은** 두 순간을 위해 있다. 그 밖의 시점에 부르면 문서가 방금 간 곳을
  // 마지막 보고 위치로 되돌린다 — 보고는 shim이 rAF로 한 프레임 미루므로, 이동 직후에 부르면
  // 그 값은 이동 전 위치다.
  //
  //   다시 보이게 될 때   마운트는 유지된 채 숨었다 나온 경우(아래 effect). 실앱에서 탭을
  //                       오가며 위치를 잃었다. 다만 앱과 같은 래퍼 · sandbox · scheme의
  //                       WKWebView 재현기에서는 래퍼 `display:none`(0.4 s · 3 s)에 위치가
  //                       남았다 — "숨기면 박스가 파기되어 0"이라는 메커니즘은 확인되지 않았다
  //   호스트의 문서가    상한을 넘겨 축출됐다가 다시 열렸거나, 저장으로 다시 로드된 경우.
  //   떴을 때            로드가 끝났다는 사실은 문서가 `loaded`로 알린다(아래 message 핸들러)
  //
  // ‼️ 페이지가 스스로 간 문서에는 보내지 않는다. 형제 파일로 가는 `baramhtml:` 링크로 뜬 문서도
  // `loaded`를 알리지만 탭의 마지막 위치는 이전 문서의 것이다 — 보냈을 때 형제 문서가 이전
  // 문서의 자리에 떴다. 페이지가 같은 문서를 다시 읽은 경우(`location.reload()`)도 `loaded`로는
  // 보내지 않는다: 보이는 동안은 WebKit이 load 직후 스스로 되돌렸고(실측 조건은
  // HtmlPreview.test.tsx의 해당 describe 주석), 숨어 있었으면 다시 보일 때 아래 effect가 보낸다.
  //
  // ‼️ 그 둘을 "`src`를 바꾼 뒤 처음 온 `loaded`가 호스트의 문서"라는 **도착 순서**로 가르지 말
  // 것. 숨은 동안의 reload가 다른 문서로 읽혀 load 시점의 y로 기록을 덮고, 호스트의 문서가 load
  // 전에 떠나면(느린 자원을 기다리는 동안 형제 링크를 누름) 형제 문서가 그 자리를 받는다. 쿼리까지
  // 같은 URL만 호스트의 문서로 치는 것도 안 된다 — 앞 저장이 연 문서의 늦은 알림과 쿼리를 바꾼
  // 페이지가 다른 문서로 읽혀 기록을 덮는다. 그래서 먼저 문서가 알려 온 URL의 **파일**로 가르고,
  // 같은 파일이면 URL까지 같은지를 본다(`documentMatch`, 아래 message 핸들러).
  //
  // ‼️ `<iframe onLoad>`로 "새 문서"를 판정하지 말 것. 요소의 `load`만으로는 새 문서와 같은
  // 문서 안 이동을 가를 수 없다 — WKWebView는 프레임 안에서 `#fragment`로 이동할 때마다 iframe
  // 요소에 `load`를 다시 쏜다(측정 조건은 html-preview-shim.js의 `loaded` 주석). 그걸 새 문서로
  // 읽었을 때 문서 안 링크가 첫 번째만 동작했다 — 첫 이동은 저장값이 0이라 건너뛰고, 그 뒤
  // 이동은 전부 첫 이동 위치로 되돌아갔다. opaque origin이라 호스트는 프레임의 URL도 읽지 못한다.
  //
  // 되돌릴 값이 0이면 보내지 않는다. 되돌릴 자리가 없고, 보내 봐야 문서가 마지막 보고 뒤에
  // 스스로 간 자리를 맨 위로 덮을 수 있을 뿐이다.
  const restore = useCallback(() => {
    const read = getScrollYRef.current;
    const y = read ? read() : scrollYRef.current;
    if (y <= 0) return;
    frameRef.current?.contentWindow?.postMessage(
      { __baram: BRIDGE_TAG, type: "restore-scroll", y },
      "*",
    );
  }, []);

  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      // Identity comes from the window object, not the origin: an opaque-origin
      // frame reports its origin as the string "null", which every other
      // sandboxed frame on the page reports too. The window reference cannot be
      // forged by page content.
      const frame = frameRef.current;
      if (!frame || event.source !== frame.contentWindow) return;

      const message: unknown = event.data;
      if (typeof message !== "object" || message === null) return;
      const payload = message as Record<string, unknown>;
      if (payload.__baram !== BRIDGE_TAG) return;

      // §291 프레임에 새 문서가 떴다. **보이지 않는 동안에도** 받아 적는다 — 아래 §288 규칙
      // 1의 예외는 이 갈래 하나다. 놓치면 두 기록이 낡는다: 호스트는 숨은 동안 뜬 자기 문서를
      // 아직 기다린다고 믿고, 숨은 동안 페이지가 간 다른 문서는 다시 보일 때 이전 문서의 위치를
      // 받는다. 여기서 고치는 것은 이 탭의 위치 기록과 `hostDocumentRef`뿐이다 — 숨은 프레임에
      // 보내지 않고, 줌 · URL 열기에는 닿지 않는다.
      if (payload.type === "loaded") {
        const host = hostDocumentRef.current;
        const match = documentMatch(payload.url, host.src);
        // 이 문서 자신의 위치를 탭의 기록으로 삼는다. 위치를 모르면 맨 위로 본다 — 이전 문서의
        // 값을 남기는 것만은 안 된다: 다시 보일 때 이 문서가 이전 문서의 자리로 끌려간다.
        const takeItsOwnPlace = () => {
          const y = typeof payload.y === "number" ? payload.y : 0;
          scrollYRef.current = y;
          onScrollYRef.current?.(y);
        };
        if (match === "none") {
          // (1) 다른 파일의 문서다 — 페이지가 스스로 갔다(형제 파일로 가는 링크 등. URL을 알 수
          // 없는 알림도 여기). 탭의 마지막 위치는 이전 문서의 것이다. 호스트가 기다리던 문서는
          // 이 문서로 바뀌었으므로 더 기다리지 않는다 — 뒤로 가기로 그 파일이 새로 떠도 이 문서의
          // 위치를 받지 않는다.
          //
          // 받아들인 한계: `filePath`가 바뀐(이름 · 폴더 변경) 커밋 직전에 옛 경로 문서의
          // `loaded`가 이미 큐에 들어 있었다면 그것도 여기로 와 기록을 그 문서의 load 시점 y로
          // 바꾸고, 새 경로 문서는 (3)으로 가 복원을 받지 못한다. 그 창은 task 하나 너비다.
          host.awaiting = false;
          takeItsOwnPlace();
          return;
        }
        if (host.awaiting) {
          // (2) 호스트가 넣은 파일의 문서가 처음 떴다. 이 문서는 아무 위치도 받지 못한 채
          // 떴다 — 축출 뒤 다시 열린 경우 마운트 때의 복원은 그 파일이 뜨기 전의 초기
          // about:blank 문서로 갔고, 저장으로 다시 로드된 경우는 보내 준 적이 없다. 숨어 있으면
          // 다시 보일 때 아래 effect가 보낸다. 쿼리를 바꾼 페이지도 같은 파일이라 여기로 온다.
          //
          // 저장이 잇따를 때 앞 저장이 연 문서의 늦은 알림도 같은 파일이라 여기로 와 이 복원을
          // 가져갈 수 있다 — 그러면 뒤 저장의 문서는 (3)으로 가 복원을 받지 못하지만, 기록은
          // 남아 다시 보일 때 돌아간다.
          host.awaiting = false;
          if (active) restore();
          return;
        }
        if (match === "url") {
          // (3) 호스트의 URL 그대로인 문서가 또 떴다 — 페이지의 `location.reload()`, 뒤로 가기,
          // 위 (2)의 늦은 알림 뒤에 온 문서. 기록을 그대로 둔다: 그 load 시점의 y로 덮으면 숨은
          // 동안의 reload가 자리를 잃는다(보이는 동안 잰 reload의 load 시점 y는 0이었다). 다른
          // 파일에 다녀와 이 파일로 돌아온 경우에는 기록이 다녀온 문서의 것으로 남는다 — 이
          // 문서가 스크롤을 보고하기 전까지.
          return;
        }
        // (4) 같은 파일을 다른 쿼리로 새로 열었다 — 페이지 안에서 자기 파일로 가는 링크(`?page=2`,
        // 또는 `src`에 캐시 무효화 값 `?v=`가 있을 때의 맨 `a.html` — `refreshKey`가 0이라 `src`에
        // 쿼리가 없으면 맨 `a.html`은 (3)이다). 새 문서이므로 (1)처럼 그 자신의 위치를 받는다.
        // 받아들인 한계: 쿼리를 바꾼 페이지가 숨은 동안 reload하면 바뀐 URL로 다시 떠 여기로
        // 오므로, (3)과 달리 자리를 지키지 못한다.
        takeItsOwnPlace();
        return;
      }

      // §288 규칙 1 — 보안 사안이다. 이 iframe은 sandbox="allow-scripts"라 숨어 있어도
      // 스크립트가 돈다(display:none 아래에서 rAF는 멎지만 setInterval은 산다). 이 아래를
      // 그대로 두면 백그라운드 HTML 파일이 사용자가 다른 탭을 보는 동안 `zoom`으로 앱 줌을
      // 바꾸거나 `open-external`로 브라우저를 띄울 수 있다. 지금까지는 언마운트가 우연히
      // 이걸 막고 있었고, 마운트를 유지하는 순간 그 방어가 사라진다.
      if (!active) return;

      switch (payload.type) {
        case "open-external": {
          const url = externalUrlToOpen(payload.url);
          if (!url) return;
          openUrl(url).catch((err) =>
            logger.warn("[HtmlPreview] openUrl failed:", err),
          );
          return;
        }
        // §291 프레임이 자기 스크롤 위치를 알려 온다. 우리는 이 문서의 scrollTop을 읽을 수
        // 없으므로(opaque origin) 이것이 유일한 출처다.
        case "scroll":
          if (typeof payload.y !== "number") return;
          scrollYRef.current = payload.y;
          onScrollYRef.current?.(payload.y);
          return;
        case "zoom":
          applyZoomAction(payload.action, payload.delta);
          return;
      }
    };

    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [active, restore]);

  // 다시 보이게 되면 프레임에 위치를 돌려준다.
  //
  // 숨었다 나오면 위치를 잃을 수 있고(관측 조건은 `restore` 주석), 그때 살아 있는 것은 우리가
  // 받아 둔 마지막 보고뿐이다. `restore`가 렌더마다 같은 함수이므로 이 effect는 마운트와
  // `active`가 바뀔 때만 돈다 — 보이는 동안의 재렌더에는 돌지 않는다.
  useEffect(() => {
    if (!active) return;
    restore();
  }, [active, restore]);

  return (
    <iframe
      className="html-preview-frame"
      ref={frameRef}
      sandbox="allow-scripts"
      src={src}
      style={{ "--preview-zoom": zoomLevel } as CSSProperties}
      title={title || "HTML preview"}
    />
  );
});

function applyZoomAction(action: unknown, delta: unknown): void {
  switch (action) {
    case "delta":
      if (typeof delta === "number") zoomByWheel(delta);
      return;
    case "in":
      zoomIn();
      return;
    case "out":
      zoomOut();
      return;
    case "reset":
      zoomReset();
      return;
  }
}
