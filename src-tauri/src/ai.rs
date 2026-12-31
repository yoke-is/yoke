//! Credit-based AI availability: a local preference and the signed-in person's relay balance.
//! A failed balance read never invents free credits or authorizes metered work.
use serde::{Deserialize, Serialize};
use std::time::Duration;

pub const UNITS_PER_CREDIT: u64 = 1_000_000;
/// Shown when the relay won't start a credit account because it has no verified email address.
pub(crate) const VERIFY_EMAIL: &str =
    "To use credits, verify your email address in Settings, under Credits.";
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Status {
    pub enabled: bool,
    pub active: bool,
    pub balance_units: Option<u64>,
    pub units_per_credit: u64,
    pub problem: Option<String>,
    /// Where to verify the account's email address, when that is what credits wait for.
    pub verify_email_url: Option<String>,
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
            verify_email_url: None,
        }
    }
}

pub(crate) fn endpoint(base: &str) -> Result<String, String> {
    endpoint_for(base, "/api/credits")
}

pub(crate) fn endpoint_for(base: &str, path: &str) -> Result<String, String> {
    let invalid = || "Credits are unavailable. Try again shortly.".to_string();
    let url = tauri::Url::parse(base).map_err(|_| invalid())?;
    let local_test = cfg!(test) && url.scheme() == "http" && url.host_str() == Some("127.0.0.1");
    if (!local_test
        && (url.scheme() != "https" || !crate::relay::trusted(base, &crate::relay::base())))
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(invalid());
    }
    Ok(format!("{}{path}", base.trim_end_matches('/')))
}

/// Whether the relay refused a request because the account has no verified email address
/// (`noVerifiedEmail` in `relay/src/creditAccount.ts`).
pub(crate) fn needs_verified_email(status: u16, error: Option<&str>) -> bool {
    (status, error) == (409, Some("verified_email_required"))
}

/// As `needs_verified_email`, for a request that failed; reads the answer's code from its body.
pub(crate) fn refused_for_email(error: ureq::Error) -> bool {
    let ureq::Error::Status(status, response) = error else {
        return false;
    };
    let reader = std::io::Read::take(response.into_reader(), 4 * 1024);
    let body: serde_json::Value = serde_json::from_reader(reader).unwrap_or_default();
    needs_verified_email(status, body["error"].as_str())
}

pub fn status(enabled: bool) -> Status {
    status_at(enabled, &crate::relay::base(), &crate::relay::clerk_token())
}

fn status_at(enabled: bool, base: &str, token: &crate::relay::Token) -> Status {
    let mut status = Status::from_balance(enabled, balance(base, token));
    if status.problem.as_deref() == Some(VERIFY_EMAIL) {
        status.verify_email_url = endpoint_for(base, "/sign-in/verify-email").ok();
    }
    status
}

fn balance(base: &str, token: &crate::relay::Token) -> Result<u64, String> {
    let endpoint = endpoint(base)?;
    let token = token(base).map_err(|e| {
        crate::relay::token_refusal(e, "Sign up or log in to Yoke to see your credits.")
    })?;
    let response = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(5))
        .redirects(0)
        .build()
        .get(&endpoint)
        .set("Authorization", &format!("Bearer {token}"))
        .call()
        .map_err(|e| {
            if refused_for_email(e) {
                VERIFY_EMAIL.to_string()
            } else {
                "Credits are unavailable. Try again shortly.".to_string()
            }
        })?;
    if response.status() != 200 {
        return Err("Credits are unavailable. Try again shortly.".into());
    }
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
            // On macOS an accepted socket inherits the listener's non-blocking mode, where a
            // read before the client has written fails at once and the timeout never applies.
            socket.set_nonblocking(false).unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            // The request may arrive in several reads; these GETs end with their headers.
            let mut request = Vec::new();
            let mut chunk = [0; 4096];
            while !request.windows(4).any(|w| w == b"\r\n\r\n") {
                let n = socket.read(&mut chunk).unwrap();
                assert!(n > 0, "the client closed before finishing its request");
                request.extend_from_slice(&chunk[..n]);
            }
            check(std::str::from_utf8(&request).unwrap());
            socket.write_all(response.as_bytes()).unwrap();
        });
        base
    }

    #[test]
    fn the_fake_server_waits_for_a_request_that_arrives_late_and_in_pieces() {
        let (seen, request) = std::sync::mpsc::channel();
        let base = serve("200 OK", "ok", move |r| seen.send(r.to_string()).unwrap());
        let mut client = std::net::TcpStream::connect(base.trim_start_matches("http://")).unwrap();
        client
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        std::thread::sleep(Duration::from_millis(200));
        client.write_all(b"GET /api/credits HTTP/1.1\r\n").unwrap();
        std::thread::sleep(Duration::from_millis(200));
        client
            .write_all(b"Authorization: Bearer t\r\n\r\n")
            .unwrap();
        let mut reply = String::new();
        let _ = client.read_to_string(&mut reply);
        assert!(reply.ends_with("\r\n\r\nok"), "reply: {reply:?}");
        assert_eq!(
            request.recv_timeout(Duration::from_secs(5)).unwrap(),
            "GET /api/credits HTTP/1.1\r\nAuthorization: Bearer t\r\n\r\n"
        );
    }

    #[test]
    fn rejects_untrusted_or_insecure_relays_before_asking_for_a_token() {
        let token: crate::relay::Token =
            Arc::new(|_| panic!("must validate before reading a token"));
        for base in [
            "https://untrusted.example",
            "http://untrusted.example",
            "file:///tmp/credits",
            "https://name:password@yoke.is",
            "https://yoke.is?redirect=elsewhere",
        ] {
            assert!(balance(base, &token).is_err());
        }
        assert_eq!(
            endpoint("https://yoke.is").unwrap(),
            "https://yoke.is/api/credits"
        );
    }

    fn test_token() -> crate::relay::Token {
        Arc::new(|_| Ok("test-only-token".into()))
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
    fn says_to_verify_an_email_address_when_the_account_has_none() {
        let base = serve(
            "409 Conflict",
            r#"{"error":"verified_email_required"}"#,
            |_| {},
        );
        let status = status_at(true, &base, &test_token());
        assert_eq!(status.problem.as_deref(), Some(VERIFY_EMAIL));
        assert_eq!(
            status.verify_email_url,
            Some(format!("{base}/sign-in/verify-email"))
        );
        let base = serve("503 Service Unavailable", "{}", |_| {});
        assert_eq!(status_at(true, &base, &test_token()).verify_email_url, None);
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
            (
                "302 Found",
                r#"{"balance_units":100000000,"units_per_credit":1000000}"#,
            ),
        ] {
            let base = serve(code, body, |_| {});
            let error = balance(&base, &test_token()).unwrap_err();
            assert!(!error.contains("private"));
            assert!(!error.contains("token"));
        }
        let base = serve("409 Conflict", r#"{"error":"another"}"#, |_| {});
        assert_eq!(
            balance(&base, &test_token()),
            Err("Credits are unavailable. Try again shortly.".into())
        );
        let missing: crate::relay::Token = Arc::new(|_| Err("private-token-error".into()));
        assert_eq!(
            balance("http://127.0.0.1:1", &missing),
            Err("Sign up or log in to Yoke to see your credits.".into())
        );
    }
}
