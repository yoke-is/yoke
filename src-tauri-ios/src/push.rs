//! Device registration is scoped to the pairing that requested it. An Unpair invalidates
//! in-flight work; a late POST is deleted rather than attaching its receipt to another Mac.
use crate::{pairing::Paired, store::Secret};
use serde::{Deserialize, Serialize};
use std::sync::{Arc, Mutex};
use tauri_plugin_yoke_push::Registration;

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Receipt {
    relay: String,
    room: String,
    id: String,
}

pub struct Push {
    turn: Mutex<u64>,
    operations: Mutex<()>,
    receipt: Arc<dyn Secret>,
}
impl Push {
    pub fn new(receipt: Arc<dyn Secret>) -> Self {
        Self {
            turn: Mutex::new(0),
            operations: Mutex::new(()),
            receipt,
        }
    }
    pub fn begin(&self) -> u64 {
        *self.turn.lock().unwrap_or_else(|e| e.into_inner())
    }
    pub fn unpair(&self, pairing: &dyn Secret) -> Result<Option<Receipt>, String> {
        crate::store::forget(pairing)?;
        Ok(self.invalidate())
    }
    pub fn invalidate(&self) -> Option<Receipt> {
        let mut turn = self.turn.lock().unwrap_or_else(|e| e.into_inner());
        *turn = turn.wrapping_add(1);
        let old = self
            .receipt
            .get()
            .ok()
            .flatten()
            .and_then(|b| serde_json::from_slice(&b).ok());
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
            } else if self
                .receipt
                .get()
                .ok()
                .flatten()
                .and_then(|b| serde_json::from_slice::<Receipt>(&b).ok())
                .as_ref()
                == Some(&receipt)
            {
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
            let _ = remove(&receipt, jwt);
            return Err("Push registration was cancelled or couldn't be saved.".into());
        }
        Ok(())
    }
    pub fn revoke(&self, old: &Receipt, jwt: &str) -> Result<(), String> {
        let _operation = self.operations.lock().unwrap_or_else(|e| e.into_inner());
        let _current = self.turn.lock().unwrap_or_else(|e| e.into_inner());
        let saved: Option<Receipt> = self
            .receipt
            .get()?
            .map(|b| {
                serde_json::from_slice(&b)
                    .map_err(|_| "Couldn't read push registration.".to_string())
            })
            .transpose()?;
        // A queued Unpair cleanup must not delete a subsequent registration that
        // the relay renewed under the same id. Unpair already removed its receipt.
        if saved.as_ref() == Some(old) {
            return Ok(());
        }
        drop(_current);
        remove(old, jwt)
    }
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
    let response = agent()
        .post(&url)
        .set("Authorization", &format!("Bearer {jwt}"))
        .send_json(serde_json::json!({"token": n.token, "name": n.name, "env": n.env}))
        .map_err(|_| "Couldn't register notifications with the relay.")?;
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
    })
}
pub fn remove(r: &Receipt, jwt: &str) -> Result<(), String> {
    if !valid_id(&r.id) {
        return Err("Invalid push device id.".into());
    }
    let url = format!("{}/{}", endpoint(&r.relay, &r.room)?, r.id);
    match agent()
        .delete(&url)
        .set("Authorization", &format!("Bearer {jwt}"))
        .call()
    {
        Ok(response) if response.status() == 200 || response.status() == 204 => Ok(()),
        Err(ureq::Error::Status(404, _)) => Ok(()),
        _ => Err("Couldn't remove notifications from the relay.".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::fake::Memory;
    use std::{
        io::{BufRead, BufReader, Read, Write},
        net::TcpListener,
        thread,
        time::{Duration, Instant},
    };
    type Request = (String, String, serde_json::Value);
    fn fake(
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
        let push = Push::new(memory.clone());
        push.register(push.begin(), &paired(url), native(), "test-jwt")
            .unwrap();
        let saved = String::from_utf8(memory.get().unwrap().unwrap()).unwrap();
        assert!(!saved.contains(&"01".repeat(32)));
        assert!(!saved.contains("test-jwt"));
        assert!(!saved.contains("not-sent"));
        let receipt = push.invalidate().unwrap();
        assert!(memory.get().unwrap().is_none());
        remove(&receipt, "test-jwt").unwrap();
        let log = server.join().unwrap();
        assert_eq!(log[0].0, "POST /api/rooms/room-1/devices HTTP/1.1");
        assert_eq!(log[0].1, "Bearer test-jwt");
        assert_eq!(
            log[0].2,
            serde_json::json!({"token": "01".repeat(32), "name": "Test iPhone", "env":"sandbox"})
        );
        assert_eq!(
            log[1].0,
            format!("DELETE /api/rooms/room-1/devices/{ID} HTTP/1.1")
        );
        assert_eq!(log[1].1, "Bearer test-jwt");
    }
    #[test]
    fn unpair_during_post_revokes_the_late_device_without_saving_it() {
        let memory = Arc::new(Memory::default());
        let push = Arc::new(Push::new(memory.clone()));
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
            .register(push.begin(), &paired(url), native(), "test-jwt")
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
        let push = Push::new(memory.clone());
        let receipt = Receipt {
            relay: "https://yoke.is".into(),
            room: "room-1".into(),
            id: ID.into(),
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
                id: ID.into()
            },
            "test-jwt"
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
        };
        let push = Push::new(Arc::new(ReadOnly(serde_json::to_vec(&receipt).unwrap())));
        assert!(push
            .register(push.begin(), &paired(url), native(), "test-jwt")
            .is_ok());
        server.join().unwrap();
    }

    #[test]
    fn an_old_unpair_cleanup_does_not_delete_a_renewed_registration() {
        let memory = Arc::new(Memory::default());
        let push = Push::new(memory.clone());
        let receipt = Receipt {
            relay: "http://127.0.0.1:1".into(),
            room: "room-1".into(),
            id: ID.into(),
        };
        memory.set(&serde_json::to_vec(&receipt).unwrap()).unwrap();
        let old = push.invalidate().unwrap();
        // Re-pairing the same room registers the same APNs token, renewing this id.
        memory.set(&serde_json::to_vec(&receipt).unwrap()).unwrap();
        assert!(
            push.revoke(&old, "test-jwt").is_ok(),
            "must return before contacting an absent server"
        );
        assert!(memory.get().unwrap().is_some());
    }

    #[test]
    fn a_permission_callback_after_unpair_does_not_contact_the_registry() {
        let push = Push::new(Arc::new(Memory::default()));
        let turn = push.begin();
        push.invalidate();
        // This address has no server: stale work must return before any request.
        assert!(push
            .register(
                turn,
                &paired("http://127.0.0.1:1".into()),
                native(),
                "test-jwt"
            )
            .is_ok());
    }
    #[test]
    fn missing_remote_device_is_already_unpaired_and_other_errors_are_redacted() {
        let (url, server) = fake(2, |i, _| {
            (
                if i == 0 { 404 } else { 500 },
                r#"{"echo":"test-jwt-secret"}"#.into(),
            )
        });
        let r = Receipt {
            relay: url,
            room: "room-1".into(),
            id: ID.into(),
        };
        assert!(remove(&r, "test-jwt").is_ok());
        let error = remove(&r, "test-jwt").unwrap_err();
        assert!(!error.contains("secret"));
        server.join().unwrap();
    }
    #[test]
    fn malformed_responses_and_refusals_never_persist_or_echo_credentials() {
        for (status, body) in [
            (201, r#"{"id":"../../bad"}"#),
            (401, r#"{"echo":"test-jwt"}"#),
            (302, r#"{"id":"0123456789abcdef"}"#),
        ] {
            let body = body.to_string();
            let (url, server) = fake(1, move |_, _| (status, body.clone()));
            let memory = Arc::new(Memory::default());
            let push = Push::new(memory.clone());
            let error = push
                .register(push.begin(), &paired(url), native(), "test-jwt")
                .unwrap_err();
            assert!(!error.contains("test-jwt"));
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
        assert!(register(&p, n, "test-jwt").is_err());
        let mut n = native();
        n.env = "debug".into();
        assert!(register(&p, n, "test-jwt").is_err());
    }
}
