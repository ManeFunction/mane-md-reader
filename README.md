# Mane MD Reader

A small desktop editor for Mane MarkDown (`*.mane.md`) files: you write the text on the left and see the rendered page
on the right. The preview runs the real [mane-md](https://github.com/ManeFunction/mane-md) renderer, not an imitation of
it, so with the same stylesheet you see the same page you are going to publish, with images and videos. It doesn't need
a web server and works offline.

It's built with [Tauri 2](https://tauri.app), so there is no bundled browser inside. The app uses the web engine your
system already has: WebKitGTK on Linux, WKWebView on macOS and WebView2 on Windows.

## Features

**Editor**

- Markdown highlighting, line numbers, search (Ctrl+F) and undo, all of that is CodeMirror 6.
- If another program changes the file, the reader notices it. It just reloads the file when you have no unsaved edits, and
  asks you what to do when you have some.
- It asks before closing or opening another file if you have unsaved changes. Saving writes a temporary file first and
  then replaces the original, so a failed save can't leave you with half of a document.

**Preview**

- It updates while you type, and relative paths like `images/shot.png` are resolved next to the file.
- It follows the caret: move to another section, and the preview scrolls there. It works the other way too, double-click
  the preview to jump to that section in the editor.
- The switch at the top shows the editor, the preview or both. A file passed on the command line opens in the
  preview only.

**Themes**

- The default one is the built-in `paper.css`, the same as in mane-md, and `terminal.css` and `mobile.css` are built in too.
  The picker also lists every `.css` file next to the document, and with **Select…** you can take one from anywhere (the
  last 10 of them stay in the list).
- `mobile.css` takes its pixel fonts from Google Fonts, so without internet it shows regular system fonts instead.
- A theme completely replaces `paper.css`, the same way as on a page that links only that stylesheet. So if yours is
  made to go on top of `paper.css`, `@import` it first.
- Every recent file remembers its theme. If a file doesn't have one yet, it opens in the theme you are already using.

**Files**

- Drag a file onto the window to open it, or pass it on the command line: `mane-md-reader notes.mane.md`.
- **File → Recent** keeps the last 10 files. The ones you moved or deleted disappear from the list.

| Shortcut | Action |
|---|---|
| Ctrl+N | New document |
| Ctrl+O | Open |
| Ctrl+S | Save |
| Ctrl+Shift+S | Save as |
| Ctrl+R | Refresh the preview (rebuilds the whole page) |

On macOS use Cmd instead of Ctrl.

## Building

First of all, you need [Rust](https://rustup.rs), Node.js 20+ and the
[Tauri system dependencies](https://tauri.app/start/prerequisites/) for your OS. For example, on Fedora:

```sh
sudo dnf install webkit2gtk4.1-devel libsoup3-devel librsvg2-devel openssl-devel
```

Then:

```sh
npm install
npm run tauri dev      # run with hot reload
npm run tauri build    # release build and installers in src-tauri/target/release/bundle
```

You can only build for the OS you are on, so the Windows version needs Windows and the macOS version needs a Mac (or
let CI do both).

## Updating the renderer

The app doesn't download mane-md, it has its own copies of `mane-md.js`, `mane-md-page.js`, `paper.css`,
`terminal.css`, `mobile.css` and `marked` in `src-tauri/vendor/`, and they are built into the app. So after changing
mane-md, you need to copy them again:

```sh
npm run sync-mane-md                            # takes mane-md from ../inkedkettle/mane-md
MANE_MD_DIR=/path/to/mane-md npm run sync-mane-md
```

## How it works

- `src/main.js` is the editor window. It sends the text to the preview, which is an iframe, with `postMessage`.
- The iframe loads from the `mmd://` protocol (`http://mmd.localhost` on Windows), and `src-tauri/src/preview.rs` handles
  it. The iframe's URL is the document's folder, that's why relative paths just work. Only images, videos, audio,
  stylesheets and fonts are served from disk, so a document cannot read anything else.
- `src-tauri/preview/preview-host.js` works inside the iframe. It passes the text to `ManeMD.mount()` and takes care of
  scrolling, links and shortcuts.
- Live updates are incremental: a worker parses the text, and then only the changed parts of the page are replaced.
  Because of that, images don't reload and videos keep playing while you type.
- WebKitGTK on Linux plays video and audio only from `http(s)` and `blob:` addresses, so the preview fetches every media
  file once and plays it from a blob.
- The iframe is sandboxed, so nothing in a document can call the app's commands. Web links open in your default browser.

## License

MIT. The bundled mane-md and marked are under MIT too, their licenses are in `src-tauri/vendor/`.
