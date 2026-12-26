use std::fs;
use std::sync::Mutex;
use tauri::{Emitter, Manager};

// Store the pending file path until Angular is ready
struct PendingFile(Mutex<Option<String>>);

const UTF8_BOM: &[u8] = &[0xEF, 0xBB, 0xBF];

#[derive(serde::Serialize, Debug, PartialEq)]
struct FileData {
    content: String,
    /// The file started with a UTF-8 byte order mark, to be written back on save.
    bom: bool,
    /// The file is not UTF-8. Saving over it would change its encoding or lose bytes.
    converted: bool,
}

fn decode(bytes: &[u8]) -> FileData {
    let utf16 = |read: fn([u8; 2]) -> u16| {
        let units: Vec<u16> = bytes[2..].chunks_exact(2).map(|c| read([c[0], c[1]])).collect();
        FileData { content: String::from_utf16_lossy(&units), bom: false, converted: true }
    };
    if bytes.starts_with(&[0xFF, 0xFE]) {
        return utf16(u16::from_le_bytes);
    }
    if bytes.starts_with(&[0xFE, 0xFF]) {
        return utf16(u16::from_be_bytes);
    }
    let (body, bom) = match bytes.strip_prefix(UTF8_BOM) {
        Some(rest) => (rest, true),
        None => (bytes, false),
    };
    match std::str::from_utf8(body) {
        Ok(text) => FileData { content: text.to_owned(), bom, converted: false },
        Err(_) => FileData {
            content: String::from_utf8_lossy(body).into_owned(),
            bom,
            converted: true,
        },
    }
}

// `async` runs these off the main thread, so large files don't freeze the window.
#[tauri::command(async)]
fn save_file(path: String, content: String, bom: bool) -> Result<(), String> {
    let mut bytes = if bom { UTF8_BOM.to_vec() } else { Vec::new() };
    bytes.extend_from_slice(content.as_bytes());
    fs::write(&path, bytes).map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn read_file(path: String) -> Result<FileData, String> {
    fs::read(&path).map(|bytes| decode(&bytes)).map_err(|e| e.to_string())
}

/// First CLI argument that looks like a file path, resolved against `cwd`.
fn file_arg(args: &[String], cwd: &std::path::Path) -> Option<String> {
    let arg = args
        .iter()
        .skip(1)
        .find(|a| !a.starts_with("--") && !a.starts_with("tauri://"))?;
    let p = std::path::Path::new(arg);
    let abs = if p.is_absolute() { p.to_path_buf() } else { cwd.join(p) };
    Some(abs.to_string_lossy().into_owned())
}

// Angular calls this once it's ready to receive the file
#[tauri::command]
fn get_pending_file(state: tauri::State<PendingFile>) -> Option<String> {
    state.0.lock().unwrap().take()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // Must be registered first, per the plugin docs.
        .plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.set_focus();
                let _ = window.unminimize();
            }
            // Second instance: emit directly (window is already running)
            if let Some(path) = file_arg(&args, std::path::Path::new(&cwd)) {
                app.emit("open-file", path).ok();
            }
        }))
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_store::Builder::new().build())
        .manage(PendingFile(Mutex::new(None)))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            save_file,
            read_file,
            get_pending_file
        ])
        .setup(|app| {
            let args: Vec<String> = std::env::args().collect();
            let cwd = std::env::current_dir().unwrap_or_default();
            if let Some(path) = file_arg(&args, &cwd) {
                *app.state::<PendingFile>().0.lock().unwrap() = Some(path);
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_utf8_with_and_without_bom() {
        let plain = decode("héllo".as_bytes());
        assert_eq!(plain, FileData { content: "héllo".into(), bom: false, converted: false });
        let marked = decode(b"\xEF\xBB\xBFhi");
        assert_eq!(marked, FileData { content: "hi".into(), bom: true, converted: false });
    }

    #[test]
    fn flags_other_encodings_as_converted() {
        let utf16 = decode(&[0xFF, 0xFE, b'h', 0, b'i', 0]);
        assert_eq!(utf16, FileData { content: "hi".into(), bom: false, converted: true });
        assert!(decode(b"caf\xE9").converted);
    }

    #[test]
    fn save_then_read_round_trips() {
        let path = std::env::temp_dir().join(format!("xeditor-test-{}.txt", std::process::id()));
        let path = path.to_string_lossy().into_owned();
        save_file(path.clone(), "a\r\nb".into(), true).unwrap();
        let data = read_file(path.clone()).unwrap();
        fs::remove_file(path).unwrap();
        assert_eq!(data, FileData { content: "a\r\nb".into(), bom: true, converted: false });
    }

    #[test]
    fn file_arg_skips_flags_and_resolves_relative_paths() {
        let args = ["app", "--flag", "a.txt"].map(String::from);
        let cwd = std::path::Path::new("base");
        assert_eq!(file_arg(&args, cwd), Some(cwd.join("a.txt").to_string_lossy().into_owned()));
        assert_eq!(file_arg(&args[..2], cwd), None);
    }
}
