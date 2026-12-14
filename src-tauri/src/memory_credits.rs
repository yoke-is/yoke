//! Funded Memory credentials are held only in RAM. The relay sees usage counts, never chat.
use crate::sparkle::{Api, Followed, Http, Turn};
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

fn request(path: &str, operation: &str, seconds: Option<u64>) -> Result<serde_json::Value, String> {
    let base = crate::relay::base();
    // Reuse the credit reader's trusted-origin validation before obtaining a token.
    let url = crate::ai::endpoint_for(&base, path)?;
    let token = crate::relay::clerk_token()().map_err(|_| UNAVAILABLE.to_string())?;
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
        .map_err(|_| UNAVAILABLE.to_string())?;
    if response.status() != 200 {
        return Err(UNAVAILABLE.into());
    }
    serde_json::from_reader(std::io::Read::take(response.into_reader(), 128 * 1024))
        .map_err(|_| UNAVAILABLE.to_string())
}

pub struct Funded<'a> {
    http: Http,
    allowance: Allowance,
    deadline: Instant,
    enabled: &'a dyn Fn() -> bool,
}

impl<'a> Funded<'a> {
    pub fn authorize(seconds: u64, enabled: &'a dyn Fn() -> bool) -> Result<Self, String> {
        if !enabled() {
            return Err("AI Enabled is off on this Mac.".into());
        }
        let started = Instant::now();
        let operation = crate::store::new_id();
        let response = request("/api/memory/authorize", &operation, Some(seconds));
        let allowance: Allowance = match response
            .and_then(|body| serde_json::from_value(body).map_err(|_| UNAVAILABLE.to_string()))
        {
            Ok(allowance) => allowance,
            Err(message) => {
                // A lost response can still have opened a funded lease. Cancel the same operation,
                // rather than making a new nonce wait for its orphaned hold to expire.
                let _ = request("/api/memory/settle", &operation, None);
                return Err(message);
            }
        };
        let deadline = match allowance.deadline(&operation, seconds, started) {
            Ok(deadline) => deadline,
            Err(message) => {
                let _ = request("/api/memory/settle", &operation, None);
                return Err(message);
            }
        };
        Ok(Self {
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
        let _ = request("/api/memory/settle", &self.allowance.operation, None);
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
    fn follow(&self, id: &str, after: Option<&str>, wait: Duration) -> Result<Followed, String> {
        self.check()?;
        self.http.follow(id, after, wait)
    }
}

/// Chat is metered at ten words per second. Treat every character as a word to reserve
/// conservatively; settlement charges only Sparkle's authoritative measured seconds.
fn affordable(turns: &[Turn], seconds: u64) -> usize {
    let mut remaining = seconds;
    let prefix = turns
        .iter()
        .take_while(|turn| {
            let cost = (turn.text.chars().count() as u64).div_ceil(10).max(1);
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
}
