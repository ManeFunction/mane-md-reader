/**
 * Runs inside the preview iframe, next to mane-md.js. The editor window sends
 * messages; this file renders them with ManeMD.mount() and reports back.
 *
 * In:  { type: "render", text, fresh }  re-render; fresh: another file, start at the top
 *      { type: "reveal", line }   scroll to the section that holds this source line
 * The page URL's ?theme= is a stylesheet, relative to the document, used instead of
 * paper.css; changing the theme loads a new page, so no old rules linger.
 * Out: { type: "ready" }          the page loaded and waits for text
 *      { type: "rendered", ms }   the last text is on the page; ms: how long it took
 *      { type: "place", line }    scrolled: the source line of the section at the top
 *      { type: "goto", line }     double-click: show this source line in the editor
 *      { type: "open-link", href } a web link was clicked
 *      { type: "key", key, shift } Ctrl/Cmd shortcut pressed while the preview had focus
 */
(function () {
  "use strict";

  /* This script runs in <head> right after the stylesheet <link>s, so the theme applies before the
     first paint. A theme is a whole stylesheet, as on its own page: it replaces paper.css. */
  const themeHref = new URLSearchParams(location.search).get("theme");
  if (themeHref) {
    const link = document.getElementById("mane-theme");
    link.href = themeHref;
    link.disabled = false;
    document.getElementById("mane-base").remove();
  }

  /* mane-md fetches its document; this name answers with the editor's text instead. */
  const BUFFER = "__mane_buffer__";
  let text = "";
  let parsed = null; // { text, result }: what mane-md got last, already rendered to HTML
  let parsedAt = 0;
  const realFetch = window.fetch.bind(window);
  window.fetch = function (url, options) {
    if (url === BUFFER) {
      return parse(text).then((done) => {
        parsed = done;
        parsedAt = performance.now();
        return new Response(done.text, { headers: { "Content-Type": "text/markdown; charset=utf-8" } });
      });
    }
    return realFetch(url, options);
  };

  /* Markdown is parsed in a worker, so a big document doesn't hold up typing: the preview
     shares a thread with the editor. Until the worker starts, or without one, it is parsed here. */
  let worker = null;
  let answer = null; // resolves the parse in progress

  function startWorker(scripts) {
    const serve = () => {
      self.onmessage = ({ data }) => {
        try {
          const colors = new Set(data.colors);
          const result = self.ManeMD.render(data.text, { isColorDeclared: (name) => colors.has(name) });
          self.postMessage({ result });
        } catch (err) {
          self.postMessage({ error: String(err) });
        }
      };
    };
    const url = URL.createObjectURL(new Blob([...scripts, `\n;(${serve})();`], { type: "text/javascript" }));
    const started = new Worker(url);
    const settle = (data) => {
      const done = answer;
      answer = null;
      if (done) done(data);
    };
    started.onmessage = (e) => settle(e.data);
    started.onerror = (e) => {
      console.error("Preview worker failed, parsing on the page instead:", e.message);
      worker = null;
      settle({});
    };
    worker = started;
  }

  Promise.all(
    ["marked.umd.js", "mane-md.js"].map((name) =>
      realFetch(`/__mane__/${name}`).then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status} for ${name}`);
        return res.text();
      })
    )
  )
    .then((scripts) => startWorker(scripts.map((script) => script + "\n;")))
    .catch((err) => console.error(err));

  /** Color names the text uses that the theme declares: the worker can't see the CSS. */
  function declaredColors(md) {
    const style = getComputedStyle(document.documentElement);
    const names = new Set(["red", "green", "gold"]); // mane-md picks these from label wording
    for (const [, name] of md.matchAll(/\{([a-z][a-z0-9-]*)\}/gi)) names.add(name.toLowerCase());
    return [...names].filter((name) => style.getPropertyValue(`--color-${name}`).trim());
  }

  async function parse(md) {
    if (!worker) return { text: md, result: null };
    const data = await new Promise((resolve) => {
      answer = resolve;
      worker.postMessage({ text: md, colors: declaredColors(md) });
    });
    return { text: md, result: data.result || null };
  }

  /* WebKitGTK's media player can't read custom schemes such as mmd://, only http(s)
     and blob: URLs. On Linux, videos and audio are fetched here and played from blobs:
     a new player waits without a src until its file is fetched, then a fresh one takes its place.
     Each file is read once per preview page: it loads again after opening a file in another folder.
     Muted autoplay videos get a copy without sound: WebKitGTK opens an audio stream even for
     a muted video, and the system can unmute that stream on its own. */
  const NEEDS_BLOBS = /Linux/.test(navigator.userAgent) && !/Android/.test(navigator.userAgent);
  const blobUrls = new Map(); // blobKey -> blob URL
  const loading = new Map(); // blobKey -> Promise<boolean>
  const blobKey = (url, silent) => (silent ? `silent ${url}` : url);

  /** The same video with its audio tracks hidden from the player; only their type codes change,
      so nothing in the file moves. Formats other than MP4/MOV and WebM come back as they are. */
  async function withoutAudio(blob) {
    const read = async (from, to) => new DataView(await blob.slice(from, to).arrayBuffer());
    const patched = (at, view) =>
      new Blob([blob.slice(0, at), view, blob.slice(at + view.byteLength)], { type: blob.type });
    const head = await read(0, 4);
    if (head.byteLength < 4) return blob;

    if (head.getUint32(0) === 0x1a45dfa3) {
      const EBML_HEAD = 12; // the longest element header: 4 bytes of id, 8 of size
      const element = (view, at) => {
        const idLength = Math.clz32(view.getUint8(at)) - 23;
        const sizeLength = Math.clz32(view.getUint8(at + idLength)) - 23;
        let id = 0;
        for (let i = 0; i < idLength; i += 1) id = id * 256 + view.getUint8(at + i);
        let size = view.getUint8(at + idLength) & (0xff >> sizeLength);
        for (let i = 1; i < sizeLength; i += 1) size = size * 256 + view.getUint8(at + idLength + i);
        return { id, body: at + idLength + sizeLength, size };
      };
      for (let at = 0; at < blob.size; ) {
        const { id, body, size } = element(await read(at, at + EBML_HEAD), 0);
        const start = at + body;
        if (id === 0x1654ae6b) {
          const tracks = await read(start, start + size);
          for (let pos = 0; pos < tracks.byteLength; ) {
            const entry = element(tracks, pos);
            const end = entry.body + entry.size;
            for (let field = entry.body; entry.id === 0xae && field < end; ) {
              const { id: name, body: value, size: length } = element(tracks, field);
              if (name === 0x83 && tracks.getUint8(value + length - 1) === 2) tracks.setUint8(pos, 0xec); // Void
              field = value + length;
            }
            pos = end;
          }
          return patched(start, tracks);
        }
        at = id === 0x18538067 ? start : start + size; // Segment: look inside
      }
      return blob;
    }

    const code = (view, at) => String.fromCharCode(...[0, 1, 2, 3].map((i) => view.getUint8(at + i)));
    const box = (view, at, end) => {
      const short = view.getUint32(at);
      const size = short === 1 ? Number(view.getBigUint64(at + 8)) : short || end - at;
      if (size < 8) throw new Error("broken MP4 box");
      return { type: code(view, at + 4), size, body: at + (short === 1 ? 16 : 8) };
    };
    const isAudio = (view, from, to) => {
      for (let at = from; at + 8 <= to; ) {
        const { type, size, body } = box(view, at, to);
        if (type === "hdlr") return code(view, body + 8) === "soun";
        if (type === "mdia") return isAudio(view, body, at + size);
        at += size;
      }
      return false;
    };
    for (let at = 0; at + 16 <= blob.size; ) {
      const { type, size } = box(await read(at, at + 16), 0, blob.size - at);
      if (type === "moov") {
        const moov = await read(at, at + size);
        for (let pos = box(moov, 0, size).body; pos + 8 <= size; ) {
          const child = box(moov, pos, size);
          if (child.type === "trak" && isAudio(moov, child.body, pos + child.size)) {
            moov.setUint32(pos + 4, 0x66726565); // "free"
          }
          pos += child.size;
        }
        return patched(at, moov);
      }
      at += size;
    }
    return blob;
  }

  function fetchBlob(url, silent) {
    const key = blobKey(url, silent);
    if (!loading.has(key)) {
      const load = realFetch(url, { cache: "no-store" })
        .then((res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
          return res.blob();
        })
        .then((blob) => (silent ? withoutAudio(blob).catch(() => blob) : blob)) // a broken file: the player decides
        .then((blob) => {
          blobUrls.set(key, URL.createObjectURL(blob));
          return true;
        })
        .catch((err) => {
          console.error(err);
          return false;
        })
        .finally(() => loading.delete(key));
      loading.set(key, load);
    }
    return loading.get(key);
  }

  const unescapeAttr = (value) =>
    value.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

  /** Media src attributes point at blobs that are already loaded; the others wait in data-mmd-src,
      so the player never sees an mmd:// address. */
  function withBlobUrls(html) {
    return html.replace(/(<(?:video|audio|source)\b[^>]*?\s)(?:data-mmd-)?src="([^"]*)"/gi, (whole, before, src) => {
      let url;
      try {
        url = new URL(unescapeAttr(src), document.baseURI).href;
      } catch {
        return whole;
      }
      if (/^(data|https?|blob):/i.test(url)) return whole;
      const key = blobKey(url, /\sclass="(?:[^"]*\s)?shot-video[\s"]/.test(before));
      return blobUrls.has(key) ? `${before}src="${blobUrls.get(key)}"` : `${before}data-mmd-src="${src}"`;
    });
  }

  /* The first loads in a new preview page can stall with no data: load them again. */
  const MAX_RETRIES = 5;
  function retryOnStall(media, listen) {
    let tries = 0;
    listen.call(media, "stalled", () => {
      if (media.readyState > 0 || tries >= MAX_RETRIES) return;
      tries += 1;
      setTimeout(() => {
        if (!media.isConnected || media.readyState > 0) return;
        media.load();
        startIfVisible(media);
      }, 300 * tries);
    });
  }

  /* Autoplay videos (mane-md's .shot-video) play while on screen and not paused by a click. */
  function startIfVisible(media) {
    if (!media.classList.contains("shot-video") || media.dataset.userPaused === "1") return;
    const box = media.getBoundingClientRect();
    if (box.bottom > 0 && box.top < window.innerHeight) media.play().catch(() => {});
  }

  /* ——— Patching ———
   * mane-md rebuilds the whole #content on every render. Here its new HTML is compared with
   * the previous one, and only the nodes that differ change on the page: images stay decoded,
   * videos keep playing, open spoilers stay open. The comparison is between two inert trees
   * of the source HTML, because the page itself changes as it runs (blob URLs, sizes, classes).
   */
  const MEDIA = "video, audio";
  const HTML_NS = "http://www.w3.org/1999/xhtml";
  let content = null;
  let source = null; // the inert tree now on the page

  const isMedia = (node) => node.nodeType === 1 && node.matches(MEDIA);

  /** A live copy of an inert node, for insertion into `parent`. */
  function toLive(node, parent) {
    if (NEEDS_BLOBS && node.nodeType === 1 && (isMedia(node) || node.querySelector(MEDIA))) {
      const holder = parent.cloneNode(false); // the same tag, so <tr> or <li> parse as such
      Object.getOwnPropertyDescriptor(Element.prototype, "innerHTML").set.call(holder, withBlobUrls(node.outerHTML));
      return holder.firstChild;
    }
    return document.importNode(node, true);
  }

  /** Same alert blocks as mane-md-page.js makes, built before the comparison. */
  function wrapAlerts(tree) {
    tree.querySelectorAll(":is(h2, h3, h4, h5, h6).is-alert").forEach((heading) => {
      const wrap = tree.ownerDocument.createElement("section");
      wrap.className = "alert-block";
      wrap.setAttribute("aria-label", "Alert");
      heading.parentNode.insertBefore(wrap, heading);
      wrap.appendChild(heading);
      let node = wrap.nextSibling;
      while (node) {
        if (node.nodeType === 1) {
          if (node.tagName === "HR") break;
          if (/^H[1-6]$/.test(node.tagName) && node.tagName <= heading.tagName) break;
          if (node.classList.contains("alert-block")) break;
        }
        const next = node.nextSibling;
        wrap.appendChild(node);
        node = next;
      }
    });
  }

  function patchContent(html) {
    const template = document.createElement("template");
    template.innerHTML = html;
    const next = template.content;
    wrapAlerts(next);
    if (source) patchChildren(content, source, next);
    else content.replaceChildren(...[...next.childNodes].map((node) => toLive(node, content)));
    source = next;
  }

  /** Makes the children of `live`, now showing `before`, show `after`. */
  function patchChildren(live, before, after) {
    const olds = [...before.childNodes];
    const news = [...after.childNodes];
    const nodes = [...live.childNodes];
    if (nodes.length !== olds.length) {
      live.replaceChildren(...news.map((node) => toLive(node, live)));
      return;
    }
    let start = 0;
    let oldEnd = olds.length;
    let newEnd = news.length;
    while (start < oldEnd && start < newEnd && olds[start].isEqualNode(news[start])) start += 1;
    while (oldEnd > start && newEnd > start && olds[oldEnd - 1].isEqualNode(news[newEnd - 1])) {
      oldEnd -= 1;
      newEnd -= 1;
    }

    /* Old nodes [from, to) become new nodes [newFrom, newTo): in pairs, then the leftovers. */
    const patchGap = (from, to, newFrom, newTo) => {
      const anchor = nodes[to] || null;
      while (from < to && newFrom < newTo) patchNode(nodes[from], olds[from++], news[newFrom++]);
      while (from < to) nodes[from++].remove();
      while (newFrom < newTo) live.insertBefore(toLive(news[newFrom++], live), anchor);
    };

    /* Between the equal ends, unchanged elements are kept in place and split the rest into gaps. */
    const places = new Map();
    if (oldEnd - start > 1 && newEnd - start > 1) {
      for (let i = start; i < oldEnd; i += 1) {
        if (olds[i].nodeType !== 1) continue;
        const key = olds[i].outerHTML;
        if (!places.has(key)) places.set(key, []);
        places.get(key).push(i);
      }
    }
    let from = start;
    let newFrom = start;
    if (places.size) {
      for (let j = start; j < newEnd; j += 1) {
        if (news[j].nodeType !== 1) continue;
        const at = (places.get(news[j].outerHTML) || []).find((i) => i >= from);
        if (at === undefined) continue;
        patchGap(from, at, newFrom, j);
        from = at + 1;
        newFrom = j + 1;
      }
    }
    patchGap(from, oldEnd, newFrom, newEnd);
  }

  function patchNode(live, before, after) {
    if (before.isEqualNode(after)) return;
    if (before.nodeType === 3 && after.nodeType === 3) {
      live.nodeValue = after.nodeValue;
      return;
    }
    const patchable =
      before.nodeType === 1 &&
      after.nodeType === 1 &&
      before.tagName === after.tagName &&
      before.namespaceURI === HTML_NS &&
      after.namespaceURI === HTML_NS &&
      /* A player with another source is a new player. */
      !(isMedia(before) &&
        (before.getAttribute("src") !== after.getAttribute("src") || before.innerHTML !== after.innerHTML));
    if (!patchable) {
      live.replaceWith(toLive(after, live.parentNode));
      return;
    }
    for (const { name } of [...before.attributes]) {
      if (!after.hasAttribute(name)) live.removeAttribute(name);
    }
    for (const { name, value } of [...after.attributes]) {
      if (before.getAttribute(name) !== value) live.setAttribute(name, value);
    }
    if (!isMedia(before)) patchChildren(live, before, after);
  }

  /* ——— mane-md's page code, on a page that keeps its nodes ———
   * It sets up every image, video and alert after each render. Nodes that stayed on the page
   * are set up already: images and alerts are hidden from it, and videos ignore the listeners
   * it adds again (it must still see them, to watch which ones are on screen).
   */
  const ready = new WeakSet();

  function hookContent(el) {
    if (content === el) return;
    content = el;
    source = null;
    const innerHTML = Object.getOwnPropertyDescriptor(Element.prototype, "innerHTML");
    Object.defineProperty(el, "innerHTML", {
      configurable: true,
      get: () => innerHTML.get.call(el),
      set: (html) => patchContent(String(html)),
    });
    el.querySelectorAll = (selector) =>
      [...Element.prototype.querySelectorAll.call(el, selector)].filter((node) => {
        if (node.tagName === "IMG") return !ready.has(node);
        if (/^H[2-6]$/.test(node.tagName)) return !(node.parentNode.className === "alert-block");
        return true;
      });
    el.addEventListener("error", (e) => broken.add(e.target), true);
  }

  /** The table of contents is rebuilt only when its entries change. */
  let tocKey = null;
  let tocSame = false;
  function hookToc(el, outline) {
    const key = JSON.stringify(outline.map(({ level, id, text, alert }) => [level, id, text, alert]));
    tocSame = key === tocKey;
    tocKey = key;
    if (!el || Object.hasOwn(el, "innerHTML")) return;
    const innerHTML = Object.getOwnPropertyDescriptor(Element.prototype, "innerHTML");
    Object.defineProperty(el, "innerHTML", {
      configurable: true,
      get: () => innerHTML.get.call(el),
      set: (html) => {
        if (!tocSame) innerHTML.set.call(el, html);
      },
    });
    el.appendChild = (node) => (tocSame ? node : Element.prototype.appendChild.call(el, node));
  }

  let shown = { text: null, outline: [] }; // what the page shows now
  const createPage = window.ManeMDPage;
  window.ManeMDPage = (core) =>
    createPage({
      ...core,
      render(raw) {
        const result = parsed.result || core.render(raw);
        shown = { text: parsed.text, outline: result.outline };
        hookContent(document.getElementById("content"));
        hookToc(document.getElementById("toc"), result.outline);
        return result;
      },
    });

  /** After a render: new media is marked as set up and gets its file. */
  function setUpNewMedia() {
    if (!content) return;
    Element.prototype.querySelectorAll.call(content, "img, video, audio").forEach((el) => {
      if (ready.has(el)) return;
      ready.add(el);
      if (el.tagName === "IMG") return;
      el.addEventListener = () => {};
      if (!NEEDS_BLOBS) return;
      const listen = EventTarget.prototype.addEventListener;
      if (el.querySelector("[data-mmd-src]") || el.dataset.mmdSrc) loadMedia(el);
      else if ((el.currentSrc || el.src).startsWith("blob:")) retryOnStall(el, listen);
    });
  }

  let mediaTimer;
  function loadMedia(el) {
    const urls = [el, ...el.querySelectorAll("source")]
      .filter((node) => node.dataset.mmdSrc)
      .map((node) => new URL(node.dataset.mmdSrc, document.baseURI).href);
    const silent = el.classList.contains("shot-video");
    Promise.all(urls.map((url) => fetchBlob(url, silent))).then((results) => {
      if (!el.isConnected) return;
      if (!results.some(Boolean)) {
        broken.add(el);
        return;
      }
      const holder = document.createElement("div");
      holder.innerHTML = withBlobUrls(el.outerHTML);
      el.replaceWith(holder.firstChild);
      clearTimeout(mediaTimer); // files often arrive together
      mediaTimer = setTimeout(() => render(true), 50);
    });
  }

  /* Files that failed to load may appear later: tried again while editing, not on every key. */
  const broken = new Set();
  const RETRY_BROKEN = 2000;
  let lastRetry = 0;
  function retryBroken() {
    if (!broken.size || performance.now() - lastRetry < RETRY_BROKEN) return;
    lastRetry = performance.now();
    const list = [...broken];
    broken.clear();
    list.forEach((el) => {
      if (!el.isConnected) return;
      if (el.tagName === "IMG") el.src = el.getAttribute("src");
      else if (NEEDS_BLOBS && isMedia(el) && (el.dataset.mmdSrc || el.querySelector("[data-mmd-src]"))) loadMedia(el);
    });
  }

  const post = (msg) => window.parent.postMessage(msg, "*");

  /* One render at a time; text that arrives meanwhile renders right after. */
  let busy = false;
  let again = false; // render once more, even with the same text
  let revealLine = null; // a reveal that waits for its text to be on the page
  async function render(force = false) {
    if (busy) {
      again = again || force;
      return;
    }
    busy = true;
    let ms = 0; // time taken on this thread
    try {
      let target;
      do {
        target = text;
        again = false;
        if (force || target !== shown.text) {
          await window.ManeMD.mount({ src: BUFFER });
          setUpNewMedia();
          void document.body.offsetHeight; // layout is part of the cost
          ms = performance.now() - parsedAt;
        }
        retryBroken();
        force = again;
      } while (again || text !== target);
    } catch (err) {
      console.error(err);
    } finally {
      busy = false;
    }
    if (revealLine !== null) reveal(revealLine);
    post({ type: "rendered", ms });
  }

  /* Scrolls only when the caret enters another section, so reading the preview
     while typing in one section doesn't keep pulling it back. */
  let shownId;
  function reveal(line) {
    if (busy || shown.text !== text) {
      revealLine = line;
      return;
    }
    revealLine = null;
    let target = null;
    for (const entry of shown.outline) {
      if (entry.line <= line) target = entry;
      else break;
    }
    const id = target ? target.id : "";
    if (id === shownId) return;
    shownId = id;
    const el = id && document.getElementById(id);
    if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
    else window.scrollTo({ top: 0, behavior: "smooth" });
  }

  window.addEventListener("message", (e) => {
    if (e.source !== window.parent || !e.data) return;
    const msg = e.data;
    if (msg.type === "render") {
      text = String(msg.text);
      if (msg.fresh) {
        shownId = undefined;
        source = null; // nothing of the previous file stays
        shown = { text: null, outline: [] };
        window.scrollTo(0, 0);
      }
      render();
    } else if (msg.type === "reveal") {
      reveal(Number(msg.line) || 0);
    }
  });

  document.addEventListener(
    "click",
    (e) => {
      const a = e.target.closest && e.target.closest("a[href]");
      if (!a) return;
      const href = a.getAttribute("href");
      if (href.startsWith("#")) return;
      e.preventDefault();
      if (/^(https?:|mailto:)/i.test(href)) post({ type: "open-link", href });
    },
    true
  );

  /* Double-click: the editor jumps to the heading of the clicked section. */
  document.addEventListener("dblclick", (e) => post({ type: "goto", line: lineAt(e.clientY) }));

  let placeTimer;
  window.addEventListener(
    "scroll",
    () => {
      clearTimeout(placeTimer);
      placeTimer = setTimeout(() => post({ type: "place", line: lineAt(window.innerHeight * 0.15) }), 150);
    },
    { passive: true }
  );

  /** Source line of the section at this height of the window. */
  function lineAt(y) {
    let line = 0;
    for (const entry of shown.outline) {
      const el = document.getElementById(entry.id);
      if (el && el.getBoundingClientRect().top <= y) line = entry.line;
    }
    return line;
  }

  document.addEventListener("keydown", (e) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    const key = e.key.toLowerCase();
    if (key === "s" || key === "o" || key === "n" || key === "r") {
      e.preventDefault();
      post({ type: "key", key, shift: e.shiftKey });
    }
  });

  document.addEventListener("DOMContentLoaded", () => post({ type: "ready" }));
})();
