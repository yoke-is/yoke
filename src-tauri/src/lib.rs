pub mod account_launch;
pub mod account_signin;
pub mod accounts;
pub mod agents;
pub mod applog;
pub mod asks;
pub mod attention;
pub mod auth;
pub mod beads;
pub mod bots;
pub mod bridge;
pub mod canvas;
pub mod canvas_room;
pub mod capture;
pub mod chat;
pub mod control;
pub mod desktop;
pub mod devserver;
pub mod envbackup;
pub mod envfiles;
pub mod envrestore;
pub mod exec;
pub mod guest;
pub mod hired_on;
pub mod instruction_updates;
pub mod instructions;
pub mod kitchens;
pub mod links;
pub mod memory_account;
pub mod onepassword;
pub mod owners;
pub mod preamble;
pub mod quote;
pub mod relay;
pub mod replacements;
pub mod report;
pub mod room;
pub mod rooms;
pub mod said;
pub mod seal;
mod secrets;
pub mod sessions;
pub mod setup;
pub mod sparkle;
pub mod sparkle_live;
pub mod stop;
pub mod store;
pub mod team;
pub mod terminal;
pub mod updater;
#[cfg(feature = "voice")]
pub mod voice;
pub mod whatsnew;

use bridge::{BridgeError, KitchenBridge, KitchenInfo};
use chat::{Event, Polled, Threads};
use serde::Serialize;
use std::collections::BTreeMap;
use std::sync::Arc;
use store::{KitchenRef, Project, Store};
use tauri::State;

type Bridge = Arc<KitchenBridge>;
type GuestState<'a> = State<'a, Arc<guest::Guest>>;

/// Commands that act with the host's own tools, sign-ins or projects (spec D9).
/// A guest's window never offers them. Test-only: listing a command here protects nothing,
/// since a guest may run exactly what GUEST_SAFE lists.
#[cfg(test)]
const HOST_ONLY: &[&str] = &[
    // The host's own project kitchens.
    "stop_suspended_kitchens",
    "stop_retry_reopen",
    // The host's window keeps the room's canvases and their files.
    "room_canvas_take",
    "room_canvas_send",
    "room_canvas_send_for",
    "room_canvas_refuse",
    "room_canvas_cursor",
    // Attaching reads the host's files and screen.
    "chat_attach",
    "screenshot_access",
    "screenshot_request_access",
    "screenshot_take",
    "screenshot_open_settings",
    "drawing_save",
    "chat_cancel",
    // The terminal is the person's own shell on this Mac.
    "terminal_open",
    "terminal_write",
    "terminal_resize",
    "terminal_close",
    "add_project",
    "rename_project",
    "set_chief",
    "set_remote_agent",
    "remove_project",
    "list_kitchens",
    "bd_init",
    "kitchens_overview",
    "team_offer",
    "give_own_team",
    "last_project_action",
    "undo_project_action",
    "dismiss_project_action",
    "bead_show",
    "bead_set_priority",
    "bead_write",
    "canvas_load",
    "canvas_stamp",
    "canvas_save",
    "canvas_picture",
    "canvas_send",
    "set_bot_alias",
    "remove_bot_alias",
    "rename_bot_alias",
    "list_plow_chats",
    "start_plow_chat",
    "set_plow_home",
    "set_tool_path",
    "bot_send",
    "bot_poll",
    "set_agent_alias",
    "agent_peek",
    "agent_brief",
    "agent_type",
    "agent_press",
    "agent_prompts",
    "agent_answer",
    "agent_retire",
    "agent_hire",
    "agent_instructions",
    "agent_instructions_set",
    "agent_instructions_reset",
    "set_default_instructions",
    "instruction_updates",
    "instruction_update_accept",
    "instruction_update_skip",
    "instruction_update_undo",
    "agent_paste_image",
    "agent_attach_command",
    "room_view",
    "room_create",
    "room_invite",
    "room_act",
    "phone_pair",
    "phone_devices",
    "phone_unpair",
    "setup_status",
    "setup_install",
    "setup_open",
    "accounts_list",
    "account_add",
    "account_remove",
    "account_meter_on",
    "account_accept",
    // Sending a chat to Sparkle and its key are the host's choice.
    "memory_read",
    "memories_list",
    "memory_save",
    "set_sparkle",
    "set_sparkle_key",
    "memory_setup",
    // 1Password is the host's own account and vaults.
    "op_status",
    "op_vaults",
    "op_choose",
    // A host's own project files and vault.
    "env_list",
    "env_backup",
    "env_undo_backup",
    "env_restore",
    "env_undo_restore",
    "env_delete_replaced",
    "set_sessions",
    "sessions_tick",
    "account_signin_start",
    "account_signin_poll",
    "account_signin_code",
    "account_signin_name",
    "account_signin_cancel",
];

/// What a guest's window, or a first launch that hasn't chosen, may run. Anything not
/// listed is refused, so a new command is host-only until it is classified here.
const GUEST_SAFE: &[&str] = &[
    // The global stop: a guest's Mac stops its own connection too.
    "stop_state",
    "stop_all",
    "resume_all",
    // Signing in, the relay and the room the guest joined.
    "relay_up",
    "auth_person",
    "auth_available",
    "auth_sign_in",
    "auth_sign_out",
    "auth_remove_device",
    "auth_delete_account",
    "auth_cancel_sign_in",
    "auth_manage_team",
    "app_mode",
    "choose_host",
    "guest_join",
    "guest_view",
    "guest_leave",
    "guest_dismiss",
    "guest_canvas_take",
    "guest_canvas_send",
    "guest_canvas_ask",
    "guest_canvas_cursor",
    // Writes a file the person picked on their own Mac.
    "canvas_export",
    "take_join_link",
    // These answer a guest from the joined room, not from the host's tools.
    "list_projects",
    "kitchen_status",
    "has_beads",
    "beads_list",
    "chat_history",
    "chat_send",
    "chat_poll",
    "chat_outbox",
    "agent_aliases",
    // This Mac's own window, settings, logs, updates and dictation.
    "chat_record",
    "set_badge",
    "notify",
    "open_url",
    "open_in_app",
    "get_settings",
    "set_guidelines",
    "set_replacements",
    "set_auto_update",
    "app_version",
    "report_preview",
    "report_send",
    "log_ui",
    "update_schedule",
    "update_check",
    "update_restart",
    "whats_new",
    "whats_new_seen",
    "voice_status",
    "voice_prepare",
    "voice_start",
    "voice_stop",
    "voice_open_settings",
    "voice_log",
    "voice_voiceprint",
    "voice_enroll",
    "voice_forget",
];

fn guest_may(cmd: &str) -> bool {
    GUEST_SAFE.contains(&cmd)
}

/// A guest's answers come from the joined room, never from tools.
fn from_room<T>(r: Result<T, String>) -> R<T> {
    r.map_err(|message| UiError {
        kind: "failed".into(),
        message,
    })
}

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
        UiError {
            kind,
            message: e.to_string(),
        }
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
    // one-shot: one kitchen call for the window
    tauri::async_runtime::spawn_blocking(move || f(&b))
        .await
        .map_err(|e| UiError {
            kind: "failed".into(),
            message: e.to_string(),
        })?
}

#[tauri::command]
async fn list_projects(b: State<'_, Bridge>, g: GuestState<'_>) -> R<Vec<Project>> {
    if g.mode() != guest::Mode::Host {
        return Ok(g.projects());
    }
    blocking(&b, |b| Ok(b.ensure_seeded()?)).await
}

/// What this copy of Yoke is, and the joined room if it is a guest.
#[derive(Serialize)]
struct AppMode {
    mode: guest::Mode,
    room: Option<guest::GuestView>,
}

/// ⌃⌥⌘. from anywhere, and Stop Everything in the app menu. Both only stop: pressing either
/// while stopped changes nothing. A key macOS refuses is noted for Settings; the menu item, the
/// toolbar button and ⌘. in the window still work.
fn stop_key_and_menu(app: &tauri::App, stop: &Arc<stop::Stop>) {
    use tauri::menu::{Menu, MenuItem, MenuItemKind, PredefinedMenuItem};
    use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
    let s = Arc::clone(stop);
    let key = app
        .global_shortcut()
        .on_shortcut(stop::GLOBAL_KEY, move |_, _, e| {
            if e.state == ShortcutState::Pressed {
                s.stop("key");
            }
        });
    if let Err(e) = &key {
        eprintln!("stop: macOS refused ⌃⌥⌘. ({e}); the menu item and the Stop button still work");
    }
    stop.set_global_key(key.is_ok());
    let menu = (|| {
        let menu = Menu::default(app.handle())?;
        let item = MenuItem::with_id(
            app,
            stop::MENU_ID,
            "Stop Everything",
            true,
            // The same key as the global one; muda reads this string as the plugin does.
            Some(stop::GLOBAL_KEY),
        )?;
        // Tauri's default macOS app menu is About, a separator, then Services: Stop goes after
        // About's separator, with its own.
        if let Some(MenuItemKind::Submenu(first)) = menu.items()?.into_iter().next() {
            first.insert(&item, 2)?;
            first.insert(&PredefinedMenuItem::separator(app)?, 3)?;
        }
        app.set_menu(menu)?;
        tauri::Result::Ok(())
    })();
    if let Err(e) = menu {
        eprintln!("stop: couldn't add Stop Everything to the menu: {e}");
    }
    let s = Arc::clone(stop);
    app.on_menu_event(move |_, e| {
        if e.id() == stop::MENU_ID {
            s.stop("menu");
        }
    });
}

/// While stopped, nothing new starts; reading, settings and Resume still work.
fn stopped_refusal(stopped: bool, cmd: &str) -> Option<UiError> {
    let what = stop::refused(cmd).filter(|_| stopped)?;
    Some(UiError {
        kind: "stopped".into(),
        message: format!("Everything is stopped. Resume to {what}."),
    })
}

/// The global stop's state, for the window's bar.
#[tauri::command]
fn stop_state(s: State<'_, Arc<stop::Stop>>) -> stop::StopState {
    s.state()
}

/// Stop everything, from the window's key, Stop button or a kitchen's Retry: kitchens not yet
/// suspended are asked again.
#[tauri::command]
fn stop_all(s: State<'_, Arc<stop::Stop>>, by: String) -> stop::StopState {
    s.inner().stop(stop::by_from_window(&by))
}

/// Resume. `reopen`: kitchens the person ticked after Yoke couldn't read its saved stop.
#[tauri::command]
fn resume_all(
    s: State<'_, Arc<stop::Stop>>,
    reopen: Option<Vec<store::KitchenRef>>,
) -> R<stop::StopState> {
    s.inner()
        .resume(&reopen.unwrap_or_default())
        .map_err(|message| UiError {
            kind: "failed".into(),
            message,
        })
}

/// Reopen again the kitchens the last Resume couldn't reopen.
#[tauri::command]
fn stop_retry_reopen(s: State<'_, Arc<stop::Stop>>) -> R<stop::StopState> {
    s.inner().retry_reopen().map_err(|message| UiError {
        kind: "failed".into(),
        message,
    })
}

/// The project kitchens not running now, for the person to tick when Yoke couldn't read
/// which ones its stop suspended.
#[tauri::command]
async fn stop_suspended_kitchens(b: State<'_, Bridge>) -> R<Vec<store::KitchenRef>> {
    blocking(&b, move |b| {
        stop::suspended_now(b).map_err(|message| UiError {
            kind: "failed".into(),
            message,
        })
    })
    .await
}

/// Whether the room relay answers; the window hides room controls until it does.
#[tauri::command]
async fn relay_up() -> bool {
    // one-shot: one relay health check
    tauri::async_runtime::spawn_blocking(|| relay::answers(&relay::base()))
        .await
        .unwrap_or(false)
}

/// What the window says when this build can't sign in; the reason goes only to the log.
const SIGN_IN_UNAVAILABLE: &str = "Sign-in isn't available yet. We'll turn it on soon.";

impl From<auth::AuthError> for UiError {
    fn from(e: auth::AuthError) -> Self {
        if let auth::AuthError::NotConfigured(_) = e {
            eprintln!("yoke: {e}");
            return UiError {
                kind: "not_configured".into(),
                message: SIGN_IN_UNAVAILABLE.into(),
            };
        }
        let kind = if e == auth::AuthError::Cancelled {
            "cancelled"
        } else {
            "auth"
        };
        UiError {
            kind: kind.into(),
            message: e.to_string(),
        }
    }
}

async fn on_auth<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, auth::AuthError> + Send + 'static,
) -> R<T> {
    // one-shot: one sign-in call
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| UiError {
            kind: "failed".into(),
            message: e.to_string(),
        })?
        .map_err(UiError::from)
}

#[derive(Serialize)]
struct SignedInPerson {
    #[serde(flatten)]
    person: auth::Person,
    memory_managed: bool,
}

/// Who is signed in to Clerk; a missing or unreadable session is signed out.
#[tauri::command]
async fn auth_person(
    b: State<'_, Bridge>,
    s: State<'_, Arc<stop::Stop>>,
) -> R<Option<SignedInPerson>> {
    let b = Arc::clone(b.inner());
    let s = Arc::clone(s.inner());
    on_auth(move || {
        // Local cleanup must remain possible after the remote identity has been deleted.
        let _ =
            memory_account::cleanup_requested_deletions(b.store().dir(), &memory_account::Keychain);
        let p = auth::person()?;
        let managed = p.is_some() && memory_managed(&b).unwrap_or(false);
        if managed && !s.is_stopped() {
            let _ = with_memory(&b, |a| a.ensure());
        }
        Ok(p.map(|person| SignedInPerson {
            person,
            memory_managed: managed,
        }))
    })
    .await
}

/// Whether signing in can work in this build (false when Clerk isn't set up).
#[tauri::command]
async fn auth_available() -> bool {
    on_auth(auth::configured).await.is_ok()
}

/// Sign in through the system browser; returns once the person is back, or fails.
#[tauri::command]
async fn auth_sign_in(b: State<'_, Bridge>, s: State<'_, Arc<stop::Stop>>) -> R<SignedInPerson> {
    let b = Arc::clone(b.inner());
    let s = Arc::clone(s.inner());
    on_auth(move || {
        let p = auth::sign_in()?;
        // A provisioning outage must not turn a successful Clerk sign-in into a failure.
        let managed = memory_managed(&b).unwrap_or(false);
        if managed && !s.is_stopped() {
            let _ = with_memory(&b, |a| a.ensure());
        }
        Ok(SignedInPerson {
            person: p,
            memory_managed: managed,
        })
    })
    .await
}

/// Stop waiting for the browser: a pending `auth_sign_in` fails as cancelled.
#[tauri::command]
fn auth_cancel_sign_in() {
    auth::cancel_sign_in();
}

#[tauri::command]
async fn auth_sign_out() -> R<()> {
    on_auth(auth::sign_out).await
}

fn with_memory<T>(
    b: &KitchenBridge,
    f: impl FnOnce(&memory_account::Account<'_>) -> Result<T, String>,
) -> Result<T, auth::AuthError> {
    auth::with_session(|p, token| {
        let relay = memory_account::Http::new(relay::base(), token.into());
        let account = memory_account::Account::new(
            b.store().dir(),
            &p.user_id,
            &memory_account::Keychain,
            &relay,
        )?;
        f(&account)
    })
}

fn memory_person() -> Result<Option<auth::Person>, auth::AuthError> {
    match auth::person() {
        Err(auth::AuthError::NotConfigured(_)) | Err(auth::AuthError::SignedOut) => Ok(None),
        other => other,
    }
}

fn memory_managed(b: &KitchenBridge) -> Result<bool, auth::AuthError> {
    let Some(p) = memory_person()? else {
        return Ok(false);
    };
    // Capability discovery is public and does not need a token refresh.
    let relay = memory_account::Http::new(relay::base(), String::new());
    memory_account::Account::new(
        b.store().dir(),
        &p.user_id,
        &memory_account::Keychain,
        &relay,
    )
    .and_then(|a| a.managed())
    .map_err(auth::AuthError::Failed)
}

#[tauri::command]
async fn memory_setup(b: State<'_, Bridge>) -> R<()> {
    blocking(&b, |b| Ok(with_memory(b, |a| a.ensure())?)).await
}

#[tauri::command]
async fn auth_remove_device(b: State<'_, Bridge>, expected_user: String) -> R<()> {
    let b = Arc::clone(b.inner());
    on_auth(move || {
        auth::end_session(&expected_user, |p, token| {
            let relay = memory_account::Http::new(relay::base(), token.into());
            memory_account::Account::new(
                b.store().dir(),
                &p.user_id,
                &memory_account::Keychain,
                &relay,
            )?
            .remove_device()
        })
    })
    .await
}

#[tauri::command]
async fn auth_delete_account(b: State<'_, Bridge>, expected_user: String) -> R<()> {
    let b = Arc::clone(b.inner());
    on_auth(move || {
        auth::end_session(&expected_user, |p, token| {
            let relay = memory_account::Http::new(relay::base(), token.into());
            memory_account::Account::new(
                b.store().dir(),
                &p.user_id,
                &memory_account::Keychain,
                &relay,
            )?
            .delete_account()
        })
    })
    .await
}

/// Open the organization's page in Clerk's Account Portal, where the team is managed.
#[tauri::command]
fn auth_manage_team() -> R<()> {
    let cfg = auth::Config::load()?;
    Ok(links::open(&team_url(&cfg.issuer))?)
}

/// The Account Portal's organization page for a Frontend API URL: `clerk.<domain>` in
/// production becomes `accounts.<domain>`, and a development `<slug>.clerk.accounts.dev`
/// becomes `<slug>.accounts.dev`.
fn team_url(issuer: &str) -> String {
    let host = issuer.trim_start_matches("https://").trim_end_matches('/');
    let portal = match host.strip_suffix(".clerk.accounts.dev") {
        Some(slug) => format!("{slug}.accounts.dev"),
        None => format!("accounts.{}", host.strip_prefix("clerk.").unwrap_or(host)),
    };
    format!("https://{portal}/organization")
}

#[tauri::command]
fn app_mode(g: GuestState<'_>) -> AppMode {
    AppMode {
        mode: g.mode(),
        room: g.view(),
    }
}

/// First launch: this Mac hosts. Its tools are looked up from now on.
#[tauri::command]
async fn choose_host(b: State<'_, Bridge>, g: GuestState<'_>) -> R<()> {
    let g = Arc::clone(g.inner());
    blocking(&b, move |b| {
        from_room(g.choose_host())?;
        b.set_guest(false);
        b.resolve_tools();
        Ok(())
    })
    .await
}

/// Join a room by its invite link, as `name`.
#[tauri::command]
async fn guest_join(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    link: String,
    name: String,
) -> R<guest::GuestView> {
    let g = Arc::clone(g.inner());
    blocking(&b, move |_| from_room(g.join(&link, &name))).await
}

/// An invite link macOS opened Yoke with, kept until the window takes it.
#[derive(Default)]
struct JoinLink(std::sync::Mutex<Option<String>>);

/// The invite link Yoke was opened with, once; the window puts it in the Join form.
#[tauri::command]
fn take_join_link(j: State<'_, JoinLink>) -> Option<String> {
    j.0.lock().unwrap_or_else(|e| e.into_inner()).take()
}

/// Keep an opened `yoke://join/…` link for the window, and tell it one came.
fn keep_join_link(app: &tauri::AppHandle, urls: &[tauri::Url]) {
    use tauri::{Emitter, Manager};
    if let Some(link) = guest::join_link_in(urls.iter().map(tauri::Url::as_str)) {
        *app.state::<JoinLink>()
            .0
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(link);
        drop(app.emit("join-link", ""));
    }
}

#[tauri::command]
fn guest_view(g: GuestState<'_>) -> Option<guest::GuestView> {
    g.view()
}

/// Leave the room: this Mac forgets its key and token.
#[tauri::command]
async fn guest_leave(b: State<'_, Bridge>, g: GuestState<'_>) -> R<()> {
    let g = Arc::clone(g.inner());
    blocking(&b, move |_| from_room(g.leave())).await
}

/// Canvas parts from the host since the last call, and whether to sync again.
#[tauri::command]
fn guest_canvas_take(g: GuestState<'_>) -> guest::CanvasTake {
    g.take_canvas()
}

/// Ask the host to send `bead`'s canvas `canvas` to agents, as this guest.
#[tauri::command]
async fn guest_canvas_ask(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    id: String,
    bead: String,
    canvas: String,
) -> R<()> {
    let g = Arc::clone(g.inner());
    blocking(&b, move |_| from_room(g.ask_canvas(&id, &bead, &canvas))).await
}

/// Send canvas parts to the host.
#[tauri::command]
fn guest_canvas_send(g: GuestState<'_>, parts: Vec<canvas_room::Part>) -> R<()> {
    from_room(g.send_canvas(&parts))
}

/// Send this window's cursor to the host, which passes it on to the room.
#[tauri::command]
fn guest_canvas_cursor(g: GuestState<'_>, cursor: canvas_room::Cursor) -> R<()> {
    from_room(g.send_cursor(&cursor))
}

/// Forget a message the host refused, or one that failed.
#[tauri::command]
fn guest_dismiss(g: GuestState<'_>, msg: String) -> R<()> {
    from_room(g.with("", |r| r.dismiss(&msg)))
}

#[tauri::command]
async fn add_project(
    b: State<'_, Bridge>,
    name: String,
    folder: String,
    host: String,
    kitchen: String,
) -> R<Project> {
    blocking(&b, move |b| {
        let host = if host.trim().is_empty() {
            store::LOCAL.to_string()
        } else {
            host.trim().to_string()
        };
        // A project on this Mac always gets its own kitchen, so its own sous.
        if host == store::LOCAL {
            return Ok(setup::open_named(b, folder.trim(), &name)?);
        }
        Ok(b.store().add_project(
            &name,
            folder.trim(),
            KitchenRef {
                host,
                name: kitchen.trim().to_string(),
            },
        )?)
    })
    .await
}

#[tauri::command]
async fn rename_project(
    b: State<'_, Bridge>,
    id: String,
    name: String,
    subtitle: Option<String>,
) -> R<Project> {
    blocking(&b, move |b| {
        Ok(b.store().rename_project(&id, &name, subtitle.as_deref())?)
    })
    .await
}

#[tauri::command]
async fn set_chief(b: State<'_, Bridge>, id: String, chief: String) -> R<Project> {
    blocking(&b, move |b| Ok(b.store().set_chief(&id, &chief)?)).await
}

#[tauri::command]
async fn set_remote_agent(b: State<'_, Bridge>, id: String, agent: bool) -> R<Project> {
    blocking(&b, move |b| Ok(b.store().set_remote_agent(&id, agent)?)).await
}

#[tauri::command]
async fn remove_project(
    b: State<'_, Bridge>,
    r: State<'_, Arc<rooms::Rooms>>,
    id: String,
) -> R<()> {
    let r = Arc::clone(r.inner());
    blocking(&b, move |b| {
        b.store().remove_project(&id)?;
        // Its chat stops going to Sparkle, and what was kept from it goes too.
        let _ = b.set_sparkle(&id, false);
        sparkle::forget(b.store().dir(), &id);
        let _ = sessions::set_enabled(b.store().dir(), &id, false);
        if let Ok(entries) = std::fs::read_dir(b.store().dir().join("memory-accounts")) {
            for entry in entries.flatten().filter(|e| e.path().is_dir()) {
                let _ = sessions::set_enabled(&entry.path(), &id, false);
            }
        }
        // The project is gone either way; stale names only take a little space.
        let _ = agents::forget_project(b.store(), &id);
        if let Err(e) = owners::forget_project(b.store(), &id) {
            eprintln!("yoke: couldn't move the removed project's owners to the past: {e}");
        }
        if let Err(e) = hired_on::forget_project(b.store(), &id) {
            eprintln!("yoke: couldn't forget the removed project's agents' accounts: {e}");
        }
        // Its room goes with it: guests are removed and the key is forgotten.
        // The relay may be slow or away, so not while the window waits; an
        // unfinished close is finished at the next launch.
        // one-shot: finishes closing a removed project's room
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
async fn kitchen_status(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    s: State<'_, Arc<stop::Stop>>,
    id: String,
) -> R<serde_json::Value> {
    if g.mode() != guest::Mode::Host {
        return from_room(
            g.with(&id, |r| r.agents())
                .and_then(|a| a.ok_or_else(|| "The host hasn't shared its agents yet.".into())),
        );
    }
    let stop = Arc::clone(s.inner());
    blocking(&b, move |b| {
        let project = b.store().get_project(&id)?;
        let mut st = b.status(&project)?;
        // As saved once `status` has looked it up, so a kitchen not yet named is named here.
        if stop.is_stopped()
            && stop.suspended(
                &b.store()
                    .get_project(&id)
                    .map_or_else(|_| project.kitchen.clone(), |p| p.kitchen),
            )
        {
            stop::mark_stopped(&mut st);
        }
        owners::stamp(b.store(), &id, &mut st, || owners::current(b))?;
        // Which account each cook runs on only feeds Add agent's choice: never fail the status.
        if let Err(e) = hired_on::stamp(b.store(), &id, &mut st) {
            eprintln!("yoke: couldn't read which account each agent runs on: {e}");
        }
        Ok(serde_json::to_value(st).map_err(std::io::Error::other)?)
    })
    .await
}

#[tauri::command]
async fn has_beads(b: State<'_, Bridge>, g: GuestState<'_>, id: String) -> R<bool> {
    if g.mode() != guest::Mode::Host {
        return from_room(g.with(&id, |r| r.has_beads()));
    }
    blocking(&b, move |b| Ok(b.has_beads(&b.store().get_project(&id)?)?)).await
}

/// Host setup's steps and whether each is done.
#[tauri::command]
async fn setup_status(b: State<'_, Bridge>) -> R<Vec<setup::Step>> {
    blocking(&b, move |b| Ok(setup::status(b))).await
}

/// Install one host setup step (or start Claude's sign-in).
#[tauri::command]
async fn setup_install(b: State<'_, Bridge>, step: String) -> R<()> {
    blocking(&b, move |b| {
        Ok(setup::install(b, &step).map_err(bridge::BridgeError::Failed)?)
    })
    .await
}

/// One card per kitchen, for the Kitchens view.
#[tauri::command]
async fn kitchens_overview(b: State<'_, Bridge>) -> R<Vec<kitchens::KitchenCard>> {
    blocking(&b, move |b| Ok(kitchens::overview(b)?)).await
}

/// Whether project `id` shares its kitchen, so "give this project its own team" is offered.
#[tauri::command]
async fn team_offer(b: State<'_, Bridge>, id: String) -> R<bool> {
    blocking(&b, move |b| Ok(team::offer(b, &id)?)).await
}

/// Move project `id` to its own kitchen; the logged action, for Undo.
#[tauri::command]
async fn give_own_team(b: State<'_, Bridge>, id: String) -> R<store::ProjectAction> {
    blocking(&b, move |b| Ok(team::give_own_team(b, &id)?)).await
}

/// The latest action on project `id` that can still be undone.
#[tauri::command]
async fn last_project_action(b: State<'_, Bridge>, id: String) -> R<Option<store::ProjectAction>> {
    blocking(&b, move |b| Ok(team::last_undoable(b, &id)?)).await
}

#[tauri::command]
async fn undo_project_action(b: State<'_, Bridge>, action: String) -> R<store::ProjectAction> {
    blocking(&b, move |b| Ok(team::undo(b, &action)?)).await
}

/// Close an action's Undo for good; the action stays in the log.
#[tauri::command]
async fn dismiss_project_action(b: State<'_, Bridge>, action: String) -> R<()> {
    blocking(&b, move |b| Ok(team::dismiss(b, &action)?)).await
}

/// Start the sous in `folder` and add it as a project.
#[tauri::command]
async fn setup_open(b: State<'_, Bridge>, folder: String) -> R<Project> {
    blocking(&b, move |b| Ok(setup::open(b, &folder)?)).await
}

#[tauri::command]
async fn bd_init(b: State<'_, Bridge>, id: String) -> R<String> {
    blocking(&b, move |b| Ok(b.bd_init(&b.store().get_project(&id)?)?)).await
}

/// The project's thread as recorded, without polling.
#[tauri::command]
async fn chat_history(
    b: State<'_, Bridge>,
    t: State<'_, Arc<Threads>>,
    g: GuestState<'_>,
    id: String,
) -> R<Vec<Event>> {
    if g.mode() != guest::Mode::Host {
        return from_room(g.with(&id, |r| r.thread()));
    }
    let t = Arc::clone(t.inner());
    blocking(&b, move |_| Ok(t.load(&id)?)).await
}

/// Send `text` in project `id`'s thread to project `to`'s chief of staff, or
/// to `cook` in its kitchen, with `context` (what was selected in the window)
/// ahead of it if given. A guest's message always goes to the room's sous.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn chat_send(
    b: State<'_, Bridge>,
    t: State<'_, Arc<Threads>>,
    g: GuestState<'_>,
    id: String,
    to: String,
    text: String,
    context: Option<String>,
    cook: Option<String>,
) -> R<Option<Event>> {
    // A guest's message waits in the outbox; the thread shows it once the host has it.
    if g.mode() != guest::Mode::Host {
        let g = Arc::clone(g.inner());
        return blocking(&b, move |_| {
            from_room(g.send(&id, &text, context.as_deref())).map(|()| None)
        })
        .await;
    }
    let t = Arc::clone(t.inner());
    blocking(&b, move |b| {
        b.store().get_project(&id)?;
        let to = b.store().get_project(&to)?;
        if let Some(cook) = cook.as_deref().filter(|c| *c != "sous") {
            return Ok(Some(t.send_to_cook(
                b,
                &id,
                &to,
                cook,
                &text,
                context.as_deref(),
            )?));
        }
        Ok(Some(t.send_with(
            b,
            &id,
            &to,
            &text,
            context.as_deref(),
            &b.host_author(),
        )?))
    })
    .await
}

/// Record a line of an @-bot exchange in project `id`'s thread. Only the
/// host asks bots, so a "me" line is the host's.
#[tauri::command]
async fn chat_record(
    b: State<'_, Bridge>,
    t: State<'_, Arc<Threads>>,
    id: String,
    mut event: Event,
) -> R<()> {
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

/// Cancel unanswered message `message` in project `id`'s thread; returns the whole thread.
#[tauri::command]
async fn chat_cancel(
    b: State<'_, Bridge>,
    t: State<'_, Arc<Threads>>,
    id: String,
    message: String,
) -> R<Vec<Event>> {
    let t = Arc::clone(t.inner());
    blocking(&b, move |b| Ok(t.cancel(b, &id, &message)?)).await
}

/// Collect replies to the thread's open messages; returns the whole thread.
#[tauri::command]
async fn chat_poll(
    b: State<'_, Bridge>,
    t: State<'_, Arc<Threads>>,
    g: GuestState<'_>,
    id: String,
) -> R<Polled> {
    if g.mode() != guest::Mode::Host {
        return from_room(g.with(&id, |r| Polled {
            events: r.thread(),
            errors: Vec::new(),
        }));
    }
    let t = Arc::clone(t.inner());
    blocking(&b, move |b| Ok(t.poll(b, &id)?)).await
}

/// Post what the project's Concierge left in its outbox; returns the whole thread.
#[tauri::command]
async fn chat_outbox(
    b: State<'_, Bridge>,
    t: State<'_, Arc<Threads>>,
    g: GuestState<'_>,
    id: String,
) -> R<Polled> {
    if g.mode() != guest::Mode::Host {
        return from_room(g.with(&id, |r| Polled {
            events: r.thread(),
            errors: Vec::new(),
        }));
    }
    let t = Arc::clone(t.inner());
    blocking(&b, move |b| Ok(t.outbox(b, &id)?)).await
}

#[tauri::command]
async fn beads_list(b: State<'_, Bridge>, g: GuestState<'_>, id: String) -> R<serde_json::Value> {
    if g.mode() != guest::Mode::Host {
        return from_room(g.with(&id, |r| r.beads()));
    }
    blocking(&b, move |b| {
        Ok(
            serde_json::to_value(beads::list(b, &b.store().get_project(&id)?)?)
                .map_err(std::io::Error::other)?,
        )
    })
    .await
}

/// Open the Grok or Codex desktop app, with `text` in its composer when its deep link carries it.
#[tauri::command]
async fn open_in_app(app: desktop::App, text: Option<String>) -> R<desktop::Opened> {
    // one-shot: opens one app
    tauri::async_runtime::spawn_blocking(move || {
        desktop::open_in(app, text.as_deref(), desktop::system_open)
    })
    .await
    .map_err(|e| UiError {
        kind: "failed".into(),
        message: e.to_string(),
    })?
    .map_err(Into::into)
}

/// Open an http(s) link from a reply in the default browser.
#[tauri::command]
async fn open_url(url: String) -> R<()> {
    // one-shot: opens one link
    tauri::async_runtime::spawn_blocking(move || links::open(&url))
        .await
        .map_err(|e| UiError {
            kind: "failed".into(),
            message: e.to_string(),
        })?
        .map_err(UiError::from)
}

#[tauri::command]
async fn bead_show(b: State<'_, Bridge>, id: String, bead: String) -> R<beads::BeadDetail> {
    blocking(&b, move |b| {
        Ok(beads::show(b, &b.store().get_project(&id)?, &bead)?)
    })
    .await
}

#[tauri::command]
async fn bead_set_priority(b: State<'_, Bridge>, id: String, bead: String, priority: u8) -> R<()> {
    blocking(&b, move |b| {
        Ok(beads::set_priority(
            b,
            &b.store().get_project(&id)?,
            &bead,
            priority,
        )?)
    })
    .await
}

/// Change a bead from the board as the host; returns the name it was recorded under.
#[tauri::command]
async fn bead_write(
    b: State<'_, Bridge>,
    id: String,
    bead: String,
    write: beads::Write,
) -> R<String> {
    blocking(&b, move |b| {
        let actor = b.host_author().name;
        beads::write(b, &b.store().get_project(&id)?, &bead, &write, &actor)?;
        Ok(actor)
    })
    .await
}

/// A bead's canvas scene (its first canvas unless `canvas` names another), or
/// null when nothing has been drawn on it yet.
#[tauri::command]
async fn canvas_load(
    b: State<'_, Bridge>,
    id: String,
    bead: String,
    canvas: Option<String>,
) -> R<Option<String>> {
    blocking(&b, move |b| {
        let canvas = canvas.as_deref().unwrap_or(canvas::FIRST);
        Ok(canvas::load_named(
            b,
            &b.store().get_project(&id)?,
            &bead,
            canvas,
        )?)
    })
    .await
}

/// The SHA-256 of a canvas's file as it is now, or null when it has none.
#[tauri::command]
async fn canvas_stamp(
    b: State<'_, Bridge>,
    id: String,
    bead: String,
    canvas: String,
) -> R<Option<String>> {
    blocking(&b, move |b| {
        Ok(canvas::stamp_named(
            b,
            &b.store().get_project(&id)?,
            &bead,
            &canvas,
        )?)
    })
    .await
}

/// Save a bead's canvas scene as the host (its first canvas unless `canvas`
/// names another), linking it from a bead that doesn't name it yet. Its old
/// picture goes; `canvas_picture` writes the new one.
#[tauri::command]
async fn canvas_save(
    b: State<'_, Bridge>,
    id: String,
    bead: String,
    canvas: Option<String>,
    scene: String,
    empty: bool,
    linked: bool,
) -> R<canvas::Saved> {
    blocking(&b, move |b| {
        let actor = b.host_author().name;
        Ok(canvas::save_named(
            b,
            &b.store().get_project(&id)?,
            &bead,
            canvas.as_deref().unwrap_or(canvas::FIRST),
            &scene,
            empty,
            linked,
            &actor,
        )?)
    })
    .await
}

/// Send a canvas to agents: freeze `scene`, its picture `png` (base64) when there is
/// one and `brief` in a new snapshot folder, comment on the bead, and answer the
/// folder for the ticket that tells the Concierge.
#[tauri::command]
async fn canvas_send(
    b: State<'_, Bridge>,
    id: String,
    bead: String,
    canvas: String,
    scene: String,
    png: Option<String>,
    brief: String,
) -> R<String> {
    blocking(&b, move |b| {
        let actor = b.host_author().name;
        let png = decode_png(png)?;
        Ok(canvas::send(
            b,
            &b.store().get_project(&id)?,
            &bead,
            &canvas,
            &scene,
            png.as_deref(),
            &brief,
            &actor,
            chat::now_ms(),
        )?)
    })
    .await
}

/// Replace a canvas's picture with `png` (base64), a picture of the scene whose
/// SHA-256 is `of`, or remove it with none.
#[tauri::command]
async fn canvas_picture(
    b: State<'_, Bridge>,
    id: String,
    bead: String,
    canvas: String,
    png: Option<String>,
    of: String,
) -> R<()> {
    blocking(&b, move |b| {
        let png = decode_png(png)?;
        Ok(canvas::save_picture(
            b,
            &b.store().get_project(&id)?,
            &bead,
            &canvas,
            png.as_deref(),
            &of,
        )?)
    })
    .await
}

fn decode_png(png: Option<String>) -> Result<Option<Vec<u8>>, BridgeError> {
    use base64::Engine;
    png.map(|p| base64::engine::general_purpose::STANDARD.decode(p))
        .transpose()
        .map_err(|e| BridgeError::Invalid(format!("canvas picture isn't base64: {e}")))
}

/// What the Settings screen shows: bot aliases, Plow home, tool paths and the update check.
#[derive(Serialize)]
struct SettingsView {
    bots: bots::BotSettings,
    tools: store::ToolPaths,
    auto_update: bool,
    guidelines: String,
    replacements: Vec<replacements::Replacement>,
    /// Set when `replacements.json` couldn't be read and was moved aside to this file.
    replacements_moved: Option<String>,
    /// What new agents start with.
    instructions: String,
    sparkle: SparkleView,
}

/// Which projects send their chat, and which their agents' sessions, to Sparkle, and whether
/// a key is saved (never the key).
#[derive(Serialize)]
struct SparkleView {
    projects: Vec<String>,
    sessions: Vec<String>,
    has_key: bool,
    managed: bool,
}

#[tauri::command]
async fn get_settings(b: State<'_, Bridge>) -> R<SettingsView> {
    blocking(&b, |b| {
        let c = b.config();
        let managed = memory_managed(b)?;
        let sparkle = if managed {
            with_memory(b, |a| {
                let projects = b
                    .store()
                    .load_projects()
                    .map_err(|_| "Couldn't list projects.")?
                    .unwrap_or_default();
                let mut enabled = Vec::new();
                for p in projects {
                    if a.enabled(&p.id)? {
                        enabled.push(p.id);
                    }
                }
                Ok(SparkleView {
                    projects: enabled,
                    sessions: sessions::projects(&a.root).unwrap_or_default(),
                    has_key: a.key()?.is_some(),
                    managed: true,
                })
            })?
        } else {
            SparkleView {
                projects: c.sparkle_projects.clone(),
                sessions: sessions::projects(b.store().dir()).unwrap_or_default(),
                has_key: sparkle::has_key(),
                managed: false,
            }
        };
        let (table, moved) = replacements::load_or_move_aside(b.store().dir())?;
        Ok(SettingsView {
            bots: bots::load(b.store())?,
            tools: c.tools,
            auto_update: !c.no_auto_update,
            guidelines: b.store().guidelines_or_empty(),
            replacements: table,
            replacements_moved: moved.map(|p| p.display().to_string()),
            instructions: instructions::default_text(b.store())?,
            sparkle,
        })
    })
    .await
}

#[tauri::command]
async fn set_guidelines(b: State<'_, Bridge>, text: String) -> R<()> {
    blocking(&b, move |b| Ok(b.store().set_guidelines(&text)?)).await
}

#[tauri::command]
async fn set_replacements(
    b: State<'_, Bridge>,
    rows: Vec<replacements::Replacement>,
) -> R<Vec<replacements::Replacement>> {
    blocking(&b, move |b| Ok(replacements::save(b.store().dir(), rows)?)).await
}

#[tauri::command]
async fn set_auto_update(b: State<'_, Bridge>, on: bool) -> R<bool> {
    blocking(&b, move |b| Ok(b.set_auto_update(on)?)).await
}

#[tauri::command]
async fn set_sparkle(b: State<'_, Bridge>, id: String, on: bool) -> R<Vec<String>> {
    blocking(&b, move |b| {
        b.store().get_project(&id)?;
        if memory_managed(b)? {
            Ok(with_memory(b, |a| {
                a.set_enabled(&id, on)?;
                let projects = b
                    .store()
                    .load_projects()
                    .map_err(|_| "Couldn't list projects.")?
                    .unwrap_or_default();
                projects
                    .into_iter()
                    .filter_map(|p| match a.enabled(&p.id) {
                        Ok(true) => Some(Ok(p.id)),
                        Ok(false) => None,
                        Err(e) => Some(Err(e)),
                    })
                    .collect()
            })?)
        } else {
            let projects = b.set_sparkle(&id, on)?;
            if !on {
                sparkle::forget(b.store().dir(), &id);
            }
            Ok(projects)
        }
    })
    .await
}

/// How far 1Password's setup has got, and where `.env` backups go once it's settled.
#[tauri::command]
async fn op_status(b: State<'_, Bridge>) -> R<onepassword::Status> {
    blocking(&b, |b| {
        let listed = onepassword::Op::installed(None)
            .and_then(|op| op.run(onepassword::account_list_argv()));
        Ok(onepassword::status(listed, b.config().onepassword.as_ref()))
    })
    .await
}

/// The vaults `account` can see, to pick one for backups.
#[tauri::command]
async fn op_vaults(account: String) -> R<Vec<onepassword::Vault>> {
    // one-shot: one 1Password call
    let r = tauri::async_runtime::spawn_blocking(move || {
        if !onepassword::is_id(&account) {
            return Err("that isn't a 1Password account id".to_string());
        }
        onepassword::Op::installed(Some(&account))
            .and_then(|op| op.run(onepassword::vault_list_argv()))
            .and_then(|out| onepassword::vaults(&out))
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())
    .and_then(|r| r);
    from_room(r)
}

/// Choose (or clear) the account and vault backups go to; answers the earlier choice, so
/// Undo can put it back. Logged, without anything from a vault.
#[tauri::command]
async fn op_choose(
    b: State<'_, Bridge>,
    choice: Option<onepassword::Choice>,
) -> R<Option<onepassword::Choice>> {
    blocking(&b, move |b| {
        let choice = choice
            .map(onepassword::check_choice)
            .transpose()
            .map_err(|e| BridgeError::Invalid(e.into()))?;
        let line = match &choice {
            Some(c) => format!("1password: .env backups go to vault {:?}", c.vault.name),
            None => "1password: no vault chosen for .env backups".to_string(),
        };
        let before = b.set_onepassword(choice)?;
        applog::write(&line);
        Ok(before)
    })
    .await
}

/// A local project and the vault its `.env` backups go to, for the `env_*` commands.
fn env_setup(
    b: &KitchenBridge,
    id: &str,
) -> Result<(store::Project, onepassword::Choice), BridgeError> {
    let p = b.store().get_project(id)?;
    if !p.is_local() {
        return Err(BridgeError::Invalid(
            "Back up from the Mac that runs this project.".into(),
        ));
    }
    let choice = b.config().onepassword.ok_or_else(|| {
        BridgeError::Invalid("Choose a 1Password vault in Settings first.".into())
    })?;
    Ok((p, choice))
}

fn op_failed(e: onepassword::OpError) -> BridgeError {
    BridgeError::Failed(e.to_string())
}

/// A project's `.env` files and their backups, one row per path in the project.
#[tauri::command]
async fn env_list(b: State<'_, Bridge>, id: String) -> R<envbackup::EnvList> {
    blocking(&b, move |b| {
        let (p, choice) = env_setup(b, &id)?;
        let root = std::path::Path::new(&p.folder);
        let (git, found) = envfiles::scan(root, envfiles::git_path())
            .map_err(|e| BridgeError::Failed(format!("Couldn't read the project folder: {e}")))?;
        let op = onepassword::Op::installed(Some(&choice.account)).map_err(op_failed)?;
        let saved =
            envbackup::backups(&|a| op.run(a), &choice.vault.id, &p.id).map_err(op_failed)?;
        let hash = |rel: &str| {
            envfiles::inside(root, rel)
                .and_then(|f| envfiles::sha256_file(&f))
                .ok()
        };
        Ok(envbackup::EnvList {
            rows: envbackup::rows(git, &found, &hash, &saved),
            git,
        })
    })
    .await
}

#[derive(Serialize)]
struct EnvBackedUp {
    path: String,
    outcome: envbackup::Outcome,
}

/// Back up `paths` of a project to the chosen vault; one outcome per path, each logged.
#[tauri::command]
async fn env_backup(b: State<'_, Bridge>, id: String, paths: Vec<String>) -> R<Vec<EnvBackedUp>> {
    blocking(&b, move |b| {
        let (p, choice) = env_setup(b, &id)?;
        let root = std::path::Path::new(&p.folder);
        let (_, found) = envfiles::scan(root, envfiles::git_path())
            .map_err(|e| BridgeError::Failed(format!("Couldn't read the project folder: {e}")))?;
        let op = onepassword::Op::installed(Some(&choice.account)).map_err(op_failed)?;
        let run = |a| op.run(a);
        let saved = envbackup::backups(&run, &choice.vault.id, &p.id).map_err(op_failed)?;
        let t = envbackup::Target {
            root,
            project: &p.id,
            name: &p.name,
            vault: &choice.vault.id,
        };
        Ok(envbackup::once_each(paths)
            .into_iter()
            .map(|path| {
                let outcome = envbackup::back_up(&run, &t, &found, &saved, &path);
                let what = match &outcome {
                    envbackup::Outcome::Created { .. } => "backed up (new item)".to_string(),
                    envbackup::Outcome::Updated => "backed up".to_string(),
                    envbackup::Outcome::Unfinished { item: Some(id), .. } => {
                        format!("sent as new item {id}, hash not recorded")
                    }
                    envbackup::Outcome::Unfinished { .. } => "sent, hash not recorded".to_string(),
                    envbackup::Outcome::Failed { message } => format!("not backed up: {message}"),
                };
                applog::write(&format!(
                    "1password: {:?} {path:?} to vault {:?}: {what}",
                    p.name, choice.vault.name
                ));
                EnvBackedUp { path, outcome }
            })
            .collect())
    })
    .await
}

/// Undo a first backup by archiving its item, while it is still the one Yoke made.
#[tauri::command]
async fn env_undo_backup(
    b: State<'_, Bridge>,
    id: String,
    path: String,
    item: String,
    version: u64,
) -> R<()> {
    blocking(&b, move |b| {
        let (p, choice) = env_setup(b, &id)?;
        let op = onepassword::Op::installed(Some(&choice.account)).map_err(op_failed)?;
        let r = envbackup::undo_first(&|a| op.run(a), &choice.vault.id, &p.id, &item, version);
        applog::write(&format!(
            "1password: {:?} {path:?}: undo backup: {}",
            p.name,
            match &r {
                Ok(()) => "archived in 1Password".to_string(),
                Err(e) => format!("left alone: {e}"),
            }
        ));
        r.map_err(BridgeError::Invalid)?;
        Ok(())
    })
    .await
}

/// A local project and the git restoring needs.
fn local_with_git(
    b: &KitchenBridge,
    id: &str,
) -> Result<(store::Project, &'static str), BridgeError> {
    let p = b.store().get_project(id)?;
    if !p.is_local() {
        return Err(BridgeError::Invalid(
            "Restore on the Mac that runs this project.".into(),
        ));
    }
    let git = envfiles::git_path().ok_or_else(|| {
        BridgeError::Invalid("Restoring needs git, and it isn't installed.".into())
    })?;
    Ok((p, git))
}

#[derive(Serialize)]
struct EnvRestored {
    path: String,
    outcome: envrestore::Outcome,
}

/// Restore `paths` of a project from its backups. A file here that differs is replaced only
/// with `overwrite`, and is kept beside it as `<name>.yoke-replaced`. Each outcome is logged.
#[tauri::command]
async fn env_restore(
    b: State<'_, Bridge>,
    id: String,
    paths: Vec<String>,
    overwrite: bool,
) -> R<Vec<EnvRestored>> {
    blocking(&b, move |b| {
        let (p, choice) = env_setup(b, &id)?;
        let (_, git) = local_with_git(b, &id)?;
        let op = onepassword::Op::installed(Some(&choice.account)).map_err(op_failed)?;
        let run = |a| op.run(a);
        let saved = envbackup::backups(&run, &choice.vault.id, &p.id).map_err(op_failed)?;
        let t = envrestore::Target {
            root: std::path::Path::new(&p.folder),
            git,
            vault: &choice.vault.id,
        };
        Ok(envbackup::once_each(paths)
            .into_iter()
            .map(|path| {
                let outcome = envrestore::restore(&run, &t, &saved, &path, overwrite);
                let what = match &outcome {
                    envrestore::Outcome::Restored {
                        replaced, excluded, ..
                    } => format!(
                        "restored{}{}",
                        if *replaced {
                            ", earlier file kept beside it"
                        } else {
                            ""
                        },
                        if excluded.is_empty() {
                            String::new()
                        } else {
                            format!(", added to info/exclude: {}", excluded.join(" "))
                        }
                    ),
                    envrestore::Outcome::Same => "already matched the backup".into(),
                    envrestore::Outcome::Differs => "differs, not replaced".into(),
                    envrestore::Outcome::Failed { message } => format!("not restored: {message}"),
                };
                applog::write(&format!(
                    "1password: {:?} {path:?} from vault {:?}: {what}",
                    p.name, choice.vault.name
                ));
                EnvRestored { path, outcome }
            })
            .collect())
    })
    .await
}

/// Undo a restore while the file still holds what was restored.
#[tauri::command]
async fn env_undo_restore(
    b: State<'_, Bridge>,
    id: String,
    path: String,
    sha256: String,
    replaced: bool,
    excluded: Vec<String>,
) -> R<()> {
    blocking(&b, move |b| {
        let (p, git) = local_with_git(b, &id)?;
        let root = std::path::Path::new(&p.folder);
        let r = envrestore::undo(root, git, &path, &sha256, replaced, &excluded);
        applog::write(&format!(
            "1password: {:?} {path:?}: undo restore: {}",
            p.name,
            match &r {
                Ok(()) if replaced => "earlier file put back".to_string(),
                Ok(()) => "restored file removed".to_string(),
                Err(e) => format!("left alone: {e}"),
            }
        ));
        r.map_err(BridgeError::Invalid)?;
        Ok(())
    })
    .await
}

/// Delete the copy a restore kept as `<path>.yoke-replaced`. Can't be undone; the UI asks first.
#[tauri::command]
async fn env_delete_replaced(b: State<'_, Bridge>, id: String, path: String) -> R<()> {
    blocking(&b, move |b| {
        let (p, _) = local_with_git(b, &id)?;
        let r = envrestore::delete_replaced(std::path::Path::new(&p.folder), &path);
        applog::write(&format!(
            "1password: {:?} {path:?}: delete the replaced copy: {}",
            p.name,
            match &r {
                Ok(()) => "deleted".to_string(),
                Err(e) => format!("not deleted: {e}"),
            }
        ));
        r.map_err(BridgeError::Invalid)?;
        Ok(())
    })
    .await
}

/// Session consent and logs follow the same account boundary as chat Memory.
struct SessionScope {
    root: std::path::PathBuf,
    user: Option<String>,
    epoch: Option<String>,
}
fn session_scope(b: &KitchenBridge) -> Result<SessionScope, auth::AuthError> {
    if memory_managed(b)? {
        with_memory(b, |a| {
            Ok(SessionScope {
                root: a.root.clone(),
                user: Some(a.user.into()),
                epoch: a.session_epoch()?,
            })
        })
    } else {
        Ok(SessionScope {
            root: b.store().dir().into(),
            user: None,
            epoch: None,
        })
    }
}
fn session_current(b: &KitchenBridge, scope: &SessionScope) -> bool {
    session_state(scope, &session_now(b), Some(true)) == sessions::Scope::On
}
/// Who Memory belongs to now, as a session round sees it.
enum SessionNow {
    /// Nobody signed in to managed Memory: the store's own scope.
    Unmanaged,
    Person {
        user: String,
        epoch: Option<String>,
    },
    /// The account couldn't be read.
    Unknown,
}
fn session_now(b: &KitchenBridge) -> SessionNow {
    match memory_managed(b) {
        Ok(false) => SessionNow::Unmanaged,
        Ok(true) => with_memory(b, |a| {
            Ok(SessionNow::Person {
                user: a.user.into(),
                epoch: a.session_epoch()?,
            })
        })
        .unwrap_or(SessionNow::Unknown),
        Err(_) => SessionNow::Unknown,
    }
}
/// Only an explicit opt-out under `scope`'s own root forgets the project's log. A missing
/// epoch, a deletion in flight, another person or an unreadable account pauses it instead.
fn session_state(scope: &SessionScope, now: &SessionNow, listed: Option<bool>) -> sessions::Scope {
    match listed {
        Some(false) => return sessions::Scope::Off,
        None => return sessions::Scope::Paused,
        Some(true) => {}
    }
    let current = match (&scope.user, now) {
        (None, SessionNow::Unmanaged) => true,
        (Some(u), SessionNow::Person { user, epoch }) => {
            u == user && scope.epoch.is_some() && *epoch == scope.epoch
        }
        _ => false,
    };
    if current {
        sessions::Scope::On
    } else {
        sessions::Scope::Paused
    }
}
/// A paused round is reported only to the person whose round it was.
fn session_same_person(scope: &SessionScope, now: &SessionNow) -> bool {
    match (&scope.user, now) {
        (None, SessionNow::Unmanaged) => true,
        (Some(u), SessionNow::Person { user, .. }) => u == user,
        // The account couldn't be read: it may well still be this person's.
        (_, SessionNow::Unknown) => true,
        _ => false,
    }
}
fn sessions_state(b: &KitchenBridge, scope: &SessionScope, id: &str) -> sessions::Scope {
    let listed = sessions::projects(&scope.root)
        .ok()
        .map(|ps| ps.iter().any(|p| p == id));
    session_state(scope, &session_now(b), listed)
}

#[tauri::command]
async fn set_sessions(
    b: State<'_, Bridge>,
    s: State<'_, Arc<stop::Stop>>,
    id: String,
    on: bool,
) -> R<Vec<String>> {
    let stopped = Arc::clone(s.inner());
    blocking(&b, move |b| {
        if on && stopped.is_stopped() {
            return from_room(Err(sessions::PAUSED.into()));
        }
        b.store().get_project(&id)?;
        if memory_managed(b)? {
            Ok(with_memory(b, |a| {
                if on {
                    if stopped.is_stopped() {
                        return Err(sessions::PAUSED.into());
                    }
                    a.ensure()?;
                }
                sessions::set_enabled(&a.root, &id, on)
            })?)
        } else {
            from_room(sessions::set_enabled(b.store().dir(), &id, on))
        }
    })
    .await
}

/// One round over every project whose agent sessions go to Sparkle: each agent's new screen
/// lines are taken, and batches that are ready go (only with a saved key). Project id → what
/// it did.
#[tauri::command]
async fn sessions_tick(
    b: State<'_, Bridge>,
    s: State<'_, Arc<stop::Stop>>,
) -> R<BTreeMap<String, sessions::Tick>> {
    let stopped = Arc::clone(s.inner());
    blocking(&b, move |b| {
        let mut out = BTreeMap::new();
        let mut scope = session_scope(b)?;
        let projects = from_room(sessions::projects(&scope.root))?;
        if projects.is_empty() {
            return Ok(out);
        }
        let key = if let Some(user) = &scope.user {
            with_memory(b, |a| {
                if a.user != user {
                    return Err("The Memory account changed. Try again.".into());
                }
                a.background_read(scope.epoch.as_deref())
                    .map(|(key, epoch)| (key.map(|k| k.raw_key), epoch))
            })
            .map(|(key, epoch)| {
                scope.epoch = epoch;
                key
            })?
        } else {
            from_room(sparkle::key())?
        };
        let http = key.map(sparkle::Http::new);
        let active = || !stopped.is_stopped();
        let current = || session_current(b, &scope);
        let guarded = http.as_ref().map(|h| sessions::WhileRunning {
            api: h,
            running: &active,
            current: &current,
        });
        let home = std::env::var("HOME").ok();
        for id in projects {
            if stopped.is_stopped() {
                break;
            }
            let Ok(p) = b.store().get_project(&id) else {
                continue;
            };
            let failed = |e: String| sessions::Tick {
                errors: vec![e],
                sent_today: sessions::sent_today(&scope.root, &id, chat::now_ms()),
                day_cap: sessions::DAY_TURNS,
                ..Default::default()
            };
            // Report a paused scope without reading screens or touching the saved log.
            if sessions_state(b, &scope, &id) == sessions::Scope::Paused {
                if session_same_person(&scope, &session_now(b)) {
                    out.insert(id.clone(), failed(sessions::SCOPE_PAUSED.into()));
                }
                continue;
            }
            let mut st = match b.status(&p) {
                Ok(st) => st,
                Err(e) => {
                    out.insert(id.clone(), failed(e.to_string()));
                    continue;
                }
            };
            // Without owners the lines are still taken; credit waits for a later round.
            if let Err(e) = owners::stamp(b.store(), &id, &mut st, || owners::current(b)) {
                eprintln!("yoke: agent sessions for {id}: owners: {e}");
            }
            // Each ticket's first line, which starts with its bead's id by the sous' convention.
            let tickets = agents::brief(b, &p)
                .map(|br| br.tickets)
                .unwrap_or_default();
            let list: Vec<sessions::Agent> = st
                .agents
                .iter()
                .take_while(|_| !stopped.is_stopped())
                .map(|a| sessions::Agent {
                    cook: a.name.clone(),
                    screen: agents::peek(b, &p, &a.name, true)
                        .map(|s| s.lines)
                        .map_err(|e| e.to_string()),
                    owner: a.owner.as_ref().map(|o| o.name.clone()),
                    bead: a
                        .active
                        .as_ref()
                        .and_then(|t| tickets.get(t))
                        .and_then(|line| sessions::bead_of(line)),
                })
                .collect();
            let tick = sessions::tick_in(
                &scope.root,
                &id,
                &p.name,
                &list,
                guarded.as_ref().map(|h| h as &dyn sparkle::Api),
                chat::now_ms(),
                home.as_deref(),
                &|| sessions_state(b, &scope, &id),
            );
            // Turned off while it ran: nothing to report for a project that is off. A pause is
            // reported only to the person it belongs to.
            match sessions_state(b, &scope, &id) {
                sessions::Scope::Off => continue,
                sessions::Scope::Paused if !session_same_person(&scope, &session_now(b)) => {
                    continue
                }
                _ => {}
            }
            let t = tick.unwrap_or_else(&failed);
            out.insert(id, t);
        }
        Ok(out)
    })
    .await
}

#[tauri::command]
async fn set_sparkle_key(b: State<'_, Bridge>, key: String) -> R<()> {
    let b = Arc::clone(b.inner());
    // one-shot: saves one key in the Keychain
    let r = tauri::async_runtime::spawn_blocking(move || {
        if memory_managed(&b).map_err(|e| e.to_string())? {
            return Err(
                "Signed-in Memory keys are managed by Yoke. Sign out before using your own key."
                    .into(),
            );
        }
        sparkle::set_key(&key)
    })
    .await
    .map_err(|e| e.to_string())
    .and_then(|r| r);
    from_room(r)
}

/// The project's saved memories (`bd memories`).
#[tauri::command]
async fn memories_list(b: State<'_, Bridge>, id: String) -> R<Vec<beads::SavedMemory>> {
    blocking(&b, move |b| {
        Ok(beads::memories(b, &b.store().get_project(&id)?)?)
    })
    .await
}

/// Save a memory's text and priority in the project's beads, under the host's name; it keeps
/// the human it came from, or names the host if it had none.
#[tauri::command]
async fn memory_save(
    b: State<'_, Bridge>,
    id: String,
    key: String,
    text: String,
    priority: Option<u8>,
) -> R<()> {
    blocking(&b, move |b| {
        let actor = b.host_author().name;
        Ok(beads::remember(
            b,
            &b.store().get_project(&id)?,
            &key,
            &text,
            priority,
            &actor,
            chat::now_ms(),
        )?)
    })
    .await
}

/// The Memory view's moments for project `id`: nothing is sent unless the project is opted in.
#[tauri::command]
async fn memory_read(
    b: State<'_, Bridge>,
    t: State<'_, Arc<Threads>>,
    id: String,
) -> R<sparkle::MemoryState> {
    let t = Arc::clone(t.inner());
    blocking(&b, move |b| {
        let mut scope = session_scope(b)?;
        let managed = if let Some(user) = &scope.user {
            match with_memory(b, |a| {
                if a.user != user {
                    return Err("The Memory account changed. Open Memory again.".into());
                }
                a.reading(&id, scope.epoch.as_deref())
            }) {
                Ok(read) => Some(read),
                Err(e) => {
                    return Ok(sparkle::MemoryState::Error {
                        message: e.to_string(),
                    })
                }
            }
        } else {
            None
        };
        let chat_on = managed
            .as_ref()
            .map_or_else(|| b.config().sparkle_projects.contains(&id), |r| r.chat_on);
        let session_on = managed.as_ref().map_or_else(
            || {
                sessions::projects(&scope.root)
                    .unwrap_or_default()
                    .contains(&id)
            },
            |r| r.sessions_on,
        );
        if !chat_on && !session_on {
            return Ok(sparkle::MemoryState::Off);
        }
        let key = if let Some(read) = managed {
            scope.epoch = read.epoch;
            read.key.map(|k| k.raw_key)
        } else {
            match sparkle::key() {
                Ok(key) => key,
                Err(message) => return Ok(sparkle::MemoryState::Error { message }),
            }
        };
        let found = if session_on && (scope.user.is_none() || session_current(b, &scope)) {
            sessions::moments(&scope.root, &id)
        } else {
            Vec::new()
        };
        if !chat_on {
            return Ok(sessions::display(None, found, key.is_some()));
        }
        let Some(key) = key else {
            return Ok(sparkle::MemoryState::NoKey);
        };
        let root = &scope.root;
        let user = &scope.user;
        let p = b.store().get_project(&id)?;
        let events = t.load(&id)?;
        let host = b.host_author().name;
        let http = sparkle::Http::new(key);
        Ok(
            match sparkle::read(
                &http,
                root,
                &id,
                &p.name,
                &events,
                &host,
                sparkle::WAIT,
                &|| {
                    if let Some(user) = user {
                        with_memory(b, |a| Ok(a.user == user && a.enabled(&id)?)).unwrap_or(false)
                    } else {
                        matches!(memory_managed(b), Ok(false))
                            && b.config().sparkle_projects.contains(&id)
                    }
                },
            ) {
                Ok(sparkle::Read { moments, reading }) => {
                    // A read that found no memories may be one that can't: Sparkle has no built-in
                    // memory kind. Asked only while none are found; a check that fails, or a list
                    // it can't read whole, says nothing rather than guess.
                    let missing = if moments.iter().any(|m| m.kind == "memory") {
                        Vec::new()
                    } else {
                        http.custom_moments()
                            .map(|d| sparkle::missing_kinds(&d))
                            .unwrap_or_default()
                    };
                    if !session_current(b, &scope) {
                        return Ok(sparkle::MemoryState::Off);
                    }
                    let found = if sessions_state(b, &scope, &id) == sessions::Scope::On {
                        found.clone()
                    } else {
                        vec![]
                    };
                    sessions::display(
                        Some(sparkle::MemoryState::Ready {
                            moments,
                            missing,
                            reading,
                        }),
                        found,
                        true,
                    )
                }
                Err(message) => sparkle::MemoryState::Error { message },
            },
        )
    })
    .await
}

#[tauri::command]
async fn set_bot_alias(b: State<'_, Bridge>, alias: String, chat: String) -> R<bots::BotSettings> {
    blocking(&b, move |b| Ok(bots::set_alias(b.store(), &alias, &chat)?)).await
}

#[tauri::command]
async fn rename_bot_alias(b: State<'_, Bridge>, from: String, to: String) -> R<bots::BotSettings> {
    blocking(&b, move |b| Ok(bots::rename_alias(b.store(), &from, &to)?)).await
}

#[tauri::command]
async fn list_plow_chats(b: State<'_, Bridge>) -> R<bots::ChatList> {
    blocking(&b, |b| Ok(bots::chat_list(b)?)).await
}

#[tauri::command]
async fn start_plow_chat(b: State<'_, Bridge>, handle: String, text: String) -> R<bots::Started> {
    blocking(&b, move |b| Ok(bots::start_chat(b, &handle, &text)?)).await
}

#[tauri::command]
async fn remove_bot_alias(b: State<'_, Bridge>, alias: String) -> R<bots::BotSettings> {
    blocking(&b, move |b| Ok(bots::remove_alias(b.store(), &alias)?)).await
}

#[tauri::command]
async fn set_plow_home(b: State<'_, Bridge>, path: Option<String>) -> R<bots::BotSettings> {
    blocking(&b, move |b| {
        Ok(bots::set_plow_home(b.store(), path.as_deref())?)
    })
    .await
}

#[tauri::command]
async fn accounts_list(b: State<'_, Bridge>) -> R<Vec<accounts::AccountView>> {
    blocking(&b, |b| Ok(accounts::list(b.store(), &b.cook_usage())?)).await
}

/// Make the account's folder and start its CLI login in Terminal.
#[tauri::command]
async fn account_add(
    b: State<'_, Bridge>,
    provider: String,
    label: String,
) -> R<accounts::Account> {
    blocking(&b, move |b| {
        Ok(accounts::add_with(
            b.store(),
            &provider,
            &label,
            accounts::open_terminal,
        )?)
    })
    .await
}

#[tauri::command]
async fn account_remove(b: State<'_, Bridge>, id: String) -> R<()> {
    blocking(&b, move |b| Ok(accounts::remove(b.store(), &id)?)).await
}

#[tauri::command]
async fn account_meter_on(b: State<'_, Bridge>, id: String) -> R<()> {
    blocking(&b, move |b| Ok(accounts::meter_on(b.store(), &id)?)).await
}

/// Add agent: sign in to a new Claude or Codex subscription, with the CLI's own sign-in.
#[tauri::command]
async fn account_signin_start(b: State<'_, Bridge>, provider: String) -> R<account_signin::Signin> {
    blocking(&b, move |b| {
        let path = b.local_search_path()?;
        Ok(account_signin::start(b.store(), &provider, &path)?)
    })
    .await
}

#[tauri::command]
async fn account_signin_poll(b: State<'_, Bridge>) -> R<account_signin::Signin> {
    blocking(&b, |b| Ok(account_signin::poll(b.store())?)).await
}

/// The code a sign-in page showed, for Claude's sign-in to finish.
#[tauri::command]
async fn account_signin_code(b: State<'_, Bridge>, code: String) -> R<()> {
    blocking(&b, move |_| Ok(account_signin::code(&code)?)).await
}

/// The name of a signed-in account whose email Yoke couldn't read.
#[tauri::command]
async fn account_signin_name(b: State<'_, Bridge>, label: String) -> R<account_signin::Signin> {
    blocking(&b, move |b| Ok(account_signin::name(b.store(), &label)?)).await
}

#[tauri::command]
async fn account_signin_cancel(b: State<'_, Bridge>) -> R<()> {
    blocking(&b, |_| {
        account_signin::cancel();
        Ok(())
    })
    .await
}

/// Take the email an account's folder logs in as now as the expected one.
#[tauri::command]
async fn account_accept(b: State<'_, Bridge>, id: String) -> R<()> {
    blocking(&b, move |b| Ok(accounts::accept(b.store(), &id)?)).await
}

#[tauri::command]
async fn set_tool_path(
    b: State<'_, Bridge>,
    tool: String,
    path: Option<String>,
) -> R<store::ToolPaths> {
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
async fn bot_poll(
    b: State<'_, Bridge>,
    alias: String,
    after: Vec<String>,
) -> R<Vec<bots::BotMessage>> {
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
async fn set_agent_alias(
    b: State<'_, Bridge>,
    id: String,
    cook: String,
    alias: String,
) -> R<agents::Aliases> {
    blocking(&b, move |b| {
        b.store().get_project(&id)?;
        Ok(agents::set_alias(b.store(), &id, &cook, &alias)?)
    })
    .await
}

/// A cook's screen: `kitchen peek` (`full`: with its scrollback).
#[tauri::command]
async fn agent_peek(
    b: State<'_, Bridge>,
    id: String,
    cook: String,
    full: bool,
) -> R<agents::Screen> {
    blocking(&b, move |b| {
        Ok(agents::peek(b, &b.store().get_project(&id)?, &cook, full)?)
    })
    .await
}

#[tauri::command]
async fn agent_brief(b: State<'_, Bridge>, id: String) -> R<agents::Brief> {
    blocking(&b, move |b| {
        Ok(agents::brief(b, &b.store().get_project(&id)?)?)
    })
    .await
}

// ---- Rooms (multiplayer): the host's side. Guests never reach these. ----

type RoomsState<'a> = State<'a, Arc<rooms::Rooms>>;

async fn on_rooms<T: Send + 'static>(
    r: RoomsState<'_>,
    f: impl FnOnce(&rooms::Rooms) -> Result<T, String> + Send + 'static,
) -> R<T> {
    let r = Arc::clone(r.inner());
    // one-shot: one room call for the window
    tauri::async_runtime::spawn_blocking(move || f(&r))
        .await
        .map_err(|e| UiError {
            kind: "failed".into(),
            message: e.to_string(),
        })?
        .map_err(|message| UiError {
            // Both block a new room until the host forgets the saved one.
            kind: if message == rooms::UNREADABLE || message == rooms::UNTRUSTED {
                "unreadable_room"
            } else {
                "failed"
            }
            .into(),
            message,
        })
}

#[tauri::command]
async fn room_view(r: RoomsState<'_>, id: String) -> R<Option<rooms::RoomView>> {
    on_rooms(r, move |r| Ok(r.view(&id))).await
}

/// Canvas parts and the newest cursors from the room's guests since the last call.
#[tauri::command]
async fn room_canvas_take(r: RoomsState<'_>, id: String) -> R<room::HostTake> {
    on_rooms(r, move |r| {
        r.with(&id, |h, _, _| (Ok(h.take_canvas()), Vec::new()))
    })
    .await
}

/// The host's window took the snapshot for a guest's Send to agents: freeze it as that
/// guest, then ticket it to the Concierge as them, with the guest preamble.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn room_canvas_send_for(
    b: State<'_, Bridge>,
    r: RoomsState<'_>,
    id: String,
    member: String,
    ask: String,
    scene: String,
    png: Option<String>,
    brief: String,
) -> R<()> {
    let rooms = Arc::clone(r.inner());
    let asked = from_room(rooms.with(&id, |h, _, _| (h.asked(&member, &ask), Vec::new())))?;
    let project = id.clone();
    // Any failure is the guest's answer too, so their Send never waits on nothing.
    let sent = blocking(&b, move |b| {
        let freeze = || {
            let png = decode_png(png)?;
            canvas::send(
                b,
                &b.store().get_project(&project)?,
                &asked.bead,
                &asked.canvas,
                &scene,
                png.as_deref(),
                &brief,
                &asked.name,
                chat::now_ms(),
            )
            .map(|dir| (dir, png.is_some()))
        };
        Ok(freeze().map_err(|e: BridgeError| e.to_string()))
    })
    .await?;
    on_rooms(r, move |r| {
        r.with(&id, |h, sous, _| {
            let (frames, result) = h.canvas_answered(&member, &ask, sent, sous);
            (result, frames)
        })
    })
    .await
}

/// The host's window couldn't take the snapshot for a guest's Send to agents: tell them why.
#[tauri::command]
async fn room_canvas_refuse(
    r: RoomsState<'_>,
    id: String,
    member: String,
    ask: String,
    error: String,
) -> R<()> {
    on_rooms(r, move |r| {
        r.with(&id, |h, sous, _| {
            let (frames, _) = h.canvas_answered(&member, &ask, Err(error), sous);
            (Ok(()), frames)
        })
    })
    .await
}

/// Send canvas parts from the host's window to every guest.
#[tauri::command]
async fn room_canvas_send(r: RoomsState<'_>, id: String, parts: Vec<canvas_room::Part>) -> R<()> {
    on_rooms(r, move |r| {
        r.with(&id, |h, _, _| {
            match parts.iter().map(|p| h.canvas_frame(p)).collect() {
                Ok(frames) => (Ok(()), frames),
                Err(e) => (Err(e), Vec::new()),
            }
        })
    })
    .await
}

/// Send the host's cursor to every guest.
#[tauri::command]
async fn room_canvas_cursor(r: RoomsState<'_>, id: String, cursor: canvas_room::Cursor) -> R<()> {
    on_rooms(r, move |r| {
        r.with(&id, |h, _, _| match h.cursor_frame(&cursor) {
            Ok(f) => (Ok(()), vec![f]),
            Err(e) => (Err(e), Vec::new()),
        })
    })
    .await
}

type ControlsState<'a> = State<'a, Arc<control::Controls>>;

async fn on_controls<T: Send + 'static>(
    c: ControlsState<'_>,
    f: impl FnOnce(&control::Controls) -> Result<T, String> + Send + 'static,
) -> R<T> {
    let c = Arc::clone(c.inner());
    // one-shot: one control-room call for the window
    tauri::async_runtime::spawn_blocking(move || f(&c))
        .await
        .map_err(|e| UiError {
            kind: "failed".into(),
            message: e.to_string(),
        })?
        .map_err(|message| UiError {
            kind: "failed".into(),
            message,
        })
}

/// Pair a phone: the control room's link and QR code (they carry its key: show, never log).
#[tauri::command]
async fn phone_pair(c: ControlsState<'_>) -> R<control::Pairing> {
    on_controls(c, |c| c.pair()).await
}

/// Whether a phone may hold this Mac's key, and the phones that get its alerts.
#[tauri::command]
async fn phone_devices(c: ControlsState<'_>) -> R<control::Phones> {
    on_controls(c, |c| c.phones()).await
}

/// Cut off every paired phone: the room key is forgotten.
#[tauri::command]
async fn phone_unpair(c: ControlsState<'_>) -> R<()> {
    on_controls(c, |c| c.unpair()).await
}

/// Open a room for project `id` on the relay, so guests can be invited.
#[tauri::command]
async fn room_create(r: RoomsState<'_>, id: String) -> R<rooms::RoomView> {
    on_rooms(r, move |r| r.create(&id)).await
}

/// A single-use invite link (it carries the room key: show it, never log it).
#[tauri::command]
async fn room_invite(r: RoomsState<'_>, id: String, bead: Option<String>) -> R<String> {
    on_rooms(r, move |r| r.invite(&id, bead.as_deref())).await
}

/// Export a canvas for someone outside Yoke: a picture (`png`, base64) or the
/// `.excalidraw` scene (`scene`), written where the person picks in the save panel,
/// which opens here so only their choice names the file. None when they cancel.
#[tauri::command]
async fn canvas_export(
    app: tauri::AppHandle,
    b: State<'_, Bridge>,
    name: String,
    png: Option<String>,
    scene: Option<String>,
) -> R<Option<String>> {
    blocking(&b, move |_| {
        use tauri_plugin_dialog::DialogExt;
        let (ext, bytes) = export_bytes(png, scene)?;
        let label = if ext == "png" {
            "PNG picture"
        } else {
            "Excalidraw"
        };
        let Some(picked) = app
            .dialog()
            .file()
            .set_file_name(name)
            .add_filter(label, &[ext])
            .blocking_save_file()
        else {
            return Ok(None);
        };
        let path = picked
            .into_path()
            .map_err(|_| BridgeError::Invalid("pick a folder on this Mac".into()))?;
        Ok(Some(export_to(&path, ext, &bytes)?))
    })
    .await
}

/// The file an export writes, checked: a PNG, or an Excalidraw scene.
fn export_bytes(
    png: Option<String>,
    scene: Option<String>,
) -> Result<(&'static str, Vec<u8>), BridgeError> {
    match (png, scene) {
        (Some(p), None) => {
            let png = decode_png(Some(p))?.unwrap_or_default();
            canvas::check_png(&png)?;
            Ok(("png", png))
        }
        (None, Some(s)) => {
            canvas::check_scene(&s)?;
            Ok(("excalidraw", s.into_bytes()))
        }
        _ => Err(BridgeError::Invalid(
            "a canvas exports as a .png picture or a .excalidraw file".into(),
        )),
    }
}

/// Write `bytes` at `path`, ending in `.ext` (added when the name typed lacks it); the path written.
fn export_to(path: &std::path::Path, ext: &str, bytes: &[u8]) -> Result<String, BridgeError> {
    if !path.is_absolute() {
        return Err(BridgeError::Invalid("pick where to save it".into()));
    }
    let has = path
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case(ext));
    let mut path = path.as_os_str().to_owned();
    if !has {
        path.push(format!(".{ext}"));
    }
    let path = std::path::PathBuf::from(path);
    // The save panel asked before replacing the name it showed, not this one: never replace it.
    let written = if has {
        std::fs::write(&path, bytes)
    } else {
        use std::io::Write;
        std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .and_then(|mut f| f.write_all(bytes))
    };
    written.map_err(|e| {
        if e.kind() == std::io::ErrorKind::AlreadyExists {
            return BridgeError::Invalid(format!(
                "there's already a file named {}: pick another name",
                path.file_name().unwrap_or_default().to_string_lossy()
            ));
        }
        BridgeError::Invalid(format!(
            "couldn't save it in {}",
            path.parent().unwrap_or(&path).display()
        ))
    })?;
    Ok(path.display().to_string())
}

/// What the host can do to a room: `refresh` members, `admit`/`revoke` one,
/// `hold` on or off, `approve`/`discard` a held message, or `close` the room.
#[tauri::command]
async fn room_act(
    r: RoomsState<'_>,
    id: String,
    act: String,
    member: Option<String>,
    msg: Option<String>,
    on: Option<bool>,
) -> R<Option<rooms::RoomView>> {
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
            "hold" => {
                h.set_hold(on.unwrap_or(false));
                (Ok(()), Vec::new())
            }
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

/// The live view's box: type one line into a cook and press Enter.
#[tauri::command]
async fn agent_type(
    b: State<'_, Bridge>,
    id: String,
    cook: String,
    text: String,
) -> R<agents::Typed> {
    blocking(&b, move |b| {
        Ok(agents::type_line(
            b,
            &b.store().get_project(&id)?,
            &cook,
            &text,
        )?)
    })
    .await
}

/// Retire a cook (`kitchen clock-out`). `warned`: the human was told what it
/// loses. The sous is never retired.
#[tauri::command]
async fn agent_retire(b: State<'_, Bridge>, id: String, cook: String, warned: bool) -> R<()> {
    blocking(&b, move |b| {
        agents::clock_out(b, &b.store().get_project(&id)?, &cook, warned)?;
        // The cook is gone either way: a failed owner write mustn't say it isn't.
        if let Err(e) = owners::retired(b.store(), &id, &cook) {
            eprintln!("yoke: couldn't move {cook}'s owner to the past: {e}");
        }
        if let Err(e) = hired_on::retired(b.store(), &id, &cook) {
            eprintln!("yoke: couldn't forget {cook}'s account: {e}");
        }
        Ok(())
    })
    .await
}

/// Add agent: start a new cook in the project's kitchen.
#[tauri::command]
async fn agent_hire(
    b: State<'_, Bridge>,
    id: String,
    name: String,
    folder: String,
    backend: String,
    account: Option<String>,
) -> R<agents::Hire> {
    blocking(&b, move |b| {
        let hire = agents::hire(
            b,
            &b.store().get_project(&id)?,
            &name,
            &folder,
            &backend,
            account.as_deref(),
        )?;
        // The cook is hired either way: a failed owner write mustn't say it wasn't.
        if hire == agents::Hire::Hired {
            if let Err(e) = owners::hired(b.store(), &id, &name, owners::current(b)) {
                eprintln!("yoke: couldn't record {name}'s owner: {e}");
            }
            if let Err(e) = hired_on::hired(
                b.store(),
                &id,
                &name,
                accounts::saved_id(account.as_deref()),
            ) {
                eprintln!("yoke: couldn't record {name}'s account: {e}");
            }
        }
        Ok(hire)
    })
    .await
}

/// The instructions new agents start with.
#[tauri::command]
async fn set_default_instructions(b: State<'_, Bridge>, text: String) -> R<()> {
    blocking(&b, move |b| {
        Ok(instructions::set_default(b.store(), &text)?)
    })
    .await
}

/// Recommended updates from the weekly instructions scan, for Settings → Agents.
#[tauri::command]
async fn instruction_updates(b: State<'_, Bridge>) -> R<Vec<instruction_updates::UpdateView>> {
    blocking(&b, |b| Ok(instruction_updates::list(b.store())?)).await
}

#[tauri::command]
async fn instruction_update_accept(
    b: State<'_, Bridge>,
    id: String,
) -> R<Vec<instruction_updates::UpdateView>> {
    blocking(&b, move |b| {
        Ok(instruction_updates::accept(b.store(), &id)?)
    })
    .await
}

#[tauri::command]
async fn instruction_update_skip(
    b: State<'_, Bridge>,
    id: String,
) -> R<Vec<instruction_updates::UpdateView>> {
    blocking(&b, move |b| Ok(instruction_updates::skip(b.store(), &id)?)).await
}

#[tauri::command]
async fn instruction_update_undo(
    b: State<'_, Bridge>,
    id: String,
) -> R<Vec<instruction_updates::UpdateView>> {
    blocking(&b, move |b| Ok(instruction_updates::undo(b.store(), &id)?)).await
}

/// An agent's own instructions, or the default to start from (its ⋯ menu).
#[tauri::command]
async fn agent_instructions(
    b: State<'_, Bridge>,
    id: String,
    cook: String,
) -> R<instructions::AgentInstructions> {
    blocking(&b, move |b| {
        Ok(instructions::get(b, &b.store().get_project(&id)?, &cook)?)
    })
    .await
}

#[tauri::command]
async fn agent_instructions_set(
    b: State<'_, Bridge>,
    id: String,
    cook: String,
    text: String,
) -> R<()> {
    blocking(&b, move |b| {
        Ok(instructions::set(
            b,
            &b.store().get_project(&id)?,
            &cook,
            &text,
        )?)
    })
    .await
}

#[tauri::command]
async fn agent_instructions_reset(b: State<'_, Bridge>, id: String, cook: String) -> R<()> {
    blocking(&b, move |b| {
        Ok(instructions::reset(b, &b.store().get_project(&id)?, &cook)?)
    })
    .await
}

/// Make a file the person picked readable by `id`'s agents; returns where they can read it.
#[tauri::command]
async fn chat_attach(b: State<'_, Bridge>, id: String, path: String) -> R<capture::Attachment> {
    blocking(&b, move |b| {
        Ok(capture::attach(
            b,
            &b.store().get_project(&id)?,
            std::path::Path::new(&path),
        )?)
    })
    .await
}

/// Whether Yoke may capture the screen: "granted", "not_granted" or "unavailable".
#[tauri::command]
fn screenshot_access() -> &'static str {
    capture::screen_access()
}

/// Ask macOS for Screen Recording, which lists Yoke in System Settings; the same three words.
#[tauri::command]
async fn screenshot_request_access() -> &'static str {
    // one-shot: one Screen Recording request
    tauri::async_runtime::spawn_blocking(capture::request_screen_access)
        .await
        .unwrap_or("not_granted")
}

/// Let the person pick a region of the screen; its picture's path, or null if they cancelled.
/// Fails with kind "screen-denied" when macOS blanked it for want of Screen Recording.
#[tauri::command]
async fn screenshot_take() -> R<Option<String>> {
    // one-shot: takes one screenshot
    let shot = tauri::async_runtime::spawn_blocking(capture::take_screenshot)
        .await
        .map_err(|e| UiError {
            kind: "failed".into(),
            message: e.to_string(),
        })??;
    match shot {
        capture::Shot::Taken(p) => Ok(Some(p.to_string_lossy().into_owned())),
        capture::Shot::Cancelled => Ok(None),
        capture::Shot::Blank => Err(UiError {
            kind: "screen-denied".into(),
            message: "Yoke doesn't have Screen Recording.".into(),
        }),
    }
}

/// Keep a drawing from the composer's canvas, sent as base64 PNG; its path, to attach like a screenshot.
#[tauri::command]
async fn drawing_save(png: String) -> R<String> {
    use base64::Engine;
    if capture::drawing_too_big(png.len()) {
        return Err(UiError {
            kind: "invalid".into(),
            message: format!(
                "That drawing is too big to attach: at most {} MB.",
                capture::MAX_DRAWING >> 20
            ),
        });
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(png.as_bytes())
        .map_err(|_| UiError {
            kind: "invalid".into(),
            message: "That drawing couldn't be read.".into(),
        })?;
    // one-shot: saves one drawing
    let path = tauri::async_runtime::spawn_blocking(move || capture::save_drawing(&bytes))
        .await
        .map_err(|e| UiError {
            kind: "failed".into(),
            message: e.to_string(),
        })??;
    Ok(path.to_string_lossy().into_owned())
}

#[tauri::command]
async fn screenshot_open_settings() -> R<()> {
    // one-shot: opens System Settings
    tauri::async_runtime::spawn_blocking(capture::open_screen_settings)
        .await
        .map_err(|e| UiError {
            kind: "failed".into(),
            message: e.to_string(),
        })?
        .map_err(UiError::from)
}

/// Save a pasted image where `cook` runs; returns its path, to type into the agent.
#[tauri::command]
async fn agent_paste_image(
    b: State<'_, Bridge>,
    id: String,
    cook: String,
    base64: String,
    ext: String,
) -> R<String> {
    blocking(&b, move |b| {
        Ok(agents::save_image(
            b,
            &b.store().get_project(&id)?,
            &cook,
            &base64,
            &ext,
        )?)
    })
    .await
}

/// The numbered choice each named cook's screen is stopped at, if any.
#[tauri::command]
async fn agent_prompts(b: State<'_, Bridge>, id: String, cooks: Vec<String>) -> R<Vec<asks::Ask>> {
    blocking(&b, move |b| {
        Ok(agents::prompts(b, &b.store().get_project(&id)?, &cooks)?)
    })
    .await
}
/// Press one option of a prompt `agent_prompts` found, if it is still the one on screen.
#[tauri::command]
async fn agent_answer(
    b: State<'_, Bridge>,
    id: String,
    cook: String,
    ask: String,
    option: usize,
) -> R<agents::Answered> {
    blocking(&b, move |b| {
        Ok(agents::answer_prompt(
            b,
            &b.store().get_project(&id)?,
            &cook,
            &ask,
            option,
        )?)
    })
    .await
}

/// The `kitchen attach` line for `cook`, for the live view to paste into the person's terminal.
#[tauri::command]
async fn agent_attach_command(b: State<'_, Bridge>, id: String, cook: String) -> R<String> {
    blocking(&b, move |b| {
        Ok(agents::attach_command(
            b,
            &b.store().get_project(&id)?,
            &cook,
        )?)
    })
    .await
}

/// Press Enter in a cook: finishes a typed line whose Enter failed.
#[tauri::command]
async fn agent_press(b: State<'_, Bridge>, id: String, cook: String, text: String) -> R<()> {
    blocking(&b, move |b| {
        Ok(agents::press_enter(
            b,
            &b.store().get_project(&id)?,
            &cook,
            &text,
        )?)
    })
    .await
}

/// An error in the window (an uncaught exception or a rejected promise), into the log as one line.
#[tauri::command]
fn log_ui(line: String) {
    report::record(&ui_line(&line));
}

fn ui_line(line: &str) -> String {
    format!(
        "yoke ui: {}",
        line.chars()
            .take(2000)
            .collect::<String>()
            .replace(['\r', '\n'], " | ")
    )
}

pub fn run() {
    let context = tauri::generate_context!();
    // Before anything opens a window or touches the app's data.
    if tauri::is_dev() {
        if let Some(why) = context
            .config()
            .build
            .dev_url
            .as_ref()
            .and_then(|u| devserver::missing(u, std::time::Duration::from_secs(2)))
        {
            eprintln!("{why}");
            std::process::exit(1);
        }
    }
    applog::start();
    report::capture_stderr();
    let store = Store::new(Store::default_dir());
    let threads = Arc::new(Threads::new(store.dir()));
    let store_dir = store.dir().to_path_buf();
    let bridge = Arc::new(KitchenBridge::open_unresolved(store));
    let guest = Arc::new(guest::Guest::new(store_dir.clone()));
    let host = guest.mode() == guest::Mode::Host;
    if host {
        // The tool lookup can take seconds (a login shell); the window shouldn't wait.
        let b = Arc::clone(&bridge);
        // one-shot: looks up the tools once
        std::thread::spawn(move || b.resolve_tools());
    } else {
        // A guest, or a first launch that hasn't chosen: no tools are looked up or run.
        bridge.set_guest(true);
    }
    let joined = Arc::clone(&guest);
    let modes_of = Arc::clone(&guest);
    let rooms = Arc::new(rooms::Rooms::new(
        store_dir.clone(),
        Arc::clone(&bridge),
        Arc::clone(&threads),
    ));
    let started = Arc::clone(&rooms);
    let stop = Arc::new(stop::Stop::load(&Store::default_dir()));
    stop.set_kitchens(Arc::clone(&bridge) as Arc<dyn stop::Kitchens>);
    let controls = Arc::new(control::Controls::new(
        store_dir,
        Arc::clone(&bridge),
        Arc::clone(&threads),
        Arc::clone(&stop),
    ));
    let paired = Arc::clone(&controls);
    let terminals = Arc::new(terminal::Terminals::new(terminal::Shell::login()));
    onepassword::follow(&stop, &onepassword::GATE);
    let gate = Arc::clone(&stop);
    let closing = Arc::clone(&terminals);
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_deep_link::init())
        .manage(JoinLink::default())
        .manage(bridge)
        .manage(threads)
        .manage(rooms)
        .manage(controls)
        .manage(guest)
        .manage(updater::Staged::default())
        .manage(Arc::clone(&terminals))
        .manage(Arc::clone(&stop))
        .setup(move |app| {
            use tauri::{Emitter, Manager};
            use tauri_plugin_deep_link::DeepLinkExt;
            // An invite opened Yoke, or reached it while it runs.
            if let Ok(Some(urls)) = app.deep_link().get_current() {
                keep_join_link(app.handle(), &urls);
            }
            let opened = app.handle().clone();
            app.deep_link()
                .on_open_url(move |e| keep_join_link(&opened, &e.urls()));
            let b = Arc::clone(app.state::<Arc<KitchenBridge>>().inner());
            let held = Arc::clone(&stop);
            updater::spawn_checks(
                app.handle().clone(),
                move || !b.config().no_auto_update,
                move || held.is_stopped(),
            );
            stop_key_and_menu(app, &stop);
            // Before anything connects, so a launch while stopped connects nothing.
            stop.govern(Arc::clone(&started) as Arc<dyn stop::Halt>);
            stop.govern(Arc::clone(&paired) as Arc<dyn stop::Halt>);
            stop.govern(Arc::clone(&joined) as Arc<dyn stop::Halt>);
            #[cfg(feature = "voice")]
            stop.govern(
                Arc::clone(app.state::<Arc<voice::VoiceState>>().inner()) as Arc<dyn stop::Halt>
            );
            #[cfg(all(feature = "voice", target_os = "macos"))]
            voice::watch_lock_and_sleep(app.handle().clone());
            // one-shot: connects the saved control room, whose loop stop::spawn runs
            std::thread::spawn(move || paired.start_saved());
            let app = app.handle().clone();
            let told = app.clone();
            stop.watch(move || drop(told.emit("stop-changed", "")));
            let a = app.clone();
            let c = app.clone();
            joined.start(
                Arc::new(move || drop(a.emit("guest-changed", ""))),
                Arc::new(move || drop(c.emit("guest-canvas", ""))),
            );
            // Whatever the mode: a guest who leaves, or a first launch, may host in
            // this same run, and its rooms need the callback. A guest has no
            // projects or saved rooms, so this starts nothing for one.
            // one-shot: connects the saved rooms, whose loops stop::spawn runs
            std::thread::spawn(move || {
                let c = app.clone();
                started.start_saved(
                    Arc::new(move |project: &str| drop(app.emit("room-changed", project))),
                    Arc::new(move |project: &str| drop(c.emit("room-canvas", project))),
                )
            });
            Ok(())
        });
    #[cfg(feature = "voice")]
    let (builder, voice_handler) = (builder.manage(voice::state()), voice::handler());
    let core_handler: Box<dyn Fn(tauri::ipc::Invoke) -> bool + Send + Sync> =
        Box::new(tauri::generate_handler![
            stop_state,
            stop_all,
            resume_all,
            stop_retry_reopen,
            stop_suspended_kitchens,
            relay_up,
            phone_pair,
            phone_devices,
            phone_unpair,
            auth_person,
            auth_available,
            auth_sign_in,
            auth_sign_out,
            auth_remove_device,
            auth_delete_account,
            memory_setup,
            auth_cancel_sign_in,
            auth_manage_team,
            attention::set_badge,
            attention::notify,
            list_projects,
            add_project,
            rename_project,
            set_chief,
            set_remote_agent,
            remove_project,
            list_kitchens,
            kitchen_status,
            has_beads,
            bd_init,
            kitchens_overview,
            team_offer,
            give_own_team,
            last_project_action,
            undo_project_action,
            dismiss_project_action,
            chat_history,
            chat_send,
            chat_poll,
            chat_outbox,
            chat_record,
            chat_cancel,
            beads_list,
            bead_show,
            bead_set_priority,
            bead_write,
            canvas_load,
            canvas_stamp,
            canvas_save,
            canvas_picture,
            canvas_send,
            canvas_export,
            open_url,
            open_in_app,
            get_settings,
            set_guidelines,
            set_replacements,
            set_bot_alias,
            set_sparkle,
            set_sparkle_key,
            op_status,
            op_vaults,
            op_choose,
            env_list,
            env_backup,
            env_undo_backup,
            env_restore,
            env_undo_restore,
            env_delete_replaced,
            set_sessions,
            sessions_tick,
            memory_read,
            memories_list,
            memory_save,
            remove_bot_alias,
            rename_bot_alias,
            list_plow_chats,
            start_plow_chat,
            set_plow_home,
            set_tool_path,
            accounts_list,
            account_add,
            account_remove,
            account_meter_on,
            account_accept,
            account_signin_start,
            account_signin_poll,
            account_signin_code,
            account_signin_name,
            account_signin_cancel,
            set_auto_update,
            updater::app_version,
            report::report_preview,
            report::report_send,
            log_ui,
            updater::update_schedule,
            updater::update_check,
            updater::update_restart,
            whatsnew::whats_new,
            whatsnew::whats_new_seen,
            bot_send,
            bot_poll,
            agent_aliases,
            set_agent_alias,
            agent_peek,
            agent_brief,
            agent_type,
            agent_press,
            agent_prompts,
            agent_answer,
            agent_retire,
            agent_hire,
            agent_instructions,
            agent_instructions_set,
            agent_instructions_reset,
            set_default_instructions,
            instruction_updates,
            instruction_update_accept,
            instruction_update_skip,
            instruction_update_undo,
            agent_paste_image,
            agent_attach_command,
            room_view,
            room_canvas_take,
            room_canvas_send,
            room_canvas_send_for,
            room_canvas_refuse,
            room_canvas_cursor,
            room_create,
            room_invite,
            room_act,
            app_mode,
            choose_host,
            setup_status,
            setup_install,
            setup_open,
            guest_join,
            guest_view,
            guest_leave,
            guest_dismiss,
            guest_canvas_take,
            guest_canvas_send,
            guest_canvas_ask,
            guest_canvas_cursor,
            take_join_link,
            terminal::terminal_open,
            terminal::terminal_write,
            terminal::terminal_resize,
            terminal::terminal_close,
            chat_attach,
            screenshot_access,
            screenshot_request_access,
            screenshot_take,
            drawing_save,
            screenshot_open_settings,
        ]);
    let modes = Arc::clone(&modes_of);
    builder
        .invoke_handler(move |invoke| {
            if modes.mode() != guest::Mode::Host && !guest_may(invoke.message.command()) {
                invoke.resolver.reject(UiError {
                    kind: "host_only".into(),
                    message: "Only the host's Mac can do that.".into(),
                });
                return true;
            }
            if let Some(e) = stopped_refusal(gate.is_stopped(), invoke.message.command()) {
                invoke.resolver.reject(e);
                return true;
            }
            #[cfg(feature = "voice")]
            if invoke.message.command().starts_with("voice_") {
                return voice_handler(invoke);
            }
            core_handler(invoke)
        })
        // A window's terminals end with it.
        .on_window_event(move |w, e| {
            if let tauri::WindowEvent::Destroyed = e {
                closing.close_window(w.label());
            }
        })
        .run(context)
        .expect("error while running Yoke");
}

#[cfg(test)]
mod tests {
    use super::{guest_may, team_url, UiError, GUEST_SAFE, HOST_ONLY};

    #[test]
    fn only_an_explicit_opt_out_forgets_a_session_log_and_a_pause_shows_only_to_its_person() {
        use super::{session_same_person, session_state, SessionNow, SessionScope};
        use crate::sessions::Scope::{Off, On, Paused};
        let scope = |user: Option<&str>, epoch: Option<&str>| SessionScope {
            root: "/fake".into(),
            user: user.map(Into::into),
            epoch: epoch.map(Into::into),
        };
        let person = |user: &str, epoch: Option<&str>| SessionNow::Person {
            user: user.into(),
            epoch: epoch.map(Into::into),
        };
        let ada = scope(Some("ada"), Some("dev1"));
        assert_eq!(
            session_state(&ada, &person("ada", Some("dev1")), Some(true)),
            On
        );
        // Account metadata gone: still opted in, with no epoch on either side.
        let bare = scope(Some("ada"), None);
        assert_eq!(
            session_state(&bare, &person("ada", None), Some(true)),
            Paused
        );
        assert!(session_same_person(&bare, &person("ada", None)));
        // Deletion or device removal in flight while a round runs.
        assert_eq!(
            session_state(&ada, &person("ada", None), Some(true)),
            Paused
        );
        // The device was removed and set up again: the old round's epoch is stale.
        assert_eq!(
            session_state(&ada, &person("ada", Some("dev2")), Some(true)),
            Paused
        );
        // Another person signed in: pause, and don't show them ada's status.
        assert_eq!(
            session_state(&ada, &person("bob", Some("dev9")), Some(true)),
            Paused
        );
        assert!(!session_same_person(&ada, &person("bob", Some("dev9"))));
        assert_eq!(
            session_state(&ada, &SessionNow::Unknown, Some(true)),
            Paused
        );
        assert!(session_same_person(&ada, &SessionNow::Unknown));
        assert!(session_same_person(
            &scope(None, None),
            &SessionNow::Unknown
        ));
        assert_eq!(
            session_state(&ada, &SessionNow::Unmanaged, Some(true)),
            Paused
        );
        // Consent list unreadable: never treated as an opt-out.
        assert_eq!(
            session_state(&ada, &person("ada", Some("dev1")), None),
            Paused
        );
        // Explicit opt-out, whatever the account state.
        assert_eq!(
            session_state(&ada, &person("ada", Some("dev1")), Some(false)),
            Off
        );
        assert_eq!(session_state(&bare, &person("ada", None), Some(false)), Off);
        let plain = scope(None, None);
        assert_eq!(
            session_state(&plain, &SessionNow::Unmanaged, Some(true)),
            On
        );
        assert_eq!(
            session_state(&plain, &person("ada", Some("dev1")), Some(true)),
            Paused
        );
        assert!(!session_same_person(&plain, &person("ada", Some("dev1"))));
    }

    #[test]
    fn a_canvas_exports_only_as_a_picture_or_a_scene_file_where_the_person_picked() {
        use base64::Engine;
        let d = tempfile::tempdir().unwrap();
        let b64 = |b: &[u8]| base64::engine::general_purpose::STANDARD.encode(b);
        let scene = r#"{"type":"excalidraw","version":2,"elements":[],"appState":{},"files":{}}"#;
        let (ext, png) = super::export_bytes(Some(b64(b"\x89PNG\r\n\x1a\nfake")), None).unwrap();
        assert_eq!(ext, "png");
        let at = |n: &str| d.path().join(n);
        // The panel's name, in any case, or none: it ends in the export's extension.
        assert_eq!(
            super::export_to(&at("a.PNG"), ext, &png).unwrap(),
            at("a.PNG").display().to_string()
        );
        assert_eq!(
            super::export_to(&at("b"), ext, &png).unwrap(),
            at("b.png").display().to_string()
        );
        assert!(std::fs::read(at("b.png")).unwrap().starts_with(b"\x89PNG"));
        // A name the panel didn't ask about is never written over.
        let e = super::export_to(&at("b"), ext, b"other")
            .unwrap_err()
            .to_string();
        assert!(e.contains("already a file named b.png"), "{e}");
        assert!(std::fs::read(at("b.png")).unwrap().starts_with(b"\x89PNG"));
        let (ext, bytes) = super::export_bytes(None, Some(scene.into())).unwrap();
        super::export_to(&at("c.excalidraw"), ext, &bytes).unwrap();
        assert_eq!(std::fs::read_to_string(at("c.excalidraw")).unwrap(), scene);
        // Only a PNG or an Excalidraw scene, one of them.
        assert!(super::export_bytes(Some(b64(b"not a png")), None).is_err());
        assert!(super::export_bytes(None, Some(r#"{"type":"other"}"#.into())).is_err());
        assert!(super::export_bytes(None, None).is_err());
        assert!(super::export_bytes(Some(b64(b"\x89PNG\r\n\x1a\n")), Some(scene.into())).is_err());
        assert!(super::export_to(std::path::Path::new("rel.png"), "png", &png).is_err());
        let e = super::export_to(&at("missing/x.png"), "png", &png)
            .unwrap_err()
            .to_string();
        assert!(
            e.contains("couldn't save it in") && !e.contains("os error"),
            "{e}"
        );
    }

    #[test]
    fn env_commands_refuse_a_remote_project_and_wait_for_a_chosen_vault() {
        use crate::bridge::tests::Rig;
        use crate::onepassword::{Choice, Vault};
        let rig = Rig::new();
        let folder = rig.dir.path().to_str().unwrap().to_string();
        let remote = rig.project("box", "chef", &folder);
        let local = rig.project(crate::store::LOCAL, "chef", &folder);
        let refused = |id: &str| super::env_setup(&rig.bridge, id).unwrap_err().to_string();
        assert!(refused(&remote.id).contains("Back up from the Mac that runs this project"));
        assert!(refused(&local.id).contains("Choose a 1Password vault in Settings first"));
        let choice = Choice {
            account: "AAA".into(),
            vault: Vault {
                id: "V1".into(),
                name: "Backups".into(),
            },
        };
        rig.bridge.set_onepassword(Some(choice.clone())).unwrap();
        assert!(refused(&remote.id).contains("Back up from the Mac"));
        let (p, c) = super::env_setup(&rig.bridge, &local.id).unwrap();
        assert_eq!((p.id, c), (local.id, choice));
    }

    #[test]
    fn sign_in_not_set_up_says_so_plainly_without_the_settings_it_needs() {
        let e = UiError::from(crate::auth::AuthError::NotConfigured(
            "set YOKE_CLERK_ISSUER and YOKE_CLERK_CLIENT_ID, or write /x/clerk.json".into(),
        ));
        assert_eq!(e.kind, "not_configured");
        assert_eq!(
            e.message,
            "Sign-in isn't available yet. We'll turn it on soon."
        );
        let other = UiError::from(crate::auth::AuthError::Refused("no".into()));
        assert_eq!(other.kind, "auth");
    }

    #[test]
    fn manage_team_opens_the_account_portal_of_the_same_instance() {
        assert_eq!(
            team_url("https://clerk.yoke.is"),
            "https://accounts.yoke.is/organization"
        );
        assert_eq!(
            team_url("https://happy-fox-12.clerk.accounts.dev/"),
            "https://happy-fox-12.accounts.dev/organization"
        );
    }

    #[test]
    fn a_window_error_is_one_capped_line() {
        assert_eq!(
            super::ui_line("TypeError: x is undefined\n    at render (main.ts:9)"),
            "yoke ui: TypeError: x is undefined |     at render (main.ts:9)"
        );
        assert_eq!(
            super::ui_line(&"e".repeat(5000)).len(),
            "yoke ui: ".len() + 2000
        );
    }

    /// Command names in a `generate_handler![…]` list in `src`, without their module paths.
    fn handled(src: &str) -> Vec<&str> {
        let list = &src[src.find("generate_handler![").expect("handler list") + 18..];
        let list = &list[..list.find(']').unwrap()];
        // An attribute or comment in the list would end it early and hide what follows.
        assert!(
            !list.contains('#') && !list.contains("//"),
            "keep generate_handler! a plain list"
        );
        list.split(',')
            .map(|c| c.trim().rsplit("::").next().unwrap())
            .filter(|c| !c.is_empty())
            .collect()
    }

    #[test]
    fn every_command_is_either_host_only_or_guest_safe() {
        let mut cmds = handled(include_str!("lib.rs"));
        cmds.extend(handled(include_str!("voice/mod.rs")));
        for cmd in &cmds {
            assert!(
                HOST_ONLY.contains(cmd) != GUEST_SAFE.contains(cmd),
                "{cmd} must be in exactly one of HOST_ONLY and GUEST_SAFE"
            );
        }
        for listed in HOST_ONLY.iter().chain(GUEST_SAFE) {
            assert!(
                cmds.contains(listed),
                "{listed} is listed but not a command"
            );
        }
    }

    #[test]
    fn every_command_is_either_refused_or_safe_while_stopped() {
        use crate::stop::{REFUSED, SAFE_WHILE_STOPPED};
        let mut cmds = handled(include_str!("lib.rs"));
        cmds.extend(handled(include_str!("voice/mod.rs")));
        let refused: Vec<&str> = REFUSED.iter().map(|(c, _)| *c).collect();
        for cmd in &cmds {
            assert!(
                refused.contains(cmd) != SAFE_WHILE_STOPPED.contains(cmd),
                "{cmd} must be in exactly one of stop::REFUSED and stop::SAFE_WHILE_STOPPED"
            );
        }
        for listed in refused.iter().chain(SAFE_WHILE_STOPPED) {
            assert!(
                cmds.contains(listed),
                "{listed} is listed but not a command"
            );
        }
    }

    #[test]
    fn while_stopped_a_command_that_starts_work_is_refused_with_what_it_would_start() {
        let e = super::stopped_refusal(true, "chat_send").unwrap();
        assert_eq!(e.kind, "stopped");
        assert_eq!(
            e.message,
            "Everything is stopped. Resume to send to an agent."
        );
        assert!(super::stopped_refusal(false, "chat_send").is_none());
        assert!(super::stopped_refusal(true, "chat_history").is_none());
        assert!(super::stopped_refusal(true, "resume_all").is_none());
    }

    #[test]
    fn a_guest_may_only_run_what_is_listed_guest_safe() {
        for cmd in ["bead_write", "bead_set_priority", "bead_show", "agent_type"] {
            assert!(!guest_may(cmd), "{cmd}");
        }
        assert!(!guest_may("a_command_nobody_classified"));
        assert!(guest_may("chat_send"));
        assert!(guest_may("guest_join"));
    }

    #[test]
    fn every_command_that_acts_on_the_hosts_agents_is_host_only() {
        let src = include_str!("lib.rs");
        let handler = &src[src.find("generate_handler![").expect("handler list")..];
        let handler = &handler[..handler.find(']').unwrap()];
        for cmd in handler
            .split(|c: char| !(c.is_alphanumeric() || c == '_'))
            .filter(|c| c.starts_with("agent_"))
        {
            // Display names are Yoke's own, read by guest and host alike.
            if cmd != "agent_aliases" {
                assert!(
                    HOST_ONLY.contains(&cmd),
                    "{cmd} acts on the host's agents but isn't in HOST_ONLY"
                );
            }
        }
    }
}
