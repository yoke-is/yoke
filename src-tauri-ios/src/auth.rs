//! Signing in to Yoke on the phone with Clerk: the OAuth 2.0 authorization-code grant
//! with PKCE, shown in iOS's sign-in sheet and redirected to an address only this app takes.
//! The refresh token lives in the Keychain; the access token only in memory.
//! Nothing here prints, and errors never carry a token or a response body.

use crate::store::Secret;
use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64;
use base64::Engine;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::time::{Duration, Instant};

const SCOPES: &str = "openid profile email offline_access user:org:read";
/// "1" in a build whose sign-in may end on yoke.is. Such a build is signed with the entitlement
/// that lets it claim that address (scripts/ios-project.sh), and Clerk must list the address:
/// without either, no sign-in on iOS 17.4 or newer finishes.
pub const HTTPS_CALLBACK: Option<&str> = option_env!("YOKE_IOS_HTTPS_CALLBACK");

/// Where Clerk sends the person back.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Callback {
    /// The app's own URL scheme (its bundle id), which another app could register too.
    Scheme,
    /// An address on yoke.is that iOS hands only to this app.
    Https,
}

impl Callback {
    /// `built`: this build's `HTTPS_CALLBACK`. `supported`: whether this iOS takes an https
    /// callback, asked only of a build that would use one. An iOS that can't say fails the sign-in
    /// rather than ending it at the scheme.
    pub fn pick<E>(
        built: Option<&str>,
        supported: impl FnOnce() -> Result<bool, E>,
    ) -> Result<Callback, E> {
        Ok(if built == Some("1") && supported()? {
            Callback::Https
        } else {
            Callback::Scheme
        })
    }

    pub fn url(self) -> &'static str {
        match self {
            Callback::Scheme => "is.yoke.ios://oauth/callback",
            Callback::Https => "https://yoke.is/signed-in/iphone",
        }
    }
}

/// Every sign-in opens this relay's sign-in page first, as the Mac's does: it gives an account
/// without a team its first one, and asks someone in several which to use, before resuming
/// Clerk's authorization. The page serves both of Yoke's Clerk instances.
pub const SIGN_IN_RELAY: &str = "https://yoke.is";
const HTTP_TIMEOUT: Duration = Duration::from_secs(20);
/// Refresh this long before the access token runs out.
const EARLY: Duration = Duration::from_secs(60);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AuthError {
    NotConfigured,
    SignedOut,
    Cancelled,
    Refused(String),
    Failed(String),
}

impl std::fmt::Display for AuthError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            AuthError::NotConfigured => write!(f, "Sign-in isn't set up in this build of Yoke."),
            AuthError::SignedOut => write!(f, "You're signed out. Log in again."),
            AuthError::Cancelled => write!(f, "Sign-in was cancelled."),
            AuthError::Refused(why) => write!(f, "Sign-in was refused: {why}"),
            AuthError::Failed(why) => write!(f, "Sign-in didn't finish: {why}"),
        }
    }
}

/// The Clerk instance (its Frontend API URL) and the public OAuth client's id.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Config {
    pub issuer: String,
    pub client_id: String,
}

impl Config {
    /// The issuer and client id this build was compiled with: both public, set by CI.
    pub fn built_in() -> Option<Config> {
        Config::from(
            option_env!("YOKE_CLERK_ISSUER"),
            option_env!("YOKE_CLERK_CLIENT_ID"),
        )
    }

    fn from(issuer: Option<&str>, client_id: Option<&str>) -> Option<Config> {
        let (issuer, client_id) = (issuer?.trim_end_matches('/'), client_id?);
        (issuer.starts_with("https://") && !client_id.is_empty()).then(|| Config {
            issuer: issuer.into(),
            client_id: client_id.into(),
        })
    }
}

/// One sign-in attempt: where it ends, and its secrets, the PKCE verifier and the state that must
/// come back.
pub struct Attempt {
    callback: Callback,
    verifier: String,
    state: String,
}

impl Attempt {
    pub fn new(callback: Callback) -> Attempt {
        Attempt {
            callback,
            verifier: random_b64(32),
            state: random_b64(16),
        }
    }

    /// The page the sign-in sheet opens: `relay`'s sign-in page, which resumes this attempt's
    /// authorization once the person is signed in.
    pub fn url(&self, cfg: &Config, relay: &str) -> String {
        format!(
            "{}/sign-in?resume={}",
            relay.trim_end_matches('/'),
            enc(&self.authorize(cfg))
        )
    }

    /// Clerk's authorize URL for this attempt.
    fn authorize(&self, cfg: &Config) -> String {
        format!(
            "{}/oauth/authorize?response_type=code&client_id={}&redirect_uri={}&scope={}&code_challenge={}&code_challenge_method=S256&state={}",
            cfg.issuer,
            enc(&cfg.client_id),
            enc(self.callback.url()),
            enc(SCOPES),
            B64.encode(Sha256::digest(self.verifier.as_bytes())),
            self.state
        )
    }

    /// The authorization code from the sheet's redirect, if it is this attempt's.
    pub fn code(&self, redirect: &str) -> Result<String, AuthError> {
        let query = redirect
            .strip_prefix(self.callback.url())
            .and_then(|rest| rest.strip_prefix('?'))
            .ok_or_else(|| AuthError::Failed("Clerk sent you back to the wrong place".into()))?;
        let param = |name: &str| {
            query
                .split('&')
                .filter_map(|kv| kv.split_once('='))
                .find(|(k, _)| *k == name)
                .map(|(_, v)| dec(v))
        };
        if param("state").as_deref() != Some(self.state.as_str()) {
            return Err(AuthError::Failed(
                "the answer was for another sign-in".into(),
            ));
        }
        if let Some(error) = param("error") {
            return Err(match error.as_str() {
                "access_denied" => AuthError::Cancelled,
                _ => AuthError::Refused(short(&error)),
            });
        }
        param("code")
            .filter(|c| !c.is_empty())
            .ok_or_else(|| AuthError::Failed("Clerk sent no code".into()))
    }
}

/// The signed-in person, for the phone's own display. The relay never trusts this.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Person {
    pub sub: String,
    pub name: String,
    pub email: String,
}

/// Where the refresh token is kept: its own Keychain item, apart from the pairing.
pub fn keychain() -> Box<dyn Secret> {
    Box::new(crate::store::Keychain {
        service: "is.yoke.ios",
        account: "clerk-refresh",
    })
}

#[derive(Deserialize)]
struct Tokens {
    access_token: String,
    expires_in: Option<u64>,
    refresh_token: Option<String>,
}

#[derive(Deserialize)]
struct UserInfo {
    sub: String,
    name: Option<String>,
    given_name: Option<String>,
    family_name: Option<String>,
    email: Option<String>,
}

/// The signed-in session: Clerk's endpoints, the vault, and the access token in memory.
pub struct Auth {
    cfg: Config,
    vault: Box<dyn Secret>,
    access: Option<(String, Instant)>,
    person: Option<Person>,
    http: ureq::Agent,
}

impl Auth {
    pub fn new(cfg: Config, vault: Box<dyn Secret>) -> Auth {
        Auth {
            cfg,
            vault,
            access: None,
            person: None,
            http: ureq::AgentBuilder::new()
                .timeout(HTTP_TIMEOUT)
                .redirects(0)
                .build(),
        }
    }

    pub fn config(&self) -> &Config {
        &self.cfg
    }

    /// Finish a sign-in: trade the sheet's code for tokens, keep the refresh token, read who it is.
    pub fn finish(&mut self, attempt: &Attempt, redirect: &str) -> Result<Person, AuthError> {
        let code = attempt.code(redirect)?;
        let tokens = self.token(&[
            ("grant_type", "authorization_code"),
            ("code", &code),
            ("redirect_uri", attempt.callback.url()),
            ("code_verifier", &attempt.verifier),
        ])?;
        if tokens.refresh_token.as_deref().unwrap_or("").is_empty() {
            // Without one the sign-in can't outlast this token, and an older one in the
            // Keychain would quietly bring back whoever signed in before.
            return Err(AuthError::Failed(
                "Clerk didn't grant a lasting sign-in".into(),
            ));
        }
        self.keep(tokens)?;
        self.person = None;
        self.person()?.ok_or(AuthError::SignedOut)
    }

    /// A current access token, refreshed through the Keychain's refresh token when needed.
    pub fn access_token(&mut self) -> Result<String, AuthError> {
        if let Some((token, until)) = &self.access {
            if Instant::now() + EARLY < *until {
                return Ok(token.clone());
            }
        }
        let refresh = self.refresh()?.ok_or(AuthError::SignedOut)?;
        match self.token(&[("grant_type", "refresh_token"), ("refresh_token", &refresh)]) {
            Ok(tokens) => {
                self.keep(tokens)?;
                Ok(self.access.as_ref().expect("just kept").0.clone())
            }
            Err(AuthError::Refused(code)) if code == "invalid_grant" => {
                // The refresh token is dead: forget it, so the app shows signed out.
                self.access = None;
                self.person = None;
                self.vault.delete().map_err(AuthError::Failed)?;
                Err(AuthError::SignedOut)
            }
            Err(e) => Err(e),
        }
    }

    /// Drop the access token held in memory, so the next one is fetched fresh.
    pub fn forget_access(&mut self) {
        self.access = None;
    }

    /// Who is signed in, read once from `/oauth/userinfo`; `None` when signed out.
    pub fn person(&mut self) -> Result<Option<Person>, AuthError> {
        if self.person.is_some() {
            return Ok(self.person.clone());
        }
        let token = match self.access_token() {
            Ok(t) => t,
            Err(AuthError::SignedOut) => return Ok(None),
            Err(e) => return Err(e),
        };
        let info: UserInfo = self
            .http
            .get(&format!("{}/oauth/userinfo", self.cfg.issuer))
            .set("Authorization", &format!("Bearer {token}"))
            .call()
            .map_err(why)?
            .into_json()
            .map_err(|_| AuthError::Failed("Clerk's answer wasn't readable".into()))?;
        let joined = [info.given_name, info.family_name]
            .into_iter()
            .flatten()
            .collect::<Vec<_>>()
            .join(" ");
        let name = info.name.filter(|n| !n.is_empty()).unwrap_or(joined);
        self.person = Some(Person {
            sub: info.sub,
            name,
            email: info.email.unwrap_or_default(),
        });
        Ok(self.person.clone())
    }

    /// `account` now goes by `name`: what `person` answers from here on, if it is still them.
    pub fn renamed(&mut self, account: &str, name: &str) {
        if let Some(p) = self.person.as_mut().filter(|p| p.sub == account) {
            p.name = name.into();
        }
    }

    /// Forget the session on this phone. Revoking at Clerk is best effort.
    pub fn sign_out(&mut self) -> Result<(), AuthError> {
        if let Ok(Some(refresh)) = self.refresh() {
            let _ = self
                .http
                .post(&format!("{}/oauth/token/revoke", self.cfg.issuer))
                .send_form(&[
                    ("token", refresh.as_str()),
                    ("client_id", self.cfg.client_id.as_str()),
                ]);
        }
        self.access = None;
        self.person = None;
        self.vault.delete().map_err(AuthError::Failed)
    }

    fn refresh(&self) -> Result<Option<String>, AuthError> {
        match self.vault.get().map_err(AuthError::Failed)? {
            None => Ok(None),
            Some(b) => String::from_utf8(b)
                .map(Some)
                .map_err(|_| AuthError::Failed("the saved sign-in couldn't be read".into())),
        }
    }

    fn token(&self, form: &[(&str, &str)]) -> Result<Tokens, AuthError> {
        let mut all = form.to_vec();
        all.push(("client_id", &self.cfg.client_id));
        self.http
            .post(&format!("{}/oauth/token", self.cfg.issuer))
            .send_form(&all)
            .map_err(why)?
            .into_json()
            .map_err(|_| AuthError::Failed("Clerk's answer wasn't readable".into()))
    }

    fn keep(&mut self, t: Tokens) -> Result<(), AuthError> {
        if let Some(refresh) = t.refresh_token.filter(|r| !r.is_empty()) {
            self.vault
                .set(refresh.as_bytes())
                .map_err(AuthError::Failed)?;
        }
        // No lifetime given: the token's own `exp`, else none (refreshed at its next use).
        let secs = t
            .expires_in
            .or_else(|| seconds_left(&t.access_token))
            .unwrap_or(0);
        self.access = Some((t.access_token, Instant::now() + Duration::from_secs(secs)));
        Ok(())
    }
}

/// The longest an access token is kept without asking Clerk again.
const LONGEST: u64 = 3600;

/// How long a JWT lasts, read without checking its signature: only to pace refreshes.
/// `exp - iat` needs no clock; without `iat`, `exp` against this phone's clock. Capped.
fn seconds_left(jwt: &str) -> Option<u64> {
    let payload = B64.decode(jwt.split('.').nth(1)?).ok()?;
    let claims = serde_json::from_slice::<serde_json::Value>(&payload).ok()?;
    let exp = claims.get("exp")?.as_u64()?;
    let from = match claims.get("iat").and_then(|v| v.as_u64()) {
        Some(iat) => iat,
        None => std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .ok()?
            .as_secs(),
    };
    Some(exp.saturating_sub(from).min(LONGEST))
}

/// A failed call, without its body (which can echo a token).
fn why(e: ureq::Error) -> AuthError {
    match e {
        ureq::Error::Status(400 | 401, r) => {
            let code = r
                .into_json::<serde_json::Value>()
                .ok()
                .and_then(|v| v.get("error").and_then(|e| e.as_str()).map(short))
                .unwrap_or_else(|| "invalid request".into());
            AuthError::Refused(code)
        }
        ureq::Error::Status(s, _) => AuthError::Failed(format!("Clerk answered {s}")),
        ureq::Error::Transport(_) => AuthError::Failed("couldn't reach Clerk".into()),
    }
}

/// An OAuth error code as given, cut short and limited to the characters codes use.
fn short(s: &str) -> String {
    s.chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_')
        .take(40)
        .collect()
}

fn random_b64(n: usize) -> String {
    let mut buf = vec![0u8; n];
    getrandom::getrandom(&mut buf).expect("system randomness");
    B64.encode(buf)
}

fn enc(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

fn dec(s: &str) -> String {
    let b = s.as_bytes();
    let (mut out, mut i) = (Vec::new(), 0);
    while i < b.len() {
        let hex = b
            .get(i + 1..i + 3)
            .and_then(|h| u8::from_str_radix(std::str::from_utf8(h).ok()?, 16).ok());
        match (b[i], hex) {
            (b'%', Some(v)) => {
                out.push(v);
                i += 2;
            }
            (b'+', _) => out.push(b' '),
            (c, _) => out.push(c),
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex};

    /// A Keychain stand-in the test can still read after handing it to `Auth`.
    #[derive(Clone, Default)]
    struct Memory(Arc<Mutex<Option<Vec<u8>>>>);
    impl Secret for Memory {
        fn get(&self) -> Result<Option<Vec<u8>>, String> {
            Ok(self.0.lock().unwrap().clone())
        }
        fn set(&self, v: &[u8]) -> Result<(), String> {
            *self.0.lock().unwrap() = Some(v.to_vec());
            Ok(())
        }
        fn delete(&self) -> Result<(), String> {
            *self.0.lock().unwrap() = None;
            Ok(())
        }
    }
    impl Memory {
        fn text(&self) -> Option<String> {
            self.get().unwrap().map(|b| String::from_utf8(b).unwrap())
        }
    }

    /// A fake Clerk on 127.0.0.1: answers each request with `answer(path, body)`, and logs them.
    fn clerk(
        answer: impl Fn(&str, &str) -> (u16, String) + Send + 'static,
    ) -> (Config, Arc<Mutex<Vec<String>>>) {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let log = Arc::new(Mutex::new(Vec::new()));
        let seen = log.clone();
        std::thread::spawn(move || {
            for s in l.incoming().flatten() {
                let mut r = BufReader::new(s.try_clone().unwrap());
                let mut line = String::new();
                r.read_line(&mut line).unwrap();
                let path = line.split(' ').nth(1).unwrap_or("").to_string();
                let mut len = 0;
                loop {
                    let mut h = String::new();
                    r.read_line(&mut h).unwrap();
                    if h.trim().is_empty() {
                        break;
                    }
                    if let Some(v) = h.to_ascii_lowercase().strip_prefix("content-length:") {
                        len = v.trim().parse().unwrap();
                    }
                }
                let mut body = vec![0; len];
                r.read_exact(&mut body).unwrap();
                let body = String::from_utf8(body).unwrap();
                seen.lock().unwrap().push(format!("{path} {body}"));
                let (status, text) = answer(&path, &body);
                let mut s = s;
                let _ = write!(
                    s,
                    "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{text}",
                    text.len()
                );
            }
        });
        // The fake is plain http; real configs must be https (checked in Config::from).
        let cfg = Config {
            issuer: format!("http://127.0.0.1:{port}"),
            client_id: "client-1".into(),
        };
        (cfg, log)
    }

    fn good(path: &str, body: &str) -> (u16, String) {
        match path {
            "/oauth/token" if body.contains("grant_type=authorization_code") => (
                200,
                r#"{"access_token":"at-1","expires_in":3600,"refresh_token":"rt-1"}"#.into(),
            ),
            "/oauth/token" => (
                200,
                r#"{"access_token":"at-2","expires_in":3600,"refresh_token":"rt-2"}"#.into(),
            ),
            "/oauth/userinfo" => (
                200,
                r#"{"sub":"user_1","given_name":"Jane","family_name":"Doe","email":"jane@example.com"}"#
                    .into(),
            ),
            _ => (404, "{}".into()),
        }
    }

    fn redirect(a: &Attempt, rest: &str) -> String {
        format!("{}?state={}&{rest}", a.callback.url(), enc(&a.state))
    }

    #[test]
    fn the_page_asks_for_a_pkce_code_back_at_the_apps_own_scheme() {
        let cfg = Config::from(Some("https://clerk.yoke.is/"), Some("abc")).unwrap();
        let a = Attempt::new(Callback::Scheme);
        let url = dec(a.url(&cfg, SIGN_IN_RELAY).split_once("?resume=").unwrap().1);
        assert!(url.starts_with(
            "https://clerk.yoke.is/oauth/authorize?response_type=code&client_id=abc&"
        ));
        assert!(url.contains("&redirect_uri=is.yoke.ios%3A%2F%2Foauth%2Fcallback&"));
        assert!(url.contains("&code_challenge_method=S256&"));
        assert!(!url.contains(&a.verifier), "only the challenge travels");
        assert!(url.ends_with(&format!("&state={}", a.state)));
    }

    #[test]
    fn every_sign_in_opens_the_relays_sign_in_page_first() {
        let cfg = Config::from(Some("https://clerk.yoke.is/"), Some("abc")).unwrap();
        let a = Attempt {
            callback: Callback::Scheme,
            verifier: "verifier-1".into(),
            state: "state-1".into(),
        };
        assert_eq!(SIGN_IN_RELAY, "https://yoke.is");
        // The address relay/test/relay.test.ts checks /sign-in accepts, with the challenge worked
        // out apart from this code (Python's hashlib and base64).
        assert_eq!(
            a.url(&cfg, "https://yoke.is/"),
            "https://yoke.is/sign-in?resume=https%3A%2F%2Fclerk.yoke.is%2Foauth%2Fauthorize%3Fresponse_type%3Dcode%26client_id%3Dabc%26redirect_uri%3Dis.yoke.ios%253A%252F%252Foauth%252Fcallback%26scope%3Dopenid%2520profile%2520email%2520offline_access%2520user%253Aorg%253Aread%26code_challenge%3DxTYRBLTDt1gS3-rw_3FBVafZ0iNg9bZYBbG8fRPvkEs%26code_challenge_method%3DS256%26state%3Dstate-1"
        );
    }

    #[test]
    fn only_a_build_made_for_it_on_an_ios_that_takes_it_ends_on_yoke_is() {
        let pick = |answer: Result<bool, &'static str>| Callback::pick(Some("1"), || answer);
        assert_eq!(pick(Ok(true)), Ok(Callback::Https));
        assert_eq!(pick(Ok(false)), Ok(Callback::Scheme));
        assert_eq!(pick(Err("no answer")), Err("no answer"));
        for built in [None, Some(""), Some("0")] {
            let asked = || -> Result<bool, &str> { panic!("this build never asks iOS") };
            assert_eq!(Callback::pick(built, asked), Ok(Callback::Scheme));
        }
    }

    #[test]
    fn a_sign_in_that_ends_on_yoke_is_uses_that_address_throughout() {
        let (cfg, log) = clerk(good);
        let a = Attempt::new(Callback::Https);
        let url = dec(a.url(&cfg, SIGN_IN_RELAY).split_once("?resume=").unwrap().1);
        assert!(url.contains("&redirect_uri=https%3A%2F%2Fyoke.is%2Fsigned-in%2Fiphone&"));
        let back = |to: &str, query: &str| format!("{to}?state={}&{query}", enc(&a.state));
        // An answer at the app's scheme, which another app could have sent, is refused.
        for elsewhere in [
            "is.yoke.ios://oauth/callback",
            "https://yoke.is/signed-in/iphone/x",
            "https://yoke.is.evil.example/signed-in/iphone",
        ] {
            assert!(matches!(
                a.code(&back(elsewhere, "code=c-1")),
                Err(AuthError::Failed(_))
            ));
        }
        let here = "https://yoke.is/signed-in/iphone";
        assert_eq!(
            a.code(&back(here, "error=access_denied")),
            Err(AuthError::Cancelled)
        );
        let vault = Memory::default();
        let mut auth = Auth::new(cfg, Box::new(vault.clone()));
        auth.finish(&a, &back(here, "code=c-1")).unwrap();
        assert_eq!(vault.text().as_deref(), Some("rt-1"));
        assert!(log.lock().unwrap()[0]
            .contains("redirect_uri=https%3A%2F%2Fyoke.is%2Fsigned-in%2Fiphone"));
    }

    #[test]
    fn a_build_without_https_clerk_settings_is_not_set_up() {
        assert_eq!(Config::from(None, Some("abc")), None);
        assert_eq!(Config::from(Some("https://clerk.yoke.is"), None), None);
        assert_eq!(
            Config::from(Some("http://clerk.yoke.is"), Some("abc")),
            None
        );
        assert_eq!(Config::from(Some("https://clerk.yoke.is"), Some("")), None);
    }

    #[test]
    fn only_this_attempts_redirect_gives_a_code() {
        let a = Attempt::new(Callback::Scheme);
        assert_eq!(a.code(&redirect(&a, "code=c-1")), Ok("c-1".into()));
        let other = Attempt::new(Callback::Scheme);
        assert!(matches!(
            a.code(&redirect(&other, "code=c-1")),
            Err(AuthError::Failed(_))
        ));
        assert!(matches!(
            a.code(&format!(
                "https://evil.example/oauth/callback?state={}&code=c",
                a.state
            )),
            Err(AuthError::Failed(_))
        ));
        assert_eq!(
            a.code(&redirect(&a, "error=access_denied")),
            Err(AuthError::Cancelled)
        );
        assert_eq!(
            a.code(&redirect(&a, "error=invalid_scope%3Cb%3E")),
            Err(AuthError::Refused("invalid_scopeb".into()))
        );
        assert!(matches!(
            a.code(&redirect(&a, "code=")),
            Err(AuthError::Failed(_))
        ));
    }

    #[test]
    fn signing_in_keeps_only_the_refresh_token_and_reads_who_it_is() {
        let (cfg, log) = clerk(good);
        let vault = Memory::default();
        let mut auth = Auth::new(cfg, Box::new(vault.clone()));
        let a = Attempt::new(Callback::Scheme);
        let person = auth.finish(&a, &redirect(&a, "code=c-1")).unwrap();
        assert_eq!(
            person,
            Person {
                sub: "user_1".into(),
                name: "Jane Doe".into(),
                email: "jane@example.com".into()
            }
        );
        assert_eq!(vault.text().as_deref(), Some("rt-1"));
        let log = log.lock().unwrap().clone();
        assert!(log[0].starts_with("/oauth/token "));
        assert!(log[0].contains(&format!("code_verifier={}", enc(&a.verifier))));
        assert!(log[0].contains("redirect_uri=is.yoke.ios%3A%2F%2Foauth%2Fcallback"));
        assert!(log[0].contains("client_id=client-1"));
        assert_eq!(
            auth.access_token().unwrap(),
            "at-1",
            "still fresh: no second call"
        );
        assert_eq!(log.len(), 2);
    }

    #[test]
    fn a_relaunch_refreshes_from_the_keychain_and_a_dead_token_signs_out() {
        let (cfg, log) = clerk(good);
        let vault = Memory::default();
        vault.set(b"rt-1").unwrap();
        let mut auth = Auth::new(cfg, Box::new(vault.clone()));
        assert_eq!(auth.person().unwrap().unwrap().name, "Jane Doe");
        assert_eq!(vault.text().as_deref(), Some("rt-2"), "rotated");
        assert!(log.lock().unwrap()[0].contains("grant_type=refresh_token"));

        let (cfg, _) = clerk(|_, _| (400, r#"{"error":"invalid_grant"}"#.into()));
        let mut auth = Auth::new(cfg, Box::new(vault.clone()));
        assert_eq!(auth.person(), Ok(None));
        assert_eq!(vault.text(), None);
    }

    #[test]
    fn only_a_dead_refresh_token_signs_out_and_other_refusals_keep_it() {
        let vault = Memory::default();
        vault.set(b"rt-1").unwrap();
        let (cfg, _) = clerk(|_, _| (401, r#"{"error":"invalid_client"}"#.into()));
        let mut auth = Auth::new(cfg, Box::new(vault.clone()));
        assert_eq!(
            auth.access_token(),
            Err(AuthError::Refused("invalid_client".into()))
        );
        assert_eq!(vault.text().as_deref(), Some("rt-1"));
    }

    #[test]
    fn a_sign_in_without_a_refresh_token_keeps_nothing_and_says_so() {
        let (cfg, _) = clerk(|path, _| match path {
            "/oauth/token" => (200, r#"{"access_token":"at-new"}"#.into()),
            _ => good(path, ""),
        });
        let vault = Memory::default();
        vault.set(b"rt-someone-else").unwrap();
        let mut auth = Auth::new(cfg, Box::new(vault.clone()));
        let a = Attempt::new(Callback::Scheme);
        assert!(matches!(
            auth.finish(&a, &redirect(&a, "code=c-1")),
            Err(AuthError::Failed(_))
        ));
        assert_eq!(vault.text().as_deref(), Some("rt-someone-else"));
    }

    fn jwt(exp_from_now: i64) -> String {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64;
        let claims = format!(r#"{{"sub":"user_1","exp":{}}}"#, now + exp_from_now);
        format!("e30.{}.sig", B64.encode(claims))
    }

    #[test]
    fn a_tokens_lifetime_comes_from_its_own_claims_and_is_capped() {
        let t = |claims: &str| format!("e30.{}.sig", B64.encode(claims));
        assert_eq!(seconds_left(&t(r#"{"iat":1000,"exp":1060}"#)), Some(60));
        assert_eq!(
            seconds_left(&t(r#"{"iat":1000,"exp":999999}"#)),
            Some(LONGEST)
        );
        assert_eq!(seconds_left(&jwt(10 * 86400)), Some(LONGEST));
        assert_eq!(seconds_left(&t(r#"{"sub":"u"}"#)), None);
        assert_eq!(seconds_left("not.base64!.x"), None);
    }

    #[test]
    fn without_expires_in_the_tokens_own_expiry_paces_refreshes() {
        for (at, refreshes) in [(jwt(3600), 1), (jwt(30), 2), ("opaque".to_string(), 2)] {
            let body = format!(r#"{{"access_token":"{at}","refresh_token":"rt-2"}}"#);
            let (cfg, log) = clerk(move |path, _| match path {
                "/oauth/token" => (200, body.clone()),
                _ => (404, "{}".into()),
            });
            let vault = Memory::default();
            vault.set(b"rt-1").unwrap();
            let mut auth = Auth::new(cfg, Box::new(vault));
            auth.access_token().unwrap();
            auth.access_token().unwrap();
            assert_eq!(log.lock().unwrap().len(), refreshes, "{at}");
        }
    }

    #[test]
    fn signed_out_until_there_is_a_refresh_token() {
        let (cfg, log) = clerk(good);
        let mut auth = Auth::new(cfg, Box::new(Memory::default()));
        assert_eq!(auth.person(), Ok(None));
        assert_eq!(auth.access_token(), Err(AuthError::SignedOut));
        assert_eq!(
            AuthError::SignedOut.to_string(),
            "You're signed out. Log in again."
        );
        assert!(log.lock().unwrap().is_empty());
    }

    #[test]
    fn a_new_name_shows_only_for_the_account_it_was_saved_on() {
        let (cfg, _) = clerk(good);
        let vault = Memory::default();
        vault.set(b"rt-0").unwrap();
        let mut auth = Auth::new(cfg, Box::new(vault));
        assert_eq!(auth.person().unwrap().unwrap().name, "Jane Doe");
        auth.renamed("user_2", "Someone Else");
        assert_eq!(auth.person().unwrap().unwrap().name, "Jane Doe");
        auth.renamed("user_1", "Jane Roe");
        assert_eq!(auth.person().unwrap().unwrap().name, "Jane Roe");
    }

    #[test]
    fn signing_out_forgets_the_token_even_when_clerk_is_down() {
        let (cfg, _) = clerk(|_, _| (503, "{}".into()));
        let vault = Memory::default();
        vault.set(b"rt-1").unwrap();
        let mut auth = Auth::new(cfg, Box::new(vault.clone()));
        auth.sign_out().unwrap();
        assert_eq!(vault.text(), None);
    }

    #[test]
    fn errors_never_carry_what_clerk_sent() {
        let (cfg, _) = clerk(|_, _| {
            (
                401,
                r#"{"error":"invalid_client","token":"rt-secret"}"#.into(),
            )
        });
        let vault = Memory::default();
        vault.set(b"rt-secret").unwrap();
        let mut auth = Auth::new(cfg, Box::new(vault));
        let a = Attempt::new(Callback::Scheme);
        let e = auth.finish(&a, &redirect(&a, "code=c")).unwrap_err();
        assert_eq!(e, AuthError::Refused("invalid_client".into()));
        assert!(!e.to_string().contains("rt-secret"));
    }
}
