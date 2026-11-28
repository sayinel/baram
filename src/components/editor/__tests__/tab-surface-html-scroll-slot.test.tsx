import type { RetainedEntry } from "../../../hooks/use-retained-tabs";

// §291 HTML 탭의 세로 위치는 **프레임 문서 하나**에서만 온다.
//
// HTML 프리뷰의 세로 스크롤은 opaque-origin 프레임 문서 안에 있고, HtmlPreview가 bridge로
// 받아 탭의 슬롯(맨 `tabId`)에 적는다. 래퍼 `.editor-area-scroll.html-preview-scroll`은
// `overflow: auto hidden`이라 **가로로만** 스크롤한다 — 줌이 1보다 크면 확대된 프레임을 옆으로
// 보는 데 쓴다. 그 래퍼의 scrollTop은 늘 0이다.
//
// 실측(macOS 26.6 WKWebView 재현기 — 앱의 래퍼 CSS · sandbox · scheme · shim, 줌 1.5): 문서를 2000까지
// 내린 뒤 트랙패드로 가로 스크롤 한 번 하자 래퍼 scroll 이벤트가 슬롯을 0으로 덮었고, 이어진
// 저장 리로드에서 문서가 맨 위에 떴다(가로 스크롤 없이는 2000). 활성화 때 슬롯 값을 래퍼
// scrollTop에 쓰면 scrollHeight = clientHeight = 700이라 0으로 잘렸다.
import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: (path: string, protocol = "asset") =>
    `${protocol}://localhost/${encodeURIComponent(path)}`,
  invoke: vi.fn().mockResolvedValue(null),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("../SourceCodeEditor", () => ({
  SourceCodeEditor: () => <div data-code="" />,
}));

import { useEditorStore } from "../../../stores/editor/editor";
import { useFileStore } from "../../../stores/file/file";
import { BRIDGE_TAG } from "../html-preview-url";
import { createTabSurfaceRenderers } from "../tab-surface-renderers";
import { TabSurface } from "../TabSurface";

const scrollOffsets = { current: new Map<string, number>() };

const renderers = createTabSurfaceRenderers({
  codeLanguageFor: () => undefined,
  getSourceBuffer: () => "",
  hasSourceBuffer: () => true,
  markDirty: vi.fn(),
  markSourceEdited: vi.fn(),
  onPdfFindApiChange: vi.fn(),
  onTogglePdfFind: vi.fn(),
  pdfFindOpen: false,
  pluginIdFor: () => "",
  scrollOffsets,
  setSourceBuffer: vi.fn(),
  sourceCursorOffsetFor: () => 0,
});

const HTML_PATH = "/v/a.html";

function tab(id: string, filePath: string) {
  return {
    contextId: "c",
    filePath,
    id,
    isDirty: false,
    isPinned: false,
    title: filePath,
  };
}

beforeEach(() => {
  scrollOffsets.current.clear();
  useEditorStore.setState({
    activeTabId: "h1",
    mruOrder: ["h1", "p1"],
    tabs: [tab("h1", HTML_PATH), tab("p1", "/v/a.pdf")],
  });
});

function renderSurface(entry: RetainedEntry) {
  const { container } = render(
    <TabSurface
      active
      entry={entry}
      renderers={
        // PDF 쪽은 표면 내용이 이 시험의 관심사가 아니다 — 래퍼만 있으면 된다.
        entry.kind === "pdf" ? { ...renderers, pdf: () => null } : renderers
      }
      scrollOffsets={scrollOffsets}
    />,
  );
  const wrapper = container.querySelector<HTMLElement>(".editor-area-scroll");
  if (!wrapper) throw new Error("no wrapper");
  return { container, wrapper };
}

/** 사용자가 확대된 프레임을 옆으로 민다 — 래퍼의 scrollLeft만 바뀐다. */
function scrollSideways(wrapper: HTMLElement) {
  act(() => {
    wrapper.scrollLeft = 150;
    wrapper.dispatchEvent(new Event("scroll"));
  });
}

describe("the zoomed html wrapper scrolling sideways", () => {
  function renderHtml() {
    const { container, wrapper } = renderSurface({ kind: "html", tabId: "h1" });
    const frame = container.querySelector("iframe");
    const contentWindow = frame?.contentWindow;
    if (!frame || !contentWindow) throw new Error("no preview frame");
    // ‼️ 브라우저의 `contentWindow`는 저장 리로드를 넘어 같은 WindowProxy다. jsdom은 `src`가
    // 바뀔 때마다 새 window를 내주므로, 고정하지 않으면 리로드 뒤의 복원을 놓친다.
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
    /** 호스트가 넣은 문서(지금의 `src`)가 떴다 — bridge는 문서가 로드된 URL을 싣는다. */
    const hostDocumentLoaded = () =>
      post({ type: "loaded", url: frame.getAttribute("src"), y: 0 });
    hostDocumentLoaded();
    post({ type: "scroll", y: 2844 });
    return { hostDocumentLoaded, send, wrapper };
  }

  it("leaves the frame's vertical position in the tab's slot", () => {
    const { wrapper } = renderHtml();
    // 전제: bridge가 슬롯에 적었다. 이게 아니면 아래 단정은 결함이 있어도 통과한다.
    expect(scrollOffsets.current.get("h1")).toBe(2844);

    scrollSideways(wrapper);

    expect(scrollOffsets.current.get("h1")).toBe(2844);
  });

  it("so a save after it still lands the document where the reader was", () => {
    // 사용자가 보는 결과물 — 저장 리로드로 뜬 문서가 받는 복원.
    const { hostDocumentLoaded, send, wrapper } = renderHtml();
    scrollSideways(wrapper);

    act(() => useFileStore.getState().updateLastSaveMtime(HTML_PATH, 1, null));
    hostDocumentLoaded();

    expect(send).toHaveBeenCalledWith(
      { __baram: BRIDGE_TAG, type: "restore-scroll", y: 2844 },
      "*",
    );
  });

  it("is a scroll event this fixture does deliver — a pdf wrapper records it", () => {
    // 위 단정들의 짝. 래퍼 scroll이 기록 경로에 닿지 않는 픽스처라면 html 쪽 단정은 아무것도
    // 증명하지 않는다. PDF는 래퍼 자신이 세로로 스크롤하므로 그 scrollTop을 적는 것이 옳다.
    const { wrapper } = renderSurface({ kind: "pdf", tabId: "p1" });
    act(() => {
      wrapper.scrollTop = 300;
      wrapper.dispatchEvent(new Event("scroll"));
    });
    expect(scrollOffsets.current.get("p1")).toBe(300);
  });
});

// 활성화 때 슬롯을 "래퍼 scrollTop"으로 되돌리려 하면, html 래퍼는 세로로 넘칠 것이 없어 0으로
// 잘린다. 그러면 use-tab-scroll-memory의 대기가 풀리지 않아 ResizeObserver가 활성 구간 내내
// 자식 크기가 바뀔 때마다 같은 값을 다시 쓴다.
describe("activating an html tab", () => {
  const writes = new Map<Element, number[]>();
  const observers: unknown[] = [];
  const native = Object.getOwnPropertyDescriptor(
    Element.prototype,
    "scrollTop",
  );

  beforeEach(() => {
    writes.clear();
    observers.length = 0;
    // 실제 엔진처럼 scrollHeight로 자른다. html 래퍼는 실측대로 넘칠 것이 없다(0으로 잘림).
    Object.defineProperty(Element.prototype, "scrollTop", {
      configurable: true,
      get(this: Element) {
        return native?.get?.call(this) as number;
      },
      set(this: Element, n: number) {
        writes.set(this, [...(writes.get(this) ?? []), n]);
        const max = this.classList.contains("html-preview-scroll") ? 0 : n;
        native?.set?.call(this, Math.min(n, max));
      },
    });
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor() {
          observers.push(this);
        }
        disconnect() {
          /* 개수만 센다 */
        }
        observe() {
          /* 개수만 센다 */
        }
        unobserve() {
          /* 개수만 센다 */
        }
      },
    );
  });

  afterEach(() => {
    if (native) Object.defineProperty(Element.prototype, "scrollTop", native);
    vi.unstubAllGlobals();
  });

  it("does not write the frame's position into the wrapper, nor arm an observer for it", () => {
    scrollOffsets.current.set("h1", 2844);
    const { wrapper } = renderSurface({ kind: "html", tabId: "h1" });

    expect(writes.get(wrapper)).toBeUndefined();
    expect(observers).toHaveLength(0);
  });

  it("while a pdf tab's wrapper does get its own position back", () => {
    // 위 단정의 짝 — 이 스파이가 활성화 복원의 쓰기를 실제로 잡는다.
    scrollOffsets.current.set("p1", 2844);
    const { wrapper } = renderSurface({ kind: "pdf", tabId: "p1" });

    expect(writes.get(wrapper)).toEqual([2844]);
    expect(wrapper.scrollTop).toBe(2844);
  });
});
