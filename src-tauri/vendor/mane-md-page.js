/*!
 * Mane MarkDown v1.0.0 page runtime (https://github.com/ManeFunction/mane-md)
 * Copyright (c) 2026 Ilia Petrov-Komotskii (Mane Function). MIT License.
 *
 * mane-md.js loads this file from its own folder on the first mount(): it builds the page
 * around the rendered document (layout, table of contents, lightbox, videos) and starts the
 * live preview on local hosts. It does nothing on its own.
 */

(function (root) {
  "use strict";

  /** Called once by mane-md.js with what the page needs from the renderer. */
  root.ManeMDPage = function (core) {
    const { render, renderInline, escapeHtml, ensureMarked, baseUrl, defaultSrc } = core;

    const SHELL_HTML = `
      <div class="page-shell">
        <aside class="toc-panel" aria-label="Table of contents">
          <div class="toc-brand">
            <p class="toc-kicker" id="doc-kicker" hidden></p>
            <p class="toc-title" id="doc-title">Loading…</p>
          </div>
          <nav class="toc-nav" id="toc" aria-label="Jump to section"></nav>
          <p class="toc-hint" id="doc-note" hidden></p>
        </aside>

        <div class="main-column">
          <div class="main-rail">
            <header class="doc-header" id="top">
              <p class="doc-meta" id="doc-meta"></p>
              <h1 class="doc-heading" id="doc-heading">Loading…</h1>
              <p class="doc-lede" id="doc-lede"></p>
            </header>

            <main class="doc-content" id="content" aria-live="polite">
              <div class="loading-state">Fetching content…</div>
            </main>

            <footer class="doc-footer" id="doc-footer" hidden>
              <p id="doc-footer-text"></p>
            </footer>
          </div>
        </div>
      </div>`;

    /** Added on its own when a custom layout leaves it out. */
    const LIGHTBOX_HTML = `
      <div class="lightbox" id="lightbox" hidden>
        <button type="button" class="lightbox-close" id="lightbox-close" aria-label="Close image">
          ×
        </button>
        <img id="lightbox-img" alt="" />
        <p class="lightbox-caption" id="lightbox-caption"></p>
      </div>`;

    const COPY_ICON = '<svg class="copy-icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
    const CHECK_ICON = '<svg class="copy-icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';
    const FAIL_ICON = '<svg class="copy-icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>';

    let CONTENT_URL = defaultSrc;
    let els = null;
    let pageReady = false;
    let closeMobileToc = () => {};
    /* Rebuilt on every render; the previous ones are disconnected first. */
    let videoObserver = null;
    let sectionObserver = null;

    let outline = [];

    /**
     * Renders a .mane.md file into the page. Options:
     *   src: URL of the .mane.md file (default content.mane.md, relative to the page)
     */
    async function mount(options = {}) {
      CONTENT_URL = options.src || defaultSrc;
      // A page with its own #content keeps its layout; every other element is optional.
      if (!root.document.getElementById("content")) {
        root.document.body.insertAdjacentHTML("afterbegin", SHELL_HTML);
      }
      if (!root.document.getElementById("lightbox")) {
        root.document.body.insertAdjacentHTML("beforeend", LIGHTBOX_HTML);
      }
      els = {
        content: document.getElementById("content"),
        toc: document.getElementById("toc"),
        docKicker: document.getElementById("doc-kicker"),
        docTitle: document.getElementById("doc-title"),
        docHeading: document.getElementById("doc-heading"),
        docLede: document.getElementById("doc-lede"),
        docMeta: document.getElementById("doc-meta"),
        docNote: document.getElementById("doc-note"),
        docFooter: document.getElementById("doc-footer"),
        docFooterText: document.getElementById("doc-footer-text"),
        lightbox: document.getElementById("lightbox"),
        lightboxImg: document.getElementById("lightbox-img"),
        lightboxCaption: document.getElementById("lightbox-caption"),
        lightboxClose: document.getElementById("lightbox-close"),
      };

      // Once per page: a second mount() re-renders into the same shell.
      if (!pageReady) {
        setupMobileToc();
        setupLightbox();
        setupJumps();
        pageReady = true;
      }

      try {
        await ensureMarked();
        const raw = await fetchMarkdown(CONTENT_URL);
        renderAll(raw);
        if (isLocalPreview()) loadLivePreview(raw);
      } catch (err) {
        console.error(err);
        els.content.innerHTML = `
          <div class="error-state">
            <p><strong>Could not load <code>${escapeHtml(CONTENT_URL)}</code>.</strong></p>
            <p>Serve this folder over HTTP (browsers block local <code>fetch</code> from <code>file://</code>):</p>
            <div class="copy-block">
              <pre><code>python3 -m http.server 8080</code></pre>
              <button type="button" class="copy-btn" aria-label="Copy command" title="Copy">${COPY_ICON}</button>
            </div>
            <p>Then open <code>http://localhost:8080</code>.</p>
          </div>`;
        setupCopyButtons(els.content);
      }
    }

    function setupCopyButtons(root) {
      root.querySelectorAll(".copy-block").forEach((block) => {
        const btn = block.querySelector(".copy-btn");
        const code = block.querySelector("code");
        if (!btn || !code) return;
        btn.addEventListener("click", async () => {
          const text = code.textContent;
          let ok = false;
          try {
            await navigator.clipboard.writeText(text);
            ok = true;
          } catch {
            // Fallback for contexts without the async clipboard API
            const ta = document.createElement("textarea");
            ta.value = text;
            ta.setAttribute("readonly", "");
            ta.style.position = "fixed";
            ta.style.opacity = "0";
            document.body.appendChild(ta);
            ta.select();
            try { ok = document.execCommand("copy"); } catch { ok = false; }
            ta.remove();
          }
          btn.innerHTML = ok ? CHECK_ICON : FAIL_ICON;
          btn.title = ok ? "Copied!" : "Copy failed";
          btn.classList.toggle("is-copied", ok);
          clearTimeout(btn._resetTimer);
          btn._resetTimer = setTimeout(() => {
            btn.innerHTML = COPY_ICON;
            btn.title = "Copy";
            btn.classList.remove("is-copied");
          }, 1500);
        });
      });
    }

    function renderAll(raw) {
      const result = render(raw);
      outline = result.outline;
      applyMeta(result.meta);
      els.content.innerHTML = result.html;
      wrapAlertSections();
      buildToc();
      enhanceImages();
      enhanceVideos();
      observeActiveSection();
    }

    /** Rendered ## / ### elements, in the order of the outline. */
    function outlineHeadings() {
      return outline.map((entry) => document.getElementById(entry.id)).filter(Boolean);
    }

    /** Dev-only live preview lives in live-preview.js; only fetched on local hosts. */
    function isLocalPreview() {
      return (
        /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname) ||
        new URLSearchParams(location.search).has("live")
      );
    }

    function loadLivePreview(raw) {
      window.__maneMdLiveHost = {
        contentUrl: CONTENT_URL,
        fetchMarkdown,
        render: renderAll,
        outline: () => outline,
        content: els.content,
        raw,
      };
      const script = document.createElement("script");
      script.src = baseUrl + "live-preview.js";
      document.body.appendChild(script);
    }

    async function fetchMarkdown(url) {
      const res = await fetch(url, { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      return res.text();
    }

    function applyMeta(meta) {
      const title = meta.title || document.title || "Untitled";
      document.title = title;
      setText(els.docTitle, title);
      setText(els.docHeading, title);
      setOptionalText(els.docLede, meta.lede);
      setOptionalText(els.docMeta, meta.meta);
      setOptionalText(els.docKicker, meta.kicker);

      setInlineField(els.docNote, meta.note);
      setInlineField(els.docFooterText, meta.footer);
      if (els.docFooter) els.docFooter.hidden = !meta.footer;
    }

    function setText(el, text) {
      if (el) el.textContent = text;
    }

    /** Shown only while the field has a value; live re-renders show it again. */
    function setOptionalText(el, text) {
      if (!el) return;
      el.textContent = text || "";
      el.hidden = !text;
    }

    function setInlineField(el, value) {
      if (!el) return;
      if (!value) {
        el.hidden = true;
        el.textContent = "";
        return;
      }
      el.hidden = false;
      el.innerHTML = renderInline(value);
    }

    /**
     * Wraps headings marked with {alert} (+ following content until next same-or-higher
     * heading or HR) in the red alert block. Works on every level from ## down.
     *
     * ## {alert} Disclaimer
     * #### {alert} Risk note
     */
    function wrapAlertSections() {
      const headings = [...els.content.querySelectorAll(":is(h2, h3, h4, h5, h6).is-alert")];

      headings.forEach((heading) => {
        const wrap = document.createElement("section");
        wrap.className = "alert-block";
        wrap.setAttribute("aria-label", "Alert");
        heading.parentNode.insertBefore(wrap, heading);
        wrap.appendChild(heading);

        let node = wrap.nextSibling;
        while (node) {
          if (node.nodeType === 1) {
            const tag = node.tagName;
            if (tag === "HR") break;
            // "H2" < "H3" < ...: a heading of the same or a higher level ends the section.
            if (/^H[1-6]$/.test(tag) && tag <= heading.tagName) break;
            if (node.classList && node.classList.contains("alert-block")) break;
          }
          const current = node;
          node = node.nextSibling;
          wrap.appendChild(current);
        }
      });
    }

    function buildToc() {
      if (!els.toc) return;
      if (!outline.length) {
        els.toc.innerHTML = `<p class="toc-hint">No sections yet — add ## and ### headings in ${escapeHtml(CONTENT_URL)}.</p>`;
        return;
      }

      const list = document.createElement("ul");
      list.className = "toc-list";

      outline.forEach((entry) => {
        const li = document.createElement("li");
        li.className = entry.level === 2 ? "toc-h2" : "toc-h3";
        if (entry.alert) {
          li.classList.add("toc-alert");
        }

        const a = document.createElement("a");
        a.href = `#${entry.id}`;
        a.textContent = entry.text;
        a.addEventListener("click", () => closeMobileToc());

        li.appendChild(a);
        list.appendChild(li);
      });

      els.toc.innerHTML = "";
      els.toc.appendChild(list);
    }

    function enhanceImages() {
      els.content.querySelectorAll("img").forEach((img) => {
        img.addEventListener("click", () => openLightbox(img));
      });
    }

    /**
     * Our own start button on a sound video: the native one can't be styled, and WebKitGTK
     * draws its triangle off center. Native controls take over once the video starts.
     * Handlers are properties, so setting up the same player again doesn't stack them.
     */
    function setupPlayButton(video) {
      const button = video.parentNode.querySelector(".shot-video-sound-play");
      // A custom theme without styles for the button keeps the native one.
      if (!button || getComputedStyle(button).position !== "absolute") return;

      const update = () => {
        const started = video.dataset.started === "1";
        video.controls = started;
        button.hidden = started;
      };
      video.onplay = () => {
        video.dataset.started = "1";
        update();
      };
      button.onclick = () => {
        if (!video.getAttribute("src")) return; // the file is still loading
        const play = video.play();
        if (play && play.catch) play.catch(() => {});
        video.focus();
      };
      update();
    }

    /**
     * Autoplay muted looping videos while on screen; click toggles pause/play.
     * User pause sticks until they click play again (also resets when leaving view).
     * Sound players (.shot-video-sound-el) are excluded — they use native controls.
     */
    function enhanceVideos() {
      if (videoObserver) videoObserver.disconnect();
      videoObserver = null;

      const videos = [...els.content.querySelectorAll("video.shot-video")];
      const soundVideos = [
        ...els.content.querySelectorAll("video.shot-video-sound-el"),
      ];

      soundVideos.forEach((video) => {
        setupPlayButton(video);
        // {loop}: restart on "ended" instead of the native loop attribute, which
        // leaves Safari with a broken (crossed-out) player.
        if (video.dataset.loop === "1") {
          video.addEventListener("ended", () => {
            video.currentTime = 0;
            const play = video.play();
            if (play && play.catch) play.catch(() => {});
          });
        }
        const applyRatio = () => {
          if (!video.videoWidth || !video.videoHeight) return;
          video.style.aspectRatio = `${video.videoWidth} / ${video.videoHeight}`;
        };
        if (video.readyState >= 1) applyRatio();
        else video.addEventListener("loadedmetadata", applyRatio, { once: true });
      });

      if (!videos.length) return;

      const onScreen = new Set();
      const tryPlay = (video) => {
        if (video.dataset.userPaused === "1") return;
        const play = video.play();
        if (play && typeof play.catch === "function") play.catch(() => {});
      };

      videos.forEach((video) => {
        video.controls = false;
        video.setAttribute("playsinline", "");
        video.muted = true;
        video.loop = true;
        // WebKitGTK takes over the mute state of the system's audio stream, and the system
        // may restore it as "not muted": then the video would play with sound until a reload.
        video.addEventListener("volumechange", () => {
          if (video.muted) return;
          video.muted = true;
          if (onScreen.has(video)) tryPlay(video); // unmuted without a click, it was paused
        });

        const applyRatio = () => {
          if (!video.videoWidth || !video.videoHeight) return;
          video.style.aspectRatio = `${video.videoWidth} / ${video.videoHeight}`;
        };
        if (video.readyState >= 1) applyRatio();
        else video.addEventListener("loadedmetadata", applyRatio, { once: true });

        video.addEventListener("click", () => {
          if (video.paused) {
            video.dataset.userPaused = "0";
            tryPlay(video);
            video.classList.remove("is-paused");
          } else {
            video.pause();
            video.dataset.userPaused = "1";
            video.classList.add("is-paused");
          }
        });
      });

      videoObserver = new IntersectionObserver(
        (entries) => {
          entries.forEach((entry) => {
            const video = entry.target;
            if (entry.isIntersecting) {
              onScreen.add(video);
              tryPlay(video);
              if (video.dataset.userPaused !== "1") {
                video.classList.remove("is-paused");
              }
            } else {
              onScreen.delete(video);
              video.pause();
              video.dataset.userPaused = "0";
              video.classList.remove("is-paused");
            }
          });
        },
        { threshold: .35 }
      );

      videos.forEach((video) => videoObserver.observe(video));
    }

    function observeActiveSection() {
      if (sectionObserver) sectionObserver.disconnect();
      sectionObserver = null;
      if (!els.toc) return;
      const links = [...els.toc.querySelectorAll("a")];
      if (!links.length) return;

      const byId = Object.create(null);
      links.forEach((a) => {
        const id = a.getAttribute("href").slice(1);
        byId[id] = a;
      });

      const headings = outlineHeadings();
      sectionObserver = new IntersectionObserver(
        (entries) => {
          const visible = entries
            .filter((e) => e.isIntersecting)
            .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);

          if (!visible.length) return;

          const id = visible[0].target.id;
          links.forEach((a) => a.classList.toggle("is-active", a === byId[id]));
        },
        {
          rootMargin: "-15% 0px -65% 0px",
          threshold: [0, .25, 1],
        }
      );

      headings.forEach((h) => sectionObserver.observe(h));
    }

    function setupLightbox() {
      const close = () => {
        els.lightbox.hidden = true;
        els.lightboxImg.removeAttribute("src");
        document.body.style.overflow = "";
      };

      els.lightboxClose.addEventListener("click", (e) => {
        e.stopPropagation();
        close();
      });
      els.lightbox.addEventListener("click", close);
      els.lightboxImg.addEventListener("click", (e) => e.stopPropagation());
      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && !els.lightbox.hidden) close();
      });
    }

    function openLightbox(img) {
      els.lightboxImg.src = img.currentSrc || img.src;
      els.lightboxImg.alt = img.alt || "";
      els.lightboxCaption.textContent =
        img.dataset.caption || img.closest("figure")?.querySelector("figcaption")?.textContent || img.alt || "";
      els.lightbox.hidden = false;
      document.body.style.overflow = "hidden";
    }

    function setupMobileToc() {
      const panel = document.querySelector(".toc-panel");
      if (!panel) return;

      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "toc-toggle";
      toggle.setAttribute("aria-expanded", "false");
      toggle.innerHTML = "<span aria-hidden=\"true\">☰</span> Contents";
      document.body.appendChild(toggle);

      const overlay = document.createElement("div");
      overlay.className = "toc-overlay";
      document.body.appendChild(overlay);

      const open = () => {
        panel.classList.add("is-open");
        overlay.classList.add("is-visible");
        toggle.setAttribute("aria-expanded", "true");
      };
      const close = () => {
        panel.classList.remove("is-open");
        overlay.classList.remove("is-visible");
        toggle.setAttribute("aria-expanded", "false");
      };

      toggle.addEventListener("click", () => {
        if (panel.classList.contains("is-open")) close();
        else open();
      });
      overlay.addEventListener("click", close);

      closeMobileToc = close;
    }

    /**
     * Images and videos load as they come near the screen, and until then they take no space:
     * those above a jump's target push it away from where the browser scrolls. So after a jump
     * the target is held in place while the page grows, until the reader scrolls or clicks.
     */
    const ARRIVED = 150; // ms without scrolling: the smooth scroll is over
    let releaseJump = () => {};

    function holdJump(target) {
      releaseJump();
      let place = null; // the target's top in the window; null while still scrolling to it
      let height = 0; // the content's height at that moment
      let timer;

      const topOf = () => target.getBoundingClientRect().top;
      const heightOf = () => els.content.getBoundingClientRect().height;
      const align = (behavior) => target.scrollIntoView({ behavior, block: "start" });
      const arrive = () => {
        align("instant");
        place = topOf();
        height = heightOf();
      };
      const onScroll = () => {
        if (place === null) {
          clearTimeout(timer);
          timer = setTimeout(arrive, ARRIVED);
        } else if (heightOf() === height && Math.abs(topOf() - place) > 2) {
          // Moved, and not by the page growing (the observer handles that): a scrollbar drag
          // or another script, which no input event tells about.
          release();
        }
      };
      const resize = new ResizeObserver(() => {
        if (!target.isConnected) release();
        else if (place === null) align("auto"); // smooth if the theme says so
        else arrive();
      });
      const inputs = ["wheel", "touchstart", "pointerdown", "keydown"];
      const release = () => {
        clearTimeout(timer);
        resize.disconnect();
        window.removeEventListener("scroll", onScroll);
        inputs.forEach((type) => window.removeEventListener(type, release, true));
        releaseJump = () => {};
      };

      releaseJump = release;
      window.addEventListener("scroll", onScroll, { passive: true });
      inputs.forEach((type) => window.addEventListener(type, release, { capture: true, passive: true }));
      timer = setTimeout(arrive, ARRIVED);
      resize.observe(els.content);
    }

    /** Scrolls to an element and holds it there; without one, to the top of the page. */
    function jumpTo(target) {
      releaseJump();
      if (!target) {
        window.scrollTo({ top: 0, behavior: "smooth" });
        return;
      }
      target.scrollIntoView({ behavior: "smooth", block: "start" });
      holdJump(target);
    }

    /** Links to a place on this page: the browser scrolls there itself, then it is held. */
    function setupJumps() {
      document.addEventListener("click", (e) => {
        if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
        const link = e.target.closest && e.target.closest('a[href^="#"]');
        if (!link) return;
        let id = link.getAttribute("href").slice(1);
        try {
          id = decodeURIComponent(id);
        } catch {
          // a stray %: the id as it is written
        }
        const target = document.getElementById(id);
        if (target) holdJump(target);
      });
    }

    return { mount, jumpTo };
  };
})(window);
