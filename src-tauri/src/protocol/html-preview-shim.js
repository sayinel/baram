// Baram HTML preview bridge (§5.1). Injected by the `baramhtml:` URI scheme
// handler (html_preview.rs) into every HTML document the preview serves.
//
// The preview frame is sandboxed WITHOUT allow-same-origin, so it sits in an
// opaque origin: the host cannot reach into this document, and this document's
// key/wheel events never reach the host's window listeners. Everything the
// preview needs therefore travels over postMessage -- and nothing else does.
// The host re-validates every message; treat nothing sent from here as trusted.
//
// ASCII ONLY. The handler serves `text/html` with no charset so the document's
// own <meta charset> still decides, and this text is spliced in as raw bytes --
// a non-ASCII byte here would be mojibake in a EUC-KR or Shift_JIS document.
(function () {
  "use strict";

  var TAG = "baram:html-preview";

  function post(message) {
    message.__baram = TAG;
    try {
      window.parent.postMessage(message, "*");
    } catch (err) {
      /* no parent to bridge to -- document opened standalone */
    }
  }

  // --- external links ------------------------------------------------------
  // http/https anchors leave through the host's system opener instead of
  // navigating this frame: remote content must never load inside the preview.
  // Every other scheme keeps its default behaviour untouched -- fragments and
  // `baramhtml:` links to sibling files are how in-document and page-to-page
  // navigation already work, and taking those over would break them.

  function anchorFor(node) {
    for (var el = node; el; el = el.parentNode) {
      if (el.nodeType === 1 && String(el.tagName).toLowerCase() === "a") {
        // getAttribute, not .href: on an SVG <a> the property is an
        // SVGAnimatedString rather than the resolved URL string.
        return el.getAttribute("href") === null ? null : el;
      }
    }
    return null;
  }

  function externalUrl(rawHref) {
    // Leading/trailing whitespace is stripped before a browser parses an href, so
    // strip it here too -- otherwise " //example.com" misses the check below and
    // resolves to a `baramhtml:` URL that can only 403.
    var href = String(rawHref).trim();
    var url;
    try {
      // A protocol-relative `//host/path` means "the network, over whatever scheme
      // this page came in on" -- but this page came in over `baramhtml:`, where
      // resolving it that way produces a URL the handler can only 403. The author
      // meant the network, so read it as https.
      url =
        href.slice(0, 2) === "//"
          ? new URL("https:" + href)
          : new URL(href, document.baseURI);
    } catch (err) {
      return null;
    }
    // Windows maps the local preview scheme to this HTTP origin. Keep
    // resolved fragments and sibling files inside the sandbox. Never use
    // document.baseURI as the trust boundary: a page can supply <base>.
    if (
      url.origin === "http://baramhtml.localhost" &&
      new URL(window.location.href).origin === url.origin
    ) {
      return null;
    }
    return url.protocol === "http:" || url.protocol === "https:"
      ? url.href
      : null;
  }

  document.addEventListener(
    "click",
    function (event) {
      if (event.defaultPrevented || event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) {
        return;
      }
      var anchor = anchorFor(event.target);
      if (!anchor) return;
      var url = externalUrl(anchor.getAttribute("href"));
      if (!url) return;
      event.preventDefault();
      post({ type: "open-external", url: url });
    },
    true,
  );

  var nativeOpen = window.open;
  window.open = function (href) {
    var url = href == null ? null : externalUrl(String(href));
    if (url) {
      post({ type: "open-external", url: url });
      return null;
    }
    return nativeOpen.apply(window, arguments);
  };

  // --- zoom input ----------------------------------------------------------
  // Input only. The host's zoom shortcuts listen on ITS window, which these
  // keystrokes stop reaching the moment focus lands inside this frame, so they are
  // forwarded -- but the host then paints by scaling the frame from the outside and
  // never sends a level back. Restyling the document instead (`zoom` on the root)
  // was the first cut and it made every step read as less than it was: shrinking the
  // layout viewport just reflows a fluid page to fill the frame again.

  // The same modifier test as the host's use-zoom.ts: the platform's own
  // modifier only, Cmd on macOS and Ctrl elsewhere. On macOS Ctrl+- is Back, not
  // Zoom Out, so taking Ctrl there would make the preview disagree with the host.
  document.addEventListener(
    "keydown",
    function (event) {
      var mac = navigator.platform.indexOf("Mac") !== -1;
      if (!(mac ? event.metaKey : event.ctrlKey) || event.altKey) return;
      var action = null;
      if (event.key === "=" || event.key === "+") action = "in";
      else if (event.key === "-" || event.key === "_") action = "out";
      else if (event.key === "0") action = "reset";
      if (!action) return;
      event.preventDefault();
      post({ type: "zoom", action: action, delta: 0 });
    },
    true,
  );

  window.addEventListener(
    "wheel",
    function (event) {
      if (!event.ctrlKey) return;
      event.preventDefault();
      post({ type: "zoom", action: "delta", delta: event.deltaY });
    },
    { capture: true, passive: false },
  );

  // --- scroll position -----------------------------------------------------
  // The one thing this frame takes FROM the host.
  //
  // The preview's vertical scroll lives in THIS document -- the host's wrapper is
  // `overflow: auto hidden` -- and the host cannot read or write it, because this is an
  // opaque origin. So when the host keeps the surface mounted across tab switches and
  // hides it, the reader's place was lost in the app anyway. (A WKWebView harness with
  // the app's wrapper, sandbox and scheme kept it across `display:none`, so "hiding
  // destroys this document's layout box" is unconfirmed as the mechanism.) The position
  // has to travel over the bridge or not at all.
  //
  // Reports are coalesced to one per frame: a scroll fires this handler far more often
  // than the host needs, and every extra message is a structured clone across a process
  // boundary.

  var pending = false;
  window.addEventListener(
    "scroll",
    function () {
      if (pending) return;
      pending = true;
      var raf =
        window.requestAnimationFrame ||
        function (fn) {
          return setTimeout(fn, 0);
        };
      raf(function () {
        pending = false;
        post({ type: "scroll", y: window.scrollY });
      });
    },
    { capture: true, passive: true },
  );

  // A NEW document is the other moment the reader's place is lost (the host hands it
  // back when the frame is shown again, too) -- the host's tab was evicted and
  // reopened, or the file was saved and reloaded -- and this is how the host learns
  // that one has finished loading. The frame element's own `load` cannot tell a new
  // document from a jump inside this one: WKWebView fires it again on every
  // same-document `#fragment` navigation, and a host that restored on it pulled every
  // jump after the first back to where the first one landed. Measured on macOS 26.6
  // in a WKWebView whose WKURLSchemeHandler served the parent and a
  // sandbox="allow-scripts" frame over `baramhtml:`, with this shim file spliced in:
  // six jumps fired `load` on the element six times, and this listener once, at the
  // document's own load.
  //
  // It fires for ANY new document in this frame, including one the page navigated to on
  // its own (a `baramhtml:` link to a sibling file, `location.reload()`), so it says
  // which document this is: `url`, the URL it was loaded from. The host hands the tab's
  // last position only to the first document of the file it put here itself (see
  // `documentMatch` in html-preview-url.ts). A document of another file gets nothing --
  // that position belongs to the previous one -- and the host takes this document's own
  // position from `y` instead. `y` has to travel HERE: a document whose load waits on a
  // slow image scrolls to its `#fragment` and reports that before `load`. Measured in the
  // same kind of WKWebView harness, with one image held back 600 ms: the report for
  // `b.html#s4` arrived about 600 ms ahead of this message, and a host that reset the
  // position on this message threw that report away.
  //
  // `url` is read now, while this bridge runs, not at `load`: by `load` the page's own
  // scripts may have rewritten it with history.replaceState. The host tells files apart
  // by the URL without query and fragment. In the WKWebView harness above a `baramhtml:`
  // page could not change its path (SecurityError) but could change its query, which the
  // host still reads as the same file; the HTML spec lets an http(s) page change its path
  // too, and the Windows origin is http. html_preview.rs places this bridge ahead of the
  // page's scripts in the usual document (`injection_offset`), but a script that comes
  // before the first `<html>`, `<head>` or `<body>` tag runs first.
  var loadedFrom = String(window.location.href);
  window.addEventListener("load", function () {
    post({ type: "loaded", url: loadedFrom, y: window.scrollY });
  });

  // The ONLY instruction accepted from the host. The sender is checked by window
  // identity, not origin: every sandboxed frame reports its origin as the string
  // "null", so an origin check would let a nested frame inside this document drive the
  // scroll. `window.parent` cannot be forged by page content.
  //
  // A document that loses this bridge (`document.write` replacing the document
  // mid-parse) loses input forwarding, its links, and now its scroll restore -- but
  // zoom keeps working, because zoom never depended on it.
  window.addEventListener("message", function (event) {
    if (event.source !== window.parent) return;
    var data = event.data;
    if (!data || typeof data !== "object") return;
    if (data.__baram !== TAG) return;
    if (data.type !== "restore-scroll") return;
    if (typeof data.y !== "number") return;
    // ‼️ `behavior: "instant"` is not decoration. A document that declares
    // `html { scroll-behavior: smooth }` turns a plain scrollTo into an ANIMATION, and an
    // animation started at the moment this frame is shown again -- its layout box only just
    // re-established -- lands back at the top. One previewed file did exactly that while
    // every other one restored fine; the CSS was the only difference between them.
    // Restoring a position is not travelling to it, so it must never animate, whatever the
    // document declared. The two-argument form is the fallback for engines without the
    // options overload, where nothing overrides the declaration anyway.
    try {
      window.scrollTo({ behavior: "instant", left: 0, top: data.y });
    } catch (err) {
      window.scrollTo(0, data.y);
    }
  });
})();
