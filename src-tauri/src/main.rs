// Mane MD Reader: CodeMirror on the left, the real mane-md.js renderer on the right.
// The preview runs in an iframe served by the `mmd` protocol (see preview.rs).
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod preview;

use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

/// The first command-line argument that is an existing file, as an absolute path.
#[tauri::command]
fn initial_file() -> Option<String> {
    std::env::args_os()
        .skip(1)
        .map(PathBuf::from)
        .find(|p| p.is_file())
        .map(|p| std::path::absolute(&p).unwrap_or(p))
        .map(|p| p.to_string_lossy().into_owned())
}

#[tauri::command]
fn read_text(path: String) -> Result<String, String> {
    fs::read_to_string(&path).map_err(|e| format!("Could not read {path}: {e}"))
}

/// Writes next to the target, then renames over it, so a failed save never leaves a cut file.
#[tauri::command]
fn write_text(path: String, contents: String) -> Result<(), String> {
    let target = Path::new(&path);
    let name = target
        .file_name()
        .ok_or_else(|| format!("Not a file path: {path}"))?
        .to_string_lossy();
    let tmp = target.with_file_name(format!(".{name}.mane-md-reader.tmp"));
    let result = (|| {
        fs::write(&tmp, contents.as_bytes())?;
        if let Ok(meta) = fs::metadata(target) {
            fs::set_permissions(&tmp, meta.permissions())?;
        }
        fs::rename(&tmp, target)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result.map_err(|e| format!("Could not save {path}: {e}"))
}

/// Last modification time in ms, to notice edits made by other programs.
#[tauri::command]
fn file_mtime(path: String) -> Option<u64> {
    let modified = fs::metadata(path).ok()?.modified().ok()?;
    Some(modified.duration_since(UNIX_EPOCH).ok()?.as_millis() as u64)
}

/// Embedded themes, always in the picker.
const BUILT_IN_THEMES: [&str; 3] = ["paper.css", "terminal.css", "mobile.css"];

/// Stylesheets next to the document, offered as preview themes (the built-in ones excluded).
#[tauri::command]
fn list_themes(dir: String) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(dir)
        .map(|entries| {
            entries
                .flatten()
                .filter(|e| e.path().is_file())
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .filter(|n| n.to_lowercase().ends_with(".css") && !BUILT_IN_THEMES.contains(&n.as_str()))
                .collect()
        })
        .unwrap_or_default();
    names.sort();
    names
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .register_uri_scheme_protocol("mmd", |_ctx, request| preview::handle(&request))
        .invoke_handler(tauri::generate_handler![
            initial_file,
            read_text,
            write_text,
            file_mtime,
            list_themes
        ])
        .run(tauri::generate_context!())
        .expect("error while running Mane MD Reader");
}
