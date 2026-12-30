//! Read-aloud charges. Speech is made on the Mac, so the relay can't meter it: before a reply
//! starts playing the app asks the relay to debit credits for its spoken length. The speech
//! engine records a successful charge and refuses to speak a reply without one.
use crate::relay::Token;
use serde::{Deserialize, Serialize};
use std::time::Duration;

/// The longest reply one charge may cover; the relay refuses more.
pub const MAX_CHARS: u64 = 100_000;

/// What the player shows for a charge: play, or one of the AI Enabled notices.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum Charge {
    Ok {
        balance_units: u64,
    },
    AiOff,
    NoCredits,
    /// The account has no verified email address, so it has no credits yet.
    VerifyEmail,
    Unavailable,
    /// The reply is longer than one charge may cover.
    TooLong,
}

#[derive(Deserialize)]
struct Receipt {
    ok: bool,
    balance_units: u64,
}

/// Ask the relay to charge one start of playback, `chars` spoken code points long.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn pay(enabled: bool, chars: u64) -> Charge {
    pay_at(
        enabled,
        chars,
        &crate::relay::base(),
        &crate::relay::clerk_token(),
    )
}

pub(crate) fn pay_at(enabled: bool, chars: u64, base: &str, token: &Token) -> Charge {
    if !enabled {
        return Charge::AiOff;
    }
    if chars > MAX_CHARS {
        return Charge::TooLong;
    }
    if chars == 0 {
        return Charge::Unavailable;
    }
    let operation = crate::store::new_id();
    // A lost answer may still have debited; the relay returns the same receipt for a retry with
    // the same operation and count, so one retry can't charge twice.
    let mut outcome = post(base, token, &operation, chars);
    if outcome.1 {
        outcome = post(base, token, &operation, chars);
    }
    outcome.0
}

/// The relay's answer, and whether it may be worth one retry: only a lost answer or a server
/// failure is.
fn post(base: &str, token: &Token, operation: &str, chars: u64) -> (Charge, bool) {
    let Ok(url) = crate::ai::endpoint_for(base, "/api/speech/charge") else {
        return (Charge::Unavailable, false);
    };
    let Ok(token) = token(base) else {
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
        Err(ureq::Error::Status(code, _)) if code >= 500 => (Charge::Unavailable, true),
        Err(e @ ureq::Error::Status(..)) => {
            if crate::ai::refused_for_email(e) {
                (Charge::VerifyEmail, false)
            } else {
                (Charge::Unavailable, false)
            }
        }
        Err(ureq::Error::Transport(_)) => (Charge::Unavailable, true),
        Ok(_) => (Charge::Unavailable, false),
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex as StdMutex};

    /// A fake relay answering each request in turn, recording each request's JSON body.
    pub(crate) fn relay(
        answers: Vec<(&'static str, &'static str)>,
    ) -> (String, Arc<StdMutex<Vec<String>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let seen = Arc::new(StdMutex::new(Vec::new()));
        let log = Arc::clone(&seen);
        // one-shot: a stand-in relay that answers the test's requests, then ends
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

    pub(crate) fn token() -> Token {
        Arc::new(|_| Ok("test-token".into()))
    }

    pub(crate) const PAID: (&str, &str) = ("200 OK", r#"{"ok":true,"balance_units":99000000}"#);

    #[test]
    fn a_charge_sends_only_the_count_and_a_fresh_operation() {
        let (base, seen) = relay(vec![PAID]);
        assert_eq!(
            pay_at(true, 1489, &base, &token()),
            Charge::Ok {
                balance_units: 99_000_000
            }
        );
        let body: serde_json::Value = serde_json::from_str(&seen.lock().unwrap()[0]).unwrap();
        assert_eq!(body["chars"], 1489);
        assert!(ulid::Ulid::from_string(body["operation"].as_str().unwrap()).is_ok());
        assert_eq!(body.as_object().unwrap().len(), 2, "only the count is sent");
    }

    #[test]
    fn ai_enabled_off_and_bad_counts_are_refused_without_a_request() {
        // Nothing listens here, so a request would answer Unavailable.
        let nowhere = "http://127.0.0.1:9";
        assert_eq!(pay_at(false, 10, nowhere, &token()), Charge::AiOff);
        assert_eq!(pay_at(true, 0, nowhere, &token()), Charge::Unavailable);
        assert_eq!(
            pay_at(true, MAX_CHARS + 1, nowhere, &token()),
            Charge::TooLong
        );
    }

    #[test]
    fn an_empty_balance_is_no_credits() {
        let (base, _) = relay(vec![(
            "402 Payment Required",
            r#"{"error":"insufficient_credits"}"#,
        )]);
        assert_eq!(pay_at(true, 10, &base, &token()), Charge::NoCredits);
    }

    #[test]
    fn an_account_with_no_verified_email_address_says_so_without_a_retry() {
        let (base, seen) = relay(vec![
            ("409 Conflict", r#"{"error":"verified_email_required"}"#),
            PAID,
        ]);
        let charge = pay_at(true, 10, &base, &token());
        assert_eq!(charge, Charge::VerifyEmail);
        assert_eq!(seen.lock().unwrap().len(), 1);
        // The name src/speech/macSpeaker.ts reads.
        assert_eq!(
            serde_json::to_value(charge).unwrap(),
            serde_json::json!({"status": "verify_email"})
        );
    }

    #[test]
    fn a_lost_answer_is_retried_once_with_the_same_operation() {
        let (base, seen) = relay(vec![("", ""), PAID]);
        assert!(matches!(
            pay_at(true, 2500, &base, &token()),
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
        let (base, seen) = relay(vec![("503 Service Unavailable", "{}"), PAID]);
        assert!(matches!(
            pay_at(true, 10, &base, &token()),
            Charge::Ok { .. }
        ));
        assert_eq!(seen.lock().unwrap().len(), 2);
        let (base, seen) = relay(vec![
            ("409 Conflict", r#"{"error":"operation_conflict"}"#),
            PAID,
        ]);
        assert_eq!(pay_at(true, 10, &base, &token()), Charge::Unavailable);
        assert_eq!(seen.lock().unwrap().len(), 1);
    }

    #[test]
    fn an_unreadable_answer_is_retried_with_the_same_operation() {
        let (base, seen) = relay(vec![("200 OK", r#"{"ok":tr"#), PAID]);
        assert!(matches!(
            pay_at(true, 10, &base, &token()),
            Charge::Ok { .. }
        ));
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 2);
        assert_eq!(seen[0], seen[1]);
    }

    #[test]
    fn an_odd_answer_or_no_sign_in_is_unavailable() {
        let (base, _) = relay(vec![("200 OK", r#"{"ok":false,"balance_units":0}"#)]);
        assert_eq!(pay_at(true, 10, &base, &token()), Charge::Unavailable);
        let signed_out: Token = Arc::new(|_| Err("signed out".into()));
        assert_eq!(pay_at(true, 10, &base, &signed_out), Charge::Unavailable);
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
