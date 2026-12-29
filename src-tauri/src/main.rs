#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod worker;

use serde_json::Value;
use tauri::{AppHandle, Manager, RunEvent};
use worker::Runtime;

#[tauri::command]
async fn burger_request(
    app: AppHandle,
    method: String,
    params: Option<Value>,
) -> Result<Value, String> {
    if !matches!(
        method.as_str(),
        "ask" | "cancel" | "listen" | "speak" | "system" | "open-link" | "knowledge"
    ) {
        return Err("Unknown Burger command.".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Runtime>();
        state
            .worker(&app)?
            .call(&method, params.unwrap_or(Value::Null))
    })
    .await
    .map_err(|error| error.to_string())?
}

fn main() {
    tauri::Builder::default()
        .manage(Runtime::default())
        .invoke_handler(tauri::generate_handler![burger_request])
        .build(tauri::generate_context!())
        .expect("failed to start Burger")
        .run(|app, event| {
            if matches!(event, RunEvent::Exit) {
                app.state::<Runtime>().shutdown();
            }
        });
}
