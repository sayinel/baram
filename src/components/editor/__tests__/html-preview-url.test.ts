// §5.1 Preview URL construction for the `baramhtml:` scheme.

import { describe, expect, it, vi } from "vitest";

// The real one reaches into `window.__TAURI_INTERNALS__`. This reproduces its
// documented shape — `${protocol}://localhost/${encodeURIComponent(path)}` — so the
// origin these tests assert against is the origin the app actually gets.
vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: (path: string, protocol = "asset") =>
    `${protocol}://localhost/${encodeURIComponent(path)}`,
}));

import {
  documentMatch,
  externalUrlToOpen,
  htmlPreviewUrl,
} from "../html-preview-url";

describe("htmlPreviewUrl", () => {
  /** The bug this scheme exists to fix: a document served from one opaque URL
   *  segment has no directory for `img/a.png` to resolve against. */
  it("keeps path separators so relative references have a directory", () => {
    const url = htmlPreviewUrl("/Users/me/docs/index.html");
    expect(url).toBe("baramhtml://localhost/Users/me/docs/index.html");
    expect(new URL("img/a.png", url).href).toBe(
      "baramhtml://localhost/Users/me/docs/img/a.png",
    );
  });

  it("encodes each segment without encoding the separators", () => {
    expect(htmlPreviewUrl("/Users/me/my docs/a+b.html")).toBe(
      "baramhtml://localhost/Users/me/my%20docs/a%2Bb.html",
    );
  });

  it("encodes a '#' in a filename so it cannot start a fragment", () => {
    const url = htmlPreviewUrl("/Users/me/draft #2.html");
    expect(url).toBe("baramhtml://localhost/Users/me/draft%20%232.html");
    expect(new URL(url).hash).toBe("");
  });

  it("normalizes Windows separators and keeps the drive letter a segment", () => {
    expect(htmlPreviewUrl("C:\\Users\\me\\a.html")).toBe(
      "baramhtml://localhost/C%3A/Users/me/a.html",
    );
  });

  it("maps a Windows verbatim drive path to the same URL as a normal path", () => {
    const file = String.raw`\\?\D:\My Notes\lesson #1.html`;
    const url = htmlPreviewUrl(file, 42);
    expect(url).toBe(
      "baramhtml://localhost/D%3A/My%20Notes/lesson%20%231.html?v=42",
    );
    expect(new URL("assets/quiz.js", url).pathname).toBe(
      "/D%3A/My%20Notes/assets/quiz.js",
    );
    expect(htmlPreviewUrl("//?/d:/demo/a.html")).toBe(
      htmlPreviewUrl("d:/demo/a.html"),
    );
  });

  it("does not mistake a verbatim UNC path for a drive path", () => {
    expect(htmlPreviewUrl(String.raw`\\?\UNC\server\share\a.html`)).toBe(
      "baramhtml://localhost//%3F/UNC/server/share/a.html",
    );
  });

  it("appends the save-driven cache-buster only when there is one", () => {
    expect(htmlPreviewUrl("/a/b.html", 1712)).toBe(
      "baramhtml://localhost/a/b.html?v=1712",
    );
    expect(htmlPreviewUrl("/a/b.html", 0)).toBe(
      "baramhtml://localhost/a/b.html",
    );
    expect(htmlPreviewUrl("/a/b.html")).toBe("baramhtml://localhost/a/b.html");
  });
});

describe("externalUrlToOpen", () => {
  it("passes http and https through", () => {
    expect(externalUrlToOpen("https://example.com/a?b=1#c")).toBe(
      "https://example.com/a?b=1#c",
    );
    expect(externalUrlToOpen("http://example.com/")).toBe(
      "http://example.com/",
    );
  });

  /** The bridge runs inside the previewed document, so what arrives here is
   *  page-controlled: a page that wants the OS to run something asks for a
   *  scheme that is an instruction rather than a page. */
  it("rejects every scheme that is not http or https", () => {
    expect(externalUrlToOpen("file:///etc/passwd")).toBeNull();
    expect(externalUrlToOpen("javascript:alert(1)")).toBeNull();
    expect(externalUrlToOpen("mailto:a@b.c")).toBeNull();
    expect(
      externalUrlToOpen("baramhtml://localhost/Users/me/a.html"),
    ).toBeNull();
    expect(externalUrlToOpen("vscode://file/etc/hosts")).toBeNull();
  });

  it("rejects anything that is not a parseable absolute URL", () => {
    expect(externalUrlToOpen("not a url")).toBeNull();
    expect(externalUrlToOpen("/relative/path")).toBeNull();
    expect(externalUrlToOpen(undefined)).toBeNull();
    expect(externalUrlToOpen(null)).toBeNull();
    expect(externalUrlToOpen({ href: "https://example.com" })).toBeNull();
  });
});

// §291 The tab's place belongs to the tab's FILE. The host restores it only into the
// first document of the file it put in the frame, and tells documents apart by the URL
// each one reports. That report is page-controlled.
describe("documentMatch", () => {
  const src = htmlPreviewUrl("/Users/me/docs/index.html", 3);

  it("is the same URL for the host's document and the page reloading it", () => {
    expect(documentMatch(src, src)).toBe("url");
  });

  it("ignores the fragment, which a page changes without leaving the document", () => {
    expect(documentMatch(`${src}#section-2`, src)).toBe("url");
  });

  it("is the same file at another query: an earlier save, a rewrite, a link to itself", () => {
    // `?v=2` from an earlier save; no query at all for a link inside the page, or for a
    // page that ran history.replaceState on its query (WebKit allowed that on baramhtml:).
    expect(
      documentMatch(htmlPreviewUrl("/Users/me/docs/index.html", 2), src),
    ).toBe("file");
    expect(
      documentMatch(htmlPreviewUrl("/Users/me/docs/index.html"), src),
    ).toBe("file");
    expect(documentMatch(`${src.replace("?v=3", "?page=2")}#top`, src)).toBe(
      "file",
    );
  });

  it("is no match for another file, even beside it or one directory over", () => {
    // The pair of the three above -- the comparison does tell files apart.
    expect(
      documentMatch(htmlPreviewUrl("/Users/me/docs/other.html", 3), src),
    ).toBe("none");
    expect(documentMatch(htmlPreviewUrl("/Users/me/index.html", 3), src)).toBe(
      "none",
    );
  });

  it("compares parsed URLs, so one spelling of the same URL is the same URL", () => {
    // The parser lowercases the scheme and percent-encodes the space.
    expect(
      documentMatch(
        "BARAMHTML://localhost/Users/me/my docs/a.html?v=3",
        htmlPreviewUrl("/Users/me/my docs/a.html", 3),
      ),
    ).toBe("url");
  });

  it("is no match for a report that is not a parseable URL string", () => {
    for (const reported of [undefined, null, 3, {}, "", "not a url"]) {
      expect(documentMatch(reported, src)).toBe("none");
    }
  });
});
