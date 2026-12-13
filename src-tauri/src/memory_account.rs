//! Per-person Memory: raw keys live only in Keychain; plain files hold device ids and choices.
use crate::store::{new_id, read_json, write_json};
use security_framework::passwords;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
type Result<T> = std::result::Result<T, String>;
#[derive(Serialize, Deserialize)]
pub struct Credential {
    pub raw_key: String,
    pub key_id: String,
}
pub trait Vault {
    fn get(&self, user: &str) -> Result<Option<Credential>>;
    fn set(&self, user: &str, key: &Credential) -> Result<()>;
    fn clear(&self, user: &str) -> Result<()>;
}
pub struct Keychain;
fn service() -> &'static str {
    if tauri::is_dev() {
        "is.yoke.app.dev.sparkle.members"
    } else {
        "is.yoke.app.sparkle.members"
    }
}
impl Vault for Keychain {
    fn get(&self, user: &str) -> Result<Option<Credential>> {
        match passwords::get_generic_password(service(), user) {
            Ok(b) => serde_json::from_slice(&b)
                .map(Some)
                .map_err(|_| "The Memory Keychain item is unreadable.".into()),
            Err(e) if e.code() == -25300 => Ok(None),
            Err(_) => Err("Couldn't read the Memory key from Keychain.".into()),
        }
    }
    fn set(&self, user: &str, key: &Credential) -> Result<()> {
        let b = serde_json::to_vec(key).map_err(|_| "Couldn't save the Memory key.")?;
        passwords::set_generic_password(service(), user, &b)
            .map_err(|_| "Couldn't save the Memory key in Keychain.".into())
    }
    fn clear(&self, user: &str) -> Result<()> {
        match passwords::delete_generic_password(service(), user) {
            Err(e) if e.code() != -25300 => {
                Err("Couldn't remove the Memory key from Keychain.".into())
            }
            _ => Ok(()),
        }
    }
}
pub trait Relay {
    fn provisioning(&self) -> bool {
        true
    }
    fn mint(&self, device: &str) -> Result<Credential>;
    fn remove(&self, key: &str) -> Result<()>;
    fn delete_account(&self) -> Result<()>;
}
pub struct Http {
    base: String,
    token: String,
    agent: ureq::Agent,
}
impl Http {
    pub fn new(base: String, token: String) -> Self {
        Self {
            base: base.trim_end_matches('/').into(),
            token,
            agent: ureq::AgentBuilder::new()
                .timeout(Duration::from_secs(30))
                .redirects(0)
                .build(),
        }
    }
    fn request(&self, method: &str, path: &str) -> ureq::Request {
        self.agent
            .request(method, &format!("{}{path}", self.base))
            .set("Authorization", &format!("Bearer {}", self.token))
    }
}
fn unavailable(_: ureq::Error) -> String {
    "Memory setup couldn't reach Yoke's service. Try again when it is available.".into()
}
impl Relay for Http {
    fn provisioning(&self) -> bool {
        // An older relay or missing partner setup is normal. Probe once per relay per launch,
        // including failures, so reading Settings or Memory cannot create a retry loop.
        static CAPABILITIES: OnceLock<Mutex<HashMap<String, bool>>> = OnceLock::new();
        let mut cached = CAPABILITIES
            .get_or_init(|| Mutex::new(HashMap::new()))
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(enabled) = cached.get(&self.base) {
            return *enabled;
        }
        let enabled = ureq::AgentBuilder::new()
            .timeout(Duration::from_secs(3))
            .redirects(0)
            .build()
            .get(&format!("{}/api/health", self.base))
            .call()
            .ok()
            .and_then(|r| r.into_json::<serde_json::Value>().ok())
            .is_some_and(|v| {
                v["service"] == "yoke-relay"
                    && v["protocol"] == 2
                    && v["memory_provisioning"] == true
            });
        cached.insert(self.base.clone(), enabled);
        enabled
    }
    fn mint(&self, device: &str) -> Result<Credential> {
        let r = self
            .request("POST", "/api/memory/keys")
            .send_json(serde_json::json!({"device":device}))
            .map_err(unavailable)?;
        let k: Credential = r
            .into_json()
            .map_err(|_| "Memory setup returned an unreadable answer.")?;
        if !(k.raw_key.starts_with("spk_live_") || k.raw_key.starts_with("spk_test_"))
            || !safe(&k.key_id)
        {
            return Err("Memory setup returned an invalid key.".into());
        }
        Ok(k)
    }
    fn remove(&self, key: &str) -> Result<()> {
        if !safe(key) {
            return Err("The Memory key id is invalid.".into());
        }
        self.request("DELETE", &format!("/api/memory/keys/{key}"))
            .call()
            .map(|_| ())
            .map_err(unavailable)
    }
    fn delete_account(&self) -> Result<()> {
        self.request("DELETE", "/api/account")
            .call()
            .map(|_| ())
            .map_err(unavailable)
    }
}
fn safe(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}
#[derive(Serialize, Deserialize)]
struct Preferences {
    device: String,
    #[serde(default)]
    enabled_at: Option<u64>,
    #[serde(default)]
    off: Vec<String>,
    #[serde(default)]
    removing: bool,
    #[serde(default)]
    deleting: bool,
    #[serde(default)]
    key_ids: Vec<String>,
    #[serde(default)]
    mint_pending: bool,
}
impl Default for Preferences {
    fn default() -> Self {
        Self {
            device: new_id(),
            enabled_at: None,
            off: Vec::new(),
            removing: false,
            deleting: false,
            key_ids: Vec::new(),
            mint_pending: false,
        }
    }
}
pub struct Reading {
    pub key: Option<Credential>,
    pub epoch: Option<String>,
    pub chat_on: bool,
    pub sessions_on: bool,
}
pub struct Account<'a> {
    pub root: PathBuf,
    pub user: &'a str,
    vault: &'a dyn Vault,
    relay: &'a dyn Relay,
}
impl<'a> Account<'a> {
    pub fn new(
        dir: &Path,
        user: &'a str,
        vault: &'a dyn Vault,
        relay: &'a dyn Relay,
    ) -> Result<Self> {
        if !user.starts_with("user_") || !safe(user) {
            return Err("The signed-in account id is invalid.".into());
        }
        Ok(Self {
            root: dir.join("memory-accounts").join(user),
            user,
            vault,
            relay,
        })
    }
    fn prefs(&self) -> Result<Preferences> {
        read_json(&self.root.join("settings.json"))
            .map(|v| v.unwrap_or_default())
            .map_err(|_| "Couldn't read this account's Memory settings.".into())
    }
    fn save(&self, p: &Preferences) -> Result<()> {
        write_json(&self.root.join("settings.json"), p)
            .map_err(|_| "Couldn't save this account's Memory settings.".into())
    }
    pub fn key(&self) -> Result<Option<Credential>> {
        if self.prefs()?.removing {
            return Ok(None);
        }
        self.vault.get(self.user)
    }
    pub fn managed(&self) -> Result<bool> {
        let p = self.prefs()?;
        // Existing managed accounts never switch to another key or cache just because
        // the provisioning service is temporarily unavailable.
        Ok(p.enabled_at.is_some()
            || p.removing
            || p.mint_pending
            || !p.key_ids.is_empty()
            || self.vault.get(self.user)?.is_some()
            || self.relay.provisioning())
    }
    /// The caller serializes this with sign-in/out and other account operations.
    pub fn ensure(&self) -> Result<()> {
        if !self.managed()? {
            return Ok(());
        }
        let mut p = self.prefs()?;
        if p.removing {
            return Err("Finish removing this device before setting up Memory again.".into());
        }
        if self.vault.get(self.user)?.is_none() {
            // Persist first: lost responses and failed Keychain writes retry the same device.
            p.mint_pending = true;
            self.save(&p)?;
            let key = self.relay.mint(&p.device)?;
            if !p.key_ids.contains(&key.key_id) {
                p.key_ids.push(key.key_id.clone());
            }
            p.mint_pending = false;
            // Keep the nonsecret id before writing the raw key, so removal survives a failed write.
            self.save(&p)?;
            self.vault.set(self.user, &key)?;
        }
        if p.enabled_at.is_none() {
            p.enabled_at = Some(crate::chat::now_ms());
            self.save(&p)?;
            eprintln!("yoke: Memory enabled for this person's projects; individual projects can be turned off in Settings");
        }
        Ok(())
    }
    /// A device lifetime for session reads; removal invalidates in-flight work even if the
    /// same person sets Memory up again before an old network request finishes.
    pub fn session_epoch(&self) -> Result<Option<String>> {
        let p = self.prefs()?;
        Ok((p.enabled_at.is_some() && !p.removing && !p.deleting).then_some(p.device))
    }
    /// Called under the authentication lock: only this read's own setup may create an epoch.
    pub fn session_read(
        &self,
        expected: Option<&str>,
    ) -> Result<(Option<Credential>, Option<String>)> {
        if self.session_epoch()?.as_deref() != expected {
            return Err("The Memory device changed. Open Memory again.".into());
        }
        self.ensure()?;
        Ok((self.key()?, self.session_epoch()?))
    }
    /// Background collection never provisions a key, including after device removal.
    pub fn background_read(
        &self,
        expected: Option<&str>,
    ) -> Result<(Option<Credential>, Option<String>)> {
        if self.session_epoch()?.as_deref() != expected {
            return Err("The Memory device changed. Try again.".into());
        }
        Ok((self.key()?, self.session_epoch()?))
    }
    /// Fresh managed projects default to chat on; explicit opt-outs require no enrollment.
    pub fn reading(&self, project: &str, expected: Option<&str>) -> Result<Reading> {
        let p = self.prefs()?;
        let chat_on = !p.removing && !p.deleting && !p.off.iter().any(|id| id == project);
        let sessions_on = crate::sessions::projects(&self.root)
            .unwrap_or_default()
            .iter()
            .any(|p| p == project);
        if !chat_on && !sessions_on {
            return Ok(Reading {
                key: None,
                epoch: self.session_epoch()?,
                chat_on: false,
                sessions_on: false,
            });
        }
        let (key, epoch) = self.session_read(expected)?;
        Ok(Reading {
            key,
            epoch,
            chat_on: self.enabled(project)?,
            sessions_on,
        })
    }
    pub fn enabled(&self, project: &str) -> Result<bool> {
        let p = self.prefs()?;
        Ok(p.enabled_at.is_some() && !p.removing && !p.off.iter().any(|id| id == project))
    }
    pub fn set_enabled(&self, project: &str, on: bool) -> Result<()> {
        let mut p = self.prefs()?;
        p.off.retain(|id| id != project);
        if !on {
            p.off.push(project.into());
        }
        self.save(&p)?;
        if !on {
            crate::sparkle::forget(&self.root, project);
        }
        Ok(())
    }
    pub fn remove_device(&self) -> Result<()> {
        let mut p = self.prefs()?;
        p.removing = true;
        self.save(&p)?;
        if p.mint_pending {
            let key = self.relay.mint(&p.device)?;
            if !p.key_ids.contains(&key.key_id) {
                p.key_ids.push(key.key_id);
            }
            p.mint_pending = false;
            self.save(&p)?;
        }
        if let Some(key) = self.vault.get(self.user)? {
            if !p.key_ids.contains(&key.key_id) {
                p.key_ids.push(key.key_id);
                self.save(&p)?;
            }
        }
        while let Some(key) = p.key_ids.last() {
            self.relay.remove(key)?;
            p.key_ids.pop();
            self.save(&p)?;
        }
        self.vault.clear(self.user)?;
        self.clear_cache()?;
        p.removing = false;
        p.deleting = false;
        p.device = new_id();
        self.save(&p)
    }
    pub fn delete_account(&self) -> Result<()> {
        let mut p = self.prefs()?;
        p.removing = true;
        p.deleting = true;
        self.save(&p)?;
        self.relay.delete_account()?;
        self.vault.clear(self.user)?;
        self.clear_cache()
    }
    fn clear_cache(&self) -> Result<()> {
        match std::fs::remove_dir_all(self.root.join("memory")) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                Err("Couldn't remove this person's cached Memory.".into())
            }
            _ => Ok(()),
        }
    }
}
/// A deletion request can outlive the Clerk session. Retry local cleanup without a token.
pub fn cleanup_requested_deletions(dir: &Path, vault: &dyn Vault) -> Result<()> {
    let entries = match std::fs::read_dir(dir.join("memory-accounts")) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err("Couldn't read pending Memory cleanup.".into()),
    };
    for entry in entries {
        let entry = entry.map_err(|_| "Couldn't read pending Memory cleanup.")?;
        let user = entry.file_name().to_string_lossy().into_owned();
        if !user.starts_with("user_") || !safe(&user) {
            continue;
        }
        let root = dir.join("memory-accounts").join(&user);
        let p: Option<Preferences> = read_json(&root.join("settings.json"))
            .map_err(|_| "Couldn't read pending Memory cleanup.")?;
        if p.is_some_and(|p| p.deleting) {
            vault.clear(&user)?;
            match std::fs::remove_dir_all(root.join("memory")) {
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                    return Err("Couldn't finish Memory cleanup.".into())
                }
                _ => {}
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::collections::HashMap;
    #[derive(Default)]
    struct FakeVault {
        keys: RefCell<HashMap<String, String>>,
        fail: RefCell<bool>,
        fail_clear: RefCell<bool>,
    }
    impl Vault for FakeVault {
        fn get(&self, u: &str) -> Result<Option<Credential>> {
            Ok(self
                .keys
                .borrow()
                .get(u)
                .map(|s| serde_json::from_str(s).unwrap()))
        }
        fn set(&self, u: &str, k: &Credential) -> Result<()> {
            if *self.fail.borrow() {
                return Err("Keychain unavailable".into());
            }
            self.keys
                .borrow_mut()
                .insert(u.into(), serde_json::to_string(k).unwrap());
            Ok(())
        }
        fn clear(&self, u: &str) -> Result<()> {
            if *self.fail_clear.borrow() {
                return Err("Keychain unavailable".into());
            }
            self.keys.borrow_mut().remove(u);
            Ok(())
        }
    }
    #[derive(Default)]
    struct FakeRelay {
        devices: RefCell<Vec<String>>,
        removed: RefCell<Vec<String>>,
        purges: RefCell<usize>,
        disabled: RefCell<bool>,
        fail: RefCell<bool>,
    }
    impl Relay for FakeRelay {
        fn provisioning(&self) -> bool {
            !*self.disabled.borrow()
        }
        fn mint(&self, d: &str) -> Result<Credential> {
            self.devices.borrow_mut().push(d.into());
            if *self.fail.borrow() {
                return Err("offline".into());
            }
            Ok(Credential {
                raw_key: "spk_test_fake".into(),
                key_id: "key_fake".into(),
            })
        }
        fn remove(&self, k: &str) -> Result<()> {
            self.removed.borrow_mut().push(k.into());
            if *self.fail.borrow() {
                return Err("offline".into());
            }
            Ok(())
        }
        fn delete_account(&self) -> Result<()> {
            *self.purges.borrow_mut() += 1;
            if *self.fail.borrow() {
                return Err("offline".into());
            }
            Ok(())
        }
    }
    #[test]
    fn unconfigured_relay_keeps_legacy_mode_without_errors_or_retry_loops() {
        use std::io::{BufRead, BufReader, Write};
        use std::sync::{
            atomic::{AtomicBool, Ordering},
            Arc, Mutex,
        };
        struct HealthServer {
            base: String,
            seen: Arc<Mutex<Vec<String>>>,
            halt: Arc<AtomicBool>,
            thread: Option<std::thread::JoinHandle<()>>,
        }
        impl Drop for HealthServer {
            fn drop(&mut self) {
                self.halt.store(true, Ordering::SeqCst);
                if let Some(t) = self.thread.take() {
                    let _ = t.join();
                }
            }
        }
        for health in [
            r#"{"service":"yoke-relay","protocol":2}"#,
            r#"{"service":"yoke-relay","protocol":2,"memory_provisioning":false}"#,
        ] {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            listener.set_nonblocking(true).unwrap();
            let base = format!("http://{}", listener.local_addr().unwrap());
            let seen = Arc::new(Mutex::new(Vec::<String>::new()));
            let halt = Arc::new(AtomicBool::new(false));
            let record = seen.clone();
            let stop = halt.clone();
            let thread = std::thread::spawn(move || {
                let deadline = std::time::Instant::now() + Duration::from_secs(10);
                while !stop.load(Ordering::SeqCst) && std::time::Instant::now() < deadline {
                    let (mut socket, _) = match listener.accept() {
                        Ok(s) => s,
                        Err(_) => {
                            std::thread::sleep(Duration::from_millis(5));
                            continue;
                        }
                    };
                    socket
                        .set_read_timeout(Some(Duration::from_secs(1)))
                        .unwrap();
                    let mut reader = BufReader::new(socket.try_clone().unwrap());
                    let mut first = String::new();
                    reader.read_line(&mut first).unwrap();
                    record.lock().unwrap().push(first.clone());
                    loop {
                        let mut h = String::new();
                        if reader.read_line(&mut h).unwrap() == 0 || h == "\r\n" {
                            break;
                        }
                    }
                    let (status, body) = if first.starts_with("GET /api/health ") {
                        ("200 OK", health)
                    } else {
                        (
                            "503 Service Unavailable",
                            r#"{"error":"memory_not_configured"}"#,
                        )
                    };
                    write!(socket,"HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len()).unwrap();
                }
            });
            let server = HealthServer {
                base,
                seen,
                halt,
                thread: Some(thread),
            };
            let dir = tempfile::tempdir().unwrap();
            let vault = FakeVault::default();
            let relay = Http::new(server.base.clone(), "fake_session".into());
            for _ in 0..20 {
                let account = Account::new(dir.path(), "user_a", &vault, &relay).unwrap();
                assert!(
                    account.ensure().is_ok(),
                    "an unconfigured relay must not surface a provisioning error"
                );
                assert!(!account.managed().unwrap());
                assert!(!account.enabled("p").unwrap());
                assert!(account.key().unwrap().is_none());
            }
            let seen = server.seen.lock().unwrap();
            assert_eq!(
                seen.len(),
                1,
                "capability is probed once, never on every render/read"
            );
            assert!(seen[0].starts_with("GET /api/health "));
            assert!(!dir
                .path()
                .join("memory-accounts/user_a/settings.json")
                .exists());
        }
    }

    #[test]
    fn a_lost_first_mint_stays_managed_when_capability_becomes_unavailable() {
        let dir = tempfile::tempdir().unwrap();
        let vault = FakeVault::default();
        let relay = FakeRelay::default();
        *relay.fail.borrow_mut() = true;
        let account = Account::new(dir.path(), "user_a", &vault, &relay).unwrap();
        account.ensure().unwrap_err();
        drop(account);
        *relay.disabled.borrow_mut() = true;
        let account = Account::new(dir.path(), "user_a", &vault, &relay).unwrap();
        assert!(
            account.managed().unwrap(),
            "a pending mint must retain its recovery state"
        );
    }

    #[test]
    fn removal_recovers_key_ids_after_keychain_write_failure() {
        let d = tempfile::tempdir().unwrap();
        let v = FakeVault::default();
        let r = FakeRelay::default();
        *v.fail.borrow_mut() = true;
        let a = Account::new(d.path(), "user_a", &v, &r).unwrap();
        a.ensure().unwrap_err();
        a.remove_device().unwrap();
        assert_eq!(&*r.removed.borrow(), &["key_fake"]);
    }

    #[test]
    fn abandoning_a_failed_deletion_does_not_clean_up_a_later_sign_in() {
        let d = tempfile::tempdir().unwrap();
        let v = FakeVault::default();
        let r = FakeRelay::default();
        let a = Account::new(d.path(), "user_a", &v, &r).unwrap();
        a.ensure().unwrap();
        *r.fail.borrow_mut() = true;
        a.delete_account().unwrap_err();
        *r.fail.borrow_mut() = false;
        a.remove_device().unwrap();
        a.ensure().unwrap();
        cleanup_requested_deletions(d.path(), &v).unwrap();
        assert!(a.key().unwrap().is_some());
        assert!(a.enabled("p").unwrap());
    }

    #[test]
    fn deleted_accounts_can_finish_local_cleanup_without_a_session() {
        let d = tempfile::tempdir().unwrap();
        let v = FakeVault::default();
        let r = FakeRelay::default();
        let a = Account::new(d.path(), "user_a", &v, &r).unwrap();
        a.ensure().unwrap();
        std::fs::create_dir_all(a.root.join("memory")).unwrap();
        std::fs::write(a.root.join("memory/p.json"), "{}").unwrap();
        *v.fail_clear.borrow_mut() = true;
        a.delete_account().unwrap_err();
        drop(a);
        assert_eq!(*r.purges.borrow(), 1);
        *v.fail_clear.borrow_mut() = false;
        cleanup_requested_deletions(d.path(), &v).unwrap();
        assert!(v.get("user_a").unwrap().is_none());
        assert!(!d.path().join("memory-accounts/user_a/memory").exists());
        assert_eq!(*r.purges.borrow(), 1);
    }
    #[test]
    fn http_sends_only_the_session_token_device_and_key_id() {
        use std::io::{BufRead, BufReader, Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let deadline = std::time::Instant::now() + Duration::from_secs(5);
            let mut paths = Vec::new();
            while paths.len() < 3 && std::time::Instant::now() < deadline {
                let (mut socket, _) = match listener.accept() {
                    Ok(s) => s,
                    Err(_) => {
                        std::thread::sleep(Duration::from_millis(5));
                        continue;
                    }
                };
                socket
                    .set_read_timeout(Some(Duration::from_secs(2)))
                    .unwrap();
                let mut reader = BufReader::new(socket.try_clone().unwrap());
                let mut first = String::new();
                reader.read_line(&mut first).unwrap();
                paths.push(first.clone());
                let mut length = 0;
                let mut auth = false;
                loop {
                    let mut h = String::new();
                    reader.read_line(&mut h).unwrap();
                    if h == "\r\n" {
                        break;
                    }
                    let lower = h.to_lowercase();
                    if lower.starts_with("content-length:") {
                        length = h.split(':').nth(1).unwrap().trim().parse().unwrap();
                    }
                    if lower.starts_with("authorization:") {
                        auth = h.contains("Bearer fake_session");
                    }
                }
                assert!(auth);
                let mut body = vec![0; length];
                reader.read_exact(&mut body).unwrap();
                let answer = if first.starts_with("POST ") {
                    assert_eq!(
                        serde_json::from_slice::<serde_json::Value>(&body).unwrap(),
                        serde_json::json!({"device":"device_a"})
                    );
                    r#"{"raw_key":"spk_test_fake","key_id":"key_fake"}"#
                } else {
                    ""
                };
                write!(socket,"HTTP/1.1 {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",if answer.is_empty(){"204 No Content"}else{"201 Created"},answer.len(),answer).unwrap();
            }
            paths
        });
        let http = Http::new(base, "fake_session".into());
        let key = http.mint("device_a").unwrap();
        http.remove(&key.key_id).unwrap();
        http.delete_account().unwrap();
        let paths = server.join().unwrap();
        assert!(paths[0].starts_with("POST /api/memory/keys "));
        assert!(paths[1].starts_with("DELETE /api/memory/keys/key_fake "));
        assert!(paths[2].starts_with("DELETE /api/account "));
    }

    #[test]
    fn restart_reuses_key_and_keeps_persons_opt_outs() {
        let d = tempfile::tempdir().unwrap();
        let v = FakeVault::default();
        let r = FakeRelay::default();
        let a = Account::new(d.path(), "user_a", &v, &r).unwrap();
        a.ensure().unwrap();
        assert!(a.enabled("p").unwrap());
        a.set_enabled("p", false).unwrap();
        drop(a);
        let a = Account::new(d.path(), "user_a", &v, &r).unwrap();
        a.ensure().unwrap();
        assert!(!a.enabled("p").unwrap());
        assert!(a.enabled("new_project").unwrap());
        assert_eq!(r.devices.borrow().len(), 1);
        let b = Account::new(d.path(), "user_b", &v, &r).unwrap();
        assert!(b.key().unwrap().is_none());
        b.ensure().unwrap();
        assert!(b.enabled("p").unwrap());
        assert_eq!(r.devices.borrow().len(), 2);
        assert_ne!(a.root, b.root);
        let saved = std::fs::read_to_string(a.root.join("settings.json")).unwrap();
        assert!(!saved.contains("spk_"));
        assert!(saved.contains("key_fake"));
    }
    #[test]
    fn only_missing_keys_remint_and_lost_responses_keep_the_device_id() {
        let d = tempfile::tempdir().unwrap();
        let v = FakeVault::default();
        let r = FakeRelay::default();
        *v.fail.borrow_mut() = true;
        Account::new(d.path(), "user_a", &v, &r)
            .unwrap()
            .ensure()
            .unwrap_err();
        *v.fail.borrow_mut() = false;
        let a = Account::new(d.path(), "user_a", &v, &r).unwrap();
        a.ensure().unwrap();
        a.ensure().unwrap();
        assert_eq!(r.devices.borrow().len(), 2);
        assert_eq!(r.devices.borrow()[0], r.devices.borrow()[1]);
        v.clear("user_a").unwrap();
        a.ensure().unwrap();
        assert_eq!(r.devices.borrow().len(), 3);
    }
    #[test]
    fn removal_revokes_only_this_device_and_purge_is_person_scoped() {
        let d = tempfile::tempdir().unwrap();
        let v = FakeVault::default();
        let r = FakeRelay::default();
        let a = Account::new(d.path(), "user_a", &v, &r).unwrap();
        a.ensure().unwrap();
        let b = Account::new(d.path(), "user_b", &v, &r).unwrap();
        b.ensure().unwrap();
        std::fs::create_dir_all(a.root.join("memory")).unwrap();
        std::fs::write(a.root.join("memory/p.json"), "{}").unwrap();
        a.remove_device().unwrap();
        assert!(a.key().unwrap().is_none());
        assert!(b.key().unwrap().is_some());
        assert!(!a.root.join("memory").exists());
        assert_eq!(&*r.removed.borrow(), &["key_fake"]);
        a.ensure().unwrap();
        assert_ne!(r.devices.borrow()[0], r.devices.borrow()[2]);
        a.delete_account().unwrap();
        assert_eq!(*r.purges.borrow(), 1);
        assert!(a.key().unwrap().is_none());
        assert!(b.key().unwrap().is_some());
        assert!(a.ensure().is_err());
    }
    #[test]
    fn failed_removal_stays_blocked_across_restart_until_revoked() {
        let d = tempfile::tempdir().unwrap();
        let v = FakeVault::default();
        let r = FakeRelay::default();
        let a = Account::new(d.path(), "user_a", &v, &r).unwrap();
        a.ensure().unwrap();
        *r.fail.borrow_mut() = true;
        a.remove_device().unwrap_err();
        drop(a);
        let a = Account::new(d.path(), "user_a", &v, &r).unwrap();
        assert!(!a.enabled("p").unwrap());
        assert!(a.key().unwrap().is_none());
        assert!(a.ensure().is_err());
        *r.fail.borrow_mut() = false;
        a.remove_device().unwrap();
        assert!(v.get("user_a").unwrap().is_none());
    }
    #[test]
    fn session_epoch_survives_a_missing_key_but_changes_after_device_removal() {
        let d = tempfile::tempdir().unwrap();
        let v = FakeVault::default();
        let r = FakeRelay::default();
        let a = Account::new(d.path(), "user_a", &v, &r).unwrap();
        assert!(a.session_epoch().unwrap().is_none());
        a.ensure().unwrap();
        let before = a.session_epoch().unwrap().unwrap();
        v.clear("user_a").unwrap();
        assert_eq!(a.session_epoch().unwrap().as_deref(), Some(before.as_str()));
        a.ensure().unwrap();
        a.remove_device().unwrap();
        assert_ne!(a.session_epoch().unwrap().unwrap(), before);
        a.ensure().unwrap();
        assert_ne!(a.session_epoch().unwrap().unwrap(), before);
        let b = Account::new(d.path(), "user_b", &v, &r).unwrap();
        assert!(b.session_epoch().unwrap().is_none());
    }
    #[test]
    fn a_read_can_set_up_its_own_epoch_but_never_adopts_a_replaced_device() {
        let d = tempfile::tempdir().unwrap();
        let v = FakeVault::default();
        let r = FakeRelay::default();
        let a = Account::new(d.path(), "user_a", &v, &r).unwrap();
        let (key, epoch) = a.session_read(None).unwrap();
        assert!(key.is_some());
        assert!(epoch.is_some());
        a.remove_device().unwrap();
        assert!(a.session_read(epoch.as_deref()).is_err());
        assert!(
            a.key().unwrap().is_none(),
            "a stale read must not re-provision the device"
        );
    }
    #[test]
    fn a_fresh_managed_read_enrolls_before_selecting_chat_and_session_sources() {
        let d = tempfile::tempdir().unwrap();
        let v = FakeVault::default();
        let r = FakeRelay::default();
        let a = Account::new(d.path(), "user_a", &v, &r).unwrap();
        let read = a.reading("p1", None).unwrap();
        assert!(read.key.is_some());
        assert!(read.epoch.is_some());
        assert!(read.chat_on);
        assert!(!read.sessions_on);
        a.set_enabled("p1", false).unwrap();
        crate::sessions::set_enabled(&a.root, "p1", true).unwrap();
        let read = a.reading("p1", read.epoch.as_deref()).unwrap();
        assert!(!read.chat_on);
        assert!(read.sessions_on);
        assert!(read.key.is_some());
    }
    #[test]
    fn background_reads_after_device_removal_do_not_provision_a_replacement_key() {
        let d = tempfile::tempdir().unwrap();
        let v = FakeVault::default();
        let r = FakeRelay::default();
        let a = Account::new(d.path(), "user_a", &v, &r).unwrap();
        a.ensure().unwrap();
        a.remove_device().unwrap();
        let calls = r.devices.borrow().len();
        let epoch = a.session_epoch().unwrap();
        let (key, same) = a.background_read(epoch.as_deref()).unwrap();
        assert!(key.is_none());
        assert_eq!(same, epoch);
        assert_eq!(r.devices.borrow().len(), calls);
    }

    #[test]
    fn an_all_off_project_reads_off_without_provisioning_even_when_the_relay_is_down() {
        let d = tempfile::tempdir().unwrap();
        let v = FakeVault::default();
        let r = FakeRelay::default();
        let a = Account::new(d.path(), "user_a", &v, &r).unwrap();
        a.set_enabled("p1", false).unwrap();
        *r.fail.borrow_mut() = true;
        let read = a.reading("p1", None).unwrap();
        assert!(!read.chat_on && !read.sessions_on);
        assert!(read.key.is_none());
        assert!(r.devices.borrow().is_empty());
    }
}
