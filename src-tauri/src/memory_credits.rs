//! Funded Memory credentials are held only in RAM. The relay sees usage counts, never chat.
use crate::relay::Token;
use crate::sparkle::{conservative_seconds, Api, Followed, Http, LibraryApi, Turn};
use serde::Deserialize;
use std::time::{Duration, Instant};

const UNAVAILABLE: &str = "Memory is paused. Check your credits and try again shortly.";

#[derive(Deserialize)]
struct Allowance {
    operation: String,
    raw_key: String,
    seconds: u64,
    expires_in_ms: u64,
}

impl Allowance {
    fn deadline(
        &self,
        operation: &str,
        requested: u64,
        started: Instant,
    ) -> Result<Instant, String> {
        let deadline = started + Duration::from_millis(self.expires_in_ms.min(120_000));
        if self.operation != operation
            || self.seconds == 0
            || self.seconds > 2000
            || self.seconds > requested
            || self.expires_in_ms > 120_000
            || deadline <= Instant::now() + Duration::from_secs(30)
            || !(self.raw_key.starts_with("spk_live_") || self.raw_key.starts_with("spk_test_"))
            || self.raw_key.len() <= 9
            || self.raw_key.len() > 256
            || !self
                .raw_key
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        {
            return Err(UNAVAILABLE.into());
        }
        Ok(deadline)
    }
}

fn request(
    base: &str,
    token: &Token,
    path: &str,
    operation: &str,
    seconds: Option<u64>,
) -> Result<serde_json::Value, String> {
    // Reuse the credit reader's trusted-origin validation before obtaining a token.
    let url = crate::ai::endpoint_for(base, path)?;
    let token = token(base).map_err(|e| crate::relay::token_refusal(e, UNAVAILABLE))?;
    let response = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(if path.ends_with("/settle") {
            10
        } else {
            25
        }))
        .redirects(0)
        .build()
        .post(&url)
        .set("Authorization", &format!("Bearer {token}"))
        .send_json(serde_json::json!({ "operation": operation, "seconds": seconds }))
        .map_err(|e| {
            if crate::ai::refused_for_email(e) {
                crate::ai::VERIFY_EMAIL.to_string()
            } else {
                UNAVAILABLE.to_string()
            }
        })?;
    if response.status() != 200 {
        return Err(UNAVAILABLE.into());
    }
    serde_json::from_reader(std::io::Read::take(response.into_reader(), 128 * 1024))
        .map_err(|_| UNAVAILABLE.to_string())
}

pub struct Funded<'a> {
    base: String,
    token: Token,
    http: Http,
    allowance: Allowance,
    deadline: Instant,
    enabled: &'a dyn Fn() -> bool,
}

impl<'a> Funded<'a> {
    pub fn authorize(seconds: u64, enabled: &'a dyn Fn() -> bool) -> Result<Self, String> {
        Self::authorize_at(
            crate::relay::base(),
            crate::relay::clerk_token(),
            seconds,
            enabled,
        )
    }

    fn authorize_at(
        base: String,
        token: Token,
        seconds: u64,
        enabled: &'a dyn Fn() -> bool,
    ) -> Result<Self, String> {
        if !enabled() {
            return Err("AI Enabled is off on this Mac.".into());
        }
        let started = Instant::now();
        let operation = crate::store::new_id();
        let response = request(
            &base,
            &token,
            "/api/memory/authorize",
            &operation,
            Some(seconds),
        );
        let allowance: Allowance = match response
            .and_then(|body| serde_json::from_value(body).map_err(|_| UNAVAILABLE.to_string()))
        {
            Ok(allowance) => allowance,
            Err(message) => {
                // A lost response can still have opened a funded lease. Cancel the same operation,
                // rather than making a new nonce wait for its orphaned hold to expire.
                let _ = request(&base, &token, "/api/memory/settle", &operation, None);
                return Err(message);
            }
        };
        let deadline = match allowance.deadline(&operation, seconds, started) {
            Ok(deadline) => deadline,
            Err(message) => {
                let _ = request(&base, &token, "/api/memory/settle", &operation, None);
                return Err(message);
            }
        };
        Ok(Self {
            base,
            token,
            http: Http::new(allowance.raw_key.clone()),
            allowance,
            deadline,
            enabled,
        })
    }

    fn check(&self) -> Result<(), String> {
        if !(self.enabled)() {
            return Err("AI Enabled is off on this Mac.".into());
        }
        // Leave time for the last request to finish before the credential expires.
        if Instant::now() + Duration::from_secs(30) >= self.deadline {
            return Err(UNAVAILABLE.into());
        }
        Ok(())
    }

    pub fn missing(&self) -> Vec<String> {
        if self.check().is_err() {
            return Vec::new();
        }
        self.http
            .custom_moments_if(&|| self.check())
            .map(|d| crate::sparkle::missing_kinds(&d))
            .unwrap_or_default()
    }
}

impl Drop for Funded<'_> {
    fn drop(&mut self) {
        // The durable lease alarm retries settlement if this request or the app is lost.
        let _ = request(
            &self.base,
            &self.token,
            "/api/memory/settle",
            &self.allowance.operation,
            None,
        );
    }
}

/// The Sparkle credential one Memory read uses.
pub enum Credential<'a> {
    Funded(Funded<'a>),
    /// The person's own Sparkle key, saved in the Keychain by an earlier version.
    Own(Http),
}

impl Credential<'_> {
    pub fn api(&self) -> &dyn Api {
        match self {
            Credential::Funded(funded) => funded,
            Credential::Own(http) => http,
        }
    }

    /// Kinds Sparkle can't find for this credential's organization.
    pub fn missing(&self) -> Vec<String> {
        match self {
            Credential::Funded(funded) => funded.missing(),
            Credential::Own(http) => http
                .custom_moments()
                .map(|d| crate::sparkle::missing_kinds(&d))
                .unwrap_or_default(),
        }
    }
}

/// Credits first. When the relay issues no funded key (not set up there, an older relay, no
/// credits), the person's own saved Sparkle key, as before credits; without one, the relay's
/// reason. Never while AI is off.
pub fn credential<'a>(
    funded: Result<Funded<'a>, String>,
    enabled: &dyn Fn() -> bool,
    own_key: impl FnOnce() -> Result<Option<String>, String>,
) -> Result<Credential<'a>, String> {
    let message = match funded {
        Ok(funded) => return Ok(Credential::Funded(funded)),
        Err(message) => message,
    };
    if !enabled() {
        return Err(message);
    }
    match own_key() {
        Ok(Some(key)) => Ok(Credential::Own(Http::new(key))),
        Ok(None) => Err(message),
        Err(_) => Err(format!(
            "{message} Your saved Sparkle key couldn't be read from the Keychain."
        )),
    }
}

impl Api for Funded<'_> {
    fn uses_chat_metering(&self) -> bool {
        true
    }
    fn limit(&self, turns: &[Turn]) -> usize {
        affordable(turns, self.allowance.seconds)
    }
    fn open(&self, title: &str) -> Result<String, String> {
        self.check()?;
        self.http.open(title)
    }
    fn add(&self, id: &str, turns: &[Turn]) -> Result<(), String> {
        self.check()?;
        self.http.add(id, turns)
    }
    fn end(&self, id: &str) -> Result<(), String> {
        self.check()?;
        self.http.end(id)
    }
    fn follow(&self, id: &str, after: Option<&str>, wait: Duration) -> Result<Followed, String> {
        self.check()?;
        self.http.follow(id, after, wait)
    }
}

impl LibraryApi for Funded<'_> {
    fn open_library(&self) -> Result<String, String> {
        let defined = self.http.custom_moments_if(&|| self.check())?;
        if !crate::sparkle::is_live(&defined, "memory") {
            return Err("Sparkle hasn't enabled the Memory classifier for this account.".into());
        }
        self.check()?;
        self.http.open_library()
    }

    fn allows_library(&self, seconds: u64) -> bool {
        seconds <= self.allowance.seconds
    }
}

/// Chat is metered at ten words per second. Treat every character as a word to reserve
/// conservatively; settlement charges only Sparkle's authoritative measured seconds.
fn affordable(turns: &[Turn], seconds: u64) -> usize {
    let mut remaining = seconds;
    let prefix = turns
        .iter()
        .take_while(|turn| {
            let cost = conservative_seconds(&turn.text);
            if cost > remaining {
                return false;
            }
            remaining -= cost;
            true
        })
        .count();
    if seconds > 0 && prefix == 0 && !turns.is_empty() {
        1
    } else {
        prefix
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn allowance_uses_relative_monotonic_time_and_rejects_bad_receipts() {
        let started = Instant::now();
        let receipt = || Allowance {
            operation: "expected".into(),
            raw_key: "spk_test_synthetic".into(),
            seconds: 10,
            expires_in_ms: 90_000,
        };
        assert_eq!(
            receipt().deadline("expected", 10, started).unwrap(),
            started + Duration::from_secs(90)
        );
        for change in [0, 30_000, 120_001] {
            let mut value = receipt();
            value.expires_in_ms = change;
            assert!(value.deadline("expected", 10, started).is_err());
        }
        assert!(receipt().deadline("other", 10, started).is_err());
        assert!(receipt().deadline("expected", 9, started).is_err());
        let mut bad_key = receipt();
        bad_key.raw_key = "spk_test_bad/key".into();
        assert!(bad_key.deadline("expected", 10, started).is_err());
    }

    #[test]
    fn disabled_ai_refuses_authorization_and_every_data_request() {
        let disabled = || false;
        assert!(
            matches!(Funded::authorize(10, &disabled), Err(e) if e == "AI Enabled is off on this Mac.")
        );
        let funded = Funded {
            base: String::new(),
            token: std::sync::Arc::new(|_| Err("unused".into())),
            http: Http::new("test-only-credential".into()),
            allowance: Allowance {
                operation: "unused".into(),
                raw_key: "test-only-credential".into(),
                seconds: 10,
                expires_in_ms: 0,
            },
            deadline: Instant::now(),
            enabled: &disabled,
        };
        assert_eq!(
            funded.open("private title"),
            Err("AI Enabled is off on this Mac.".into())
        );
        assert_eq!(
            funded.add("unused", &[]),
            Err("AI Enabled is off on this Mac.".into())
        );
        assert!(
            matches!(funded.follow("unused", None, Duration::ZERO), Err(e) if e == "AI Enabled is off on this Mac.")
        );
        // No reservation exists in this synthetic gate test.
        std::mem::forget(funded);
    }

    #[test]
    fn funded_prefix_keeps_whole_turns_and_never_skips_an_unaffordable_one() {
        let t = |text: &str| Turn {
            id: text.into(),
            is_final: true,
            speaker: "s".into(),
            name: "s".into(),
            channel: "chat",
            start: 0.,
            end: 1.,
            text: text.into(),
        };
        let turns = [t("hello"), t("longer than ten characters"), t("x")];
        assert_eq!(affordable(&turns, 0), 0);
        assert_eq!(affordable(&turns, 3), 1);
        assert_eq!(
            affordable(&[t(&"x".repeat(8000))], 1),
            1,
            "the hard upstream cap, not a conservative estimate, decides whether a first line fits"
        );
        assert_eq!(affordable(&turns, 4), 2);
        assert_eq!(affordable(&turns, 5), 3);
    }
    /// A relay that answers every request with `status` and `body`; its base URL.
    fn relay_answering(
        status: &'static str,
        body: &'static str,
    ) -> (String, std::sync::Arc<std::sync::atomic::AtomicUsize>) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let authorize_hits = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let hits = std::sync::Arc::clone(&authorize_hits);
        std::thread::spawn(move || {
            for socket in listener.incoming().take(4) {
                let Ok(mut socket) = socket else { return };
                socket
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                // Read the headers and the small JSON body the client sends with them.
                let mut request = Vec::new();
                let mut buf = [0u8; 4096];
                while let Ok(n) = socket.read(&mut buf) {
                    request.extend_from_slice(&buf[..n]);
                    let text = String::from_utf8_lossy(&request);
                    if let Some(end) = text.find("\r\n\r\n") {
                        let length = text
                            .lines()
                            .find_map(|l| {
                                l.to_ascii_lowercase()
                                    .strip_prefix("content-length:")
                                    .map(|v| v.trim().parse::<usize>().unwrap_or(0))
                            })
                            .unwrap_or(0);
                        if request.len() >= end + 4 + length {
                            break;
                        }
                    }
                    if n == 0 {
                        break;
                    }
                }
                if String::from_utf8_lossy(&request).starts_with("POST /api/memory/authorize") {
                    hits.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                }
                let _ = write!(
                    socket,
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
            }
        });
        (base, authorize_hits)
    }

    fn signed_in() -> Token {
        std::sync::Arc::new(|_| Ok("test-token".into()))
    }

    fn own_key_used(status: &'static str, body: &'static str) -> bool {
        let on = || true;
        let (base, authorize_hits) = relay_answering(status, body);
        let funded = Funded::authorize_at(base, signed_in(), 10, &on);
        assert!(funded.is_err(), "{status} must not count as a funded key");
        assert_eq!(
            authorize_hits.load(std::sync::atomic::Ordering::SeqCst),
            1,
            "the relay was asked for a funded key"
        );
        let chosen = credential(funded, &on, || Ok(Some("own-test-key".into())));
        matches!(chosen, Ok(Credential::Own(_)))
    }

    #[test]
    fn a_library_read_needs_only_the_memory_kind_and_a_chat_read_names_the_rest() {
        let on = || true;
        // One answer for both the list of moments and the opened conversation.
        let funded = |body| {
            let (base, _) = relay_answering("200 OK", body);
            Funded {
                http: Http::at(&base, "test-only-credential".into()),
                base,
                token: signed_in(),
                allowance: Allowance {
                    operation: "unused".into(),
                    raw_key: "test-only-credential".into(),
                    seconds: 10,
                    expires_in_ms: 0,
                },
                deadline: Instant::now() + Duration::from_secs(100),
                enabled: &on,
            }
        };
        let only_memory = funded(
            r#"{"items":[{"name":"memory","status":"live"}],"conversation":{"id":"cnv_9","started_at":"2026-12-13T06:00:00Z"}}"#,
        );
        assert_eq!(only_memory.open_library(), Ok("cnv_9".into()));
        let missing = only_memory.missing();
        assert_eq!(missing.len(), 11);
        assert!(missing.contains(&"coding_rule".into()) && !missing.contains(&"memory".into()));
        let no_memory = funded(
            r#"{"items":[{"name":"gotcha","status":"live"},{"name":"memory","status":"draft"}],"conversation":{"id":"cnv_9","started_at":"2026-12-13T06:00:00Z"}}"#,
        );
        assert!(no_memory.open_library().is_err());
    }

    #[test]
    fn a_relay_without_the_partner_key_falls_back_to_the_persons_own_key() {
        assert!(own_key_used(
            "503 Service Unavailable",
            r#"{"error":"memory_not_configured"}"#
        ));
    }

    #[test]
    fn a_relay_without_the_route_falls_back_to_the_persons_own_key() {
        assert!(own_key_used("404 Not Found", r#"{"error":"not_found"}"#));
    }

    #[test]
    fn an_older_relays_answer_falls_back_to_the_persons_own_key() {
        assert!(own_key_used(
            "200 OK",
            r#"{"key":"spk_live_member","organization_id":"org_1"}"#
        ));
    }

    #[test]
    fn without_an_own_key_memory_stays_paused_with_the_relays_reason() {
        let on = || true;
        let refused = || Err::<Funded, String>(UNAVAILABLE.into());
        assert!(matches!(
            credential(refused(), &on, || Ok(None)),
            Err(message) if message == UNAVAILABLE
        ));
        assert!(matches!(
            credential(refused(), &on, || Err("Keychain read failed (-25293)".into())),
            Err(message) if message.starts_with(UNAVAILABLE) && message.ends_with("couldn't be read from the Keychain.") && !message.contains("-25293")
        ));
    }

    #[test]
    fn an_account_with_no_verified_email_address_says_so() {
        for (body, want) in [
            (
                r#"{"error":"verified_email_required"}"#,
                crate::ai::VERIFY_EMAIL,
            ),
            (r#"{"error":"memory_unavailable"}"#, UNAVAILABLE),
        ] {
            let (base, _) = relay_answering("409 Conflict", body);
            let funded = Funded::authorize_at(base, signed_in(), 10, &|| true);
            assert!(matches!(funded, Err(message) if message == want));
        }
    }

    #[test]
    fn ai_off_never_falls_back_to_the_own_key() {
        let off = || false;
        let refused = Err::<Funded, String>("AI Enabled is off on this Mac.".into());
        assert!(matches!(
            credential(refused, &off, || Ok(Some("own-test-key".into()))),
            Err(message) if message == "AI Enabled is off on this Mac."
        ));
    }
}
