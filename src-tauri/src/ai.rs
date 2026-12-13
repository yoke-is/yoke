//! Credit-based AI availability: a local preference and the signed-in person's relay balance.
//! A failed balance read never invents free credits or authorizes metered work.
use serde::{Deserialize, Serialize};
use std::time::Duration;

pub const UNITS_PER_CREDIT: u64 = 1_000_000;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Status {
    pub enabled: bool,
    pub active: bool,
    pub balance_units: Option<u64>,
    pub units_per_credit: u64,
    pub problem: Option<String>,
}

#[derive(Deserialize)]
struct Balance {
    balance_units: u64,
    units_per_credit: u64,
}

impl Status {
    pub fn from_balance(enabled: bool, balance: Result<u64, String>) -> Self {
        let (balance_units, problem) = match balance {
            Ok(n) => (Some(n), None),
            Err(message) => (None, Some(message)),
        };
        Self {
            enabled,
            active: enabled && balance_units.is_some_and(|n| n > 0),
            balance_units,
            units_per_credit: UNITS_PER_CREDIT,
            problem,
        }
    }
}

pub fn status(enabled: bool) -> Status {
    Status::from_balance(
        enabled,
        balance(&crate::relay::base(), &crate::relay::clerk_token()),
    )
}

fn balance(base: &str, token: &crate::relay::Token) -> Result<u64, String> {
    let token = token().map_err(|_| "Sign in to Yoke to see your credits.".to_string())?;
    let response = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(5))
        .redirects(0)
        .build()
        .get(&format!("{}/api/credits", base.trim_end_matches('/')))
        .set("Authorization", &format!("Bearer {token}"))
        .call()
        .map_err(|_| "Credits are unavailable. Try again shortly.".to_string())?;
    let reader = std::io::Read::take(response.into_reader(), 128 * 1024);
    let balance: Balance = serde_json::from_reader(reader)
        .map_err(|_| "Credits are unavailable. Try again shortly.".to_string())?;
    if balance.units_per_credit != UNITS_PER_CREDIT || balance.balance_units > MAX_SAFE_INTEGER {
        return Err("Credits are unavailable. Try again shortly.".into());
    }
    Ok(balance.balance_units)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::Arc;

    #[test]
    fn zero_pauses_and_added_credits_resume_only_when_the_preference_is_on() {
        let zero = Status::from_balance(true, Ok(0));
        assert!(zero.enabled);
        assert!(!zero.active);
        assert!(Status::from_balance(true, Ok(50_000)).active);
        assert!(!Status::from_balance(false, Ok(100_000_000)).active);
        let unknown = Status::from_balance(true, Err("offline".into()));
        assert!(!unknown.active);
        assert_eq!(unknown.balance_units, None);
    }

    fn serve(code: &str, body: &str, check: impl FnOnce(&str) + Send + 'static) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let response = format!(
            "HTTP/1.1 {code}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        std::thread::spawn(move || {
            let deadline = std::time::Instant::now() + Duration::from_secs(5);
            let mut socket = loop {
                match listener.accept() {
                    Ok((s, _)) => break s,
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        assert!(std::time::Instant::now() < deadline);
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    Err(e) => panic!("{e}"),
                }
            };
            socket
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut request = [0; 4096];
            let n = socket.read(&mut request).unwrap();
            check(std::str::from_utf8(&request[..n]).unwrap());
            socket.write_all(response.as_bytes()).unwrap();
        });
        base
    }

    fn test_token() -> crate::relay::Token {
        Arc::new(|| Ok("test-only-token".into()))
    }

    #[test]
    fn reads_the_signed_in_persons_balance_without_returning_the_token() {
        let base = serve(
            "200 OK",
            r#"{"balance_units":99500000,"units_per_credit":1000000}"#,
            |request| {
                assert!(request.starts_with("GET /api/credits HTTP/1.1"));
                assert!(request
                    .to_lowercase()
                    .contains("authorization: bearer test-only-token"));
            },
        );
        assert_eq!(balance(&base, &test_token()), Ok(99_500_000));
    }

    #[test]
    fn rejects_bad_units_and_unreadable_or_refused_balances_without_echoing_bodies() {
        for (code, body) in [
            ("200 OK", r#"{"balance_units":100,"units_per_credit":100}"#),
            (
                "200 OK",
                r#"{"balance_units":-1,"units_per_credit":1000000}"#,
            ),
            (
                "200 OK",
                r#"{"balance_units":9007199254740992,"units_per_credit":1000000}"#,
            ),
            ("200 OK", "private-upstream-body"),
            ("401 Unauthorized", "private-upstream-body"),
            ("302 Found", "private-upstream-body"),
        ] {
            let base = serve(code, body, |_| {});
            let error = balance(&base, &test_token()).unwrap_err();
            assert!(!error.contains("private"));
            assert!(!error.contains("token"));
        }
        let missing: crate::relay::Token = Arc::new(|| Err("private-token-error".into()));
        assert_eq!(
            balance("http://127.0.0.1:1", &missing),
            Err("Sign in to Yoke to see your credits.".into())
        );
    }
}
