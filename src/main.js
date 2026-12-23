// Mane MD Reader: the editor window. CodeMirror on the left; on the right an iframe
// that runs the real mane-md.js (served by the Rust side over the `mmd` protocol).
import { EditorView, basicSetup } from "codemirror";
import { EditorState } from "@codemirror/state";
import { markdown } from "@codemirror/lang-markdown";
import { oneDark } from "@codemirror/theme-one-dark";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open as openDialog, save as saveDialog, message } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";

const FILTERS = [
  { name: "Mane MarkDown", extensions: ["md", "markdown"] },
  { name: "All files", extensions: ["*"] },
];
/* Every frontmatter field mane-md knows, with sample values. */
const NEW_DOCUMENT = `---
title: Untitled
kicker: Kicker
lede: Intro
meta: Draft
note: Note
footer: Footer
---

## First section

`;
const MIN_RENDER_GAP = 16;
const MAX_RENDER_GAP = 200;
const REVEAL_DELAY = 200;
const WATCH_INTERVAL = 1500;

/* WebView2 on Windows reaches custom protocols as http://<scheme>.localhost. */
const PREVIEW_ORIGIN = navigator.userAgent.includes("Windows") ? "http://mmd.localhost" : "mmd://preview";

const $ = (id) => document.getElementById(id);
const els = {
  editor: $("editor"),
  preview: $("preview"),
  panes: $("panes"),
  divider: $("divider"),
  fileMenu: $("file-menu"),
  fileName: $("file-name"),
  status: $("status"),
  theme: $("theme"),
  banner: $("banner"),
  mode: $("mode"),
};
const appWindow = getCurrentWindow();

const state = {
  path: null, // absolute path, null for an unsaved document
  saved: "", // text as last read or written
  mtime: null,
  previewDir: undefined, // folder the iframe is loaded for
  previewTheme: "", // stylesheet the iframe is loaded with
  previewReady: false,
  previewLine: null, // source line of the section at the top of the preview
  diskText: null, // newer text on disk, while the banner asks what to do
};

/* ——— Editor ——— */

function editorState(text) {
  return EditorState.create({
    doc: text,
    extensions: [
      basicSetup,
      markdown(),
      oneDark,
      EditorView.lineWrapping,
      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          scheduleRender();
          updateTitle();
        }
        if (update.docChanged || update.selectionSet) {
          schedule("reveal", REVEAL_DELAY, revealCaret);
        }
      }),
    ],
  });
}

const view = new EditorView({ state: editorState(""), parent: els.editor });
const text = () => view.state.doc.toString();
/* The length first: comparing the text of a big document on every key is slow. */
const isDirty = () => view.state.doc.length !== state.saved.length || text() !== state.saved;

const timers = {};
function schedule(name, delay, fn) {
  clearTimeout(timers[name]);
  timers[name] = setTimeout(fn, delay);
}

/* ——— Preview ——— */

function dirOf(path) {
  if (!path) return null;
  const cut = path.replace(/[\\/][^\\/]*$/, "");
  return cut || "/";
}

/* The theme is part of the page URL: each theme gets a fresh page, so no rules of the previous one linger. */
let previewLoads = 0;
function previewUrl(dir) {
  const path = dir ? dir.split(/[\\/]/).map(encodeURIComponent).join("/") : "__untitled__";
  const query = new URLSearchParams({ theme: themeHref(), v: String(++previewLoads) });
  return `${PREVIEW_ORIGIN}/${path.replace(/^\/+/, "")}/__mane_preview__.html?${query}`;
}

function postPreview(msg) {
  if (state.previewReady) els.preview.contentWindow.postMessage(msg, "*");
}

/* The preview shares a thread with the editor, so renders follow each other without waiting for
   a pause in typing, but leave it free for about as long as the last one took. */
const rendering = { waiting: false, dirty: false, fresh: false, timer: null, gap: MIN_RENDER_GAP };

function scheduleRender() {
  rendering.dirty = true;
  if (rendering.waiting || rendering.timer !== null) return;
  rendering.timer = setTimeout(() => {
    rendering.timer = null;
    if (rendering.dirty) renderPreview(false);
  }, rendering.gap);
}

function renderPreview(fresh) {
  rendering.dirty = true;
  rendering.fresh = rendering.fresh || fresh;
  /* A hidden preview renders when it is shown again. */
  if (!state.previewReady || isPreviewHidden()) return;
  postPreview({ type: "render", text: text(), fresh: rendering.fresh });
  rendering.waiting = true;
  rendering.dirty = false;
  rendering.fresh = false;
}

function onRendered(ms) {
  rendering.waiting = false;
  rendering.gap = Math.min(MAX_RENDER_GAP, Math.max(MIN_RENDER_GAP, ms));
  if (rendering.dirty) scheduleRender();
}

const isPreviewHidden = () => els.panes.classList.contains("mode-edit");

function revealCaret() {
  if (isPreviewHidden()) return;
  const line = view.state.doc.lineAt(view.state.selection.main.head).number - 1;
  postPreview({ type: "reveal", line });
}

/** Loads the iframe for the document's folder, so relative image paths resolve, and for the current theme. */
function showPreviewFor(path) {
  const dir = dirOf(path);
  if (dir === state.previewDir && currentTheme === state.previewTheme) {
    renderPreview(true);
    return;
  }
  state.previewDir = dir;
  loadPreview(false);
}

/** Loads the preview page anew, in case its incremental updates went wrong; stays at the section being read. */
function refreshPreview() {
  if (state.previewDir === undefined) return;
  loadPreview(true, state.previewLine);
  setStatus("Refreshed");
}

/** keepPlace: after the page loads, scroll to the caret's section instead of the top. */
let keepPlaceOnReady = false;
let placeOnReady = null; // a source line to show instead of the caret's
function loadPreview(keepPlace, line = null) {
  keepPlaceOnReady = keepPlace;
  placeOnReady = line;
  state.previewReady = false;
  state.previewTheme = currentTheme;
  rendering.waiting = false;
  els.preview.src = previewUrl(state.previewDir);
}

window.addEventListener("message", (e) => {
  if (e.source !== els.preview.contentWindow || !e.data) return;
  const msg = e.data;
  if (msg.type === "ready") {
    state.previewReady = true;
    renderPreview(!keepPlaceOnReady);
    if (keepPlaceOnReady && placeOnReady !== null) postPreview({ type: "reveal", line: placeOnReady });
    else if (keepPlaceOnReady) revealCaret();
  } else if (msg.type === "rendered") {
    onRendered(Number(msg.ms) || 0);
  } else if (msg.type === "place") {
    if (state.previewReady) state.previewLine = Number(msg.line) || 0;
  } else if (msg.type === "goto") {
    gotoLine(Number(msg.line) || 0);
  } else if (msg.type === "open-link" && /^(https?:|mailto:)/i.test(msg.href)) {
    openUrl(msg.href).catch(showError);
  } else if (msg.type === "key") {
    runShortcut(msg.key, msg.shift);
  }
});

function gotoLine(line) {
  const doc = view.state.doc;
  const pos = doc.line(Math.min(line + 1, doc.lines)).from;
  view.dispatch({
    selection: { anchor: pos },
    effects: EditorView.scrollIntoView(pos, { y: "start", yMargin: 24 }),
  });
  view.focus();
}

/* ——— Themes: stylesheets next to the document, or any .css picked with "Select…" ——— */

const PICKED_KEY = "mane-md-reader:picked-themes";
const MAX_PICKED = 10;
const SELECT_VALUE = "__select__";
const CSS_FILTERS = [{ name: "Stylesheet", extensions: ["css"] }];

/* A theme is the absolute path of a stylesheet, "" for the built-in paper.css, or one of BUILT_IN: { theme: URL on the preview origin }. */
const BUILT_IN = {
  "builtin:terminal.css": "/__mane__/terminal.css",
  "builtin:mobile.css": "/__mane__/mobile.css",
};
let currentTheme = "";

const slashes = (p) => p.replace(/\\/g, "/");

function pickedThemes() {
  try {
    const list = JSON.parse(localStorage.getItem(PICKED_KEY) || "[]");
    return Array.isArray(list) ? list.filter((p) => typeof p === "string") : [];
  } catch {
    return [];
  }
}

function rememberPicked(path) {
  const list = [path, ...pickedThemes().filter((p) => p !== path)].slice(0, MAX_PICKED);
  localStorage.setItem(PICKED_KEY, JSON.stringify(list));
}

/* The theme of each recent file: { path: theme }. */
const FILE_THEMES_KEY = "mane-md-reader:file-themes";

function fileThemes() {
  try {
    const themes = JSON.parse(localStorage.getItem(FILE_THEMES_KEY) || "{}");
    return themes && typeof themes === "object" ? themes : {};
  } catch {
    return {};
  }
}

/** Saves the current theme for the document; files no longer in the recent list are dropped. */
function rememberTheme() {
  if (!state.path) return;
  const themes = { ...fileThemes(), [state.path]: currentTheme };
  const kept = recentFiles().filter((p) => typeof themes[p] === "string");
  localStorage.setItem(FILE_THEMES_KEY, JSON.stringify(Object.fromEntries(kept.map((p) => [p, themes[p]]))));
}

/** The dropdown's items for a document, and the first of the wanted themes that still exists. */
async function findThemes(path, wanted) {
  const isBuiltIn = (p) => p === "" || Object.hasOwn(BUILT_IN, p);
  const exists = async (p) => (await mtimeOf(p)) !== null;
  let theme = "";
  for (const candidate of wanted) {
    if (typeof candidate !== "string") continue;
    if (!isBuiltIn(candidate) && !(await exists(candidate))) continue;
    theme = candidate;
    break;
  }

  const dir = dirOf(path);
  const names = dir ? await invoke("list_themes", { dir }).catch(() => []) : [];
  const sep = dir && dir.includes("\\") ? "\\" : "/";
  const inFolder = names.map((n) => `${dir}${dir.endsWith(sep) ? "" : sep}${n}`);
  const listed = new Set(inFolder.map(slashes));
  const others = [];
  /* The theme itself may come from another document's folder: list it too, so the dropdown can show it. */
  for (const p of [theme, ...pickedThemes()]) {
    if (isBuiltIn(p) || listed.has(slashes(p)) || !(await exists(p))) continue;
    listed.add(slashes(p));
    others.push(p);
  }

  /* Items: { label, value, title, hint } or null for a separator. */
  const item = (p) => ({ label: fileName(p), value: p, title: p });
  const builtIn = [
    { label: "paper.css", value: "", title: "The built-in paper.css, the default look" },
    ...Object.keys(BUILT_IN).map((p) => ({ label: fileName(BUILT_IN[p]), value: p, title: `The built-in ${fileName(BUILT_IN[p])}` })),
  ];
  const select = [{ label: "Select…", value: SELECT_VALUE, title: "Pick any .css file" }];
  /* Built-in | next to the document | picked earlier from elsewhere | Select…, with a separator between non-empty groups. */
  const items = [builtIn, inFolder.map(item), others.map(item), select]
    .filter((group) => group.length)
    .flatMap((group, i) => (i ? [null, ...group] : group));

  /* The same file can be spelled with other slashes on Windows: use the listed spelling. */
  const same = items.find((it) => it && slashes(it.value) === slashes(theme));
  return { items, theme: same ? same.value : theme };
}

/** Makes the theme current and shows it in the dropdown; the caller loads the preview. */
function setTheme(theme) {
  currentTheme = theme;
  themeMenu.select(theme);
  /* On the button only: a title on the dropdown would show on every item without its own. */
  els.theme.querySelector(".dropdown-button").title = Object.hasOwn(BUILT_IN, theme) ? "" : theme;
}

/** The theme's stylesheet URL on the preview origin; "" for none. */
function themeHref() {
  if (!currentTheme) return "";
  if (Object.hasOwn(BUILT_IN, currentTheme)) return BUILT_IN[currentTheme];
  /* The preview serves any .css from disk at its own path, so its fonts and images resolve too. */
  return "/" + currentTheme.split(/[\\/]/).filter(Boolean).map(encodeURIComponent).join("/");
}

async function selectTheme() {
  const path = await openDialog({
    multiple: false,
    directory: false,
    filters: CSS_FILTERS,
    defaultPath: dirOf(state.path) || undefined,
  });
  if (!path) return; // cancelled: the previous choice stays
  if (!path.toLowerCase().endsWith(".css")) {
    showError(`Not a stylesheet: ${path}`);
    return;
  }
  /* A file from the document's own folder is always listed. */
  if (dirOf(path) !== dirOf(state.path)) rememberPicked(path);
  const { items, theme } = await findThemes(state.path, [path, currentTheme]);
  themeMenu.setItems(items);
  applyChoice(theme);
}

function chooseTheme(value) {
  if (value === SELECT_VALUE) selectTheme().catch(showError);
  else applyChoice(value);
}

function applyChoice(theme) {
  setTheme(theme);
  rememberTheme();
  /* A full reload, not a swapped <link>: WebKit can keep rules of the old stylesheet. */
  if (theme !== state.previewTheme && state.previewDir !== undefined) loadPreview(true);
}

/** A button with a list under it: no OS popup, so it looks the same everywhere and scrolls only past 10 items. */
function createDropdown(root, onChoose, onOpen = () => {}) {
  const button = root.querySelector(".dropdown-button");
  const label = root.querySelector(".dropdown-label");
  const menu = root.querySelector(".dropdown-menu");
  const isPicker = menu.getAttribute("role") === "listbox"; // else a menu of commands: nothing stays selected
  let items = [];
  let selected = "";
  let active = -1; // index into items, for the keyboard
  let subActive = -1; // the same inside the active item's submenu

  const choosable = () => items.map((item, i) => (item ? i : -1)).filter((i) => i >= 0);

  function render() {
    menu.replaceChildren(
      ...items.map((item, i) => {
        const li = document.createElement("li");
        if (!item) {
          li.className = "dropdown-sep";
          li.setAttribute("role", "separator");
          return li;
        }
        li.className = "dropdown-item";
        li.setAttribute("role", isPicker ? "option" : "menuitem");
        fillItem(li, item);
        if (item.items) li.append(renderSubmenu(item.items));
        if (item.title) li.title = item.title;
        if (isPicker) li.setAttribute("aria-selected", String(item.value === selected));
        li.classList.toggle("is-active", i === active);
        li.addEventListener("mousemove", () => setActive(i));
        li.addEventListener("click", () => {
          if (!item.items) choose(item);
        });
        return li;
      })
    );
  }

  function fillItem(li, item) {
    const name = document.createElement("span");
    name.className = "dropdown-name";
    name.textContent = item.label;
    li.append(name);
    const hintText = item.items ? "▸" : item.hint;
    if (!hintText) return;
    const hint = document.createElement("span");
    hint.className = "dropdown-hint";
    hint.textContent = hintText;
    li.append(hint);
  }

  /** Shown by CSS while its item is active. */
  function renderSubmenu(list) {
    const ul = document.createElement("ul");
    ul.className = "dropdown-menu dropdown-submenu";
    ul.setAttribute("role", "menu");
    list.forEach((item, k) => {
      const li = document.createElement("li");
      li.className = "dropdown-item";
      li.setAttribute("role", "menuitem");
      li.setAttribute("aria-disabled", String(Boolean(item.disabled)));
      fillItem(li, item);
      if (item.title) li.title = item.title;
      li.classList.toggle("is-active", k === subActive);
      li.addEventListener("mousemove", () => setSubActive(k));
      li.addEventListener("click", () => choose(item));
      ul.append(li);
    });
    return ul;
  }

  const submenu = () => (items[active] && items[active].items) || null;

  function setSubActive(k) {
    subActive = k;
    const ul = menu.children[active] && menu.children[active].querySelector(".dropdown-submenu");
    if (ul) [...ul.children].forEach((li, j) => li.classList.toggle("is-active", j === k));
  }

  function setActive(i) {
    if (i === active) return;
    setSubActive(-1);
    active = i;
    [...menu.children].forEach((li, j) => li.classList.toggle("is-active", j === i));
    if (menu.children[i]) menu.children[i].scrollIntoView({ block: "nearest" });
  }

  function open() {
    if (!menu.hidden) return;
    onOpen();
    render();
    menu.hidden = false;
    button.setAttribute("aria-expanded", "true");
    setActive(items.findIndex((item) => item && item.value === selected));
  }

  function close() {
    if (menu.hidden) return;
    menu.hidden = true;
    button.setAttribute("aria-expanded", "false");
    active = -1;
    subActive = -1;
  }

  function choose(item) {
    if (item.disabled) return;
    close();
    button.focus();
    onChoose(item.value);
  }

  function move(step) {
    if (subActive >= 0) {
      const count = submenu().length;
      setSubActive((subActive + step + count) % count);
      return;
    }
    const list = choosable();
    if (!list.length) return;
    const at = list.indexOf(active);
    const next = at < 0 ? (step > 0 ? 0 : list.length - 1) : (at + step + list.length) % list.length;
    setActive(list[next]);
  }

  button.addEventListener("click", () => (menu.hidden ? open() : close()));
  button.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (menu.hidden) open();
      else move(e.key === "ArrowDown" ? 1 : -1);
    } else if ((e.key === "Enter" || e.key === " ") && !menu.hidden && active >= 0) {
      e.preventDefault();
      if (!submenu()) choose(items[active]);
      else if (subActive < 0) setSubActive(0);
      else choose(submenu()[subActive]);
    } else if (e.key === "ArrowRight" && !menu.hidden && submenu() && subActive < 0) {
      e.preventDefault();
      setSubActive(0);
    } else if (e.key === "ArrowLeft" && subActive >= 0) {
      e.preventDefault();
      setSubActive(-1);
    } else if (e.key === "Escape" || e.key === "Tab") {
      close();
    }
  });
  document.addEventListener("pointerdown", (e) => {
    if (!root.contains(e.target)) close();
  });
  window.addEventListener("blur", close); // a click into the preview iframe

  return {
    setItems(list) {
      items = list;
      if (!menu.hidden) render();
    },
    select(value) {
      selected = value;
      const item = items.find((it) => it && it.value === value);
      label.textContent = item ? item.label : "paper.css";
      if (!menu.hidden) render();
    },
  };
}

const themeMenu = createDropdown(els.theme, chooseTheme);

/* ——— Files ——— */

function fileName(path) {
  return path ? path.split(/[\\/]/).pop() : "untitled.mane.md";
}

let shownTitle = "";
function updateTitle() {
  const dirty = isDirty();
  const title = `${dirty ? "• " : ""}${fileName(state.path)} — Mane MD Reader`;
  if (title + state.path === shownTitle) return; // runs on every key
  shownTitle = title + state.path;
  const name = fileName(state.path);
  const ext = name.match(/(?:\.mane)?\.[^.]+$/i)?.[0] ?? "";
  const stem = document.createElement("b");
  stem.textContent = name.slice(0, name.length - ext.length);
  els.fileName.replaceChildren(stem, ext);
  els.fileName.title = state.path || "Not saved yet";
  els.fileName.classList.toggle("is-dirty", dirty);
  appWindow.setTitle(title).catch(() => {});
}

let statusTimer;
function setStatus(msg, isError = false) {
  els.status.textContent = msg;
  els.status.title = isError ? msg : "";
  els.status.classList.toggle("is-error", isError);
  clearTimeout(statusTimer);
  if (!isError) statusTimer = setTimeout(() => (els.status.textContent = ""), 2000);
}

function showError(err) {
  console.error(err);
  setStatus(String(err), true);
}

/** Asks what to do with unsaved changes. True: go on, they are saved or can be dropped. */
async function confirmUnsaved() {
  if (!isDirty()) return true;
  const answer = await message(`Save changes to ${fileName(state.path)}?`, {
    title: "Unsaved changes",
    kind: "warning",
    buttons: { yes: "Save", no: "Discard", cancel: "Cancel" },
  });
  if (answer === "Save") return save(); // false when the save fails or its dialog is cancelled
  return answer === "Discard";
}

async function mtimeOf(path) {
  return path ? invoke("file_mtime", { path }).catch(() => null) : null;
}

/* Recent files: the last 10 opened or saved, newest first. */
const RECENT_KEY = "mane-md-reader:recent-files";
const MAX_RECENT = 10;

function recentFiles() {
  try {
    const list = JSON.parse(localStorage.getItem(RECENT_KEY) || "[]");
    return Array.isArray(list) ? list.filter((p) => typeof p === "string") : [];
  } catch {
    return [];
  }
}

function rememberRecent(path) {
  const list = [path, ...recentFiles().filter((p) => p !== path)].slice(0, MAX_RECENT);
  localStorage.setItem(RECENT_KEY, JSON.stringify(list));
}

/** Drops files that were moved or deleted. */
async function pruneRecent() {
  const checked = await Promise.all(recentFiles().map(async (p) => [p, await mtimeOf(p)]));
  const gone = new Set(checked.filter(([, mtime]) => mtime === null).map(([p]) => p));
  if (gone.size) localStorage.setItem(RECENT_KEY, JSON.stringify(recentFiles().filter((p) => !gone.has(p))));
}

/** Shows a document; the undo history starts over. */
async function setDocument(path, content) {
  /* The theme is known before the preview loads, so it loads once. No saved theme: the current one stays. */
  const [mtime, { items, theme }] = await Promise.all([
    mtimeOf(path),
    findThemes(path, [fileThemes()[path], currentTheme]),
  ]);
  state.path = path;
  state.saved = content;
  state.mtime = mtime;
  state.diskText = null;
  state.previewLine = null;
  themeMenu.setItems(items);
  setTheme(theme);
  if (path) rememberRecent(path);
  rememberTheme();
  els.banner.hidden = true;
  view.setState(editorState(content));
  updateTitle();
  showPreviewFor(path);
  view.focus();
}

async function openPath(path) {
  if (!(await confirmUnsaved())) return;
  try {
    const content = await invoke("read_text", { path });
    await setDocument(path, content);
  } catch (err) {
    showError(err);
  }
}

async function openFile() {
  const path = await openDialog({ multiple: false, directory: false, filters: FILTERS });
  if (path) await openPath(path);
}

async function newFile() {
  if (await confirmUnsaved()) await setDocument(null, NEW_DOCUMENT);
}

async function save(saveAs = false) {
  let path = state.path;
  if (!path || saveAs) {
    path = await saveDialog({ defaultPath: state.path || "untitled.mane.md", filters: FILTERS });
    if (!path) return false;
  }
  const content = text();
  try {
    await invoke("write_text", { path, contents: content });
  } catch (err) {
    showError(err);
    return false;
  }
  const moved = path !== state.path;
  rememberRecent(path);
  state.path = path;
  state.saved = content;
  state.mtime = await mtimeOf(path);
  state.diskText = null;
  els.banner.hidden = true;
  updateTitle();
  if (moved) {
    const { items, theme } = await findThemes(path, [currentTheme]);
    themeMenu.setItems(items);
    setTheme(theme);
    showPreviewFor(path);
  }
  rememberTheme();
  setStatus("Saved");
  return true;
}

/* ——— Changes made by other programs ——— */

let watching = false;
setInterval(async () => {
  if (!state.path || watching) return;
  watching = true;
  try {
    const path = state.path;
    const mtime = await mtimeOf(path);
    if (mtime === null || mtime === state.mtime || path !== state.path) return;
    state.mtime = mtime;
    const disk = await invoke("read_text", { path });
    if (disk === text()) {
      state.saved = disk;
      updateTitle();
    } else if (!isDirty()) {
      replaceText(disk);
      setStatus("Reloaded from disk");
    } else {
      state.diskText = disk;
      els.banner.hidden = false;
    }
  } catch (err) {
    console.error(err);
  } finally {
    watching = false;
  }
}, WATCH_INTERVAL);

/** Replaces the text in place: the caret stays near where it was and Undo brings the old text back. */
function replaceText(content) {
  const head = Math.min(view.state.selection.main.head, content.length);
  state.saved = content;
  view.dispatch({
    changes: { from: 0, to: view.state.doc.length, insert: content },
    selection: { anchor: head },
  });
  updateTitle();
}

/* ——— Toolbar, shortcuts, window ——— */

const actions = {
  new: newFile,
  open: openFile,
  save: () => save(false),
  "save-as": () => save(true),
  reload: () => {
    if (state.diskText !== null) replaceText(state.diskText);
    state.diskText = null;
    els.banner.hidden = true;
  },
  keep: () => {
    state.diskText = null;
    els.banner.hidden = true;
  },
};

document.addEventListener("click", (e) => {
  const button = e.target.closest("[data-action]");
  if (button) Promise.resolve(actions[button.dataset.action]()).catch(showError);
});

const MOD = navigator.userAgent.includes("Mac") ? "Cmd" : "Ctrl";
/* Values: a name from `actions`, or { path } for a recent file. */
const fileMenu = createDropdown(
  els.fileMenu,
  (value) => {
    Promise.resolve(value.path ? openPath(value.path) : actions[value]()).catch(showError);
  },
  () => {
    fillFileMenu();
    pruneRecent().then(fillFileMenu).catch(showError);
  }
);

function fillFileMenu() {
  const recent = recentFiles().map((path) => ({
    label: fileName(path),
    hint: fileName(dirOf(path)), // tells apart files with the same name
    title: path,
    value: { path },
  }));
  fileMenu.setItems([
    { label: "New", value: "new", hint: `${MOD}+N` },
    { label: "Open", value: "open", hint: `${MOD}+O` },
    { label: "Recent", items: recent.length ? recent : [{ label: "No recent files", disabled: true }] },
    null,
    { label: "Save", value: "save", hint: `${MOD}+S` },
    { label: "Save as", value: "save-as", hint: `${MOD}+Shift+S` },
  ]);
}

function runShortcut(key, shift) {
  const run = { s: shift ? actions["save-as"] : actions.save, o: actions.open, n: actions.new, r: refreshPreview }[key];
  if (run) Promise.resolve(run()).catch(showError);
  return Boolean(run);
}

window.addEventListener(
  "keydown",
  (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    if (runShortcut(e.key.toLowerCase(), e.shiftKey)) e.preventDefault();
  },
  true
);

appWindow.onCloseRequested(async (event) => {
  if (!(await confirmUnsaved())) event.preventDefault();
});

getCurrentWebview().onDragDropEvent((event) => {
  const { type, paths } = event.payload;
  if (type === "drop" && paths && paths.length) openPath(paths[0]);
});

/* Divider: drag to resize, double-click for half and half. */
const SPLIT_KEY = "mane-md-reader:split";
function setSplit(percent) {
  const value = Math.min(85, Math.max(15, percent));
  els.panes.style.setProperty("--split", `${value}%`);
  localStorage.setItem(SPLIT_KEY, String(value));
}
setSplit(Number(localStorage.getItem(SPLIT_KEY)) || 50);

els.divider.addEventListener("pointerdown", (e) => {
  els.divider.setPointerCapture(e.pointerId);
  els.panes.classList.add("is-resizing");
});
els.divider.addEventListener("pointermove", (e) => {
  if (!els.divider.hasPointerCapture(e.pointerId)) return;
  const box = els.panes.getBoundingClientRect();
  setSplit(((e.clientX - box.left) / box.width) * 100);
});
els.divider.addEventListener("pointerup", (e) => {
  els.divider.releasePointerCapture(e.pointerId);
  els.panes.classList.remove("is-resizing");
});
els.divider.addEventListener("dblclick", () => setSplit(50));

/* Layout switch: editor only, both panes, or preview only. */
function setMode(mode) {
  els.panes.classList.remove("mode-edit", "mode-both", "mode-view");
  els.panes.classList.add(`mode-${mode}`);
  for (const button of els.mode.querySelectorAll("[data-mode]")) {
    button.setAttribute("aria-checked", String(button.dataset.mode === mode));
  }
  if (mode !== "edit" && rendering.dirty) {
    renderPreview(false);
    revealCaret();
  }
  if (mode !== "view") view.focus();
}
els.mode.addEventListener("click", (e) => {
  const button = e.target.closest("[data-mode]");
  if (button) setMode(button.dataset.mode);
});

/* ——— Start: the file from the command line (opened "with" the reader: view only), else a new document ——— */

invoke("initial_file")
  .then((path) => {
    if (!path) return setDocument(null, NEW_DOCUMENT);
    setMode("view");
    return openPath(path);
  })
  .catch((err) => {
    showError(err);
    setDocument(null, NEW_DOCUMENT);
  });
