#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{fs, sync::Mutex};

use forge_native_notes::{Note, Notes};
use tauri::{Manager, State};

#[tauri::command]
async fn list_notes(notes: State<'_, Mutex<Notes>>) -> Result<Vec<Note>, String> {
    notes.lock().map_err(|_| "Notes storage is unavailable.".to_string())?.list()
}

#[tauri::command]
async fn add_note(body: String, notes: State<'_, Mutex<Notes>>) -> Result<Note, String> {
    notes.lock().map_err(|_| "Notes storage is unavailable.".to_string())?.add(&body)
}

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            let directory = app.path().app_local_data_dir()?;
            fs::create_dir_all(&directory)?;
            app.manage(Mutex::new(Notes::open(&directory.join("notes.sqlite3"))?));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![list_notes, add_note])
        .run(tauri::generate_context!())
        .expect("could not start Native Notes");
}
