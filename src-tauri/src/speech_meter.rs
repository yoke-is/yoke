//! Read-aloud charges. Speech is made on the Mac, so the relay can't meter it: before a reply
//! starts playing the app asks the relay to debit credits for its spoken length, and the speech
//! engine refuses to speak a reply that hasn't been charged for the current playback.
use crate::relay::Token;
use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use std::time::Duration;

/// The longest reply one charge may cover; the relay refuses more.
pub const MAX_CHARS: u64 = 100_000;

pub const AI_OFF: &str = "AI Enabled is off on this Mac.";
pub const NOT_CHARGED: &str = "This reply hasn't been charged for read-aloud.";

/// What the player shows for a charge: play, or one of the AI Enabled notices.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum Charge {
    Ok {
        balance_units: u64,
    },
    AiOff,
    NoCredits,
    Unavailable,
    /// Paid, but a newer start or an end came first, so this start must not play.
    Superseded,
}

#[derive(Deserialize)]
struct Receipt {
    ok: bool,
    balance_units: u64,
}

/// The reply whose playback was last charged. One reply plays at a time, so a newer charge
/// replaces it, and ending a playback clears it so the next start must be charged again.
#[derive(Default)]
pub struct Meter {
    state: Mutex<State>,
}

/// `generation` moves on every start and end, so a charge answered after a newer start or an
/// end can't make its reply playable again.
#[derive(Default)]
struct State {
    playing: Option<String>,
    generation: u64,
}

impl Meter {
    /// Charge one start of playback of `reply_key`, `chars` spoken code points long.
    pub fn charge(&self, enabled: bool, reply_key: &str, chars: u64) -> Charge {
        self.charge_at(
            enabled,
            reply_key,
            chars,
            &crate::relay::base(),
            &crate::relay::clerk_token(),
        )
    }

    fn charge_at(
        &self,
        enabled: bool,
        reply_key: &str,
        chars: u64,
        base: &str,
        token: &Token,
    ) -> Charge {
        let generation = self.end();
        if !enabled {
            return Charge::AiOff;
        }
        if reply_key.is_empty() || chars == 0 || chars > MAX_CHARS {
            return Charge::Unavailable;
        }
        let operation = crate::store::new_id();
        // A lost answer may still have debited; the relay returns the same receipt for a retry
        // with the same operation and count, so one retry can't charge twice.
        let mut outcome = post(base, token, &operation, chars);
        if outcome.1 {
            outcome = post(base, token, &operation, chars);
        }
        let mut state = self.lock();
        if !matches!(outcome.0, Charge::Ok { .. }) {
            return outcome.0;
        }
        if state.generation != generation {
            return Charge::Superseded;
        }
        state.playing = Some(reply_key.to_string());
        outcome.0
    }

    /// The speech engine's gate before each utterance of a reply. Until an engine calls it, only
    /// tests do.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn may_speak(&self, enabled: bool, reply_key: &str) -> Result<(), String> {
        if !enabled {
            return Err(AI_OFF.into());
        }
        if self.lock().playing.as_deref() == Some(reply_key) && !reply_key.is_empty() {
            Ok(())
        } else {
            Err(NOT_CHARGED.into())
        }
    }

    /// Playback stopped or finished: speaking this reply again needs a new charge.
    pub fn end(&self) -> u64 {
        let mut state = self.lock();
        state.playing = None;
        state.generation += 1;
        state.generation
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// The app's one meter, shared by the charge command and the speech engine.
pub fn meter() -> &'static Meter {
    static METER: std::sync::OnceLock<Meter> = std::sync::OnceLock::new();
    METER.get_or_init(Meter::default)
}

/// The relay's answer, and whether it may be worth one retry: only a lost answer or a server
/// failure is.
fn post(base: &str, token: &Token, operation: &str, chars: u64) -> (Charge, bool) {
    let Ok(url) = crate::ai::endpoint_for(base, "/api/speech/charge") else {
        return (Charge::Unavailable, false);
    };
    let Ok(token) = token() else {
        return (Charge::Unavailable, false);
    };
    let response = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(10))
        .redirects(0)
        .build()
        .post(&url)
        .set("Authorization", &format!("Bearer {token}"))
        .send_json(serde_json::json!({ "operation": operation, "chars": chars }));
    match response {
        Ok(response) if response.status() == 200 => {
            let reader = std::io::Read::take(response.into_reader(), 16 * 1024);
            match serde_json::from_reader::<_, Receipt>(reader) {
                Ok(Receipt {
                    ok: true,
                    balance_units,
                }) => (Charge::Ok { balance_units }, false),
                Ok(_) => (Charge::Unavailable, false),
                // An answer cut off or unreadable may follow a debit; the same operation retries safely.
                Err(_) => (Charge::Unavailable, true),
            }
        }
        Err(ureq::Error::Status(402, _)) => (Charge::NoCredits, false),
        Err(ureq::Error::Status(code, _)) => (Charge::Unavailable, code >= 500),
        Err(ureq::Error::Transport(_)) => (Charge::Unavailable, true),
        Ok(_) => (Charge::Unavailable, false),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex as StdMutex};

    /// A fake relay answering each request in turn, recording each request's JSON body.
    fn relay(answers: Vec<(&'static str, &'static str)>) -> (String, Arc<StdMutex<Vec<String>>>) {
        relay_held(answers, None)
    }

    /// Like `relay`, but holds its first answer until `hold` receives.
    fn relay_held(
        answers: Vec<(&'static str, &'static str)>,
        mut hold: Option<std::sync::mpsc::Receiver<()>>,
    ) -> (String, Arc<StdMutex<Vec<String>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let seen = Arc::new(StdMutex::new(Vec::new()));
        let log = Arc::clone(&seen);
        std::thread::spawn(move || {
            for (code, body) in answers {
                let (mut socket, _) = listener.accept().unwrap();
                socket
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut request = Vec::new();
                let mut chunk = [0; 4096];
                let complete = |r: &[u8]| {
                    let text = String::from_utf8_lossy(r);
                    let Some(end) = text.find("\r\n\r\n") else {
                        return false;
                    };
                    let length = text[..end]
                        .lines()
                        .find_map(|l| {
                            l.to_ascii_lowercase()
                                .strip_prefix("content-length:")
                                .map(|v| v.trim().parse::<usize>().unwrap())
                        })
                        .unwrap_or(0);
                    r.len() >= end + 4 + length
                };
                while !complete(&request) {
                    let n = socket.read(&mut chunk).unwrap();
                    assert!(n > 0, "the client closed before finishing its request");
                    request.extend_from_slice(&chunk[..n]);
                }
                let text = String::from_utf8_lossy(&request).to_string();
                assert!(text.starts_with("POST /api/speech/charge "), "{text}");
                assert!(text.contains("Bearer test-token"), "{text}");
                log.lock()
                    .unwrap()
                    .push(text.split("\r\n\r\n").nth(1).unwrap_or("").to_string());
                if let Some(hold) = hold.take() {
                    hold.recv().unwrap();
                }
                if code.is_empty() {
                    continue; // drop the connection without an answer
                }
                let response = format!(
                    "HTTP/1.1 {code}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                socket.write_all(response.as_bytes()).unwrap();
            }
        });
        (base, seen)
    }

    fn token() -> Token {
        Arc::new(|| Ok("test-token".into()))
    }

    const PAID: (&str, &str) = ("200 OK", r#"{"ok":true,"balance_units":99000000}"#);

    #[test]
    fn speaking_is_refused_without_a_charge_and_allowed_after_one() {
        let meter = Meter::default();
        assert_eq!(meter.may_speak(true, "reply-1"), Err(NOT_CHARGED.into()));
        let (base, seen) = relay(vec![PAID]);
        assert_eq!(
            meter.charge_at(true, "reply-1", 1489, &base, &token()),
            Charge::Ok {
                balance_units: 99_000_000
            }
        );
        // Every paragraph of the charged reply may play; another reply may not.
        assert_eq!(meter.may_speak(true, "reply-1"), Ok(()));
        assert_eq!(meter.may_speak(true, "reply-1"), Ok(()));
        assert_eq!(meter.may_speak(true, "reply-2"), Err(NOT_CHARGED.into()));
        let body: serde_json::Value = serde_json::from_str(&seen.lock().unwrap()[0]).unwrap();
        assert_eq!(body["chars"], 1489);
        assert!(ulid::Ulid::from_string(body["operation"].as_str().unwrap()).is_ok());
        assert_eq!(body.as_object().unwrap().len(), 2, "only the count is sent");
    }

    #[test]
    fn ending_a_playback_needs_a_new_charge_to_speak_again() {
        let meter = Meter::default();
        let (base, _) = relay(vec![PAID]);
        meter.charge_at(true, "reply-1", 10, &base, &token());
        meter.end();
        assert_eq!(meter.may_speak(true, "reply-1"), Err(NOT_CHARGED.into()));
    }

    #[test]
    fn ai_enabled_off_refuses_speaking_and_charging_without_a_request() {
        let meter = Meter::default();
        let (base, _) = relay(vec![PAID]);
        meter.charge_at(true, "reply-1", 10, &base, &token());
        assert_eq!(meter.may_speak(false, "reply-1"), Err(AI_OFF.into()));
        // No relay is listening at this address, so a request would answer Unavailable.
        assert_eq!(
            meter.charge_at(false, "reply-1", 10, "http://127.0.0.1:9", &token()),
            Charge::AiOff
        );
        assert_eq!(meter.may_speak(true, "reply-1"), Err(NOT_CHARGED.into()));
    }

    #[test]
    fn no_credits_refuses_and_clears_the_previous_playback() {
        let meter = Meter::default();
        let (base, _) = relay(vec![
            PAID,
            (
                "402 Payment Required",
                r#"{"error":"insufficient_credits"}"#,
            ),
        ]);
        meter.charge_at(true, "reply-1", 10, &base, &token());
        assert_eq!(
            meter.charge_at(true, "reply-2", 10, &base, &token()),
            Charge::NoCredits
        );
        assert_eq!(meter.may_speak(true, "reply-2"), Err(NOT_CHARGED.into()));
        assert_eq!(meter.may_speak(true, "reply-1"), Err(NOT_CHARGED.into()));
    }

    #[test]
    fn a_lost_answer_is_retried_once_with_the_same_operation() {
        let meter = Meter::default();
        let (base, seen) = relay(vec![("", ""), PAID]);
        assert!(matches!(
            meter.charge_at(true, "reply-1", 2500, &base, &token()),
            Charge::Ok { .. }
        ));
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 2);
        assert_eq!(
            seen[0], seen[1],
            "the retry repeats the same operation and count"
        );
    }

    #[test]
    fn a_server_failure_is_retried_once_but_a_refusal_is_not() {
        let meter = Meter::default();
        let (base, seen) = relay(vec![("503 Service Unavailable", "{}"), PAID]);
        assert!(matches!(
            meter.charge_at(true, "r", 10, &base, &token()),
            Charge::Ok { .. }
        ));
        assert_eq!(seen.lock().unwrap().len(), 2);
        let (base, seen) = relay(vec![
            ("409 Conflict", r#"{"error":"operation_conflict"}"#),
            PAID,
        ]);
        assert_eq!(
            meter.charge_at(true, "r", 10, &base, &token()),
            Charge::Unavailable
        );
        assert_eq!(seen.lock().unwrap().len(), 1);
    }

    #[test]
    fn a_cut_off_answer_is_retried_with_the_same_operation() {
        let meter = Meter::default();
        let (base, seen) = relay(vec![("200 OK", r#"{"ok":tr"#), PAID]);
        assert!(matches!(
            meter.charge_at(true, "r", 10, &base, &token()),
            Charge::Ok { .. }
        ));
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 2);
        assert_eq!(seen[0], seen[1]);
    }

    #[test]
    fn a_playback_ended_while_its_charge_was_in_flight_stays_unplayable() {
        let meter = Arc::new(Meter::default());
        let (release, hold) = std::sync::mpsc::channel();
        let (base, seen) = relay_held(vec![PAID], Some(hold));
        let charging = {
            let meter = Arc::clone(&meter);
            std::thread::spawn(move || meter.charge_at(true, "reply-1", 10, &base, &token()))
        };
        while seen.lock().unwrap().is_empty() {
            std::thread::sleep(Duration::from_millis(5));
        }
        meter.end();
        release.send(()).unwrap();
        assert_eq!(charging.join().unwrap(), Charge::Superseded);
        assert_eq!(meter.may_speak(true, "reply-1"), Err(NOT_CHARGED.into()));
    }

    #[test]
    fn a_refused_count_ends_the_previous_playback() {
        let meter = Meter::default();
        let (base, _) = relay(vec![PAID]);
        meter.charge_at(true, "reply-1", 10, &base, &token());
        meter.charge_at(true, "reply-2", 0, &base, &token());
        assert_eq!(meter.may_speak(true, "reply-1"), Err(NOT_CHARGED.into()));
    }

    #[test]
    fn an_unreachable_or_odd_relay_is_unavailable_and_does_not_allow_speaking() {
        let meter = Meter::default();
        let (base, _) = relay(vec![
            ("409 Conflict", r#"{"error":"operation_conflict"}"#),
            ("200 OK", r#"{"ok":false,"balance_units":0}"#),
        ]);
        assert_eq!(
            meter.charge_at(true, "r", 10, &base, &token()),
            Charge::Unavailable
        );
        assert_eq!(
            meter.charge_at(true, "r", 10, &base, &token()),
            Charge::Unavailable
        );
        assert_eq!(meter.may_speak(true, "r"), Err(NOT_CHARGED.into()));
        let signed_out: Token = Arc::new(|| Err("signed out".into()));
        assert_eq!(
            meter.charge_at(true, "r", 10, &base, &signed_out),
            Charge::Unavailable
        );
    }

    #[test]
    fn counts_outside_one_to_the_maximum_are_refused_without_a_request() {
        let meter = Meter::default();
        for chars in [0, MAX_CHARS + 1] {
            assert_eq!(
                meter.charge_at(true, "r", chars, "http://127.0.0.1:9", &token()),
                Charge::Unavailable
            );
        }
    }

    #[test]
    fn the_player_reads_a_tagged_status() {
        assert_eq!(
            serde_json::to_value(Charge::Ok { balance_units: 5 }).unwrap(),
            serde_json::json!({"status": "ok", "balance_units": 5})
        );
        assert_eq!(
            serde_json::to_value(Charge::NoCredits).unwrap(),
            serde_json::json!({"status": "no_credits"})
        );
        assert_eq!(
            serde_json::to_value(Charge::AiOff).unwrap(),
            serde_json::json!({"status": "ai_off"})
        );
    }
}
