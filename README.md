# Mane MD Reader

A small desktop editor for Mane MarkDown (`*.mane.md`) files: the text on the left, the rendered page on the right.
The preview runs the real [mane-md](https://github.com/ManeFunction/mane-md) renderer and stylesheet, so it looks
exactly like the published page, images and videos included. It needs no web server and works offline.

Built with [Tauri 2](https://tauri.app): the app uses the system's own web engine (WebKitGTK on Linux, WKWebView on
macOS, WebView2 on Windows) and ships no browser of its own.

## Features

- Editor with Markdown highlighting, line numbers, search (Ctrl+F) and undo (CodeMirror 6).
- Live preview, re-rendered as you type. Relative paths such as `images/shot.png` resolve next to the file.
- The preview follows the caret: entering another section scrolls the preview to it. Double-click the preview to
  jump the editor to that section.
- Theme picker: any `.css` file next to the document, or one picked with Select…, replaces `terminal.css` in the preview, as on a page that links only that stylesheet. A theme made to go on top of `terminal.css` should `@import` it first.
  **Select…** picks a stylesheet from anywhere; the last 10 picked files stay in the list.
  Each recent file remembers its theme; a file without one opens in the theme already in use.
- Notices changes made by other programs: reloads the file when you have no unsaved edits, otherwise asks.
- Asks before closing or opening another file with unsaved changes. Saves write a temporary file, then replace the
  original.
- **File → Recent** lists the last 10 files; ones that were moved or deleted drop off the list.
- Drag a file onto the window to open it, or pass it on the command line: `mane-md-reader notes.mane.md`.

| Shortcut | Action |
|---|---|
| Ctrl+N | New document |
| Ctrl+O | Open |
| Ctrl+S | Save |
| Ctrl+Shift+S | Save as |
| Ctrl+R | Refresh the preview: rebuild the whole page |

On macOS use Cmd instead of Ctrl.

## Building

You need [Rust](https://rustup.rs), Node.js 20+ and the
[Tauri system dependencies](https://tauri.app/start/prerequisites/) for your OS. On Fedora:

```sh
sudo dnf install webkit2gtk4.1-devel libsoup3-devel librsvg2-devel openssl-devel
```

Then:

```sh
npm install
npm run tauri dev      # run with hot reload
npm run tauri build    # release build and installers in src-tauri/target/release/bundle
```

Builds are per OS: build the Windows version on Windows and the macOS version on a Mac (or in CI).

## Updating the renderer

`src-tauri/vendor/` holds copies of `mane-md.js`, `mane-md-page.js`, `terminal.css` and `marked`, built into the app.
After changing mane-md, copy them again:

```sh
npm run sync-mane-md                            # mane-md at ../inkedkettle/mane-md
MANE_MD_DIR=/path/to/mane-md npm run sync-mane-md
```

## How it works

- `src/main.js` is the editor window. It sends the text to the preview iframe with `postMessage`.
- The iframe loads from the `mmd://` protocol (`http://mmd.localhost` on Windows), handled in
  `src-tauri/src/preview.rs`. Its URL is the document's folder, so relative paths in the document load from disk.
  Only images, videos, audio, stylesheets and fonts are served from disk.
- `src-tauri/preview/preview-host.js` runs in the iframe: it hands the text to `ManeMD.mount()` and handles scrolling,
  links and shortcuts.
- Live updates are incremental: a worker parses the text, and only the parts of the page that changed are replaced, so
  images and playing videos stay as they are.
- On Linux, WebKitGTK plays video and audio only from `http(s)` and `blob:` addresses, so the preview fetches media
  files once and plays them from blobs.
- The iframe is sandboxed: content in a document cannot call the app's commands. Web links open in the default
  browser.

## License

MIT. The bundled mane-md and marked are MIT-licensed too (see `src-tauri/vendor/`).
