//! Device registration is scoped to the pairing that requested it. An Unpair invalidates
//! in-flight work; a late POST is deleted rather than attaching its receipt to another Mac.
//! A registration left behind by Unpair or sign-out waits in a Keychain queue until its
//! own account can delete it, so an offline Unpair still ends the phone's alerts.
use crate::{pairing::Paired, store::Secret};
use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64;
use base64::Engine;
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
use std::sync::{Arc, Mutex};
use tauri_plugin_yoke_push::Registration;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Receipt {
    relay: String,
    room: String,
    id: String,
    /// The Clerk subject that registered the device: only its token may delete it.
    account: String,
}

pub struct Push {
    turn: Mutex<u64>,
    operations: Mutex<()>,
    receipt: Arc<dyn Secret>,
    revokes: Arc<dyn Secret>,
    /// Guards every read-modify-write of the removal queue. Holds the removals the
    /// Keychain couldn't keep, so they are still tried while the app runs.
    unsaved: Mutex<Vec<Receipt>>,
    running: AtomicBool,
    again: AtomicBool,
}
impl Push {
    pub fn new(receipt: Arc<dyn Secret>, revokes: Arc<dyn Secret>) -> Self {
        Self {
            turn: Mutex::new(0),
            operations: Mutex::new(()),
            receipt,
            revokes,
            unsaved: Mutex::new(vec![]),
            running: AtomicBool::new(false),
            again: AtomicBool::new(false),
        }
    }
    pub fn begin(&self) -> u64 {
        *self.turn.lock().unwrap_or_else(|e| e.into_inner())
    }
    pub fn unpair(&self, pairing: &dyn Secret) -> Result<Option<Receipt>, String> {
        crate::store::forget(pairing)?;
        Ok(self.invalidate())
    }
    /// Ends the current registration locally and queues its server-side delete.
    pub fn invalidate(&self) -> Option<Receipt> {
        let mut turn = self.turn.lock().unwrap_or_else(|e| e.into_inner());
        *turn = turn.wrapping_add(1);
        let old: Option<Receipt> = self
            .receipt
            .get()
            .ok()
            .flatten()
            .and_then(|b| serde_json::from_slice(&b).ok());
        if let Some(old) = &old {
            self.enqueue(old);
        }
        let _ = self.receipt.delete();
        old
    }
    pub fn register(
        &self,
        turn: u64,
        paired: &Paired,
        native: Registration,
        jwt: &str,
    ) -> Result<(), String> {
        // Keep a late POST and its cleanup ahead of any replacement POST, even
        // when re-pairing the same room upserts the same APNs token/device id.
        let _operation = self.operations.lock().unwrap_or_else(|e| e.into_inner());
        if turn != self.begin() {
            return Ok(());
        }
        let receipt = register(paired, native, jwt)?;
        let kept = {
            let current = self.turn.lock().unwrap_or_else(|e| e.into_inner());
            if *current != turn {
                false
            } else if self.saved().as_ref() == Some(&receipt) {
                true
            } else {
                self.receipt
                    .set(
                        &serde_json::to_vec(&receipt)
                            .map_err(|_| "Couldn't save push registration.")?,
                    )
                    .is_ok()
            }
        };
        if !kept {
            if remove(&receipt, jwt).is_err() {
                self.enqueue(&receipt);
            }
            return Err("Push registration was cancelled or couldn't be saved.".into());
        }
        Ok(())
    }
    /// Whether any registration still waits to be deleted from its relay.
    /// A queue that can't be read counts, so `retry` runs and reports the failure.
    pub fn pending(&self) -> bool {
        let unsaved = self.unsaved.lock().unwrap_or_else(|e| e.into_inner());
        !unsaved.is_empty() || self.queued().map_or(true, |q| !q.is_empty())
    }
    /// Asks for a retry run. True when the caller should start one; false when one is
    /// already running, which then runs once more so it sees the latest queue.
    pub fn claim(&self) -> bool {
        self.again.store(true, SeqCst);
        !self.running.swap(true, SeqCst)
    }
    /// The body of a claimed run: repeats `work` while more runs were asked for.
    pub fn drain(&self, mut work: impl FnMut()) {
        // A run that panics still releases its claim, or no retry would ever start again.
        struct Release<'a>(&'a AtomicBool);
        impl Drop for Release<'_> {
            fn drop(&mut self) {
                self.0.store(false, SeqCst);
            }
        }
        loop {
            let release = Release(&self.running);
            while self.again.swap(false, SeqCst) {
                work();
            }
            drop(release);
            // A claim that arrived between the last check and the release saw a run
            // still going; take it over rather than leave it unserved.
            if !self.again.load(SeqCst) || self.running.swap(true, SeqCst) {
                return;
            }
        }
    }
    /// Deletes every queued registration that belongs to `jwt`'s account. What fails
    /// for a reason that may pass stays queued; other accounts' registrations wait for
    /// their own sign-in. Holding `operations` keeps a renewal from landing mid-run.
    pub fn retry(&self, jwt: &str) -> Result<(), String> {
        let _operation = self.operations.lock().unwrap_or_else(|e| e.into_inner());
        let account = subject(jwt).ok_or("Couldn't read the sign-in.")?;
        // Re-pairing the same room renews the same device id: that registration is
        // current again and must not be deleted by its old Unpair.
        // The relay keys a room's devices by id alone, so the id is the device,
        // whichever account registered it.
        let current = self.saved();
        let renewed = |r: &Receipt| {
            current
                .as_ref()
                .is_some_and(|c| (&c.relay, &c.room, &c.id) == (&r.relay, &r.room, &r.id))
        };
        let mut settled = vec![];
        for r in self.snapshot() {
            if renewed(&r) || (r.account == account && removal(&r, jwt) != Removal::Failed) {
                settled.push(r);
            }
        }
        // Removals queued while the requests were out stay queued.
        let mut unsaved = self.unsaved.lock().unwrap_or_else(|e| e.into_inner());
        // An unreadable queue is left as it is, and so is memory: the next run settles
        // the same entries again (a deleted one answers 404).
        let mut queue = self.queued()?;
        unsaved.retain(|r| !settled.contains(r));
        queue.retain(|r| !settled.contains(r));
        for r in unsaved.iter() {
            if !queue.contains(r) {
                queue.push(r.clone());
            }
        }
        self.keep(&queue)?;
        // Every unsaved entry was merged into `queue`, which the Keychain now holds.
        unsaved.clear();
        Ok(())
    }
    /// Queues a removal, in memory when the Keychain can't be read or written, so a
    /// locked Keychain never replaces the queue it couldn't read.
    fn enqueue(&self, r: &Receipt) {
        let mut unsaved = self.unsaved.lock().unwrap_or_else(|e| e.into_inner());
        let stored = self.queued().and_then(|mut queue| {
            if !queue.contains(r) {
                queue.push(r.clone());
                self.keep(&queue)?;
            }
            Ok(())
        });
        if stored.is_err() && !unsaved.contains(r) {
            unsaved.push(r.clone());
        }
    }
    fn snapshot(&self) -> Vec<Receipt> {
        let unsaved = self.unsaved.lock().unwrap_or_else(|e| e.into_inner());
        let mut queue = self.queued().unwrap_or_default();
        for r in unsaved.iter() {
            if !queue.contains(r) {
                queue.push(r.clone());
            }
        }
        queue
    }
    fn saved(&self) -> Option<Receipt> {
        self.receipt
            .get()
            .ok()
            .flatten()
            .and_then(|b| serde_json::from_slice(&b).ok())
    }
    /// A damaged queue reads as empty; a Keychain that can't be read is an error.
    fn queued(&self) -> Result<Vec<Receipt>, String> {
        Ok(self
            .revokes
            .get()?
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default())
    }
    fn keep(&self, queue: &[Receipt]) -> Result<(), String> {
        if queue.is_empty() {
            return self.revokes.delete();
        }
        self.revokes
            .set(&serde_json::to_vec(queue).map_err(|_| "Couldn't save pending device removals.")?)
    }
}

/// The JWT's subject, read without checking its signature: only to match what this phone
/// queued or asked to the account whose token the relay will accept for it.
pub fn subject(jwt: &str) -> Option<String> {
    let payload = B64.decode(jwt.split('.').nth(1)?).ok()?;
    let claims = serde_json::from_slice::<serde_json::Value>(&payload).ok()?;
    let sub = claims.get("sub")?.as_str()?;
    (!sub.is_empty()).then(|| sub.to_string())
}

pub fn authorized(view: Option<crate::link::View>) -> bool {
    matches!(
        view,
        Some(crate::link::View::Connected { .. } | crate::link::View::Away { .. })
    )
}

fn agent() -> ureq::Agent {
    // Neither the APNs token nor the bearer token may follow a redirect to another server.
    ureq::AgentBuilder::new()
        .redirects(0)
        .timeout(std::time::Duration::from_secs(5))
        .build()
}
fn endpoint(relay: &str, room: &str) -> Result<String, String> {
    let trusted = matches!(relay, "https://yoke.is" | "https://relay-staging.yoke.is")
        || (cfg!(test) && relay.starts_with("http://127.0.0.1:"));
    if !trusted
        || room.is_empty()
        || room.len() > 128
        || !room
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err("Invalid push registry destination.".into());
    }
    Ok(format!("{relay}/api/rooms/{room}/devices"))
}
fn valid_id(id: &str) -> bool {
    id.len() == 16
        && id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
fn register(p: &Paired, n: Registration, jwt: &str) -> Result<Receipt, String> {
    if !(64..=200).contains(&n.token.len())
        || !n
            .token
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        || !matches!(n.env.as_str(), "sandbox" | "production")
    {
        return Err("Invalid APNs registration.".into());
    }
    let url = endpoint(&p.relay, &p.room)?;
    let account = subject(jwt).ok_or("Couldn't read the sign-in.")?;
    let response = agent()
        .post(&url)
        .set("Authorization", &format!("Bearer {jwt}"))
        .send_json(serde_json::json!({"token": n.token, "name": n.name, "env": n.env}))
        .map_err(|_| "Couldn't register notifications with Yoke's server.")?;
    if response.status() != 201 {
        return Err("Invalid push registry response.".into());
    }
    #[derive(Deserialize)]
    struct Answer {
        id: String,
    }
    let answer: Answer = response
        .into_json()
        .map_err(|_| "Invalid push registry response.")?;
    if !valid_id(&answer.id) {
        return Err("Invalid push registry response.".into());
    }
    Ok(Receipt {
        relay: p.relay.clone(),
        room: p.room.clone(),
        id: answer.id,
        account,
    })
}
#[derive(Debug, PartialEq)]
enum Removal {
    Done,
    /// The relay can never accept it: a bad destination or a definite refusal.
    Refused,
    /// Offline, timed out, a server error or an expired token: worth another try.
    Failed,
}
fn removal(r: &Receipt, jwt: &str) -> Removal {
    if !valid_id(&r.id) {
        return Removal::Refused;
    }
    let Ok(base) = endpoint(&r.relay, &r.room) else {
        return Removal::Refused;
    };
    match agent()
        .delete(&format!("{base}/{}", r.id))
        .set("Authorization", &format!("Bearer {jwt}"))
        .call()
    {
        Ok(response) if (200..300).contains(&response.status()) => Removal::Done,
        Err(ureq::Error::Status(404, _)) => Removal::Done,
        Err(ureq::Error::Status(401 | 408 | 429, _)) => Removal::Failed,
        Err(ureq::Error::Status(400..=499, _)) => Removal::Refused,
        _ => Removal::Failed,
    }
}
pub fn remove(r: &Receipt, jwt: &str) -> Result<(), String> {
    match removal(r, jwt) {
        Removal::Done => Ok(()),
        _ => Err("Couldn't remove notifications from Yoke's server.".into()),
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::store::fake::Memory;
    use std::{
        io::{BufRead, BufReader, Read, Write},
        net::TcpListener,
        thread,
        time::{Duration, Instant},
    };
    pub type Request = (String, String, serde_json::Value);
    pub fn fake(
        count: usize,
        reply: impl Fn(usize, &Request) -> (u16, String) + Send + 'static,
    ) -> (String, thread::JoinHandle<Vec<Request>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        listener.set_nonblocking(true).unwrap();
        let join = thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(8);
            let mut log = vec![];
            while log.len() < count {
                let (stream, _) = match listener.accept() {
                    Ok(s) => s,
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        assert!(
                            Instant::now() < deadline,
                            "fake registry did not receive expected requests"
                        );
                        thread::sleep(Duration::from_millis(5));
                        continue;
                    }
                    Err(e) => panic!("{e}"),
                };
                // BSD sockets inherit the listener's non-blocking mode on accept.
                stream.set_nonblocking(false).unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(2)))
                    .unwrap();
                let mut reader = BufReader::new(stream);
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                let first = line.trim().to_string();
                let mut length = 0;
                let mut auth = String::new();
                loop {
                    line.clear();
                    assert!(reader.read_line(&mut line).unwrap() > 0);
                    if line == "\r\n" {
                        break;
                    }
                    if let Some((key, value)) = line.split_once(':') {
                        if key.eq_ignore_ascii_case("content-length") {
                            length = value.trim().parse().unwrap();
                        }
                        if key.eq_ignore_ascii_case("authorization") {
                            auth = value.trim().into();
                        }
                    }
                }
                let mut body = vec![0; length];
                reader.read_exact(&mut body).unwrap();
                let request = (
                    first,
                    auth,
                    serde_json::from_slice(&body).unwrap_or(serde_json::Value::Null),
                );
                let (status, body) = reply(log.len(), &request);
                write!(reader.get_mut(), "HTTP/1.1 {status} Response\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
                log.push(request);
            }
            log
        });
        (url, join)
    }
    fn native() -> Registration {
        Registration {
            token: "01".repeat(32),
            name: "Test iPhone".into(),
            env: "sandbox".into(),
        }
    }
    fn paired(relay: String) -> Paired {
        Paired {
            relay,
            room: "room-1".into(),
            key: "not-sent".into(),
            mac: None,
        }
    }
    const ID: &str = "0123456789abcdef";
    const USER: &str = "user_1";
    pub fn jwt(sub: &str) -> String {
        format!(
            "e30.{}.sig",
            B64.encode(serde_json::json!({ "sub": sub }).to_string())
        )
    }
    fn created() -> (u16, String) {
        (201, format!(r#"{{"id":"{ID}"}}"#))
    }

    #[test]
    fn permission_errors_cross_ipc_as_fixed_non_secret_codes() {
        use tauri_plugin_yoke_push::PushError;
        assert_eq!(
            serde_json::to_value(PushError::Denied).unwrap(),
            serde_json::json!("denied")
        );
        assert_eq!(
            serde_json::to_value(PushError::Retryable).unwrap(),
            serde_json::json!("retryable")
        );
    }

    #[test]
    fn only_a_relay_hello_allows_the_native_permission_request() {
        use crate::link::View;
        assert!(authorized(Some(View::Connected { mac: "Mac".into() })));
        assert!(authorized(Some(View::Away { mac: "Mac".into() })));
        assert!(!authorized(None));
        for view in [
            View::Unpaired,
            View::SignedOut { mac: "Mac".into() },
            View::Connecting { mac: "Mac".into() },
            View::Mismatch { mac: "Mac".into() },
            View::Removed { mac: "Mac".into() },
            View::Retired { mac: "Mac".into() },
            View::Deleted { mac: "Mac".into() },
            View::Offline { mac: "Mac".into() },
            View::Incompatible { mac: "Mac".into() },
        ] {
            assert!(!authorized(Some(view)));
        }
    }

    #[test]
    fn registers_token_name_and_environment_with_auth_and_stores_only_the_receipt() {
        let (url, server) = fake(2, |i, _| {
            if i == 0 {
                created()
            } else {
                (204, String::new())
            }
        });
        let memory = Arc::new(Memory::default());
        let push = Push::new(memory.clone(), Arc::new(Memory::default()));
        push.register(push.begin(), &paired(url), native(), &jwt(USER))
            .unwrap();
        let saved = String::from_utf8(memory.get().unwrap().unwrap()).unwrap();
        assert!(!saved.contains(&"01".repeat(32)));
        assert!(!saved.contains(&jwt(USER)));
        assert!(!saved.contains("not-sent"));
        let receipt = push.invalidate().unwrap();
        assert!(memory.get().unwrap().is_none());
        remove(&receipt, &jwt(USER)).unwrap();
        let log = server.join().unwrap();
        assert_eq!(log[0].0, "POST /api/rooms/room-1/devices HTTP/1.1");
        assert_eq!(log[0].1, format!("Bearer {}", jwt(USER)));
        assert_eq!(
            log[0].2,
            serde_json::json!({"token": "01".repeat(32), "name": "Test iPhone", "env":"sandbox"})
        );
        assert_eq!(
            log[1].0,
            format!("DELETE /api/rooms/room-1/devices/{ID} HTTP/1.1")
        );
        assert_eq!(log[1].1, format!("Bearer {}", jwt(USER)));
    }
    #[test]
    fn unpair_during_post_revokes_the_late_device_without_saving_it() {
        let memory = Arc::new(Memory::default());
        let push = Arc::new(Push::new(memory.clone(), Arc::new(Memory::default())));
        let concurrent = push.clone();
        let (url, server) = fake(2, move |i, _| {
            if i == 0 {
                concurrent.invalidate();
                created()
            } else {
                (204, String::new())
            }
        });
        assert!(push
            .register(push.begin(), &paired(url), native(), &jwt(USER))
            .is_err());
        assert!(memory.get().unwrap().is_none());
        let log = server.join().unwrap();
        assert!(log[1].0.starts_with("DELETE /api/rooms/room-1/devices/"));
    }
    #[test]
    fn failed_local_unpair_preserves_the_registration_and_generation() {
        struct Locked;
        impl Secret for Locked {
            fn get(&self) -> Result<Option<Vec<u8>>, String> {
                Ok(None)
            }
            fn set(&self, _: &[u8]) -> Result<(), String> {
                Ok(())
            }
            fn delete(&self) -> Result<(), String> {
                Err("locked".into())
            }
        }
        let memory = Arc::new(Memory::default());
        let push = Push::new(memory.clone(), Arc::new(Memory::default()));
        let receipt = Receipt {
            relay: "https://yoke.is".into(),
            room: "room-1".into(),
            id: ID.into(),
            account: USER.into(),
        };
        memory.set(&serde_json::to_vec(&receipt).unwrap()).unwrap();
        let turn = push.begin();
        assert!(push.unpair(&Locked).is_err());
        assert_eq!(push.begin(), turn);
        assert!(memory.get().unwrap().is_some());
    }

    #[test]
    fn delete_redirect_is_not_a_successful_revoke() {
        let (url, server) = fake(1, |_, _| (302, String::new()));
        assert!(remove(
            &Receipt {
                relay: url,
                room: "room-1".into(),
                id: ID.into(),
                account: USER.into(),
            },
            &jwt(USER)
        )
        .is_err());
        server.join().unwrap();
    }

    #[test]
    fn renewing_the_same_id_does_not_rewrite_or_discard_its_existing_receipt() {
        struct ReadOnly(Vec<u8>);
        impl Secret for ReadOnly {
            fn get(&self) -> Result<Option<Vec<u8>>, String> {
                Ok(Some(self.0.clone()))
            }
            fn set(&self, _: &[u8]) -> Result<(), String> {
                Err("no writes".into())
            }
            fn delete(&self) -> Result<(), String> {
                Ok(())
            }
        }
        let (url, server) = fake(1, |_, _| created());
        let receipt = Receipt {
            relay: url.clone(),
            room: "room-1".into(),
            id: ID.into(),
            account: USER.into(),
        };
        let push = Push::new(
            Arc::new(ReadOnly(serde_json::to_vec(&receipt).unwrap())),
            Arc::new(Memory::default()),
        );
        assert!(push
            .register(push.begin(), &paired(url), native(), &jwt(USER))
            .is_ok());
        server.join().unwrap();
    }

    #[test]
    fn an_old_unpair_cleanup_does_not_delete_a_renewed_registration() {
        let memory = Arc::new(Memory::default());
        let push = Push::new(memory.clone(), Arc::new(Memory::default()));
        let receipt = Receipt {
            relay: "http://127.0.0.1:1".into(),
            room: "room-1".into(),
            id: ID.into(),
            account: USER.into(),
        };
        memory.set(&serde_json::to_vec(&receipt).unwrap()).unwrap();
        push.invalidate().unwrap();
        assert!(push.pending());
        // Re-pairing the same room registers the same APNs token, renewing this id.
        memory.set(&serde_json::to_vec(&receipt).unwrap()).unwrap();
        assert!(
            push.retry(&jwt(USER)).is_ok(),
            "must return before contacting an absent server"
        );
        assert!(memory.get().unwrap().is_some());
        assert!(
            !push.pending(),
            "the renewed registration is no longer a removal"
        );
    }

    fn queued_at(relay: String) -> (Push, Arc<Memory>, Arc<Memory>) {
        let receipt = Arc::new(Memory::default());
        let revokes = Arc::new(Memory::default());
        let push = Push::new(receipt.clone(), revokes.clone());
        receipt
            .set(
                &serde_json::to_vec(&Receipt {
                    relay,
                    room: "room-1".into(),
                    id: ID.into(),
                    account: USER.into(),
                })
                .unwrap(),
            )
            .unwrap();
        push.invalidate().unwrap();
        (push, receipt, revokes)
    }

    #[test]
    fn an_offline_unpair_is_retried_after_the_app_restarts() {
        let (url, server) = fake(2, |i, _| {
            if i == 0 {
                (503, String::new())
            } else {
                (204, String::new())
            }
        });
        let (push, receipt, revokes) = queued_at(url);
        assert!(push.retry(&jwt(USER)).is_ok());
        assert!(push.pending(), "a failed delete stays queued");
        drop(push);
        let restarted = Push::new(receipt, revokes.clone());
        assert!(restarted.pending());
        restarted.retry(&jwt(USER)).unwrap();
        assert!(!restarted.pending());
        assert!(revokes.get().unwrap().is_none());
        let log = server.join().unwrap();
        let delete = format!("DELETE /api/rooms/room-1/devices/{ID} HTTP/1.1");
        assert_eq!(
            (log[0].0.as_str(), log[1].0.as_str()),
            (delete.as_str(), delete.as_str())
        );
    }

    #[test]
    fn a_queued_removal_waits_for_the_account_that_registered_it() {
        let (url, server) = fake(1, |_, _| (204, String::new()));
        let (push, _, _) = queued_at(url);
        push.retry(&jwt("user_2")).unwrap();
        assert!(
            push.pending(),
            "another account's sign-in must not drop or send it"
        );
        push.retry(&jwt(USER)).unwrap();
        assert!(!push.pending());
        let log = server.join().unwrap();
        assert_eq!(log.len(), 1);
        assert_eq!(log[0].1, format!("Bearer {}", jwt(USER)));
    }

    #[test]
    fn a_definite_refusal_is_dropped_and_an_expired_token_is_retried() {
        let (url, server) = fake(2, |i, _| (if i == 0 { 401 } else { 403 }, String::new()));
        let (push, _, _) = queued_at(url);
        push.retry(&jwt(USER)).unwrap();
        assert!(push.pending(), "401 may pass with a fresh token");
        push.retry(&jwt(USER)).unwrap();
        assert!(!push.pending(), "403 will never pass");
        server.join().unwrap();
    }

    #[test]
    fn a_removal_the_queue_could_not_keep_is_still_sent() {
        struct Full;
        impl Secret for Full {
            fn get(&self) -> Result<Option<Vec<u8>>, String> {
                Ok(None)
            }
            fn set(&self, _: &[u8]) -> Result<(), String> {
                Err("locked".into())
            }
            fn delete(&self) -> Result<(), String> {
                Ok(())
            }
        }
        let (url, server) = fake(1, |_, _| (204, String::new()));
        let memory = Arc::new(Memory::default());
        let push = Push::new(memory.clone(), Arc::new(Full));
        memory
            .set(
                &serde_json::to_vec(&Receipt {
                    relay: url,
                    room: "room-1".into(),
                    id: ID.into(),
                    account: USER.into(),
                })
                .unwrap(),
            )
            .unwrap();
        push.invalidate().unwrap();
        assert!(
            push.pending(),
            "kept in memory when the Keychain refuses it"
        );
        assert!(push.retry(&jwt("not a token")).is_err());
        assert!(push.pending(), "an unreadable sign-in must not drop it");
        push.retry(&jwt(USER)).unwrap();
        assert!(!push.pending());
        assert_eq!(server.join().unwrap().len(), 1);
    }

    #[test]
    fn an_unpair_during_a_retry_keeps_its_new_removal_queued() {
        let receipt = Arc::new(Memory::default());
        let revokes = Arc::new(Memory::default());
        let push = Arc::new(Push::new(receipt.clone(), revokes.clone()));
        let (url, server) = {
            let (push, receipt) = (push.clone(), receipt.clone());
            fake(1, move |_, _| {
                // While the first DELETE is out, another registration is unpaired.
                receipt
                    .set(
                        &serde_json::to_vec(&Receipt {
                            relay: "https://yoke.is".into(),
                            room: "room-2".into(),
                            id: "fedcba9876543210".into(),
                            account: USER.into(),
                        })
                        .unwrap(),
                    )
                    .unwrap();
                push.invalidate().unwrap();
                (204, String::new())
            })
        };
        receipt
            .set(
                &serde_json::to_vec(&Receipt {
                    relay: url,
                    room: "room-1".into(),
                    id: ID.into(),
                    account: USER.into(),
                })
                .unwrap(),
            )
            .unwrap();
        push.invalidate().unwrap();
        push.retry(&jwt(USER)).unwrap();
        server.join().unwrap();
        let left: Vec<Receipt> = serde_json::from_slice(&revokes.get().unwrap().unwrap()).unwrap();
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].room, "room-2");
    }

    #[test]
    fn a_keychain_read_failure_never_replaces_the_queue() {
        struct Flaky(Memory, std::sync::atomic::AtomicBool);
        impl Secret for Flaky {
            fn get(&self) -> Result<Option<Vec<u8>>, String> {
                if self.1.load(SeqCst) {
                    return Err("locked".into());
                }
                self.0.get()
            }
            fn set(&self, v: &[u8]) -> Result<(), String> {
                self.0.set(v)
            }
            fn delete(&self) -> Result<(), String> {
                self.0.delete()
            }
        }
        let receipt = Arc::new(Memory::default());
        let revokes = Arc::new(Flaky(Memory::default(), AtomicBool::new(false)));
        let push = Push::new(receipt.clone(), revokes.clone());
        let at = |room: &str, id: &str| Receipt {
            relay: "http://127.0.0.1:1".into(),
            room: room.into(),
            id: id.into(),
            account: "user_2".into(),
        };
        receipt
            .set(&serde_json::to_vec(&at("room-1", ID)).unwrap())
            .unwrap();
        push.invalidate().unwrap();
        revokes.1.store(true, SeqCst);
        receipt
            .set(&serde_json::to_vec(&at("room-2", "fedcba9876543210")).unwrap())
            .unwrap();
        push.invalidate().unwrap();
        assert!(push.retry(&jwt(USER)).is_err());
        revokes.1.store(false, SeqCst);
        let kept: Vec<Receipt> = serde_json::from_slice(&revokes.get().unwrap().unwrap()).unwrap();
        assert_eq!(kept, vec![at("room-1", ID)]);
        assert_eq!(push.snapshot().len(), 2, "the second waits in memory");
        push.unsaved.lock().unwrap().clear();
        revokes.1.store(true, SeqCst);
        assert!(
            push.pending(),
            "an unreadable queue may still hold removals"
        );
    }

    #[test]
    fn a_late_device_whose_delete_fails_is_queued() {
        let memory = Arc::new(Memory::default());
        let push = Arc::new(Push::new(memory.clone(), Arc::new(Memory::default())));
        let concurrent = push.clone();
        let (url, server) = fake(2, move |i, _| {
            if i == 0 {
                concurrent.invalidate();
                created()
            } else {
                (503, String::new())
            }
        });
        assert!(push
            .register(push.begin(), &paired(url), native(), &jwt(USER))
            .is_err());
        server.join().unwrap();
        assert!(push.pending());
    }

    #[test]
    fn another_accounts_renewal_of_the_same_device_is_not_deleted() {
        let receipt = Arc::new(Memory::default());
        let push = Push::new(receipt.clone(), Arc::new(Memory::default()));
        let mine = Receipt {
            relay: "http://127.0.0.1:1".into(),
            room: "room-1".into(),
            id: ID.into(),
            account: USER.into(),
        };
        receipt.set(&serde_json::to_vec(&mine).unwrap()).unwrap();
        push.invalidate().unwrap();
        let theirs = Receipt {
            account: "user_2".into(),
            ..mine
        };
        receipt.set(&serde_json::to_vec(&theirs).unwrap()).unwrap();
        assert!(
            push.retry(&jwt(USER)).is_ok(),
            "must return before contacting an absent server"
        );
        assert!(!push.pending());
    }

    #[test]
    fn retry_runs_coalesce_and_a_claim_during_a_run_repeats_it() {
        let push = Push::new(Arc::new(Memory::default()), Arc::new(Memory::default()));
        assert!(push.claim());
        assert!(!push.claim(), "only one run at a time");
        let mut runs = 0;
        push.drain(|| {
            runs += 1;
            if runs == 1 {
                assert!(!push.claim());
            }
        });
        assert_eq!(runs, 2);
        assert!(push.claim(), "a finished run releases its claim");
    }

    #[test]
    fn a_run_that_panics_releases_its_claim() {
        let push = Push::new(Arc::new(Memory::default()), Arc::new(Memory::default()));
        assert!(push.claim());
        let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            push.drain(|| panic!("retry failed"))
        }));
        assert!(panicked.is_err());
        assert!(push.claim());
    }

    #[test]
    fn any_success_status_completes_a_removal() {
        let (url, server) = fake(1, |_, _| (202, String::new()));
        let (push, _, _) = queued_at(url);
        push.retry(&jwt(USER)).unwrap();
        assert!(!push.pending());
        server.join().unwrap();
    }

    #[test]
    fn a_registration_records_the_signed_in_account_and_needs_one() {
        let p = paired("http://127.0.0.1:1".into());
        assert!(register(&p, native(), "not-a-jwt").is_err());
        assert_eq!(subject(&jwt(USER)).as_deref(), Some(USER));
        assert_eq!(subject(&jwt("")), None);
    }

    #[test]
    fn a_permission_callback_after_unpair_does_not_contact_the_registry() {
        let push = Push::new(Arc::new(Memory::default()), Arc::new(Memory::default()));
        let turn = push.begin();
        push.invalidate();
        // This address has no server: stale work must return before any request.
        assert!(push
            .register(
                turn,
                &paired("http://127.0.0.1:1".into()),
                native(),
                &jwt(USER)
            )
            .is_ok());
    }
    #[test]
    fn missing_remote_device_is_already_unpaired_and_other_errors_are_redacted() {
        let (url, server) = fake(2, |i, _| {
            (
                if i == 0 { 404 } else { 500 },
                r#"{"echo":"TESTSECRET"}"#.into(),
            )
        });
        let r = Receipt {
            relay: url,
            room: "room-1".into(),
            id: ID.into(),
            account: USER.into(),
        };
        assert!(remove(&r, &jwt(USER)).is_ok());
        let error = remove(&r, &jwt(USER)).unwrap_err();
        assert!(!error.contains("TESTSECRET"));
        server.join().unwrap();
    }
    #[test]
    fn malformed_responses_and_refusals_never_persist_or_echo_credentials() {
        for (status, body) in [
            (201, r#"{"id":"../../bad"}"#),
            (401, r#"{"echo":"TESTSECRET"}"#),
            (302, r#"{"id":"0123456789abcdef"}"#),
        ] {
            let body = body.to_string();
            let (url, server) = fake(1, move |_, _| (status, body.clone()));
            let memory = Arc::new(Memory::default());
            let push = Push::new(memory.clone(), Arc::new(Memory::default()));
            let error = push
                .register(push.begin(), &paired(url), native(), &jwt(USER))
                .unwrap_err();
            assert!(!error.contains(&jwt(USER)));
            assert!(memory.get().unwrap().is_none());
            server.join().unwrap();
        }
    }
    #[test]
    fn invalid_destinations_and_token_shapes_are_rejected_before_network() {
        assert!(endpoint("https://untrusted.invalid", "r1").is_err());
        assert!(endpoint("https://yoke.is", "../other").is_err());
        let p = paired("http://127.0.0.1:1".into());
        let mut n = native();
        n.token = "bad".into();
        assert!(register(&p, n, &jwt(USER)).is_err());
        let mut n = native();
        n.env = "debug".into();
        assert!(register(&p, n, &jwt(USER)).is_err());
    }
}
