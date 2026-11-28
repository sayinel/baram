// §5.1 The host half of the preview bridge.
//
// Everything arriving over postMessage is page-controlled — the previewed document is
// arbitrary HTML the bridge runs inside — so these are the checks that decide whether a
// page can make the app open a URL, and which window is allowed to ask.

import { act, render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: (path: string, protocol = "asset") =>
    `${protocol}://localhost/${encodeURIComponent(path)}`,
  // The settings store persists through Tauri config IPC; without this every
  // zoom write logs a failure loud enough to bury the assertions.
  invoke: vi.fn().mockResolvedValue(null),
}));

const openUrlMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: openUrlMock }));

import { useSettingsStore } from "../../../stores/settings/store";
import { BRIDGE_TAG } from "../html-preview-url";
import { HtmlPreview } from "../HtmlPreview";

function renderPreview(active = true) {
  const view = render(
    <HtmlPreview active={active} filePath="/Users/me/a.html" />,
  );
  const { container } = view;
  const frame = container.querySelector("iframe");
  if (!frame) throw new Error("preview rendered no iframe");
  return {
    frame,
    /** Delivers a message as some window on the page. */
    post: (data: unknown, source: null | Window = frame.contentWindow) =>
      window.dispatchEvent(new MessageEvent("message", { data, source })),
    /** Re-renders with a different `active`, as a tab switch does. */
    setActive: (next: boolean) =>
      view.rerender(<HtmlPreview active={next} filePath="/Users/me/a.html" />),
  };
}

/**
 * §291 The `loaded` announcement of the document the host put in the frame — the bridge
 * states the URL the document was loaded from, and this one is the frame's own `src`.
 */
const loadedAt = (frame: HTMLIFrameElement, y = 0) => ({
  __baram: BRIDGE_TAG,
  type: "loaded",
  url: frame.getAttribute("src"),
  y,
});

const openExternal = (url: unknown) => ({
  __baram: BRIDGE_TAG,
  type: "open-external",
  url,
});

beforeEach(() => {
  openUrlMock.mockClear();
  useSettingsStore.getState().setZoomLevel(1);
});

describe("external link requests", () => {
  it("opens an http(s) URL the preview frame asks for", () => {
    const { post } = renderPreview();
    post(openExternal("https://example.com/docs"));
    expect(openUrlMock).toHaveBeenCalledWith("https://example.com/docs");
  });

  /** The frame's origin is the string "null", and so is every other sandboxed
   *  frame's — identity has to come from the window reference, which page content
   *  cannot forge. */
  it("ignores the same request from any other window", () => {
    const { post } = renderPreview();
    post(openExternal("https://example.com/"), window);
    post(openExternal("https://example.com/"), null);
    expect(openUrlMock).not.toHaveBeenCalled();
  });

  it("refuses every scheme that is an instruction rather than a page", () => {
    const { post } = renderPreview();
    for (const url of [
      "file:///etc/passwd",
      "javascript:alert(1)",
      "vscode://file/etc/hosts",
      "mailto:a@b.c",
      42,
      null,
    ]) {
      post(openExternal(url));
    }
    expect(openUrlMock).not.toHaveBeenCalled();
  });

  it("ignores messages that are not the bridge's", () => {
    const { post } = renderPreview();
    post({ type: "open-external", url: "https://example.com/" });
    post({
      __baram: "something-else",
      type: "open-external",
      url: "https://example.com/",
    });
    post("open https://example.com/");
    post(null);
    expect(openUrlMock).not.toHaveBeenCalled();
  });
});

describe("zoom requests", () => {
  it("drives the shared zoom level, which the frame cannot reach on its own", () => {
    const { post } = renderPreview();
    const zoom = (action: string, delta = 0) =>
      post({ __baram: BRIDGE_TAG, action, delta, type: "zoom" });

    zoom("in");
    expect(useSettingsStore.getState().zoomLevel).toBeCloseTo(1.1);
    zoom("out");
    zoom("out");
    expect(useSettingsStore.getState().zoomLevel).toBeCloseTo(0.9);
    zoom("delta", -100);
    expect(useSettingsStore.getState().zoomLevel).toBeGreaterThan(0.9);
    zoom("reset");
    expect(useSettingsStore.getState().zoomLevel).toBe(1);
  });

  it("ignores a zoom request from another window", () => {
    const { post } = renderPreview();
    post({ __baram: BRIDGE_TAG, action: "in", delta: 0, type: "zoom" }, window);
    expect(useSettingsStore.getState().zoomLevel).toBe(1);
  });
});

describe("zoom painting", () => {
  /** The host paints by scaling the frame, so the level reaches the pixels through
   *  CSS rather than a postMessage round trip. `zoom` on the document root — the
   *  first cut — shrank its layout viewport by the same factor, so a fluid page
   *  reflowed to fill the frame again and a 10% step read as far less. */
  it("carries the level to CSS instead of sending it into the frame", () => {
    const { frame } = renderPreview();
    expect(frame.style.getPropertyValue("--preview-zoom")).toBe("1");

    act(() => {
      useSettingsStore.getState().setZoomLevel(1.5);
    });
    expect(frame.style.getPropertyValue("--preview-zoom")).toBe("1.5");
  });

  /** Nothing is sent down, so there is no handshake for a slow or bridge-less
   *  document to miss — zoom must not depend on the injected script at all. */
  it("never posts into the frame", () => {
    const { frame } = renderPreview();
    const contentWindow = frame.contentWindow;
    if (!contentWindow) throw new Error("frame has no contentWindow");
    const postMessage = vi.spyOn(contentWindow, "postMessage");

    act(() => {
      useSettingsStore.getState().setZoomLevel(1.4);
    });
    expect(postMessage).not.toHaveBeenCalled();
  });
});

describe("frame element", () => {
  /** allow-same-origin would hand the previewed page the app's own origin, and with
   *  it the parent document and the Tauri bridge. */
  it("stays sandboxed without allow-same-origin", () => {
    const { frame } = renderPreview();
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
  });

  it("loads through the preview scheme, with separators intact", () => {
    const { frame } = renderPreview();
    expect(frame.getAttribute("src")).toBe(
      "baramhtml://localhost/Users/me/a.html",
    );
  });
});

// §288 규칙 1 — 이 iframe은 sandbox="allow-scripts"라 **숨어 있어도 스크립트가 돈다**
// (display:none 아래에서 rAF는 멎지만 setInterval은 산다). §286 유지 집합이 프리뷰를
// 마운트한 채로 두면, 지금까지 언마운트가 우연히 막아 주던 것이 사라진다: 백그라운드 HTML
// 파일이 사용자가 다른 탭을 보는 동안 앱 줌을 바꾸거나 브라우저를 띄울 수 있다.
describe("a hidden preview is muted", () => {
  const zoomIn = { __baram: BRIDGE_TAG, action: "in", type: "zoom" };

  it("applies zoom from its own frame while visible", () => {
    // 대조군. 이게 없으면 아래 단정은 "메시지가 애초에 도착하지 않았다"와 구분되지 않는다.
    const { post } = renderPreview(true);
    const before = useSettingsStore.getState().zoomLevel;
    act(() => post(zoomIn));
    expect(useSettingsStore.getState().zoomLevel).not.toBe(before);
  });

  it("ignores the very same message while hidden", () => {
    const { post } = renderPreview(false);
    const before = useSettingsStore.getState().zoomLevel;
    act(() => post(zoomIn));
    expect(useSettingsStore.getState().zoomLevel).toBe(before);
  });

  it("ignores an external-link request while hidden", () => {
    const { post } = renderPreview(false);
    act(() => post(openExternal("https://example.com")));
    expect(openUrlMock).not.toHaveBeenCalled();
  });
});

// §291 The preview's vertical scroll lives inside the frame's document, which is
// opaque-origin: the host can neither read nor write it. The app lost the reader's place
// when the surface was hidden and shown again (the mechanism is unconfirmed: a WKWebView
// harness with the app's wrapper, sandbox and scheme kept it across `display:none`), so
// the position has to travel over the bridge in both directions.
describe("scroll position round trip", () => {
  it("hands the frame back the last position it reported", () => {
    const { frame, post, setActive } = renderPreview(true);
    const send = vi.fn();
    Object.defineProperty(frame.contentWindow, "postMessage", { value: send });

    act(() => post({ __baram: BRIDGE_TAG, type: "scroll", y: 880 }));
    act(() => setActive(false));
    act(() => setActive(true));

    expect(send).toHaveBeenCalledWith(
      { __baram: BRIDGE_TAG, type: "restore-scroll", y: 880 },
      "*",
    );
  });

  it("does not send a restore for a position of zero", () => {
    // 문서를 처음 열었을 때도 이 effect가 돈다. 0을 쏘면 문서 자신의 #fragment 앵커
    // 스크롤을 덮어쓴다.
    const { frame } = renderPreview(true);
    const send = vi.fn();
    Object.defineProperty(frame.contentWindow, "postMessage", { value: send });
    act(() => undefined);
    expect(send).not.toHaveBeenCalled();
  });

  it("ignores a scroll report from a window that is not its frame", () => {
    const { frame, post, setActive } = renderPreview(true);
    const send = vi.fn();
    Object.defineProperty(frame.contentWindow, "postMessage", { value: send });

    act(() => post({ __baram: BRIDGE_TAG, type: "scroll", y: 999 }, window));
    act(() => setActive(false));
    act(() => setActive(true));
    expect(send).not.toHaveBeenCalled();
  });

  it("ignores a scroll report with a non-numeric position", () => {
    const { frame, post, setActive } = renderPreview(true);
    const send = vi.fn();
    Object.defineProperty(frame.contentWindow, "postMessage", { value: send });

    act(() => post({ __baram: BRIDGE_TAG, type: "scroll", y: "880" }));
    act(() => setActive(false));
    act(() => setActive(true));
    expect(send).not.toHaveBeenCalled();
  });
});

// ‼️ 복원은 "프레임이 자리를 잃은" 두 순간에만 간다 — 다시 보이게 될 때, 그리고 호스트가 넣은
// 문서가 떴을 때(페이지가 스스로 연 문서는 아래 마지막 describe). 그 밖의 시점에 가면 문서가
// 방금 간 곳을 마지막 보고 위치로 되돌린다.
//
// 실앱 결함: 문서 안 `#fragment` 링크가 첫 번째만 동작했다. WKWebView는 프레임 안에서 같은 문서
// 안을 이동할 때마다 `<iframe>` 요소에 `load`를 다시 쏜다(앱과 같은 sandbox · 같은 scheme ·
// 같은 shim의 WKWebView 재현기에서 클릭 6번에 `load` 6번). 그 `load`를 새 문서로 읽고 복원을
// 보내면, 첫 클릭은 저장값이 0이라 건너뛰고 그 뒤 클릭은 전부 첫 이동 위치로 되돌아간다.
describe("restore goes only where the frame lost its place", () => {
  it("does not restore when the frame element fires load on its own", () => {
    const { frame, post } = renderPreview(true);
    const send = vi.fn();
    Object.defineProperty(frame.contentWindow, "postMessage", { value: send });

    // 첫 번째 #fragment 이동이 보고한 위치 — 그 다음 이동이 다시 쏜 `load`.
    act(() => post({ __baram: BRIDGE_TAG, type: "scroll", y: 2844 }));
    act(() => frame.dispatchEvent(new Event("load")));

    expect(send).not.toHaveBeenCalled();
  });

  it("restores when the host's document itself announces that it has loaded", () => {
    // 위 단정의 짝 — 이 경로까지 막혔다면 위 테스트는 아무것도 증명하지 않는다.
    const { frame, post } = renderPreview(true);
    const send = vi.fn();
    Object.defineProperty(frame.contentWindow, "postMessage", { value: send });

    act(() => post({ __baram: BRIDGE_TAG, type: "scroll", y: 2844 }));
    act(() => post(loadedAt(frame)));

    expect(send).toHaveBeenCalledWith(
      { __baram: BRIDGE_TAG, type: "restore-scroll", y: 2844 },
      "*",
    );
  });

  it("ignores a loaded announcement from a window that is not its frame", () => {
    const { frame, post } = renderPreview(true);
    const send = vi.fn();
    Object.defineProperty(frame.contentWindow, "postMessage", { value: send });

    act(() => post({ __baram: BRIDGE_TAG, type: "scroll", y: 2844 }));
    act(() => post(loadedAt(frame), window));

    expect(send).not.toHaveBeenCalled();
  });

  it("holds the restore for its document that loads while hidden until shown", () => {
    // 숨은 프레임에는 보내지 않는다 — 다시 보일 때 간다(그때 위치를 잃었을 수 있다는 관측은
    // HtmlPreview.tsx의 `restore` 주석).
    const { frame, post, setActive } = renderPreview(true);
    const send = vi.fn();
    Object.defineProperty(frame.contentWindow, "postMessage", { value: send });

    act(() => post({ __baram: BRIDGE_TAG, type: "scroll", y: 2844 }));
    act(() => setActive(false));
    act(() => post(loadedAt(frame)));
    expect(send).not.toHaveBeenCalled();

    // 다시 보일 때 정확히 한 번 간다 — 숨은 동안의 알림을 쌓아 두었다가 다시 보내지 않는다.
    act(() => setActive(true));
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      { __baram: BRIDGE_TAG, type: "restore-scroll", y: 2844 },
      "*",
    );
  });

  // 호출부(tab-surface-renderers.tsx)는 getScrollY를 렌더마다 새로 만든다. 그 정체성 변화가
  // 복원 effect를 다시 돌리면, 앱의 아무 재렌더나 이동 중인 문서를 마지막 보고 위치로 당긴다.
  // 두 테스트가 그 호출부처럼 렌더마다 새 콜백을 넘긴다.
  function renderWithInlineCallbacks() {
    const offsets = new Map<string, number>();
    const props = (active: boolean) => ({
      active,
      filePath: "/Users/me/a.html",
      getScrollY: () => offsets.get("t1") ?? 0,
      onScrollY: (y: number) => void offsets.set("t1", y),
    });
    const view = render(<HtmlPreview {...props(true)} />);
    const frame = view.container.querySelector("iframe");
    if (!frame) throw new Error("preview rendered no iframe");
    const send = vi.fn();
    Object.defineProperty(frame.contentWindow, "postMessage", {
      value: send,
    });
    act(() =>
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { __baram: BRIDGE_TAG, type: "scroll", y: 2844 },
          source: frame.contentWindow,
        }),
      ),
    );
    return {
      offsets,
      rerender: (active: boolean) =>
        view.rerender(<HtmlPreview {...props(active)} />),
      send,
    };
  }

  it("does not restore when a visible preview merely re-renders", () => {
    const { offsets, rerender, send } = renderWithInlineCallbacks();
    // 전제: 보고가 호출부의 저장소에 들어갔다. 이게 0이면 결함이 있어도 아래 단정이 통과한다.
    expect(offsets.get("t1")).toBe(2844);

    act(() => rerender(true));

    expect(send).not.toHaveBeenCalled();
  });

  it("still restores when the same callbacks come back with the preview shown again", () => {
    // 위 단정의 짝 — 렌더마다 새 콜백이어도 다시 보이게 되는 순간의 복원은 간다.
    const { rerender, send } = renderWithInlineCallbacks();

    act(() => rerender(false));
    act(() => rerender(true));

    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      { __baram: BRIDGE_TAG, type: "restore-scroll", y: 2844 },
      "*",
    );
  });
});

// §291 상한(RETENTION_CAPS.html = 2)을 넘겨 축출된 탭은 다시 열릴 때 문서를 새로 로드한다.
// 그때도 자리는 남아야 한다 — 상한은 "재로딩을 얼마나 피할 것인가"의 문제여야지 "자리를
// 잃느냐"의 문제여서는 안 된다.
describe("position outlives the component", () => {
  it("reads its position from the caller's store, not its own lifetime", () => {
    const offsets = new Map<string, number>([["t1", 640]]);
    const { container } = render(
      <HtmlPreview
        active
        filePath="/Users/me/a.html"
        getScrollY={() => offsets.get("t1") ?? 0}
        onScrollY={(y) => offsets.set("t1", y)}
      />,
    );
    const frame = container.querySelector("iframe");
    const send = vi.fn();
    Object.defineProperty(frame!.contentWindow, "postMessage", { value: send });

    // 새로 열린 문서는 로드를 마쳐야 받을 준비가 된다 — 그 사실은 문서가 알린다.
    act(() =>
      window.dispatchEvent(
        new MessageEvent("message", {
          data: loadedAt(frame!),
          source: frame!.contentWindow,
        }),
      ),
    );
    expect(send).toHaveBeenCalledWith(
      { __baram: BRIDGE_TAG, type: "restore-scroll", y: 640 },
      "*",
    );
  });

  it("writes every reported position out to the caller's store", () => {
    const offsets = new Map<string, number>();
    const { container } = render(
      <HtmlPreview
        active
        filePath="/Users/me/a.html"
        getScrollY={() => offsets.get("t1") ?? 0}
        onScrollY={(y) => offsets.set("t1", y)}
      />,
    );
    const frame = container.querySelector("iframe");
    act(() =>
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { __baram: BRIDGE_TAG, type: "scroll", y: 921 },
          source: frame!.contentWindow,
        }),
      ),
    );
    expect(offsets.get("t1")).toBe(921);
  });
});

// §291 복원은 **호스트가 프레임에 넣은 문서**에만 간다 — 마운트와 `src` 변경(저장 리로드 등)
// 뒤에 처음 뜨는, 호스트가 넣은 파일의 문서다. 페이지가 스스로 다른 문서로 가면(형제 파일로
// 가는 `baramhtml:` 링크) 그 문서도 `loaded`를 알리지만 탭의 마지막 위치는 그 문서의 것이
// 아니다. 호스트는 문서가 알려 온 URL로 가른다 — 파일이 같은지, 같다면 URL까지 같은지.
//
// 실측(macOS 26.6 WKWebView 재현기, 앱의 래퍼 CSS · sandbox · scheme · shim): a.html을 2000까지
// 내린 뒤 형제 링크로 b.html에 가면 호스트가 2000을 보내 b가 2000에 떴다 — b의 자리는 맨 위다.
// 보이는 동안의 `location.reload()`는 호스트가 아무것도 하지 않아도 WebKit이 load 직후 2000으로
// 되돌렸다. 그 load 시점의 `scrollY`는 0이었다.
describe("only a document the host put in the frame gets the tab's position back", () => {
  const SIBLING = "baramhtml://localhost/Users/me/b.html";

  function renderControlled() {
    const offsets = new Map<string, number>();
    let current = { active: true, refreshKey: 1 };
    const element = (next: typeof current) => (
      <HtmlPreview
        active={next.active}
        filePath="/Users/me/a.html"
        getScrollY={() => offsets.get("t1") ?? 0}
        onScrollY={(y) => void offsets.set("t1", y)}
        refreshKey={next.refreshKey}
      />
    );
    const view = render(element(current));
    const frame = view.container.querySelector("iframe");
    const contentWindow = frame?.contentWindow;
    if (!frame || !contentWindow) throw new Error("preview rendered no frame");
    // ‼️ 브라우저에서 `contentWindow`는 프레임이 다른 문서로 가도 같은 WindowProxy다. jsdom은
    // `src`가 바뀔 때마다 새 window 객체를 내준다 — 그대로 두면 저장 리로드 뒤의 복원이 스파이를
    // 단 적 없는 창으로 가서, 복원이 갔는데도 "안 갔다"로 읽힌다.
    Object.defineProperty(frame, "contentWindow", { get: () => contentWindow });
    const send = vi.fn();
    Object.defineProperty(contentWindow, "postMessage", { value: send });
    const post = (data: Record<string, unknown>) =>
      act(() =>
        window.dispatchEvent(
          new MessageEvent("message", {
            data: { __baram: BRIDGE_TAG, ...data },
            source: contentWindow,
          }),
        ),
      );
    /** 호스트가 넣은 URL(지금의 `src`)의 문서가 떴다 — 호스트의 로드이거나 페이지의 reload. */
    const hostDocumentLoaded = (y = 0) => post(loadedAt(frame, y));
    /** 페이지가 스스로 다른 문서로 갔다. */
    const siblingLoaded = (y = 0) => post({ type: "loaded", url: SIBLING, y });
    const set = (next: Partial<typeof current>) => {
      current = { ...current, ...next };
      act(() => view.rerender(element(current)));
    };
    // 마운트한 문서가 뜨고(저장값이 없어 복원은 건너뛴다), 사용자가 2844까지 읽었다.
    hostDocumentLoaded();
    post({ type: "scroll", y: 2844 });
    const restoreTo = (y: number) => [
      { __baram: BRIDGE_TAG, type: "restore-scroll", y },
      "*",
    ];
    return {
      frameSrc: () => frame.getAttribute("src"),
      hostDocumentLoaded,
      offsets,
      post,
      restoreTo,
      send,
      set,
      siblingLoaded,
    };
  }

  it("does not hand a document the page navigated to on its own the last position", () => {
    const { send, siblingLoaded } = renderControlled();

    siblingLoaded();

    expect(send).not.toHaveBeenCalled();
  });

  it("still hands it to the document a save reloads", () => {
    // 위 단정의 짝 — 같은 `loaded`라도 호스트가 바꾼 `src`의 문서이면 복원한다.
    const { hostDocumentLoaded, restoreTo, send, set } = renderControlled();

    set({ refreshKey: 2 });
    hostDocumentLoaded();

    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(...restoreTo(2844));
  });

  it("does not pull a page-opened document down to the old position when the tab is shown again", () => {
    // 다시 보이게 되는 순간의 복원도 같은 슬롯을 읽는다. `loaded` 경로만 막으면 탭을 한 번
    // 오가는 것만으로 b.html이 a.html의 자리로 간다.
    const { offsets, send, set, siblingLoaded } = renderControlled();

    siblingLoaded();
    set({ active: false });
    set({ active: true });

    expect(offsets.get("t1")).toBe(0);
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps the page-opened document's own position, even one reached before its load", () => {
    // 위 단정의 짝이자 `loaded`가 위치를 싣는 이유다. 실측: 느린 이미지가 load를 늦추면
    // `b.html#s4`의 앵커 위치 보고(4281)가 `loaded`보다 먼저 왔다 — `loaded`에서 슬롯을 0으로
    // 비우면 그 보고를 덮어, 다시 보일 때 복원을 건너뛰었다.
    const { offsets, post, restoreTo, send, set, siblingLoaded } =
      renderControlled();

    post({ type: "scroll", y: 4281 });
    siblingLoaded(4281);
    expect(offsets.get("t1")).toBe(4281);
    expect(send).not.toHaveBeenCalled();

    set({ active: false });
    set({ active: true });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(...restoreTo(4281));
  });

  it("does the same for a document the page opens while the preview is hidden", () => {
    // 숨은 동안에도 `loaded`를 받아 적는 이유 하나. 숨은 프레임의 스크립트도 돈다(§288).
    const { offsets, send, set, siblingLoaded } = renderControlled();

    set({ active: false });
    siblingLoaded();
    set({ active: true });

    expect(offsets.get("t1")).toBe(0);
    expect(send).not.toHaveBeenCalled();
  });

  it("takes a document whose URL or position it cannot read as another one, at the top", () => {
    // 이전 문서의 위치를 남기면 위 결함이 다시 산다. 모르는 위치는 "되돌릴 자리 없음"이다.
    const { offsets, post, send, set } = renderControlled();

    post({ type: "loaded", url: SIBLING, y: "4281" });
    expect(offsets.get("t1")).toBe(0);
    offsets.set("t1", 2844);
    post({ type: "loaded", y: 0 }); // URL 없음
    expect(offsets.get("t1")).toBe(0);

    set({ active: false });
    set({ active: true });
    expect(send).not.toHaveBeenCalled();
  });

  it("leaves the place alone when the page reloads its own document", () => {
    // `location.reload()`는 같은 URL의 문서다. load 시점의 `scrollY`는 0이지만(실측) 그것으로
    // 슬롯을 덮으면 안 된다 — 보일 때는 WebKit이 load 직후 스스로 되돌리고, 숨어 있으면 아래처럼
    // 다시 보일 때 호스트가 되돌려야 한다.
    const { hostDocumentLoaded, offsets, send } = renderControlled();

    hostDocumentLoaded(0);

    expect(offsets.get("t1")).toBe(2844);
    expect(send).not.toHaveBeenCalled();
  });

  it("puts a page that reloaded itself while hidden back where it was, when shown", () => {
    // 도착 순서("src를 바꾼 뒤 처음 온 loaded가 호스트의 문서")로 가르면 이 reload는 페이지가 연
    // 다른 문서로 읽혀 load 시점의 y로 슬롯을 덮는다. 보이는 동안 잰 reload의 load 시점 y는
    // 0이었다(숨은 동안은 재지 못했다 — 화면이 잠겨 rAF가 멈췄다).
    const { hostDocumentLoaded, restoreTo, send, set } = renderControlled();

    set({ active: false });
    hostDocumentLoaded(0);
    set({ active: true });

    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(...restoreTo(2844));
  });

  it("does not let a document the page opens before the host's reload finishes take its place", () => {
    // 저장으로 다시 로드되는 문서가 느린 자원을 기다리는 동안 사용자가 형제 링크를 누르면
    // 호스트의 문서는 `loaded`를 알리지 못하고 떠난다 — 도착 순서로 가르면 형제 문서가 그
    // 자리를 받는다.
    const { offsets, send, set, siblingLoaded } = renderControlled();

    set({ refreshKey: 2 });
    siblingLoaded();

    expect(send).not.toHaveBeenCalled();
    expect(offsets.get("t1")).toBe(0);
  });

  it("does not hand the host's URL the page's last position when the page comes back to it", () => {
    // 위 경우에서 뒤로 가기로 돌아오면 호스트의 문서가 새로 뜨며 호스트의 URL을 알린다. 그때
    // 기록은 형제 문서의 것이다 — 호스트는 그 문서를 이미 기다리지 않는다.
    const { hostDocumentLoaded, send, set, siblingLoaded } = renderControlled();

    set({ refreshKey: 2 });
    siblingLoaded(800);
    hostDocumentLoaded(0);

    expect(send).not.toHaveBeenCalled();
  });

  it("keeps the place when an earlier save's document announces itself late", () => {
    // 저장 둘이 잇따르면 앞 저장이 연 문서의 `loaded`가 뒤 저장의 `src`가 들어간 뒤에 읽힐 수
    // 있다. 같은 파일의 문서이므로, 복원 전이라 0인 그 load 시점의 y로 덮으면 안 된다.
    const { frameSrc, offsets, post, restoreTo, send, set } =
      renderControlled();

    set({ refreshKey: 2 });
    const earlier = frameSrc();
    set({ refreshKey: 3 });
    post({ type: "loaded", url: earlier, y: 0 });
    expect(offsets.get("t1")).toBe(2844);
    // 같은 파일이라 그 알림이 기다리던 복원을 가져간다(HtmlPreview.tsx의 (2) 주석).
    expect(send).toHaveBeenCalledWith(...restoreTo(2844));

    send.mockClear();
    set({ active: false });
    set({ active: true });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(...restoreTo(2844));
  });

  it("does not let the old position follow a link to the page's own file", () => {
    // 같은 파일이라도 쿼리가 다른 URL(호스트의 캐시 무효화 값이 없는 `a.html`, `?page=2`)은
    // 페이지가 새로 연 문서다 — reload나 뒤로 가기처럼 호스트의 URL 그대로가 아니다.
    const { offsets, post, send, set } = renderControlled();

    post({
      type: "loaded",
      url: "baramhtml://localhost/Users/me/a.html",
      y: 0,
    });
    expect(offsets.get("t1")).toBe(0);

    set({ active: false });
    set({ active: true });
    expect(send).not.toHaveBeenCalled();
  });

  it("still restores a save into a page that rewrote its own query", () => {
    // bridge는 보통 페이지 스크립트보다 먼저 돌지만, `<html>` · `<head>` 없이 `<body>` 앞에
    // 스크립트가 있는 문서에서는 그 스크립트가 먼저 돈다(html_preview.rs의 `injection_offset`).
    // 그 스크립트는 history.replaceState로 쿼리를 바꿀 수 있다 — WebKit은 baramhtml:에서 경로
    // 변경은 거부하고 쿼리 변경은 허용했다. 쿼리는 호스트의 캐시 무효화 값일 뿐 파일이 아니다.
    const { post, restoreTo, send, set } = renderControlled();

    set({ refreshKey: 2 });
    post({
      type: "loaded",
      url: "baramhtml://localhost/Users/me/a.html?tab=2",
      y: 0,
    });

    expect(send).toHaveBeenCalledWith(...restoreTo(2844));
  });

  it("restores a reload that finished while hidden once, when shown, and no later document", () => {
    const { hostDocumentLoaded, restoreTo, send, set, siblingLoaded } =
      renderControlled();

    set({ active: false });
    set({ refreshKey: 2 });
    hostDocumentLoaded();
    expect(send).not.toHaveBeenCalled(); // 숨은 프레임에는 보내지 않는다

    set({ active: true });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(...restoreTo(2844));

    siblingLoaded(); // 그 뒤 페이지가 형제 문서로 갔다
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("still restores the new document when the tab is shown before the host's reload finishes", () => {
    // 다시 보이는 순간의 복원은 아직 떠나는 문서로 가서 사라진다. 기다리던 문서가 그 뒤에 뜨면
    // 그 문서도 받아야 한다.
    const { hostDocumentLoaded, restoreTo, send, set } = renderControlled();

    set({ active: false });
    set({ active: true, refreshKey: 2 });
    expect(send).toHaveBeenCalledTimes(1);

    hostDocumentLoaded();
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith(...restoreTo(2844));
  });
});
