//! Yoke for iPhone. The phone is a thin remote: it shows what the paired Mac
//! sends and asks the Mac to act; it never runs agents itself.

mod account;
pub mod auth;
mod link;
mod mirror;
mod opened;
mod pairing;
mod push;
mod reinstall;
/// Sealing and opening room frames: the Mac's own code, so the two can't drift.
/// Only opening is used until the phone sends commands.
#[allow(dead_code)]
#[path = "../../src-tauri/src/seal.rs"]
mod seal;
mod store;
mod usage;

use auth::{Attempt, Auth, AuthError, Callback, Config, Person};
use serde::Serialize;
use std::sync::{Arc, Mutex};
use store::Secret;
use tauri::{Emitter, Manager};
use tauri_plugin_yoke_push::{PushError, PushExt};
use tauri_plugin_yoke_web_auth::{WebAuthError, WebAuthExt};
use usage::{Feature, Now};

/// The app's pairing store.
#[derive(Clone)]
struct Pairing(Arc<dyn Secret>);

/// The connection to the paired Mac, kept by its own thread.
struct Wire(Arc<link::Link>);

/// Anonymous usage: what is counted, and the switch.
type Usage = Arc<usage::Usage>;

#[derive(Clone)]
struct Notifications(Arc<push::Push>);

/// What the link connects to: the saved pairing, if there is one.
/// A Keychain that can't be read is an error, not "unpaired"; a saved pairing that
/// can't be decoded is as good as none (pairing again replaces it).
fn target(s: &dyn Secret) -> Result<Option<link::Target>, String> {
    let saved = s
        .get()?
        .and_then(|b| serde_json::from_slice::<pairing::Paired>(&b).ok());
    Ok(saved.map(|p| link::Target {
        relay: p.relay,
        room: p.room,
        key: p.key,
        mac: p.mac,
    }))
}

/// What the page is told about the pairing. Never the key.
#[derive(Debug, PartialEq, Serialize)]
struct PairedView {
    relay: String,
    mac: Option<String>,
}

fn view(p: &pairing::Paired) -> PairedView {
    PairedView {
        relay: p.relay.clone(),
        mac: p.mac.clone(),
    }
}

/// Pair with the Mac whose code was scanned. An existing pairing is only
/// replaced after Unpair, so a stray code can't move the phone to another room.
fn pair_with(s: &dyn Secret, link: &str) -> Result<PairedView, String> {
    let p = pairing::parse(link)?;
    // A Keychain that can't be read refuses; only a saved pairing that can't be decoded is replaced.
    if store::load(s)
        .or_else(|e| s.get().map(|_| None).map_err(|_| e))?
        .is_some()
    {
        return Err("This phone is already paired. Unpair it first.".into());
    }
    store::save(s, &p)?;
    Ok(view(&p))
}

#[tauri::command]
fn pair(
    link: String,
    s: tauri::State<'_, Pairing>,
    w: tauri::State<'_, Wire>,
    usage: tauri::State<'_, Usage>,
) -> Result<PairedView, String> {
    let v = pair_with(s.0.as_ref(), &link)?;
    usage.count(Feature::Paired, &Now::read());
    w.0.wake();
    Ok(v)
}

#[tauri::command]
fn unpair(
    s: tauri::State<'_, Pairing>,
    w: tauri::State<'_, Wire>,
    push: tauri::State<'_, Notifications>,
    session: tauri::State<'_, Session>,
    usage: tauri::State<'_, Usage>,
) -> Result<(), String> {
    let receipt = push.0.unpair(s.0.as_ref())?;
    usage.count(Feature::Unpaired, &Now::read());
    // Local Unpair never waits for the network. A revoke that fails now stays queued.
    if receipt.is_some() {
        retry_revokes(&session, &push.0);
    }
    w.0.forget_commands();
    w.0.wake();
    Ok(())
}

/// Off the calling thread, deletes the registrations Unpair or sign-out left queued
/// for the signed-in account. One run at a time; each request is bounded by the
/// registry timeout.
fn retry_revokes(session: &Session, push: &Arc<push::Push>) {
    if !push.pending() || !push.claim() {
        return;
    }
    let session = session.clone();
    let push = Arc::clone(push);
    std::thread::spawn(move || {
        push.drain(|| {
            if let Ok(jwt) = with(&session, Auth::access_token) {
                let _ = push.retry(&jwt);
            }
        })
    });
}

/// Permission and APNs callbacks stay native; the page receives no token or registry id.
#[tauri::command]
async fn register_push(
    app: tauri::AppHandle,
    s: tauri::State<'_, Pairing>,
    session: tauri::State<'_, Session>,
    push: tauri::State<'_, Notifications>,
    wire: tauri::State<'_, Wire>,
) -> Result<(), PushError> {
    if !push::authorized(wire.0.view()) {
        return Err(PushError::Retryable);
    }
    let turn = push.0.begin();
    let paired = store::load(s.0.as_ref())
        .map_err(|_| PushError::Retryable)?
        .ok_or(PushError::Retryable)?;
    // Do not prompt signed-out people or builds with no Clerk configuration.
    off_thread(&session, |auth| auth.access_token().map(|_| ()))
        .await
        .map_err(|_| PushError::Retryable)?;
    if push.0.begin() != turn {
        return Ok(());
    }
    let native = app.push().register().await?;
    if push.0.begin() != turn {
        return Ok(());
    }
    // The permission sheet may outlast the earlier access token.
    let jwt = off_thread(&session, Auth::access_token)
        .await
        .map_err(|_| PushError::Retryable)?;
    let push = Arc::clone(&push.0);
    tauri::async_runtime::spawn_blocking(move || {
        push.register(turn, &paired, native, &jwt)
            .map_err(|_| PushError::Retryable)
    })
    .await
    .map_err(|_| PushError::Retryable)?
}

/// Stop everything on the paired Mac, as its own Stop does. Returns the command's
/// id: the `control-command` event and `command_state` say where it is until the
/// Mac acks it. Only the Mac can resume.
#[tauri::command]
fn stop_mac(s: tauri::State<'_, Pairing>, w: tauri::State<'_, Wire>) -> Result<String, String> {
    let t = target(s.0.as_ref())?.ok_or("This phone isn't paired with a Mac.")?;
    Ok(w.0.command(&t.room, serde_json::json!({"op": "stop"})))
}

/// Build an Inbox action or an unstored view renewal for the paired Mac.
fn inbox_op(
    item: &str,
    revision: &str,
    action: &str,
    text: Option<&str>,
    view: Option<&str>,
) -> Result<serde_json::Value, String> {
    let body = serde_json::json!({
        "op": "inbox", "item": item, "revision": revision, "action": action, "text": text, "view": view
    });
    if body.to_string().len() > 64 * 1024 {
        return Err("This comment is too long to send. Shorten it and try again.".into());
    }
    Ok(body)
}

#[tauri::command]
fn inbox_action(
    s: tauri::State<'_, Pairing>,
    w: tauri::State<'_, Wire>,
    item: String,
    revision: String,
    action: String,
    text: Option<String>,
    view: Option<String>,
) -> Result<String, String> {
    let t = target(s.0.as_ref())?.ok_or("This phone isn't paired with a Mac.")?;
    let body = inbox_op(&item, &revision, &action, text.as_deref(), view.as_deref())?;
    Ok(w.0.command(&t.room, body))
}

/// The longest message, in bytes, that goes from the phone. The relay refuses a frame over 256 KB,
/// and a refused command would go again on every connection.
const MESSAGE_MAX: usize = 64 * 1024;
/// The longest command, in bytes of JSON: sealed, it grows by a third.
const COMMAND_MAX: usize = 160 * 1024;

fn message(project: &str, text: &str) -> Result<serde_json::Value, String> {
    let text = text.trim();
    if text.is_empty() {
        return Err("There's nothing to send.".into());
    }
    let op = serde_json::json!({"op": "send", "project": project, "text": text});
    if text.len() > MESSAGE_MAX || op.to_string().len() > COMMAND_MAX {
        return Err("It's too long to send from the phone. Shorten it or send it in parts.".into());
    }
    Ok(op)
}

/// Send a chat message to one of the paired Mac's projects, as its owner. Returns the
/// command's id, followed as `stop_mac`'s is.
#[tauri::command]
fn send_message(
    project: String,
    text: String,
    s: tauri::State<'_, Pairing>,
    w: tauri::State<'_, Wire>,
) -> Result<String, String> {
    let op = message(&project, &text)?;
    let t = target(s.0.as_ref())?.ok_or("This phone isn't paired with a Mac.")?;
    Ok(w.0.command(&t.room, op))
}

/// Ask the paired Mac for a message older than this phone holds, with what surrounds it. Changes
/// nothing there. Returns the command's id: its ack carries the events, which `command_state` hands
/// over once, or says they aren't there.
#[tauri::command]
fn read_message(
    project: String,
    message: String,
    s: tauri::State<'_, Pairing>,
    w: tauri::State<'_, Wire>,
) -> Result<String, String> {
    let t = target(s.0.as_ref())?.ok_or("This phone isn't paired with a Mac.")?;
    let op = serde_json::json!({"op": "message", "project": project, "message": message});
    Ok(w.0.read(&t.room, op))
}

/// The page no longer waits for the message `read_message` asked for as `id`.
#[tauri::command]
fn drop_read(id: String, w: tauri::State<'_, Wire>) {
    w.0.drop_read(&id)
}

/// The message link the app was opened with, once: the page asks when it starts and on each
/// `message-link` event.
#[tauri::command]
fn take_message_link(o: tauri::State<'_, opened::Opened>) -> Option<opened::MessageLink> {
    o.0.lock().unwrap_or_else(|e| e.into_inner()).take()
}

/// Where one of this phone's commands is, for a page that may have missed its events.
#[tauri::command]
fn command_state(id: String, w: tauri::State<'_, Wire>) -> Option<link::CommandState> {
    w.0.command_state(&id)
}

/// Take back a command that hasn't left the phone; false once the relay has it.
#[tauri::command]
fn withdraw_command(id: String, w: tauri::State<'_, Wire>) -> bool {
    w.0.withdraw(&id)
}

/// What the Mac has said, as of now: for a page that just opened or slept through `control` events.
#[tauri::command]
fn control_state(w: tauri::State<'_, Wire>) -> mirror::Mirror {
    w.0.mirror()
}

/// Where the link stands, before its first `link` event reaches the page.
#[tauri::command]
fn link_state(w: tauri::State<'_, Wire>) -> Option<link::View> {
    w.0.view()
}

/// The app came back to the foreground: connect again, catch up, and retry removals.
#[tauri::command]
fn link_wake(
    w: tauri::State<'_, Wire>,
    session: tauri::State<'_, Session>,
    push: tauri::State<'_, Notifications>,
) {
    retry_revokes(&session, &push.0);
    w.0.wake();
}

impl link::Tokens for Session {
    fn token(&self, fresh: bool) -> Result<String, AuthError> {
        with(self, |a| {
            if fresh {
                a.forget_access();
            }
            a.access_token()
        })
    }
}

/// The sign-in session; `None` when this build has no Clerk settings. Shared, so the
/// Clerk calls can run on a blocking thread; the lock keeps refreshes one at a time,
/// since each one replaces the refresh token.
#[derive(Clone)]
struct Session(std::sync::Arc<Mutex<Option<Auth>>>);

/// What Settings shows about signing in.
#[derive(Debug, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum Account {
    NotConfigured,
    SignedOut,
    SignedIn {
        person: Person,
    },
    /// Couldn't tell (Clerk unreachable, say): what went wrong, in words.
    Unknown {
        error: String,
    },
}

fn account(r: Result<Option<Person>, AuthError>) -> Account {
    match r {
        Ok(Some(person)) => Account::SignedIn { person },
        Ok(None) | Err(AuthError::SignedOut) => Account::SignedOut,
        Err(AuthError::NotConfigured) => Account::NotConfigured,
        Err(e) => Account::Unknown {
            error: e.to_string(),
        },
    }
}

fn with<T>(s: &Session, f: impl FnOnce(&mut Auth) -> Result<T, AuthError>) -> Result<T, AuthError> {
    // After a panic mid-call the Auth may be stale (a token saved, the cache not), never
    // unusable: the next call reads the Keychain again. So a poisoned lock is still used.
    let mut guard = s.0.lock().unwrap_or_else(|e| e.into_inner());
    f(guard.as_mut().ok_or(AuthError::NotConfigured)?)
}

/// `with`, on a blocking thread: the Clerk and Keychain calls wait on the network.
async fn off_thread<T: Send + 'static>(
    s: &Session,
    f: impl FnOnce(&mut Auth) -> Result<T, AuthError> + Send + 'static,
) -> Result<T, AuthError> {
    let s = s.clone();
    tauri::async_runtime::spawn_blocking(move || with(&s, f))
        .await
        .map_err(|_| AuthError::Failed("try again".into()))?
}

// Async so the Keychain and Clerk calls run off the main thread.
#[tauri::command]
async fn account_state(session: tauri::State<'_, Session>) -> Result<Account, ()> {
    Ok(account(off_thread(&session, Auth::person).await))
}

/// The signed-in account's id when Yoke's server says it has no name others can see; `None` when it
/// has one. An error is not an answer: the page asks for a name only on an id.
#[tauri::command]
async fn name_needed(session: tauri::State<'_, Session>) -> Result<Option<String>, String> {
    name_needed_at(auth::SIGN_IN_RELAY, &session).await
}

async fn name_needed_at(base: &'static str, session: &Session) -> Result<Option<String>, String> {
    let (jwt, account) = own_token(session).await?;
    let needed = blocking(move || account::needs_name(base, &jwt)).await?;
    Ok(needed.then_some(account))
}

/// Saves `name` on `account`, the one the page asked, and answers it as kept. Refused once someone
/// else is signed in.
#[tauri::command]
async fn save_name(
    account: String,
    name: String,
    session: tauri::State<'_, Session>,
) -> Result<String, String> {
    save_name_at(auth::SIGN_IN_RELAY, &session, account, name).await
}

async fn save_name_at(
    base: &'static str,
    session: &Session,
    account: String,
    name: String,
) -> Result<String, String> {
    let (jwt, signed_in) = own_token(session).await?;
    if signed_in != account {
        return Err("Someone else is signed in now, so nothing was saved.".into());
    }
    let kept = blocking(move || account::set_name(base, &jwt, &name)).await?;
    let shown = kept.clone();
    // Only what Settings shows: the name is saved whether or not this works.
    let _ = off_thread(session, move |a| {
        a.renamed(&account, &shown);
        Ok(())
    })
    .await;
    Ok(kept)
}

/// The session's access token and the id of the account it is for. The session isn't held while the
/// token is used, so a slow server can't keep the link to the Mac waiting for one.
async fn own_token(session: &Session) -> Result<(String, String), String> {
    let jwt = off_thread(session, Auth::access_token)
        .await
        .map_err(|e| e.to_string())?;
    let account = push::subject(&jwt).ok_or("Yoke couldn't read your sign-in. Try again.")?;
    Ok((jwt, account))
}

async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|_| "That didn't finish. Try again.".to_string())?
}

/// Shows Clerk's page in the sign-in sheet and finishes the sign-in from its redirect.
#[tauri::command]
async fn sign_in(
    app: tauri::AppHandle,
    session: tauri::State<'_, Session>,
    w: tauri::State<'_, Wire>,
    push: tauri::State<'_, Notifications>,
    usage: tauri::State<'_, Usage>,
) -> Result<Account, String> {
    let r = sign_in_with(app, &session, &usage).await;
    // A cancelled or failed sign-in changed nothing: the connection stays as it is.
    if r.is_ok() {
        retry_revokes(&session, &push.0);
        w.0.wake();
    }
    r
}

async fn sign_in_with(
    app: tauri::AppHandle,
    session: &Session,
    usage: &usage::Usage,
) -> Result<Account, String> {
    let sheet = app.clone();
    let callback = tauri::async_runtime::spawn_blocking(move || {
        Callback::pick(auth::HTTPS_CALLBACK, || sheet.web_auth().takes_https())
    })
    .await
    .map_err(|_| AuthError::Failed("the sign-in sheet stopped".into()).to_string())?
    .map_err(|e| {
        eprintln!("yoke: asking iOS about https sign-in callbacks failed: {e:?}");
        AuthError::Failed("this iPhone didn't answer Yoke, so try again".into()).to_string()
    })?;
    let attempt = Attempt::new(callback);
    let url = with(
        session,
        |a| Ok(attempt.url(a.config(), auth::SIGN_IN_RELAY)),
    )
    .map_err(|e| e.to_string())?;
    // The sheet blocks until the person finishes with it.
    let redirect = tauri::async_runtime::spawn_blocking(move || {
        app.web_auth().authenticate(&url, callback.url())
    })
    .await
    .map_err(|_| AuthError::Failed("the sign-in sheet stopped".into()).to_string())?;
    let finished = match redirect {
        Ok(r) => off_thread(session, move |a| a.finish(&attempt, &r)).await,
        Err(WebAuthError::Cancelled) => Err(AuthError::Cancelled),
        Err(WebAuthError::Failed(why)) => Err(AuthError::Failed(why)),
    };
    let settled = settle(finished);
    count_sign_in(&settled, usage, &Now::read());
    match settled {
        Settled::Now(a) => Ok(a),
        Settled::AsBefore => Ok(account(off_thread(session, Auth::person).await)),
        Settled::Failed(why) => Err(why),
    }
}

enum Settled {
    Now(Account),
    /// The person closed the sheet: no error to show, just how things stood.
    AsBefore,
    Failed(String),
}

/// A command the Mac took, by its kind.
fn count_taken(op: &str, usage: &usage::Usage, now: &Now) {
    match op {
        "stop" => usage.count(Feature::StopUsed, now),
        "send" => usage.count(Feature::MessageSent, now),
        _ => {}
    }
}

/// Only a sign-in that finished: one the person closed also ends well, as things stood before.
fn count_sign_in(settled: &Settled, usage: &usage::Usage, now: &Now) {
    if matches!(settled, Settled::Now(_)) {
        usage.count(Feature::SignedIn, now);
    }
}

fn settle(finished: Result<Person, AuthError>) -> Settled {
    match finished {
        Ok(person) => Settled::Now(Account::SignedIn { person }),
        Err(AuthError::Cancelled) => Settled::AsBefore,
        Err(e) => Settled::Failed(e.to_string()),
    }
}

#[tauri::command]
async fn sign_out(
    session: tauri::State<'_, Session>,
    w: tauri::State<'_, Wire>,
    push: tauri::State<'_, Notifications>,
    usage: tauri::State<'_, Usage>,
) -> Result<Account, String> {
    push.0.invalidate();
    let notifications = Arc::clone(&push.0);
    let r = off_thread(&session, move |auth| {
        // Whatever fails stays queued until this account signs in again.
        if let Ok(jwt) = auth.access_token() {
            let _ = notifications.retry(&jwt);
        }
        auth.sign_out()
    })
    .await;
    w.0.wake();
    r.map_err(|e| e.to_string())?;
    usage.count(Feature::SignedOut, &Now::read());
    Ok(Account::SignedOut)
}

/// Off the main thread, as each of these can read the Keychain or a file.
#[tauri::command(async)]
fn usage_view(usage: tauri::State<'_, Usage>) -> usage::View {
    usage.view()
}

#[tauri::command(async)]
fn usage_noted(seconds: u32, usage: tauri::State<'_, Usage>) -> bool {
    usage.noted(seconds, &Now::read())
}

#[tauri::command(async)]
fn usage_set(on: bool, usage: tauri::State<'_, Usage>) -> Result<(), String> {
    usage.set(on, &Now::read())
}

/// The app was opened or came back to the screen. `signed_in`: what the page knows of it.
#[tauri::command(async)]
fn usage_opened(
    signed_in: Option<bool>,
    s: tauri::State<'_, Pairing>,
    usage: tauri::State<'_, Usage>,
) {
    let paired = target(s.0.as_ref()).ok().map(|t| t.is_some());
    usage.opened(paired, signed_in, &Now::read());
    usage.send();
}

#[tauri::command(async)]
fn usage_count(feature: usage::OnPage, usage: tauri::State<'_, Usage>) {
    usage.count(feature.into(), &Now::read());
}

#[tauri::command(async)]
fn usage_sent(usage: tauri::State<'_, Usage>) -> Result<usage::Record, String> {
    usage.sent()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(mobile)]
    let builder = builder.plugin(tauri_plugin_barcode_scanner::init());
    let auth = Config::built_in().map(|cfg| Auth::new(cfg, auth::keychain()));
    let session = Session(Arc::new(Mutex::new(auth)));
    let pairing = Pairing(Arc::new(store::Keychain {
        service: "is.yoke.ios",
        account: "pairing",
    }));
    let push = Notifications(Arc::new(push::Push::new(
        Arc::new(store::Keychain {
            service: "is.yoke.ios",
            account: "push-device",
        }),
        Arc::new(store::Keychain {
            service: "is.yoke.ios",
            account: "push-revokes",
        }),
    )));
    let revokes = Arc::clone(&push.0);
    let wire = Arc::new(link::Link::default());
    builder
        .plugin(tauri_plugin_yoke_web_auth::init())
        .plugin(tauri_plugin_yoke_push::init())
        .plugin(tauri_plugin_yoke_voice::init())
        .manage(push)
        .manage(session.clone())
        .manage(pairing.clone())
        .manage(Wire(Arc::clone(&wire)))
        .manage(opened::Opened::default())
        .setup(move |app| {
            // A reinstalled app starts unpaired and signed out, though the deleted one's Keychain
            // items are still there; its push registration is queued for removal like an Unpair's.
            let dir = app.path().app_data_dir().ok();
            let mut first = true;
            match &dir {
                Some(dir) => match reinstall::forget_previous_install(
                    &dir.join("installed"),
                    &[pairing.0.as_ref(), auth::keychain().as_ref()],
                ) {
                    Ok(true) => {
                        revokes.invalidate();
                    }
                    Ok(false) => first = false,
                    Err(e) => eprintln!("reinstall check: {e}"),
                },
                None => eprintln!("reinstall check: no app data folder"),
            }
            let usage: Usage = Arc::new(usage::Usage::open(
                dir.as_deref(),
                first,
                usage::events_url(),
                &app.package_info().version.to_string(),
                usage::os_version(),
                Arc::new(store::Keychain {
                    service: "is.yoke.ios",
                    account: "usage-phone",
                }),
            ));
            app.manage(Arc::clone(&usage));
            let handle = app.handle().clone();
            // Launch: removals left by an earlier run go out as soon as there's a token.
            retry_revokes(&session, &revokes);
            let accepted = std::sync::atomic::AtomicBool::new(false);
            std::thread::spawn(move || {
                link::run(&wire, &|| target(pairing.0.as_ref()), &session, &|u| {
                    let _ = match u {
                        link::Update::View(v) => {
                            // The relay accepted this account again: the network is back.
                            let now = push::authorized(Some(v.clone()));
                            let was = accepted.swap(now, std::sync::atomic::Ordering::SeqCst);
                            if now && !was {
                                retry_revokes(&session, &revokes);
                            }
                            handle.emit("link", v)
                        }
                        // Missed by a page that wasn't listening: `control_state` has it all.
                        link::Update::Mirror(m) => handle.emit("control", m),
                        link::Update::Command { id, state } => handle.emit(
                            "control-command",
                            serde_json::json!({"id": id, "state": state}),
                        ),
                        link::Update::Taken { op } => {
                            count_taken(&op, &usage, &Now::read());
                            Ok(())
                        }
                    };
                })
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            pair,
            unpair,
            register_push,
            account_state,
            name_needed,
            save_name,
            sign_in,
            sign_out,
            link_state,
            link_wake,
            control_state,
            inbox_action,
            stop_mac,
            send_message,
            read_message,
            drop_read,
            take_message_link,
            command_state,
            withdraw_command,
            usage_view,
            usage_noted,
            usage_set,
            usage_opened,
            usage_count,
            usage_sent
        ])
        .build(tauri::generate_context!())
        .expect("error while running Yoke")
        .run(|app, event| {
            #[cfg(any(target_os = "ios", target_os = "macos"))]
            if let tauri::RunEvent::Opened { urls } = event {
                if let Some(link) = urls.iter().find_map(opened::message_link) {
                    let held = app.state::<opened::Opened>();
                    *held.0.lock().unwrap_or_else(|e| e.into_inner()) = Some(link);
                    let _ = app.emit("message-link", ());
                }
            }
            #[cfg(not(any(target_os = "ios", target_os = "macos")))]
            let _ = (app, event);
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_inbox_command_keeps_its_view_and_refuses_large_utf8_before_it_can_be_queued() {
        let body = inbox_op(
            "task",
            "revision",
            "comment",
            Some("My answer"),
            Some("phone-view"),
        )
        .unwrap();
        assert_eq!(
            body,
            serde_json::json!({"op":"inbox", "item":"task", "revision":"revision", "action":"comment", "text":"My answer", "view":"phone-view"})
        );
        assert!(inbox_op(
            "task",
            "r",
            "comment",
            Some(&"🦉".repeat(20_000)),
            Some("view")
        )
        .unwrap_err()
        .contains("too long"));
    }

    #[test]
    fn settings_hears_signed_out_for_a_dead_session_and_words_for_the_rest() {
        assert_eq!(account(Ok(None)), Account::SignedOut);
        assert_eq!(account(Err(AuthError::SignedOut)), Account::SignedOut);
        assert_eq!(
            account(Err(AuthError::NotConfigured)),
            Account::NotConfigured
        );
        let unknown = serde_json::to_value(account(Err(AuthError::Failed(
            "couldn't reach Clerk".into(),
        ))))
        .unwrap();
        assert_eq!(
            unknown,
            serde_json::json!({"kind": "unknown", "error": "Sign-in didn't finish: couldn't reach Clerk"})
        );
    }

    /// Signed in as `user_1`: one fake serves both Clerk's token and Yoke's account.
    fn signed_in(
        requests: usize,
        profile: &'static str,
    ) -> (
        &'static str,
        Session,
        std::thread::JoinHandle<Vec<push::tests::Request>>,
    ) {
        let (url, server) = push::tests::fake(requests, move |_, r| {
            let token = push::tests::jwt("user_1");
            match r.0.contains("/oauth/token") {
                true => (
                    200,
                    serde_json::json!({"access_token": token, "expires_in": 3600}).to_string(),
                ),
                false => (200, profile.into()),
            }
        });
        let vault = store::fake::Memory::default();
        vault.set(b"rt-1").unwrap();
        let cfg = Config {
            issuer: url.clone(),
            client_id: "client-1".into(),
        };
        let auth = Auth::new(cfg, Box::new(vault));
        (
            Box::leak(url.into_boxed_str()),
            Session(Arc::new(Mutex::new(Some(auth)))),
            server,
        )
    }

    #[test]
    fn a_missing_name_is_told_with_the_account_it_is_missing_from() {
        let ask = |requests, profile| {
            let (base, session, server) = signed_in(requests, profile);
            let said = tauri::async_runtime::block_on(name_needed_at(base, &session));
            server.join().unwrap();
            said
        };
        assert_eq!(
            ask(2, r#"{"name":"","needs_name":true}"#),
            Ok(Some("user_1".into()))
        );
        assert_eq!(ask(2, r#"{"name":"Sam"}"#), Ok(None));
        let out = Session(Arc::new(Mutex::new(None)));
        assert!(
            tauri::async_runtime::block_on(name_needed_at("http://127.0.0.1:1", &out)).is_err()
        );
    }

    #[test]
    fn a_name_typed_for_one_account_is_never_saved_on_another() {
        let save = |requests, account: &str| {
            let (base, session, server) = signed_in(requests, r#"{"name":"Sam Rivera"}"#);
            let said = tauri::async_runtime::block_on(save_name_at(
                base,
                &session,
                account.into(),
                "Sam Rivera".into(),
            ));
            (said, server.join().unwrap())
        };
        let (said, log) = save(2, "user_1");
        assert_eq!(said, Ok("Sam Rivera".into()));
        assert_eq!(log[1].0, "PATCH /api/account HTTP/1.1");
        assert_eq!(log[1].1, format!("Bearer {}", push::tests::jwt("user_1")));
        // Only the token is asked for: nothing reaches the account.
        let (said, log) = save(1, "user_2");
        assert_eq!(
            said,
            Err("Someone else is signed in now, so nothing was saved.".into())
        );
        assert_eq!(log.len(), 1);
    }

    #[test]
    fn a_closed_sheet_is_not_an_error_and_a_failure_is_in_words() {
        assert!(matches!(
            settle(Err(AuthError::Cancelled)),
            Settled::AsBefore
        ));
        assert!(matches!(
            settle(Err(AuthError::Failed("couldn't reach Clerk".into()))),
            Settled::Failed(w) if w == "Sign-in didn't finish: couldn't reach Clerk"
        ));
        let jane = Person {
            sub: "u1".into(),
            name: "Jane".into(),
            email: String::new(),
        };
        assert!(matches!(
            settle(Ok(jane.clone())),
            Settled::Now(Account::SignedIn { person }) if person == jane
        ));
    }

    #[test]
    fn a_message_or_stop_the_mac_took_counts_and_other_commands_dont() {
        let (usage, now) = usage::tests::sharing("taken");
        let send = message("p1", "zqxv").unwrap();
        for op in ["stop", send["op"].as_str().unwrap(), "zqxv"] {
            count_taken(op, &usage, &now);
        }
        assert_eq!(
            usage::tests::counted(&usage),
            serde_json::json!({"stop_used": 1, "message_sent": 1})
        );
    }

    #[test]
    fn a_closed_sheet_counts_no_sign_in_even_with_someone_signed_in() {
        let (usage, now) = usage::tests::sharing("sheet");
        let jane = Person {
            sub: "u1".into(),
            name: "Jane".into(),
            email: String::new(),
        };
        for finished in [
            Err(AuthError::Cancelled),
            Err(AuthError::Failed("couldn't reach Clerk".into())),
        ] {
            count_sign_in(&settle(finished), &usage, &now);
        }
        assert_eq!(usage::tests::counted(&usage), serde_json::json!({}));
        count_sign_in(&settle(Ok(jane)), &usage, &now);
        assert_eq!(
            usage::tests::counted(&usage),
            serde_json::json!({"signed_in": 1})
        );
    }

    #[test]
    fn pairing_keeps_the_key_and_tells_the_page_only_the_relay() {
        let s = store::fake::Memory::default();
        let link = "yoke://pair/r1#k=AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8&r=https://relay-staging.yoke.is";
        let v = pair_with(&s, link).unwrap();
        assert_eq!(
            serde_json::to_value(&v).unwrap(),
            serde_json::json!({"relay": "https://relay-staging.yoke.is", "mac": null})
        );
        assert_eq!(store::load(&s).unwrap().unwrap().room, "r1");
        assert!(pair_with(&s, "yoke://pair/other").is_err());
        let other = link.replace("pair/r1", "pair/r2");
        assert!(pair_with(&s, &other)
            .unwrap_err()
            .contains("Unpair it first"));
        assert_eq!(
            store::load(&s).unwrap().unwrap().room,
            "r1",
            "neither a bad code nor another Mac's replaces the pairing"
        );
        store::forget(&s).unwrap();
        assert!(pair_with(&s, &other).is_ok());
        s.set(b"not json").unwrap();
        assert!(pair_with(&s, link).is_ok(), "a damaged pairing is replaced");
    }

    /// A Keychain that can't be read: reads fail, writes land.
    struct Locked(store::fake::Memory);

    impl Secret for Locked {
        fn get(&self) -> Result<Option<Vec<u8>>, String> {
            Err("The Keychain couldn't be read.".into())
        }
        fn set(&self, value: &[u8]) -> Result<(), String> {
            self.0.set(value)
        }
        fn delete(&self) -> Result<(), String> {
            self.0.delete()
        }
    }

    #[test]
    fn the_link_tells_a_locked_keychain_from_no_pairing_and_treats_a_damaged_one_as_none() {
        let locked = Locked(store::fake::Memory::default());
        assert_eq!(
            target(&locked).err().as_deref(),
            Some("The Keychain couldn't be read.")
        );
        let s = store::fake::Memory::default();
        assert!(target(&s).unwrap().is_none());
        s.set(b"not json").unwrap();
        assert!(target(&s).unwrap().is_none());
        pair_with(
            &s,
            "yoke://pair/r2#k=AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8&r=https://yoke.is&n=imac",
        )
        .unwrap();
        let t = target(&s).unwrap().unwrap();
        assert_eq!(
            (t.room.as_str(), t.relay.as_str(), t.mac.as_deref()),
            ("r2", "https://yoke.is", Some("imac"))
        );
    }

    #[test]
    fn a_message_goes_trimmed_and_an_empty_or_oversized_one_is_refused() {
        assert_eq!(
            message("p1", " @eng1 ship it\n").unwrap(),
            serde_json::json!({"op": "send", "project": "p1", "text": "@eng1 ship it"})
        );
        assert!(message("p1", " \n").is_err());
        assert!(message("p1", &"é".repeat(MESSAGE_MAX / 2)).is_ok());
        assert!(message("p1", &"é".repeat(MESSAGE_MAX / 2 + 1)).is_err());
        // Quotes and new lines take two bytes on the way, control characters six.
        assert!(message("p1", &"\"".repeat(MESSAGE_MAX)).is_ok());
        assert!(message("p1", &"\u{1}".repeat(MESSAGE_MAX)).is_err());
    }

    #[test]
    fn a_keychain_that_cant_be_read_refuses_to_pair() {
        let s = Locked(store::fake::Memory::default());
        let link = "yoke://pair/r2#k=AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8&r=https://yoke.is";
        assert_eq!(
            pair_with(&s, link),
            Err("The Keychain couldn't be read.".into())
        );
        assert!(s.0 .0.lock().unwrap().is_none(), "nothing was written");
    }
}
