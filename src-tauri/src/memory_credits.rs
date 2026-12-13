//! Funded Memory credentials are held only in RAM. The relay sees usage counts, never chat.
use crate::sparkle::{Api, Followed, Http, Turn};
use serde::Deserialize;
use std::time::Duration;

const UNAVAILABLE: &str = "Memory is paused. Check your credits and try again shortly.";

#[derive(Deserialize)]
struct Allowance {
    operation: String,
    raw_key: String,
    seconds: u64,
    expires_at: u64,
}

fn request(path: &str, operation: &str) -> Result<serde_json::Value, String> {
    let base = crate::relay::base();
    // Reuse the credit reader's trusted-origin validation before obtaining a token.
    let url = crate::ai::endpoint(&base)?.replace("/api/credits", path);
    let token = crate::relay::clerk_token()().map_err(|_| UNAVAILABLE.to_string())?;
    let response = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(25))
        .redirects(0)
        .build()
        .post(&url)
        .set("Authorization", &format!("Bearer {token}"))
        .send_json(serde_json::json!({ "operation": operation }))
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
    enabled: &'a dyn Fn() -> bool,
}

impl<'a> Funded<'a> {
    pub fn authorize(enabled: &'a dyn Fn() -> bool) -> Result<Self, String> {
        if !enabled() {
            return Err("AI Enabled is off on this Mac.".into());
        }
        let operation = crate::store::new_id();
        let allowance: Allowance =
            serde_json::from_value(request("/api/memory/authorize", &operation)?)
                .map_err(|_| UNAVAILABLE.to_string())?;
        let now = crate::chat::now_ms();
        if allowance.operation != operation
            || allowance.seconds == 0
            || allowance.seconds > 2000
            || allowance.expires_at <= now
            || allowance.expires_at > now.saturating_add(120_000)
            || !(allowance.raw_key.starts_with("spk_live_")
                || allowance.raw_key.starts_with("spk_test_"))
            || allowance.raw_key.len() > 256
        {
            let _ = request("/api/memory/settle", &operation);
            return Err(UNAVAILABLE.into());
        }
        Ok(Self {
            http: Http::new(allowance.raw_key.clone()),
            allowance,
            enabled,
        })
    }

    fn check(&self) -> Result<(), String> {
        if !(self.enabled)() {
            return Err("AI Enabled is off on this Mac.".into());
        }
        // Leave time for the last request to finish before the credential expires.
        if crate::chat::now_ms().saturating_add(30_000) >= self.allowance.expires_at {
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
        let _ = request("/api/memory/settle", &self.allowance.operation);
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
    turns
        .iter()
        .take_while(|turn| {
            let cost = (turn.text.chars().count() as u64).div_ceil(10).max(1);
            if cost > remaining {
                return false;
            }
            remaining -= cost;
            true
        })
        .count()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn disabled_ai_refuses_authorization_and_every_data_request() {
        let disabled = || false;
        assert!(
            matches!(Funded::authorize(&disabled), Err(e) if e == "AI Enabled is off on this Mac.")
        );
        let funded = Funded {
            http: Http::new("test-only-credential".into()),
            allowance: Allowance {
                operation: "unused".into(),
                raw_key: "test-only-credential".into(),
                seconds: 10,
                expires_at: 0,
            },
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
        assert_eq!(affordable(&turns, 4), 2);
        assert_eq!(affordable(&turns, 5), 3);
    }
}
