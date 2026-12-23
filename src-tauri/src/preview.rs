//! The `mmd` protocol behind the preview iframe.
//!
//! URLs mirror the file system, so relative paths in a document resolve next to it:
//!   mmd://preview/home/me/doc/__mane_preview__.html   the preview page for /home/me/doc
//!   mmd://preview/home/me/doc/images/a.png             a file from disk
//!   mmd://preview/__mane__/mane-md.js                  the embedded renderer
//! On Windows the same URLs are http://mmd.localhost/C:/Users/me/doc/...
//!
//! Only media, stylesheets and fonts are served from disk: the preview cannot read
//! other files, even when a document links to them.

use std::borrow::Cow;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::PathBuf;

use percent_encoding::percent_decode_str;
use tauri::http::{header, Request, Response, StatusCode};

type Body = Cow<'static, [u8]>;

const PREVIEW_PAGE: &str = "__mane_preview__.html";
const PREVIEW_HTML: &[u8] = include_bytes!("../preview/preview.html");

/// Embedded files under /__mane__/.
const ASSETS: &[(&str, &[u8], &str)] = &[
    ("mane-md.js", include_bytes!("../vendor/mane-md.js"), "text/javascript"),
    ("mane-md-page.js", include_bytes!("../vendor/mane-md-page.js"), "text/javascript"),
    ("paper.css", include_bytes!("../vendor/paper.css"), "text/css"),
    ("terminal.css", include_bytes!("../vendor/terminal.css"), "text/css"),
    ("mobile.css", include_bytes!("../vendor/mobile.css"), "text/css"),
    ("marked.umd.js", include_bytes!("../vendor/marked.umd.js"), "text/javascript"),
    ("preview-host.js", include_bytes!("../preview/preview-host.js"), "text/javascript"),
];

/// Extensions served from disk, with their MIME types.
const DISK_TYPES: &[(&str, &str)] = &[
    ("png", "image/png"),
    ("jpg", "image/jpeg"),
    ("jpeg", "image/jpeg"),
    ("gif", "image/gif"),
    ("webp", "image/webp"),
    ("avif", "image/avif"),
    ("svg", "image/svg+xml"),
    ("ico", "image/x-icon"),
    ("bmp", "image/bmp"),
    ("mp4", "video/mp4"),
    ("m4v", "video/mp4"),
    ("webm", "video/webm"),
    ("ogg", "video/ogg"),
    ("ogv", "video/ogg"),
    ("mov", "video/quicktime"),
    ("mp3", "audio/mpeg"),
    ("wav", "audio/wav"),
    ("css", "text/css"),
    ("woff", "font/woff"),
    ("woff2", "font/woff2"),
    ("ttf", "font/ttf"),
    ("otf", "font/otf"),
];

/// Largest chunk sent for an open-ended range request (`bytes=N-`), so videos stream.
const MAX_RANGE_CHUNK: u64 = 4 * 1024 * 1024;

pub fn handle(request: &Request<Vec<u8>>) -> Response<Body> {
    let path = percent_decode_str(request.uri().path())
        .decode_utf8_lossy()
        .into_owned();

    if let Some(name) = path.strip_prefix("/__mane__/") {
        return match ASSETS.iter().find(|(n, _, _)| *n == name) {
            Some((_, bytes, mime)) => ok(Cow::Borrowed(bytes), mime),
            None => status(StatusCode::NOT_FOUND),
        };
    }
    if path == format!("/{PREVIEW_PAGE}") || path.ends_with(&format!("/{PREVIEW_PAGE}")) {
        return ok(Cow::Borrowed(PREVIEW_HTML), "text/html; charset=utf-8");
    }

    let range = request
        .headers()
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok());
    serve_disk(&path, range)
}

fn serve_disk(url_path: &str, range: Option<&str>) -> Response<Body> {
    let file_path = to_fs_path(url_path);
    let ext = file_path
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    let Some((_, mime)) = DISK_TYPES.iter().find(|(e, _)| *e == ext) else {
        return status(StatusCode::FORBIDDEN);
    };
    let Ok(mut file) = File::open(&file_path) else {
        return status(StatusCode::NOT_FOUND);
    };
    let Ok(len) = file.metadata().map(|m| m.len()) else {
        return status(StatusCode::NOT_FOUND);
    };

    if let Some(spec) = range {
        let Some((start, end)) = parse_range(spec, len) else {
            return Response::builder()
                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                .header(header::CONTENT_RANGE, format!("bytes */{len}"))
                .body(Cow::Borrowed(&[][..]))
                .unwrap();
        };
        let mut buf = vec![0; (end - start + 1) as usize];
        if file.seek(SeekFrom::Start(start)).is_err() || file.read_exact(&mut buf).is_err() {
            return status(StatusCode::INTERNAL_SERVER_ERROR);
        }
        return Response::builder()
            .status(StatusCode::PARTIAL_CONTENT)
            .header(header::CONTENT_TYPE, *mime)
            .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{len}"))
            .header(header::CONTENT_LENGTH, buf.len())
            .header(header::ACCEPT_RANGES, "bytes")
            .header(header::CACHE_CONTROL, "no-cache")
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
            .body(Cow::Owned(buf))
            .unwrap();
    }

    let mut buf = Vec::with_capacity(len as usize);
    if file.read_to_end(&mut buf).is_err() {
        return status(StatusCode::INTERNAL_SERVER_ERROR);
    }
    Response::builder()
        .header(header::CONTENT_TYPE, *mime)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, buf.len())
        .header(header::CACHE_CONTROL, "no-cache")
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .body(Cow::Owned(buf))
        .unwrap()
}

/// "/C:/Users/x" is a Windows drive path; anything else is used as is.
fn to_fs_path(url_path: &str) -> PathBuf {
    let bytes = url_path.as_bytes();
    let is_drive = bytes.len() >= 3 && bytes[0] == b'/' && bytes[1].is_ascii_alphabetic() && bytes[2] == b':';
    PathBuf::from(if is_drive { &url_path[1..] } else { url_path })
}

/// One range of `bytes=start-end`, `bytes=start-` or `bytes=-suffix`, clamped to the file.
fn parse_range(spec: &str, len: u64) -> Option<(u64, u64)> {
    let spec = spec.trim().strip_prefix("bytes=")?;
    let (a, b) = spec.split(',').next()?.trim().split_once('-')?;
    if len == 0 {
        return None;
    }
    let (start, end) = match (a.trim(), b.trim()) {
        ("", suffix) => {
            let n: u64 = suffix.parse().ok()?;
            (len.saturating_sub(n), len - 1)
        }
        (s, "") => {
            let start: u64 = s.parse().ok()?;
            (start, (start + MAX_RANGE_CHUNK - 1).min(len - 1))
        }
        (s, e) => (s.parse().ok()?, e.parse::<u64>().ok()?.min(len - 1)),
    };
    (start <= end && start < len).then_some((start, end))
}

fn ok(body: Body, mime: &str) -> Response<Body> {
    Response::builder()
        .header(header::CONTENT_TYPE, mime)
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .body(body)
        .unwrap()
}

fn status(code: StatusCode) -> Response<Body> {
    Response::builder()
        .status(code)
        .body(Cow::Borrowed(&[][..]))
        .unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranges() {
        assert_eq!(parse_range("bytes=0-99", 1000), Some((0, 99)));
        assert_eq!(parse_range("bytes=900-", 1000), Some((900, 999)));
        assert_eq!(parse_range("bytes=-100", 1000), Some((900, 999)));
        assert_eq!(parse_range("bytes=0-5000", 1000), Some((0, 999)));
        assert_eq!(parse_range("bytes=1000-", 1000), None);
        assert_eq!(parse_range("bytes=0-", 0), None);
    }

    #[test]
    fn paths() {
        assert_eq!(to_fs_path("/home/me/a.png"), PathBuf::from("/home/me/a.png"));
        assert_eq!(to_fs_path("/C:/Users/a.png"), PathBuf::from("C:/Users/a.png"));
    }
}
