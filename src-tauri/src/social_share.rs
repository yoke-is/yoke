//! Social posting from the Mac that shows the image. The Keychain is scoped to the
//! signed-in Yoke account. Nothing here uses a project's relay or remote Mac.

use crate::auth::{self, LocalUser};
use crate::social_x::{self, Client};
use crate::stop::Stop;
use base64::{engine::general_purpose::STANDARD, Engine};
use security_framework::passwords;
use serde::{Deserialize, Serialize};
use std::fs::OpenOptions;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;
use std::sync::{Mutex, MutexGuard};

const PORT: u16 = 18493;
const LOG: &str = "social-posts.jsonl";
const KEYCHAIN_NOT_FOUND: i32 = -25300;
const MAX_PNG: usize = 5_000_000;
const ACCOUNT_CHANGED: &str = "The account changed. Close Share and try again.";
const LOG_FAILED: &str = "Yoke couldn't write its post history.";

#[derive(Serialize)]
pub(crate) struct Status {
    available: bool,
    username: Option<String>,
}

#[derive(Serialize, Deserialize)]
struct Connection {
    client_id: String,
    account_id: String,
    username: String,
    refresh_token: String,
}

#[derive(Serialize)]
pub(crate) struct Post {
    id: String,
    url: String,
}

#[derive(Serialize, Deserialize)]
struct Entry {
    action: Action,
    at: i64,
    user: String,
    account: String,
    post: Option<String>,
}

#[derive(Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Action {
    Uploading,
    Publishing,
    Published,
    Removed,
}

/// Serializes publishing, undo and token rotation. A publish confirmed by X can
/// still be undone in this run if the final write to the history fails.
static IN_FLIGHT: Mutex<Option<Entry>> = Mutex::new(None);

fn operation() -> Result<MutexGuard<'static, Option<Entry>>, String> {
    IN_FLIGHT
        .try_lock()
        .map_err(|_| "An X action is already in progress.".into())
}

fn service() -> &'static str {
    if tauri::is_dev() {
        "is.yoke.app.dev.social.x"
    } else {
        "is.yoke.app.social.x"
    }
}

/// X's public native client ID can ship in the build, or be set while testing.
fn client_id() -> Option<String> {
    std::env::var("YOKE_X_CLIENT_ID")
        .ok()
        .or_else(|| option_env!("YOKE_X_CLIENT_ID").map(str::to_owned))
        .filter(|id| !id.trim().is_empty())
}

fn load(user: &str, client_id: &str) -> Result<Option<Connection>, String> {
    match passwords::get_generic_password(service(), user) {
        Ok(bytes) => serde_json::from_slice::<Connection>(&bytes)
            .map(|record| (record.client_id == client_id).then_some(record))
            .map_err(|_| "Yoke couldn't read the saved X connection.".into()),
        Err(e) if e.code() == KEYCHAIN_NOT_FOUND => Ok(None),
        Err(_) => Err("Yoke couldn't read the saved X connection.".into()),
    }
}

fn save(user: &str, record: &Connection) -> Result<(), String> {
    let failed = "Yoke couldn't save the X connection in the Keychain.";
    let bytes = serde_json::to_vec(record).map_err(|_| failed)?;
    passwords::set_generic_password(service(), user, &bytes).map_err(|_| failed.into())
}

fn clear(user: &str) -> Result<(), String> {
    match passwords::delete_generic_password(service(), user) {
        Ok(()) => Ok(()),
        Err(e) if e.code() == KEYCHAIN_NOT_FOUND => Ok(()),
        Err(_) => Err("Yoke couldn't remove the X connection from the Keychain.".into()),
    }
}

fn user_id() -> Result<String, String> {
    match auth::local_user() {
        LocalUser::Known(id) => Ok(id),
        _ => Err("Sign in to Yoke to use your X account.".into()),
    }
}

fn check(user: &str, stop: &Stop) -> Result<(), String> {
    if stop.is_stopped() {
        return Err("Everything is stopped. Resume before using X.".into());
    }
    if user_id().as_deref() != Ok(user) {
        return Err(ACCOUNT_CHANGED.into());
    }
    Ok(())
}

pub(crate) fn status() -> Result<Status, String> {
    let Some(client_id) = client_id() else {
        return Ok(Status {
            available: false,
            username: None,
        });
    };
    let username = if let Ok(user) = user_id() {
        load(&user, &client_id)?.map(|record| record.username)
    } else {
        None
    };
    Ok(Status {
        available: true,
        username,
    })
}

pub(crate) fn connect(stop: &Stop) -> Result<Status, String> {
    let _pending = operation()?;
    let user = user_id()?;
    let client_id = client_id().ok_or("Connecting X isn't available in this build.")?;
    if let Some(account) = load(&user, &client_id)? {
        return Ok(Status {
            available: true,
            username: Some(account.username),
        });
    }
    let (code, verifier, redirect) = auth::native_grant(
        social_x::AUTHORIZE_URL,
        &client_id,
        social_x::SCOPES,
        PORT,
        || check(&user, stop).is_err(),
    )
    .map_err(|_| "X sign-in didn't finish. Go back to Settings to try again.")?;
    check(&user, stop)?;
    let api = Client::new();
    let tokens = api.exchange(&client_id, &code, &verifier, &redirect)?;
    check(&user, stop)?;
    let profile = api.profile(&tokens.access_token)?;
    check(&user, stop)?;
    let username = profile.username;
    save(
        &user,
        &Connection {
            client_id,
            account_id: profile.id,
            username: username.clone(),
            refresh_token: tokens.refresh_token,
        },
    )?;
    Ok(Status {
        available: true,
        username: Some(username),
    })
}

pub(crate) fn disconnect(stop: &Stop) -> Result<Status, String> {
    let _pending = operation()?;
    let user = user_id()?;
    if let Some(client_id) = client_id() {
        if let Some(record) = load(&user, &client_id)? {
            check(&user, stop)?;
            Client::new().revoke(&client_id, &record.refresh_token)?;
        }
    }
    clear(&user)?;
    status()
}

fn png_data(picture: &str) -> Result<&str, String> {
    let invalid = "Share an image in PNG format.";
    let encoded = picture
        .strip_prefix("data:image/png;base64,")
        .ok_or(invalid)?;
    if encoded.len() > MAX_PNG.div_ceil(3) * 4 {
        return Err("X accepts images up to 5 MB. Select a smaller area.".into());
    }
    let bytes = STANDARD.decode(encoded).map_err(|_| invalid)?;
    if bytes.len() > MAX_PNG {
        return Err("X accepts images up to 5 MB. Select a smaller area.".into());
    }
    if !bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Err(invalid.into());
    }
    Ok(encoded)
}

fn connection(user: &str) -> Result<Connection, String> {
    let client_id = client_id().ok_or("Connecting X isn't available in this build.")?;
    load(user, &client_id)?.ok_or_else(|| "Connect your X account in Settings first.".into())
}

fn refresh(api: &Client, user: &str, record: &mut Connection) -> Result<String, String> {
    let tokens = api.refresh(&record.client_id, &record.refresh_token)?;
    if tokens.refresh_token != record.refresh_token {
        record.refresh_token = tokens.refresh_token;
        save(user, record)?;
    }
    Ok(tokens.access_token)
}

fn entry(action: Action, user: &str, account: &str, post: Option<&str>) -> Entry {
    Entry {
        action,
        at: crate::limit_move::now_secs(),
        user: user.into(),
        account: account.into(),
        post: post.map(str::to_owned),
    }
}

fn log(path: &Path, entry: &Entry) -> Result<(), String> {
    let mut line = serde_json::to_vec(entry).map_err(|_| LOG_FAILED)?;
    line.push(b'\n');
    OpenOptions::new()
        .create(true)
        .append(true)
        .mode(0o600)
        .open(path)
        .and_then(|mut file| file.write_all(&line))
        .map_err(|_| LOG_FAILED.into())
}

pub(crate) fn publish(
    dir: &Path,
    stop: &Stop,
    picture: &str,
    text: &str,
    expected_username: &str,
) -> Result<Post, String> {
    let png = png_data(picture)?;
    let text = text.trim();
    if text.is_empty() {
        return Err("Write a post first.".into());
    }
    if text.len() > 4096 {
        return Err("Shorten the post before sending it to X.".into());
    }
    let mut pending = operation()?;
    let user = user_id()?;
    let mut record = connection(&user)?;
    if record.username != expected_username {
        return Err(ACCOUNT_CHANGED.into());
    }
    let path = dir.join(LOG);
    let api = Client::new();
    check(&user, stop)?;
    let access = refresh(&api, &user, &mut record)?;
    check(&user, stop)?;
    log(
        &path,
        &entry(Action::Uploading, &user, &record.account_id, None),
    )?;
    let media = api.upload(&access, png)?;
    check(&user, stop)?;
    log(
        &path,
        &entry(Action::Publishing, &user, &record.account_id, None),
    )?;
    let id = api.publish(&access, &media, text)?;
    let posted = entry(Action::Published, &user, &record.account_id, Some(&id));
    if log(&path, &posted).is_err() {
        eprintln!("{LOG_FAILED}");
        *pending = Some(posted);
    }
    Ok(Post {
        url: format!("https://x.com/i/web/status/{id}"),
        id,
    })
}

fn can_undo(path: &Path, latest: Option<&Entry>, user: &str, account: &str, id: &str) -> bool {
    let matches = |entry: &Entry| {
        entry.user == user && entry.account == account && entry.post.as_deref() == Some(id)
    };
    if latest.is_some_and(|entry| matches(entry) && entry.action == Action::Published) {
        return true;
    }
    let Ok(file) = std::fs::File::open(path) else {
        return false;
    };
    BufReader::new(file)
        .lines()
        .map_while(Result::ok)
        .filter_map(|line| serde_json::from_str::<Entry>(&line).ok())
        .filter(matches)
        .last()
        .is_some_and(|entry| entry.action == Action::Published)
}

pub(crate) fn undo(dir: &Path, stop: &Stop, id: &str) -> Result<(), String> {
    let mut pending = operation()?;
    let user = user_id()?;
    let mut record = connection(&user)?;
    let path = dir.join(LOG);
    if !can_undo(&path, pending.as_ref(), &user, &record.account_id, id) {
        return Err("This X post couldn't be found in your post history.".into());
    }
    let api = Client::new();
    check(&user, stop)?;
    let access = refresh(&api, &user, &mut record)?;
    check(&user, stop)?;
    api.delete(&access, id)?;
    if pending
        .as_ref()
        .is_some_and(|entry| entry.post.as_deref() == Some(id))
    {
        *pending = None;
    }
    if log(
        &path,
        &entry(Action::Removed, &user, &record.account_id, Some(id)),
    )
    .is_err()
    {
        eprintln!("{LOG_FAILED}");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn share_requires_png_bytes_and_keeps_the_original_encoding() {
        let picture = "data:image/png;base64,iVBORw0KGgo=";
        assert_eq!(png_data(picture).unwrap(), "iVBORw0KGgo=");
        assert!(png_data("data:image/png;base64,ZmFrZQ==").is_err());
        assert!(png_data("https://example.test/image.png").is_err());
        let oversized = format!("data:image/png;base64,{}", "A".repeat(7_000_000));
        assert!(png_data(&oversized).unwrap_err().contains("5 MB"));
    }

    #[test]
    fn undo_requires_the_same_yoke_and_x_accounts_and_an_existing_post() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(LOG);
        let post = entry(Action::Published, "alice", "123", Some("42"));
        log(&path, &post).unwrap();
        assert!(can_undo(&path, None, "alice", "123", "42"));
        assert!(!can_undo(&path, None, "bob", "123", "42"));
        assert!(!can_undo(&path, None, "alice", "456", "42"));
        assert!(!can_undo(&path, None, "alice", "123", "43"));
        log(&path, &entry(Action::Removed, "alice", "123", Some("42"))).unwrap();
        assert!(!can_undo(&path, None, "alice", "123", "42"));
        assert!(can_undo(
            &dir.path().join("missing"),
            Some(&post),
            "alice",
            "123",
            "42"
        ));
    }
}
