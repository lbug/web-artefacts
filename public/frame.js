// Loaded first by every artifact page (see withFrameScript in src/app.ts).
// It reports errors to the viewer and lets the user point at an element for a
// comment. It talks to the viewer only through postMessage; the page stays
// sandboxed and cannot reach the viewer or the API.
(() => {
  // ---------- live data ----------

  // Data an agent pushes with push_data arrives from the viewer, keyed by
  // channel: webArtefacts.onData(key, callback) calls back with the current
  // value at once if there is one, then on every update; webArtefacts.data(key)
  // returns the latest value. This script runs before any script of the page,
  // and values that arrive before a page registers are kept for it.
  // Opened on its own (↗ Tab), a page gets no data: there is no viewer.
  const VIEWER_ORIGINS = /*VIEWER_ORIGINS*/[]; // filled in by the server
  const values = new Map();
  const callbacks = new Map(); // key -> Set of callbacks
  // A failing callback must not stop the others; rethrown, it is reported like any page error.
  const deliver = (fn, value) => {
    try {
      fn(value);
    } catch (e) {
      setTimeout(() => { throw e; });
    }
  };
  window.webArtefacts = Object.assign(window.webArtefacts ?? {}, {
    /** Calls `callback` with the value under `key` now (if any) and on every update. Returns a function that stops it. */
    onData(key, callback) {
      if (typeof key === "function") [key, callback] = ["default", key];
      if (typeof callback !== "function") throw new TypeError("webArtefacts.onData(key, callback) needs a callback function");
      if (!callbacks.has(key)) callbacks.set(key, new Set());
      callbacks.get(key).add(callback);
      if (values.has(key)) deliver(callback, values.get(key));
      return () => void callbacks.get(key).delete(callback);
    },
    /** The latest value under `key` ("default" if omitted), or undefined. */
    data: (key = "default") => values.get(key),
  });
  // Rendered on its own for a screenshot, the page starts with the data the
  // screenshotter put there before any script ran (src/screenshots.ts).
  const seeded = window.parent === window && window.__webArtefactsData;
  if (seeded && typeof seeded === "object") for (const [key, value] of Object.entries(seeded)) values.set(key, value);
  // Only the viewer that embeds this page may feed it.
  window.addEventListener("message", (e) => {
    if (window.parent === window || e.source !== window.parent || !VIEWER_ORIGINS.includes(e.origin)) return;
    const { type, values: update } = e.data ?? {};
    if (type !== "web-artefacts:data" || !update || typeof update !== "object") return;
    for (const [key, value] of Object.entries(update)) {
      values.set(key, value);
      for (const fn of [...(callbacks.get(key) ?? [])]) deliver(fn, value);
    }
  });

  if (window.parent === window) return; // opened on its own, not in the viewer
  const send = (message) => window.parent.postMessage(message, "*");

  // ---------- errors ----------

  let reported = 0;
  const report = (message) => {
    if (reported++ < 20) send({ type: "web-artefacts:error", message: String(message).slice(0, 500) });
  };
  const where = (url, line) => (!url || url === location.href ? `line ${line}` : `${url}:${line}`);

  // Capture phase: also sees failed loads of scripts, images and styles, which do not bubble.
  window.addEventListener("error", (e) => {
    if (e instanceof ErrorEvent) {
      report(`${e.message} (${where(e.filename, e.lineno)})`);
      return;
    }
    const el = e.target;
    if (el instanceof Element) report(`Failed to load <${el.localName}> ${el.getAttribute("src") ?? el.getAttribute("href") ?? ""}`.trim());
  }, true);

  window.addEventListener("unhandledrejection", (e) => {
    const reason = e.reason instanceof Error ? `${e.reason.name}: ${e.reason.message}` : String(e.reason);
    report(`Unhandled promise rejection: ${reason}`);
  });

  document.addEventListener("securitypolicyviolation", (e) => {
    const what = e.blockedURI && e.blockedURI !== "inline" ? e.blockedURI : "inline code";
    report(`Blocked by the viewer's Content Security Policy (${e.effectiveDirective}): ${what}. Allowed are inline code and the CDNs cdnjs.cloudflare.com, cdn.jsdelivr.net, unpkg.com and esm.sh; fetch() to other hosts is not possible.`);
  });

  // ---------- links ----------

  // The sandbox has no popups and the viewer does not let the frame navigate
  // to other sites, so links would do nothing or break the preview. The
  // viewer offers to open them in a new tab instead. Same-document anchors
  // (#section) and downloads work as usual; a page that handles a click itself wins.
  window.addEventListener("click", (e) => {
    if (e.defaultPrevented || !(e.target instanceof Element)) return;
    const link = e.target.closest("a[href], area[href]");
    if (!link || link.hasAttribute("download")) return;
    let url;
    try {
      url = new URL(link.getAttribute("href"), document.baseURI);
    } catch {
      return;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") return;
    if (url.hash && url.href.split("#")[0] === location.href.split("#")[0]) return;
    e.preventDefault();
    send({ type: "web-artefacts:link", href: url.href });
  });

  // ---------- pointing at elements ----------

  // One box, drawn above the page, marks the element under the pointer (while
  // picking) or the element a comment refers to (highlight).
  let box = null;
  function mark(el) {
    if (!el) {
      box?.remove();
      box = null;
      return;
    }
    if (!box) {
      box = document.createElement("div");
      box.setAttribute("aria-hidden", "true");
    }
    const r = el.getBoundingClientRect();
    box.style.cssText = `all: initial; position: fixed; z-index: 2147483647; pointer-events: none; box-sizing: border-box;
      left: ${r.left - 2}px; top: ${r.top - 2}px; width: ${r.width + 4}px; height: ${r.height + 4}px;
      border: 2px solid #4f6bed; border-radius: 4px; background: rgb(79 107 237 / 0.12);`;
    if (!box.isConnected) document.documentElement.append(box);
  }

  function selectorFor(el) {
    const parts = [];
    for (let node = el; node && node !== document.documentElement; node = node.parentElement) {
      if (node.id && document.querySelectorAll(`#${CSS.escape(node.id)}`).length === 1) {
        parts.unshift(`#${CSS.escape(node.id)}`);
        break;
      }
      let part = node.localName;
      const same = node.parentElement ? [...node.parentElement.children].filter((c) => c.localName === node.localName) : [];
      if (same.length > 1) part += `:nth-of-type(${same.indexOf(node) + 1})`;
      parts.unshift(part);
      if (node.localName === "body") break;
    }
    return parts.join(" > ");
  }

  // A short description of the element for the agent: a container is best
  // described by its heading; otherwise its text, with separate text nodes
  // (e.g. SVG labels, which innerText runs together) joined by spaces.
  function textOf(el) {
    const heading = el.matches("h1, h2, h3, h4, h5, h6") ? null : el.querySelector("h1, h2, h3, h4, h5, h6");
    const walker = document.createTreeWalker(heading ?? el, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => (n.parentElement?.closest("script, style, template") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
    });
    const parts = [];
    for (let n = walker.nextNode(); n; n = walker.nextNode()) parts.push(n.data);
    const label = parts.join(" ").trim() || el.getAttribute("aria-label") || el.getAttribute("alt") || el.getAttribute("title") || "";
    return label.replace(/\s+/g, " ").trim().slice(0, 120);
  }

  let picking = false;
  let hovered = null;
  const pickTarget = (e) => (e.target instanceof Element && e.target !== box ? e.target : null);

  function onMove(e) {
    hovered = pickTarget(e);
    mark(hovered);
  }
  // While picking, a click selects the element instead of triggering the page.
  function onPress(e) {
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.type !== "click") return;
    const el = pickTarget(e);
    stopPicking();
    if (el) send({ type: "web-artefacts:anchor", anchor: { selector: selectorFor(el), text: textOf(el) } });
  }
  function onKey(e) {
    if (e.key !== "Escape") return;
    e.preventDefault();
    stopPicking();
    send({ type: "web-artefacts:pick-cancelled" });
  }
  const onScroll = () => hovered && mark(hovered);
  const pressEvents = ["pointerdown", "mousedown", "mouseup", "click"];

  function startPicking() {
    if (picking) return;
    picking = true;
    window.addEventListener("mousemove", onMove, true);
    for (const t of pressEvents) window.addEventListener(t, onPress, true);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("scroll", onScroll, true);
    document.documentElement.style.setProperty("cursor", "crosshair", "important");
  }
  function stopPicking() {
    if (!picking) return;
    picking = false;
    window.removeEventListener("mousemove", onMove, true);
    for (const t of pressEvents) window.removeEventListener(t, onPress, true);
    window.removeEventListener("keydown", onKey, true);
    window.removeEventListener("scroll", onScroll, true);
    document.documentElement.style.removeProperty("cursor");
    hovered = null;
    mark(null);
  }

  let highlightTimer;
  function highlight(selector) {
    let el = null;
    try {
      el = document.querySelector(selector);
    } catch {}
    send({ type: "web-artefacts:highlighted", found: !!el });
    if (!el) return;
    el.scrollIntoView({ block: "center", behavior: "smooth" });
    // Follow the element while the page scrolls to it, then fade out.
    const until = Date.now() + 1600;
    cancelAnimationFrame(highlightTimer);
    const step = () => {
      if (picking) return;
      if (Date.now() > until) return mark(null);
      mark(el);
      highlightTimer = requestAnimationFrame(step);
    };
    step();
  }

  // ---------- drawing ----------

  // The viewer draws over the frame. For a finished drawing it asks for the
  // scroll position and the element at each shape's point; to show a drawing
  // again, it scrolls the page back to where it was drawn.
  function probe(points) {
    const elements = points.map(([x, y]) => {
      const el = document.elementFromPoint(Number(x), Number(y));
      return el && el !== document.documentElement && el !== document.body ? { selector: selectorFor(el), text: textOf(el) } : null;
    });
    send({ type: "web-artefacts:probed", scroll: { x: Math.round(scrollX), y: Math.round(scrollY) }, elements });
  }

  window.addEventListener("message", (e) => {
    if (e.source !== window.parent) return;
    const { type, selector, points, x, y } = e.data ?? {};
    if (type === "web-artefacts:pick") startPicking();
    else if (type === "web-artefacts:pick-cancel") stopPicking();
    else if (type === "web-artefacts:highlight" && typeof selector === "string") highlight(selector);
    else if (type === "web-artefacts:probe" && Array.isArray(points)) probe(points.slice(0, 20));
    else if (type === "web-artefacts:scroll-to") window.scrollTo({ left: Number(x) || 0, top: Number(y) || 0, behavior: "instant" });
  });
})();
