/**
 * Runs inside the preview iframe, next to mane-md.js. The editor window sends
 * messages; this file renders them with ManeMD.mount() and reports back.
 *
 * In:  { type: "render", text, fresh }  re-render; fresh: another file, start at the top
 *      { type: "reveal", line }   scroll to the section that holds this source line
 * The page URL's ?theme= is a stylesheet, relative to the document, used instead of
 * terminal.css; changing the theme loads a new page, so no old rules linger.
 * Out: { type: "ready" }          the page loaded and waits for text
 *      { type: "goto", line }     double-click: show this source line in the editor
 *      { type: "open-link", href } a web link was clicked
 *      { type: "key", key, shift } Ctrl/Cmd shortcut pressed while the preview had focus
 */
(function () {
  "use strict";

  /* This script runs in <head> right after the stylesheet <link>s, so the theme applies before the
     first paint. A theme is a whole stylesheet, as on its own page: it replaces terminal.css. */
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
  const realFetch = window.fetch.bind(window);
  window.fetch = function (url, options) {
    if (url === BUFFER) {
      return Promise.resolve(
        new Response(text, { headers: { "Content-Type": "text/markdown; charset=utf-8" } })
      );
    }
    return realFetch(url, options);
  };

  /* WebKitGTK's media player can't read custom schemes such as mmd://, only http(s)
     and blob: URLs. On Linux, videos and audio are fetched here and played from blobs:
     the first render fetches them, then renders again with blob URLs written into the HTML.
     Each file is read once per preview page: it loads again after opening a file in another folder. */
  const NEEDS_BLOBS = /Linux/.test(navigator.userAgent) && !/Android/.test(navigator.userAgent);
  const blobUrls = new Map(); // absolute URL -> blob URL
  const loading = new Map(); // absolute URL -> Promise<boolean>

  function fetchBlob(url) {
    if (!loading.has(url)) {
      const load = realFetch(url, { cache: "no-store" })
        .then((res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
          return res.blob();
        })
        .then((blob) => {
          blobUrls.set(url, URL.createObjectURL(blob));
          return true;
        })
        .catch((err) => {
          console.error(err);
          return false;
        })
        .finally(() => loading.delete(url));
      loading.set(url, load);
    }
    return loading.get(url);
  }

  const unescapeAttr = (value) =>
    value.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

  /** Media src attributes in rendered HTML point at blobs that are already loaded. */
  function withBlobUrls(html) {
    return html.replace(/(<(?:video|audio|source)\b[^>]*?\ssrc=")([^"]*)(")/gi, (whole, before, src, after) => {
      let url;
      try {
        url = new URL(unescapeAttr(src), document.baseURI).href;
      } catch {
        return whole;
      }
      return blobUrls.has(url) ? before + blobUrls.get(url) + after : whole;
    });
  }

  /* mane-md writes the document with #content.innerHTML = html: blob URLs go in before the
     browser parses it, so the player never sees an mmd:// address. */
  if (NEEDS_BLOBS) {
    const innerHTML = Object.getOwnPropertyDescriptor(Element.prototype, "innerHTML");
    Object.defineProperty(Element.prototype, "innerHTML", {
      configurable: true,
      enumerable: innerHTML.enumerable,
      get() {
        return innerHTML.get.call(this);
      },
      set(html) {
        innerHTML.set.call(this, this.id === "content" ? withBlobUrls(String(html)) : html);
      },
    });
  }

  /* The first loads in a new preview page can stall with no data: load them again. */
  const MAX_RETRIES = 5;
  function retryOnStall(media) {
    let tries = 0;
    media.addEventListener("stalled", () => {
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

  const mediaElements = () => [...document.querySelectorAll("#content video, #content audio")];

  /** Playback positions by source, so a re-render while typing doesn't restart the videos. */
  function playbackPositions() {
    const positions = new Map();
    mediaElements().forEach((media) => {
      const src = media.currentSrc || media.src;
      if (!src || !media.currentTime) return;
      if (!positions.has(src)) positions.set(src, []);
      positions.get(src).push(media.currentTime);
    });
    return positions;
  }

  /** After a render: restores positions, guards blob players, fetches media not loaded yet. */
  function useMediaBlobs(positions) {
    if (!NEEDS_BLOBS) return;
    const pending = [];
    mediaElements().forEach((media) => {
      const sources = [media, ...media.querySelectorAll("source")].filter((el) => el.getAttribute("src"));
      sources.forEach((el) => {
        const url = el.src;
        if (url.startsWith("blob:")) return;
        if (/^(data|https?):/i.test(url)) return;
        el.removeAttribute("src");
        pending.push(fetchBlob(url));
      });
      const src = media.currentSrc || media.src || (media.querySelector("source") || {}).src;
      if (!src || !src.startsWith("blob:")) return;
      retryOnStall(media);
      const saved = positions.get(src);
      if (saved && saved.length) {
        const time = saved.shift();
        const seek = () => {
          media.currentTime = time;
        };
        if (media.readyState >= 1) seek();
        else media.addEventListener("loadedmetadata", seek, { once: true });
      }
    });
    if (pending.length) {
      Promise.all(pending).then((results) => {
        if (results.some(Boolean)) render();
      });
    }
  }

  const post = (msg) => window.parent.postMessage(msg, "*");

  /* One render at a time; text that arrives meanwhile renders right after. */
  let busy = false;
  let again = false;
  async function render() {
    if (busy) {
      again = true;
      return;
    }
    busy = true;
    try {
      do {
        again = false;
        const y = window.scrollY;
        const positions = playbackPositions();
        await window.ManeMD.mount({ src: BUFFER });
        useMediaBlobs(positions);
        window.scrollTo(0, y);
      } while (again);
    } catch (err) {
      console.error(err);
    } finally {
      busy = false;
    }
  }

  let cached = { text: null, outline: [] };
  function outline() {
    if (cached.text !== text) {
      try {
        cached = { text, outline: window.ManeMD.render(text).outline };
      } catch {
        cached = { text, outline: [] };
      }
    }
    return cached.outline;
  }

  /* Scrolls only when the caret enters another section, so reading the preview
     while typing in one section doesn't keep pulling it back. */
  let shownId;
  function reveal(line) {
    let target = null;
    for (const entry of outline()) {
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
  document.addEventListener("dblclick", (e) => {
    const y = e.clientY;
    let line = 0;
    for (const entry of outline()) {
      const el = document.getElementById(entry.id);
      if (el && el.getBoundingClientRect().top <= y) line = entry.line;
    }
    post({ type: "goto", line });
  });

  document.addEventListener("keydown", (e) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    const key = e.key.toLowerCase();
    if (key === "s" || key === "o" || key === "n") {
      e.preventDefault();
      post({ type: "key", key, shift: e.shiftKey });
    }
  });

  document.addEventListener("DOMContentLoaded", () => post({ type: "ready" }));
})();
