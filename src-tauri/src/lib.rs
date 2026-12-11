pub mod bridge;
pub mod exec;
pub mod preamble;
pub mod quote;
pub mod store;
#[cfg(feature = "voice")]
pub mod voice;

use bridge::{BridgeError, KitchenBridge, KitchenInfo, KitchenStatus, Reply, Sent};
use serde::Serialize;
use std::sync::Arc;
use store::{KitchenRef, Project, Store};
use tauri::State;

type Bridge = Arc<KitchenBridge>;

/// Error shape the UI receives: a kind it can branch on plus readable text.
#[derive(Debug, Serialize)]
pub struct UiError {
    pub(crate) kind: String,
    pub(crate) message: String,
}

impl From<BridgeError> for UiError {
    fn from(e: BridgeError) -> Self {
        let kind = serde_json::to_value(&e)
            .ok()
            .and_then(|v| v.get("kind").and_then(|k| k.as_str()).map(str::to_string))
            .unwrap_or_else(|| "failed".into());
        UiError { kind, message: e.to_string() }
    }
}

impl From<std::io::Error> for UiError {
    fn from(e: std::io::Error) -> Self {
        BridgeError::from(e).into()
    }
}

type R<T> = Result<T, UiError>;

/// Run blocking bridge work off the UI thread.
async fn blocking<T: Send + 'static>(
    b: &State<'_, Bridge>,
    f: impl FnOnce(&KitchenBridge) -> R<T> + Send + 'static,
) -> R<T> {
    let b = Arc::clone(b.inner());
    tauri::async_runtime::spawn_blocking(move || f(&b))
        .await
        .map_err(|e| UiError { kind: "failed".into(), message: e.to_string() })?
}

#[tauri::command]
async fn list_projects(b: State<'_, Bridge>) -> R<Vec<Project>> {
    blocking(&b, |b| Ok(b.ensure_seeded()?)).await
}

#[tauri::command]
async fn add_project(b: State<'_, Bridge>, name: String, folder: String, host: String, kitchen: String) -> R<Project> {
    blocking(&b, move |b| {
        let host = if host.trim().is_empty() { store::LOCAL.to_string() } else { host.trim().to_string() };
        Ok(b.store().add_project(&name, folder.trim(), KitchenRef { host, name: kitchen.trim().to_string() })?)
    })
    .await
}

#[tauri::command]
async fn rename_project(b: State<'_, Bridge>, id: String, name: String) -> R<Project> {
    blocking(&b, move |b| Ok(b.store().rename_project(&id, &name)?)).await
}

#[tauri::command]
async fn remove_project(b: State<'_, Bridge>, id: String) -> R<()> {
    blocking(&b, move |b| Ok(b.store().remove_project(&id)?)).await
}

#[tauri::command]
async fn list_kitchens(b: State<'_, Bridge>, host: String) -> R<Vec<KitchenInfo>> {
    blocking(&b, move |b| Ok(b.list_kitchens(&host)?)).await
}

#[tauri::command]
async fn kitchen_status(b: State<'_, Bridge>, id: String) -> R<KitchenStatus> {
    blocking(&b, move |b| Ok(b.status(&b.store().get_project(&id)?)?)).await
}

#[tauri::command]
async fn has_beads(b: State<'_, Bridge>, id: String) -> R<bool> {
    blocking(&b, move |b| Ok(b.has_beads(&b.store().get_project(&id)?)?)).await
}

#[tauri::command]
async fn bd_init(b: State<'_, Bridge>, id: String) -> R<String> {
    blocking(&b, move |b| Ok(b.bd_init(&b.store().get_project(&id)?)?)).await
}

#[tauri::command]
async fn send_to_sous(b: State<'_, Bridge>, id: String, text: String) -> R<Sent> {
    blocking(&b, move |b| Ok(b.send_to_sous(&b.store().get_project(&id)?, &text)?)).await
}

#[tauri::command]
async fn poll_replies(b: State<'_, Bridge>, id: String, message_id: String) -> R<Vec<Reply>> {
    blocking(&b, move |b| Ok(b.poll_replies(&b.store().get_project(&id)?, &message_id)?)).await
}

pub fn run() {
    let bridge = KitchenBridge::open(Store::new(Store::default_dir()));
    let builder = tauri::Builder::default().plugin(tauri_plugin_dialog::init()).manage(Arc::new(bridge));
    #[cfg(feature = "voice")]
    let (builder, voice_handler) = (builder.manage(voice::state()), voice::handler());
    let core_handler: Box<dyn Fn(tauri::ipc::Invoke) -> bool + Send + Sync> = Box::new(tauri::generate_handler![
            list_projects,
            add_project,
            rename_project,
            remove_project,
            list_kitchens,
            kitchen_status,
            has_beads,
            bd_init,
            send_to_sous,
            poll_replies,
        ]);
    builder
        .invoke_handler(move |invoke| {
            #[cfg(feature = "voice")]
            if invoke.message.command().starts_with("voice_") {
                return voice_handler(invoke);
            }
            core_handler(invoke)
        })
        .run(tauri::generate_context!())
        .expect("error while running Yoke");
}
