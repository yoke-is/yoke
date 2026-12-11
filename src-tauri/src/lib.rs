pub mod agents;
pub mod beads;
pub mod bots;
pub mod bridge;
pub mod chat;
pub mod exec;
pub mod links;
pub mod preamble;
pub mod quote;
pub mod relay;
pub mod room;
pub mod rooms;
pub mod seal;
pub mod store;
pub mod updater;
#[cfg(feature = "voice")]
pub mod voice;

use bridge::{BridgeError, KitchenBridge, KitchenInfo, KitchenStatus};
use chat::{Event, Polled, Threads};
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
async fn remove_project(b: State<'_, Bridge>, r: State<'_, Arc<rooms::Rooms>>, id: String) -> R<()> {
    let r = Arc::clone(r.inner());
    blocking(&b, move |b| {
        b.store().remove_project(&id)?;
        // The project is gone either way; stale names only take a little space.
        let _ = agents::forget_project(b.store(), &id);
        // Its room goes with it: guests are removed and the key is forgotten.
        // The relay may be slow or away, so not while the window waits; an
        // unfinished close is finished at the next launch.
        std::thread::spawn(move || {
            if let Err(e) = r.close(&id, true) {
                eprintln!("yoke: closing the removed project's room: {e}");
            }
        });
        Ok(())
    })
    .await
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

/// The project's thread as recorded, without polling.
#[tauri::command]
async fn chat_history(b: State<'_, Bridge>, t: State<'_, Arc<Threads>>, id: String) -> R<Vec<Event>> {
    let t = Arc::clone(t.inner());
    blocking(&b, move |_| Ok(t.load(&id)?)).await
}

/// Send `text` in project `id`'s thread to project `to`'s chief of staff,
/// with `context` (what was selected in the window) ahead of it if given.
#[tauri::command]
async fn chat_send(
    b: State<'_, Bridge>,
    t: State<'_, Arc<Threads>>,
    id: String,
    to: String,
    text: String,
    context: Option<String>,
) -> R<Event> {
    let t = Arc::clone(t.inner());
    blocking(&b, move |b| {
        b.store().get_project(&id)?;
        Ok(t.send_with(b, &id, &b.store().get_project(&to)?, &text, context.as_deref(), &b.host_author())?)
    })
    .await
}

/// Record a line of an @-bot exchange in project `id`'s thread. Only the
/// host asks bots, so a "me" line is the host's.
#[tauri::command]
async fn chat_record(b: State<'_, Bridge>, t: State<'_, Arc<Threads>>, id: String, mut event: Event) -> R<()> {
    let t = Arc::clone(t.inner());
    blocking(&b, move |b| {
        if let Event::Bot { role, author, .. } = &mut event {
            if role == "me" {
                *author = b.host_author();
            }
        }
        Ok(t.record(&id, &event)?)
    })
    .await
}

/// Collect replies to the thread's open messages; returns the whole thread.
#[tauri::command]
async fn chat_poll(b: State<'_, Bridge>, t: State<'_, Arc<Threads>>, id: String) -> R<Polled> {
    let t = Arc::clone(t.inner());
    blocking(&b, move |b| Ok(t.poll(b, &id)?)).await
}

#[tauri::command]
async fn beads_list(b: State<'_, Bridge>, id: String) -> R<Vec<beads::Bead>> {
    blocking(&b, move |b| Ok(beads::list(b, &b.store().get_project(&id)?)?)).await
}

/// Open an http(s) link from a reply in the default browser.
#[tauri::command]
async fn open_url(url: String) -> R<()> {
    tauri::async_runtime::spawn_blocking(move || links::open(&url))
        .await
        .map_err(|e| UiError { kind: "failed".into(), message: e.to_string() })?
        .map_err(UiError::from)
}

#[tauri::command]
async fn bead_show(b: State<'_, Bridge>, id: String, bead: String) -> R<beads::BeadDetail> {
    blocking(&b, move |b| Ok(beads::show(b, &b.store().get_project(&id)?, &bead)?)).await
}

/// What the Settings screen shows: bot aliases, Plow home, tool paths and the update check.
#[derive(Serialize)]
struct SettingsView {
    bots: bots::BotSettings,
    tools: store::ToolPaths,
    auto_update: bool,
}

#[tauri::command]
async fn get_settings(b: State<'_, Bridge>) -> R<SettingsView> {
    blocking(&b, |b| {
        let c = b.config();
        Ok(SettingsView { bots: bots::load(b.store())?, tools: c.tools, auto_update: !c.no_auto_update })
    })
    .await
}

#[tauri::command]
async fn set_auto_update(b: State<'_, Bridge>, on: bool) -> R<bool> {
    blocking(&b, move |b| Ok(b.set_auto_update(on)?)).await
}

#[tauri::command]
async fn set_bot_alias(b: State<'_, Bridge>, alias: String, chat: String) -> R<bots::BotSettings> {
    blocking(&b, move |b| Ok(bots::set_alias(b.store(), &alias, &chat)?)).await
}

#[tauri::command]
async fn remove_bot_alias(b: State<'_, Bridge>, alias: String) -> R<bots::BotSettings> {
    blocking(&b, move |b| Ok(bots::remove_alias(b.store(), &alias)?)).await
}

#[tauri::command]
async fn set_plow_home(b: State<'_, Bridge>, path: Option<String>) -> R<bots::BotSettings> {
    blocking(&b, move |b| Ok(bots::set_plow_home(b.store(), path.as_deref())?)).await
}

#[tauri::command]
async fn set_tool_path(b: State<'_, Bridge>, tool: String, path: Option<String>) -> R<store::ToolPaths> {
    blocking(&b, move |b| Ok(b.set_tool(&tool, path.as_deref())?)).await
}

#[tauri::command]
async fn bot_send(b: State<'_, Bridge>, alias: String, text: String) -> R<bots::BotSent> {
    blocking(&b, move |b| {
        let (plow, chat) = bots::for_alias(b, &alias)?;
        Ok(plow.send(&chat, &text)?)
    })
    .await
}

#[tauri::command]
async fn bot_poll(b: State<'_, Bridge>, alias: String, after: Vec<String>) -> R<Vec<bots::BotMessage>> {
    blocking(&b, move |b| {
        let (plow, chat) = bots::for_alias(b, &alias)?;
        Ok(plow.replies(&chat, &after)?)
    })
    .await
}

#[tauri::command]
async fn agent_aliases(b: State<'_, Bridge>) -> R<agents::Aliases> {
    blocking(&b, |b| Ok(agents::load_aliases(b.store())?)).await
}

#[tauri::command]
async fn set_agent_alias(b: State<'_, Bridge>, id: String, cook: String, alias: String) -> R<agents::Aliases> {
    blocking(&b, move |b| {
        b.store().get_project(&id)?;
        Ok(agents::set_alias(b.store(), &id, &cook, &alias)?)
    })
    .await
}

/// A cook's screen: `kitchen peek` (`full`: with its scrollback).
#[tauri::command]
async fn agent_peek(b: State<'_, Bridge>, id: String, cook: String, full: bool) -> R<agents::Screen> {
    blocking(&b, move |b| Ok(agents::peek(b, &b.store().get_project(&id)?, &cook, full)?)).await
}

#[tauri::command]
async fn agent_brief(b: State<'_, Bridge>, id: String) -> R<agents::Brief> {
    blocking(&b, move |b| Ok(agents::brief(b, &b.store().get_project(&id)?)?)).await
}

// ---- Rooms (multiplayer): the host's side. Guests never reach these. ----

type RoomsState<'a> = State<'a, Arc<rooms::Rooms>>;

async fn on_rooms<T: Send + 'static>(r: RoomsState<'_>, f: impl FnOnce(&rooms::Rooms) -> Result<T, String> + Send + 'static) -> R<T> {
    let r = Arc::clone(r.inner());
    tauri::async_runtime::spawn_blocking(move || f(&r))
        .await
        .map_err(|e| UiError { kind: "failed".into(), message: e.to_string() })?
        .map_err(|message| UiError { kind: if message == rooms::UNREADABLE { "unreadable_room" } else { "failed" }.into(), message })
}

#[tauri::command]
async fn room_view(r: RoomsState<'_>, id: String) -> R<Option<rooms::RoomView>> {
    on_rooms(r, move |r| Ok(r.view(&id))).await
}

/// Open a room for project `id` on the relay, so guests can be invited.
#[tauri::command]
async fn room_create(r: RoomsState<'_>, id: String) -> R<rooms::RoomView> {
    on_rooms(r, move |r| r.create(&id)).await
}

/// A single-use invite link (it carries the room key: show it, never log it).
#[tauri::command]
async fn room_invite(r: RoomsState<'_>, id: String) -> R<String> {
    on_rooms(r, move |r| r.invite(&id)).await
}

/// What the host can do to a room: `refresh` members, `admit`/`revoke` one,
/// `hold` on or off, `approve`/`discard` a held message, or `close` the room.
#[tauri::command]
async fn room_act(r: RoomsState<'_>, id: String, act: String, member: Option<String>, msg: Option<String>, on: Option<bool>) -> R<Option<rooms::RoomView>> {
    on_rooms(r, move |r| {
        let (m, msg) = (member.unwrap_or_default(), msg.unwrap_or_default());
        if act == "close" {
            r.close(&id, false)?;
            return Ok(None);
        }
        r.with(&id, |h, sous, api| match act.as_str() {
            "refresh" => (h.refresh(api), Vec::new()),
            "admit" => {
                let (frames, done) = h.admit(&m, sous, api);
                (done, frames)
            }
            "revoke" => (h.revoke(&m, api), Vec::new()),
            "hold" => (Ok(h.set_hold(on.unwrap_or(false))), Vec::new()),
            "approve" => {
                let (frames, done) = h.approve(&m, &msg, sous);
                (done, frames)
            }
            "discard" => (Ok(()), h.discard(&m, &msg)),
            other => (Err(format!("unknown room action {other:?}")), Vec::new()),
        })?;
        Ok(r.view(&id))
    })
    .await
}

/// Take control: type one line into a cook and press Enter.
#[tauri::command]
async fn agent_type(b: State<'_, Bridge>, id: String, cook: String, text: String) -> R<agents::Typed> {
    blocking(&b, move |b| Ok(agents::type_line(b, &b.store().get_project(&id)?, &cook, &text)?)).await
}

/// Press Enter in a cook: finishes a Take control line whose Enter failed.
#[tauri::command]
async fn agent_press(b: State<'_, Bridge>, id: String, cook: String, text: String) -> R<()> {
    blocking(&b, move |b| Ok(agents::press_enter(b, &b.store().get_project(&id)?, &cook, &text)?)).await
}

pub fn run() {
    let store = Store::new(Store::default_dir());
    let threads = Arc::new(Threads::new(store.dir()));
    let store_dir = store.dir().to_path_buf();
    let bridge = Arc::new(KitchenBridge::open_unresolved(store));
    // The tool lookup can take seconds (a login shell); the window shouldn't wait.
    let b = Arc::clone(&bridge);
    std::thread::spawn(move || b.resolve_tools());
    let rooms = Arc::new(rooms::Rooms::new(store_dir, Arc::clone(&bridge), Arc::clone(&threads)));
    let started = Arc::clone(&rooms);
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(bridge)
        .manage(threads)
        .manage(rooms)
        .manage(updater::Staged::default())
        .setup(move |app| {
            use tauri::{Emitter, Manager};
            let b = Arc::clone(app.state::<Arc<KitchenBridge>>().inner());
            updater::spawn_checks(app.handle().clone(), move || !b.config().no_auto_update);
            let app = app.handle().clone();
            std::thread::spawn(move || started.start_saved(Arc::new(move |project: &str| drop(app.emit("room-changed", project)))));
            Ok(())
        });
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
            chat_history,
            chat_send,
            chat_poll,
            chat_record,
            beads_list,
            bead_show,
            open_url,
            get_settings,
            set_bot_alias,
            remove_bot_alias,
            set_plow_home,
            set_tool_path,
            set_auto_update,
            updater::app_version,
            updater::update_schedule,
            updater::update_check,
            updater::update_restart,
            bot_send,
            bot_poll,
            agent_aliases,
            set_agent_alias,
            agent_peek,
            agent_brief,
            agent_type,
            agent_press,
            room_view,
            room_create,
            room_invite,
            room_act,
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
