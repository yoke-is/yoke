//! Signing in to Yoke with Clerk: the OAuth 2.0 authorization-code grant with PKCE,
//! through the system browser and a one-shot loopback listener on 127.0.0.1 (RFC 8252).
//! The refresh token lives in the macOS Keychain; the access token only in memory.
//! Nothing here prints, and errors never carry a token or a response body.

use crate::yoke_account::Profile;
use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64;
use base64::Engine;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io::{BufRead, BufReader, Read as _, Write};
use std::net::{TcpListener, TcpStream};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

const SCOPES: &str = "openid profile email offline_access user:org:read";
pub(crate) const OPEN_YOKE_URL: &str = "yoke://open";
/// How long a browser tab can sit before sign-in gives up on it.
const SIGN_IN_WAIT: Duration = Duration::from_secs(300);

/// What a deletion says when the Keychain kept the deleted account's sign-in: Clerk refuses
/// that token now, and the next use of it forgets it here.
const FORGET_FAILED: &str =
    "Yoke couldn't remove its saved sign-in from this Mac; it is dropped the next time Yoke uses it.";

/// How a refusal to send the sign-in to a server it isn't for begins; the server's address follows.
pub const NOT_COVERED: &str = "This Mac's sign-in isn't for ";

/// What a confirmation says when someone else signed in after it opened.
const ACCOUNT_CHANGED: &str = "A different account is signed in now. Close this and try again.";

/// Who this Mac knows is signed in, without asking Clerk.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LocalUser {
    SignedOut,
    Known(String),
    /// A saved session whose person this launch hasn't loaded yet.
    Unresolved,
}

impl LocalUser {
    /// Refused unless this is known to be `expected`.
    fn is(&self, expected: &str) -> Result<(), AuthError> {
        match self {
            LocalUser::Known(id) if id == expected => Ok(()),
            LocalUser::SignedOut => Err(AuthError::SignedOut),
            _ => Err(AuthError::Account(ACCOUNT_CHANGED.into())),
        }
    }
}

/// What a saved session that no longer works reads as; the window asks the person to sign in again.
pub const SIGNED_OUT: &str = "signed out; sign in again";
/// How `Failed` begins when Clerk didn't answer, or answered with a failure of its own.
const CLERK_UNREACHABLE: &str = "couldn't reach Clerk";
const CLERK_ANSWERED: &str = "Clerk answered";

/// Whether `error`, an `AuthError` in words, says Clerk was down: the saved sign-in may be fine.
pub fn clerk_down(error: &str) -> bool {
    [CLERK_UNREACHABLE, CLERK_ANSWERED]
        .iter()
        .any(|why| error.starts_with(&AuthError::Failed(why.to_string()).to_string()))
}
/// Sign out when the Keychain won't let go of the saved sign-in.
pub const SIGN_OUT_KEPT: &str =
    "The Keychain kept your saved sign-in, so you're still signed in on this Mac. Try Sign out again.";
pub const REMOVE_KEPT: &str =
    "The Keychain kept your saved sign-in, so you're still signed in on this Mac. Try Remove this Mac again.";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AuthError {
    NotConfigured(String),
    SignedOut,
    Refused(String),
    Cancelled,
    Failed(String),
    /// An account action that failed, in words already fit to show the person.
    Account(String),
    /// A server this sign-in doesn't belong to: its token isn't sent there.
    NotCovered(String),
}

impl std::fmt::Display for AuthError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            AuthError::NotConfigured(why) => write!(f, "{NOT_SET_UP}: {why}"),
            AuthError::SignedOut => f.write_str(SIGNED_OUT),
            AuthError::Refused(why) => write!(f, "sign-in refused: {why}"),
            AuthError::Cancelled => write!(f, "sign-in cancelled"),
            AuthError::Failed(why) => write!(f, "sign-in failed: {why}"),
            AuthError::Account(why) => f.write_str(why),
            AuthError::NotCovered(server) => {
                let server = origin(server);
                let server = server.as_deref().unwrap_or("that address");
                let instead = if crate::relay::KNOWN_RELAYS.contains(&server) {
                    "This needs Yoke's own sign-in."
                } else {
                    "Choose that server in Settings → Server, or use yoke.is."
                };
                write!(
                    f,
                    "{NOT_COVERED}{server}, so Yoke doesn't send it there. {instead}"
                )
            }
        }
    }
}

const NOT_SET_UP: &str = "Yoke sign-in isn't set up";

/// Why there is no access token, as far as what the person can do about it differs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NoToken {
    SignedOut,
    /// The sign-in isn't for the server asked; the error's own words name it.
    NotCovered,
    /// This build has no sign-in settings.
    NotSetUp,
    /// The sign-in couldn't be read from the Keychain or saved there.
    Keychain,
    /// Clerk couldn't be reached, or gave no usable answer.
    Unchecked,
}

/// Which `NoToken` an `access_token` error's words say.
pub fn no_token(error: &str) -> NoToken {
    if error == SIGNED_OUT {
        NoToken::SignedOut
    } else if error.starts_with(NOT_COVERED) {
        NoToken::NotCovered
    } else if error.starts_with(NOT_SET_UP) {
        NoToken::NotSetUp
    } else if error.contains("Keychain") {
        NoToken::Keychain
    } else {
        NoToken::Unchecked
    }
}

/// The Clerk instance (its Frontend API URL) and the public OAuth client's id.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Config {
    pub issuer: String,
    pub client_id: String,
}

impl Config {
    /// `YOKE_CLERK_ISSUER` and `YOKE_CLERK_CLIENT_ID`, else the values this build was
    /// compiled with (release builds get them from CI), else `clerk.json` in the
    /// installed app's data folder, which only a dev build reads: a file left from
    /// testing would otherwise keep a release on another Clerk instance.
    pub fn load() -> Result<Config, AuthError> {
        let file = crate::store::Store::app_dir().join("clerk.json");
        Config::from_sources(|k| std::env::var(k).ok(), &file, built_in())
    }

    fn from_sources(
        env: impl Fn(&str) -> Option<String>,
        file: &Path,
        built: Option<Config>,
    ) -> Result<Config, AuthError> {
        let cfg = match (env("YOKE_CLERK_ISSUER"), env("YOKE_CLERK_CLIENT_ID"), built) {
            (Some(issuer), Some(client_id), _) => Config { issuer, client_id },
            (Some(_), None, _) | (None, Some(_), _) => {
                return Err(AuthError::NotConfigured(
                    "set both YOKE_CLERK_ISSUER and YOKE_CLERK_CLIENT_ID, or neither".into(),
                ))
            }
            (_, _, Some(built)) => built,
            (None, None, None) => {
                let text = std::fs::read_to_string(file).map_err(|_| {
                    AuthError::NotConfigured(format!(
                        "set YOKE_CLERK_ISSUER and YOKE_CLERK_CLIENT_ID, or write {}",
                        file.display()
                    ))
                })?;
                serde_json::from_str(&text)
                    .map_err(|e| AuthError::NotConfigured(format!("{}: {e}", file.display())))?
            }
        };
        let issuer = cfg.issuer.trim_end_matches('/').to_string();
        if !issuer.starts_with("https://") && !issuer.starts_with("http://127.0.0.1:") {
            return Err(AuthError::NotConfigured(
                "the issuer must be an https URL".into(),
            ));
        }
        Ok(Config {
            issuer,
            client_id: cfg.client_id,
        })
    }
}

/// Whether `cfg` is the sign-in this build was compiled with (`built`): Yoke's own.
fn yokes_own(cfg: &Config, built: Option<Config>) -> bool {
    built.is_some_and(|b| same_issuer(&b.issuer, &cfg.issuer) && b.client_id == cfg.client_id)
}

/// Whether `issuer` is the one Yoke's own sign-in uses: the one this build has, or the one
/// `YOKE_CLERK_*` or `clerk.json` set up. A server chosen in Settings may not name it, so a
/// token from it never goes there.
pub(crate) fn yokes_issuer(issuer: &str) -> bool {
    // Tests never read the app's own clerk.json.
    let set_up = if cfg!(test) {
        Config::from_sources(|k| std::env::var(k).ok(), Path::new(""), None)
    } else {
        Config::load()
    };
    (built_in().into_iter().chain(set_up.ok())).any(|c| same_issuer(&c.issuer, issuer))
}

/// An address as its scheme, host and port only, the port only when it isn't the scheme's
/// default; `None` when it isn't such an address.
fn origin(s: &str) -> Option<String> {
    let u = tauri::Url::parse(s.trim()).ok()?;
    let host = u.host_str()?;
    Some(match u.port() {
        Some(port) => format!("{}://{host}:{port}", u.scheme()),
        None => format!("{}://{host}", u.scheme()),
    })
}

/// Whether two issuer addresses name one issuer: the same origin and path, whatever the case
/// of the host, a default port or a trailing slash. One with user info, a query or a fragment
/// matches nothing.
fn same_issuer(a: &str, b: &str) -> bool {
    let key = |s: &str| -> Option<String> {
        let u = tauri::Url::parse(s.trim()).ok()?;
        let plain = u.username().is_empty() && u.password().is_none();
        if !plain || u.query().is_some() || u.fragment().is_some() {
            return None;
        }
        Some(format!("{}{}", origin(s)?, u.path().trim_end_matches('/')))
    };
    matches!((key(a), key(b)), (Some(a), Some(b)) if a == b)
}

/// Which sign-in a saved refresh token came from, kept beside it. `token` is the start of
/// the token's SHA-256, so a token another version saved later isn't taken for this one.
#[derive(Serialize, Deserialize)]
struct Bound {
    issuer: String,
    client_id: String,
    token: String,
}

fn fingerprint(token: &str) -> String {
    Sha256::digest(token.as_bytes())[..8]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// The servers a sign-in's tokens may go to. Yoke's own sign-in goes only to Yoke's servers. Another
/// sign-in (from `YOKE_CLERK_*` or `clerk.json`) goes to the server `YOKE_RELAY` names, which is the
/// one it was set up for, or, with no other server named, to Yoke's (a development sign-in).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Servers {
    Yokes,
    Only(String),
}

fn server_name(s: &str) -> String {
    s.trim_end_matches('/').to_ascii_lowercase()
}

impl Servers {
    /// What `cfg`'s sign-in covers when this app is pointed at `relay` (`relay::base`).
    pub(crate) fn for_config(cfg: &Config, relay: &str) -> Servers {
        Servers::of(yokes_own(cfg, built_in()), Some(relay))
    }

    pub(crate) fn of(own: bool, relay: Option<&str>) -> Servers {
        match relay.map(server_name) {
            Some(r) if !own && !crate::relay::KNOWN_RELAYS.contains(&r.as_str()) => {
                Servers::Only(r)
            }
            _ => Servers::Yokes,
        }
    }

    pub(crate) fn covers(&self, server: &str) -> bool {
        let server = server_name(server);
        match self {
            Servers::Yokes => crate::relay::KNOWN_RELAYS.contains(&server.as_str()),
            Servers::Only(only) => server == *only,
        }
    }
}

/// The issuer and client id this build was compiled with, if any: both public.
fn built_in() -> Option<Config> {
    match (
        option_env!("YOKE_CLERK_ISSUER"),
        option_env!("YOKE_CLERK_CLIENT_ID"),
    ) {
        (Some(issuer), Some(client_id)) if !issuer.is_empty() && !client_id.is_empty() => {
            Some(Config {
                issuer: issuer.into(),
                client_id: client_id.into(),
            })
        }
        _ => None,
    }
}

/// Where the refresh token is kept between launches.
pub trait Vault: Send {
    fn get(&self) -> Result<Option<String>, String>;
    fn set(&self, token: &str) -> Result<(), String>;
    /// Clears the token and its label.
    fn clear(&self) -> Result<(), String>;
    /// Which sign-in the token is for (`Bound`, as JSON), kept apart from the token so a
    /// version that reads only the token still reads it. A vault without one has none.
    fn label(&self) -> Result<Option<String>, String> {
        Ok(None)
    }
    fn set_label(&self, _label: &str) -> Result<(), String> {
        Err("this vault keeps no label".into())
    }
}

/// A generic password in the login Keychain, written from Yoke's own process, so the
/// item's access list trusts the signed app and any other program reading it gets a prompt.
pub struct Keychain {
    pub service: String,
    /// The item's account: `refresh` for Yoke's own sign-in, `refresh:<address>` for a server's.
    pub account: String,
}

impl Keychain {
    /// Where the label of `account`'s token is kept: `refresh-for` beside Yoke's own `refresh`,
    /// `refresh-for:<address>` beside a server's, a name no server's token item can have.
    fn label_account(&self) -> String {
        self.account.replacen("refresh", "refresh-for", 1)
    }
}

const NOT_TEXT: &str = "the Keychain item isn't text";

fn keychain_failed(what: &str, code: impl std::fmt::Display) -> String {
    format!("Keychain {what} failed ({code})")
}

impl Vault for Keychain {
    fn get(&self) -> Result<Option<String>, String> {
        match crate::keychain::get(&self.service, &self.account) {
            Ok(Some(bytes)) => String::from_utf8(bytes)
                .map(Some)
                .map_err(|_| NOT_TEXT.into()),
            Ok(None) => Ok(None),
            Err(code) => Err(keychain_failed("read", code)),
        }
    }
    fn set(&self, token: &str) -> Result<(), String> {
        if token.is_empty() {
            return self.clear();
        }
        crate::keychain::set(&self.service, &self.account, token.as_bytes())
            .map_err(|code| keychain_failed("write", code))
    }
    fn clear(&self) -> Result<(), String> {
        crate::keychain::delete(&self.service, &self.account)
            .map_err(|code| keychain_failed("delete", code))?;
        // A label left behind names no token: its fingerprint matches none saved after.
        let _ = crate::keychain::delete(&self.service, &self.label_account());
        Ok(())
    }
    fn label(&self) -> Result<Option<String>, String> {
        match crate::keychain::get(&self.service, &self.label_account()) {
            Ok(bytes) => Ok(bytes.and_then(|b| String::from_utf8(b).ok())),
            Err(code) => Err(keychain_failed("read", code)),
        }
    }
    fn set_label(&self, label: &str) -> Result<(), String> {
        crate::keychain::set(&self.service, &self.label_account(), label.as_bytes())
            .map_err(|code| keychain_failed("write", code))
    }
}

/// The signed-in person, for the app's own display. The relay never trusts this.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Person {
    pub user_id: String,
    pub name: String,
    pub email: String,
    /// Clerk says this account proved it holds `email`.
    #[serde(skip)]
    pub email_verified: bool,
    /// Where their photo is: `None` without one, or until `read_profile` has asked.
    pub photo: Option<String>,
    /// The `org_…` id of the org picked at consent: what rooms are created under.
    pub org: Option<String>,
    /// That org's name, for display. Clerk puts names in the token only when two or more
    /// orgs were granted (`granted_orgs`), so with one org this is `None`.
    pub org_name: Option<String>,
    /// Their Clerk username, which others in a project see when the account has no name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
}

struct Access {
    token: String,
    /// Wall-clock, since `Instant` stands still while the Mac sleeps.
    renew_at: SystemTime,
}

#[derive(Deserialize)]
struct TokenResponse {
    access_token: String,
    expires_in: Option<u64>,
    refresh_token: Option<String>,
}

pub struct Auth {
    cfg: Config,
    vault: Box<dyn Vault>,
    http: ureq::Agent,
    access: Option<Access>,
    person: Option<Person>,
    /// The room relay, asked for an org's name the token leaves out; `None` asks no one.
    relay: Option<String>,
    /// Whether this is the sign-in the build was made with (`yokes_own`).
    own: bool,
    /// The fingerprint of a saved token taken on `own` alone that Clerk refused: left saved, as it
    /// may be another sign-in's, and not sent again until the next launch.
    refused: Option<String>,
    /// The servers this sign-in's tokens may go to.
    servers: Servers,
    /// Whether a browser sign-in may go through the relay's own sign-in page; a chosen server's
    /// goes straight to its Clerk, the domain the person confirmed.
    pages: bool,
    /// The time now; a test moves it.
    clock: fn() -> SystemTime,
    /// Waits between tries of a Clerk call; a test watches it instead of sleeping.
    pause: Box<dyn Fn(Duration) + Send>,
}

impl Auth {
    pub fn new(cfg: Config, vault: Box<dyn Vault>) -> Auth {
        Auth::built_with(cfg, vault, built_in())
    }

    /// `new`, in a build compiled with the sign-in `built`.
    fn built_with(cfg: Config, vault: Box<dyn Vault>, built: Option<Config>) -> Auth {
        let http = ureq::AgentBuilder::new()
            .timeout(Duration::from_secs(15))
            .redirects(0)
            .build();
        Auth {
            vault,
            http,
            access: None,
            person: None,
            // Tests never reach the real relay; one that wants a relay sets its own.
            relay: (!cfg!(test)).then(crate::relay::own_base),
            own: yokes_own(&cfg, built),
            refused: None,
            // Tests decide servers from Yoke's own relay, whatever YOKE_RELAY the shell sets.
            servers: Servers::for_config(
                &cfg,
                &if cfg!(test) {
                    crate::relay::DEFAULT_RELAY.to_string()
                } else {
                    crate::relay::own_base()
                },
            ),
            pages: true,
            cfg,
            clock: SystemTime::now,
            pause: Box::new(std::thread::sleep),
        }
    }

    /// The sign-in `c` confirmed for its server, whose tokens go only there.
    pub(crate) fn for_choice(c: &crate::server::Choice, vault: Box<dyn Vault>) -> Auth {
        let cfg = Config {
            issuer: c.issuer.clone(),
            client_id: c.client_id.clone(),
        };
        Auth {
            relay: (!cfg!(test)).then(|| c.address.clone()),
            servers: Servers::Only(server_name(&c.address)),
            pages: false,
            ..Auth::new(cfg, vault)
        }
    }

    /// Sends one Clerk call, again after each of `waits` when the connection failed before the
    /// request went out (connect, DNS or the TLS handshake), so Clerk never saw it and a
    /// one-time code is still unspent. On a busy Mac or a slow network a handshake can run
    /// out of time: macOS reports that as `Resource temporarily unavailable (os error 35)`.
    /// Only a sign-in passes waits: other calls run again at the next ask, and what needs a
    /// token waits behind the one in progress.
    fn send(
        &self,
        waits: &[Duration],
        call: impl Fn() -> Result<ureq::Response, Box<ureq::Error>>,
    ) -> Result<ureq::Response, AuthError> {
        let mut waits = waits.iter();
        loop {
            match call() {
                Err(e)
                    if matches!(&*e, ureq::Error::Transport(t) if matches!(
                        t.kind(),
                        ureq::ErrorKind::ConnectionFailed | ureq::ErrorKind::Dns
                    )) =>
                {
                    match waits.next() {
                        Some(&wait) => (self.pause)(wait),
                        None => return Err(why(*e)),
                    }
                }
                r => return r.map_err(|e| why(*e)),
            }
        }
    }

    /// Browser sign-in: `open` shows the authorize URL; gives up after `wait`, or once `cancel` is set.
    pub fn sign_in(
        &mut self,
        open: impl FnOnce(&str) -> Result<(), String>,
        wait: Duration,
        cancel: &AtomicBool,
    ) -> Result<Person, AuthError> {
        let done = (self.relay.as_deref())
            .filter(|r| self.servers.covers(r))
            .map(signed_in_page);
        let grant = authorize(&self.cfg, open, wait, cancel, done.as_deref())?;
        self.exchange(grant)
    }

    fn exchange(
        &mut self,
        (code, verifier, redirect): (String, String, String),
    ) -> Result<Person, AuthError> {
        let form = [
            ("grant_type", "authorization_code"),
            ("code", code.as_str()),
            ("redirect_uri", redirect.as_str()),
            ("client_id", self.cfg.client_id.as_str()),
            ("code_verifier", verifier.as_str()),
        ];
        let tokens = self.token_call(&CLERK_RETRY_WAITS, &form)?;
        self.person = None;
        self.adopt(tokens)?;
        self.read_person(&CLERK_RETRY_WAITS)?
            .ok_or(AuthError::SignedOut)
    }

    /// A current access token for `server`, refused unless this sign-in is that server's.
    pub fn token_for(&mut self, server: &str) -> Result<String, AuthError> {
        self.check(server)?;
        self.access_token()
    }

    /// Refuses `server` when this sign-in isn't for it. Account actions call it first, on
    /// purpose: a server the sign-in isn't for is refused before any sign-in or Clerk work.
    fn check(&self, server: &str) -> Result<(), AuthError> {
        if self.servers.covers(server) {
            Ok(())
        } else {
            Err(AuthError::NotCovered(
                server.trim_end_matches('/').to_string(),
            ))
        }
    }

    /// The saved refresh token, only when it is this sign-in's: its label, or for one saved
    /// before labels the token itself, names both this issuer and this client. Clerk's refresh
    /// tokens name neither, so Yoke's own sign-in also takes one that nothing says is another's:
    /// what every version before labels saved, which would otherwise sign the person out on an
    /// update. Any other is left saved and unused, so nothing of it goes to a sign-in it isn't for.
    fn saved(&self) -> Result<Option<String>, AuthError> {
        Ok(self.saved_and_named()?.map(|(rt, _)| rt))
    }

    /// `saved`, and whether its label or the token itself names this sign-in.
    fn saved_and_named(&self) -> Result<Option<(String, bool)>, AuthError> {
        let Some(rt) = self.vault.get().map_err(AuthError::Failed)? else {
            return Ok(None);
        };
        let issued_here = |issuer: &str| same_issuer(issuer, &self.cfg.issuer);
        let this_client = |client: &str| client == self.cfg.client_id;
        let label = (self.vault.label().map_err(AuthError::Failed)?)
            .and_then(|l| serde_json::from_str::<Bound>(&l).ok());
        let labelled = |b: &Bound| issued_here(&b.issuer) && this_client(&b.client_id);
        let print = fingerprint(&rt);
        let (mine, named) = match &label {
            Some(b) if b.token == print => (labelled(b), true),
            // No label, or one for a token an older version has replaced since.
            _ => {
                let c = claims(&rt).unwrap_or_default();
                let issuer = c.get("iss").and_then(|v| v.as_str()).map(issued_here);
                let client = (c.get("client_id").or_else(|| c.get("azp")))
                    .and_then(|v| v.as_str())
                    .map(this_client);
                match (issuer, client) {
                    (Some(false), _) | (_, Some(false)) => (false, true),
                    (Some(true), Some(true)) => (true, true),
                    _ => {
                        let free = label.as_ref().is_none_or(labelled);
                        let tried = self.refused.as_ref() == Some(&print);
                        (self.own && free && !tried, false)
                    }
                }
            }
        };
        Ok(mine.then_some((rt, named)))
    }

    /// A current access token, refreshed when it is within five minutes of expiring. Only for
    /// Clerk itself: a token for a server comes from `token_for`.
    fn access_token(&mut self) -> Result<String, AuthError> {
        if let Some(a) = &self.access {
            if (self.clock)() < a.renew_at {
                return Ok(a.token.clone());
            }
        }
        let (refresh, named) = self.saved_and_named()?.ok_or(AuthError::SignedOut)?;
        let form = [
            ("grant_type", "refresh_token"),
            ("refresh_token", refresh.as_str()),
            ("client_id", self.cfg.client_id.as_str()),
        ];
        match self.token_call(&[], &form) {
            Ok(tokens) => self.adopt(tokens),
            Err(AuthError::Refused(e)) if e == "invalid_grant" => {
                // Clerk ended the session, so it is gone here too. A saved sign-in the Keychain
                // keeps is refused the same way at the next launch.
                if named {
                    let _ = self.forget();
                } else {
                    self.refused = Some(fingerprint(&refresh));
                }
                self.access = None;
                self.person = None;
                Err(AuthError::SignedOut)
            }
            Err(e) => Err(e),
        }
    }

    /// Who is signed in, read once from `/oauth/userinfo`; `None` when signed out.
    pub fn person(&mut self) -> Result<Option<Person>, AuthError> {
        self.read_person(&[])
    }

    fn read_person(&mut self, waits: &[Duration]) -> Result<Option<Person>, AuthError> {
        if self.person.is_none() {
            let token = match self.access_token() {
                Err(AuthError::SignedOut) => return Ok(None),
                t => t?,
            };
            #[derive(Deserialize)]
            struct Info {
                sub: String,
                name: Option<String>,
                given_name: Option<String>,
                family_name: Option<String>,
                email: Option<String>,
                email_verified: Option<bool>,
                preferred_username: Option<String>,
            }
            let url = format!("{}/oauth/userinfo", self.cfg.issuer);
            let info: Info = self
                .send(waits, || {
                    self.http
                        .get(&url)
                        .set("Authorization", &format!("Bearer {token}"))
                        .call()
                        .map_err(Box::new)
                })?
                .into_json()
                .map_err(|_| AuthError::Failed("unreadable profile".into()))?;
            let parts = [info.given_name, info.family_name]
                .into_iter()
                .flatten()
                .collect::<Vec<_>>()
                .join(" ");
            let name = info.name.filter(|n| !n.trim().is_empty()).unwrap_or(parts);
            let org = org_claim(&token);
            let org_name = org.as_deref().and_then(|id| {
                org_name(&token, id).or_else(|| self.org_name_from_relay(&token, id))
            });
            self.person = Some(Person {
                user_id: info.sub,
                name,
                email: info.email.unwrap_or_default(),
                email_verified: info.email_verified == Some(true),
                photo: None,
                org,
                org_name,
                username: info.preferred_username.filter(|u| !u.trim().is_empty()),
            });
        }
        Ok(self.person.clone())
    }

    /// Who is signed in, from what this Mac already knows: never a network call or a token
    /// refresh, so it is cheap enough to ask on every Memory read.
    pub fn local_user(&self) -> Result<LocalUser, AuthError> {
        if let Some(p) = &self.person {
            return Ok(LocalUser::Known(p.user_id.clone()));
        }
        // A token from this launch names its subject even after it is due for renewal.
        if let Some(sub) = self.access.as_ref().and_then(|a| sub_claim(&a.token)) {
            return Ok(LocalUser::Known(sub));
        }
        Ok(match self.saved()? {
            Some(_) => LocalUser::Unresolved,
            None => LocalUser::SignedOut,
        })
    }

    /// The signed-in person, refused when it is no longer the one a confirmation was shown for.
    /// Account actions run entirely under the auth lock, network calls included: nothing can
    /// sign someone else in between this check and forgetting the session. Other auth calls
    /// and Memory writes wait for the action, which the person is watching finish.
    fn confirm(&mut self, expected: &str) -> Result<Person, AuthError> {
        let person = self.person()?.ok_or(AuthError::SignedOut)?;
        if person.user_id != expected {
            return Err(AuthError::Account(ACCOUNT_CHANGED.into()));
        }
        Ok(person)
    }

    /// Remove this Mac: `clear` this person's local Memory, then sign out here. Other Macs
    /// keep their own sessions. A failed `clear` leaves the person signed in, to retry.
    pub fn remove_mac(
        &mut self,
        expected: &str,
        clear: impl FnOnce(&str) -> Result<(), String>,
    ) -> Result<(), AuthError> {
        let person = self.confirm(expected)?;
        clear(&person.user_id).map_err(AuthError::Account)?;
        // As in `sign_out`: while the Keychain keeps the saved sign-in, the session stays whole
        // and isn't revoked. Once it is gone, Clerk being unreachable keeps nobody signed in.
        let saved = self.saved().ok().flatten();
        if self.forget().is_err() {
            return Err(AuthError::Account(REMOVE_KEPT.into()));
        }
        if let Some(rt) = saved {
            let _ = self.revoke(&rt);
        }
        Ok(())
    }

    /// Delete the account: `delete` asks the relay with a current token, and only once it
    /// succeeds is this person's local Memory cleared and the session forgotten. A failed
    /// `delete` changes nothing here, so the same person can try again.
    pub fn delete_account(
        &mut self,
        expected: &str,
        server: &str,
        delete: impl FnOnce(&str, &str) -> Result<(), String>,
        clear: impl FnOnce(&str) -> Result<(), String>,
    ) -> Result<(), AuthError> {
        self.check(server)?;
        let person = self.confirm(expected)?;
        let token = self.token_for(server)?;
        delete(server, &token).map_err(AuthError::Account)?;
        let cleared = clear(&person.user_id);
        // The account is gone, so its session is too, whatever happened to the local files.
        // Whatever fails from here on, the person hears first that the account is gone.
        let forgot = self.forget();
        self.access = None;
        self.person = None;
        let mut left = Vec::new();
        if let Err(e) = cleared {
            left.push(e);
        }
        if forgot.is_err() {
            left.push(FORGET_FAILED.to_string());
        }
        if left.is_empty() {
            Ok(())
        } else {
            Err(AuthError::Account(format!(
                "Your account was deleted. {}",
                left.join(" ")
            )))
        }
    }

    /// A current token of `expected`'s for `server`, refused once someone else is signed in.
    pub fn token_of(&mut self, expected: &str, server: &str) -> Result<String, AuthError> {
        self.check(server)?;
        self.confirm(expected)?;
        self.token_for(server)
    }

    /// `expected` changed their own name or photo and Clerk now holds `kept`, which is who they are
    /// here from now on. Refused, like any account action, once someone else is signed in.
    pub fn edited(&mut self, expected: &str, kept: Profile) -> Result<Person, AuthError> {
        let mut person = self.confirm(expected)?;
        // Empty is someone who never set a name: they keep showing as they did.
        if !kept.name.is_empty() {
            person.name = kept.name;
        }
        person.photo = kept.photo;
        self.person = Some(person.clone());
        Ok(person)
    }

    /// Clerk, asked about the person this Mac knew as `before`, holds `kept`. Taken in like an edit,
    /// except when they have saved one since they were asked about: that is newer, so it stays.
    pub fn found(&mut self, before: &Person, kept: Profile) -> Result<Person, AuthError> {
        let now = self.confirm(&before.user_id)?;
        if now != *before {
            return Ok(now);
        }
        self.edited(&before.user_id, kept)
    }

    /// [`Auth::sign_out`], only while `expected` is who this Mac knows is signed in, so someone
    /// who signed in after a confirmation opened isn't signed out by it. Asks Clerk nothing.
    pub fn sign_out_as(&mut self, expected: &str) -> Result<(), AuthError> {
        if self.local_user()? != LocalUser::Known(expected.into()) {
            return Err(AuthError::Account(ACCOUNT_CHANGED.into()));
        }
        self.sign_out()
    }

    /// Forget the saved sign-in here, then revoke it at Clerk; Clerk being unreachable doesn't
    /// keep anyone signed in. While the Keychain keeps the saved sign-in, nothing changes: the
    /// session is still whole, so it isn't revoked either and "still signed in" stays true.
    pub fn sign_out(&mut self) -> Result<(), AuthError> {
        // A read the Keychain refuses only skips the revoke: clearing may still work.
        let saved = self.saved().ok().flatten();
        if self.vault.clear().is_err() {
            return Err(AuthError::Account(SIGN_OUT_KEPT.into()));
        }
        self.access = None;
        self.person = None;
        match saved {
            Some(rt) => self.revoke(&rt),
            None => Ok(()),
        }
    }

    fn revoke(&self, rt: &str) -> Result<(), AuthError> {
        self.http
            .post(&format!("{}/oauth/token/revoke", self.cfg.issuer))
            .send_form(&[
                ("token", rt),
                ("token_type_hint", "refresh_token"),
                ("client_id", self.cfg.client_id.as_str()),
            ])
            .map(|_| ())
            .map_err(why)
    }

    /// Clear the saved sign-in, then drop the session from memory. A Keychain that keeps it
    /// leaves the session in memory too, so the window doesn't show signed out while the next
    /// launch would sign back in.
    fn forget(&mut self) -> Result<(), AuthError> {
        self.vault.clear().map_err(AuthError::Failed)?;
        self.access = None;
        self.person = None;
        Ok(())
    }

    fn token_call(
        &self,
        waits: &[Duration],
        form: &[(&str, &str)],
    ) -> Result<TokenResponse, AuthError> {
        let url = format!("{}/oauth/token", self.cfg.issuer);
        self.send(waits, || {
            self.http.post(&url).send_form(form).map_err(Box::new)
        })?
        .into_json()
        .map_err(|_| AuthError::Failed("unreadable token response".into()))
    }

    fn adopt(&mut self, t: TokenResponse) -> Result<String, AuthError> {
        if let Some(rt) = &t.refresh_token {
            let bound = Bound {
                issuer: self.cfg.issuer.clone(),
                client_id: self.cfg.client_id.clone(),
                token: fingerprint(rt),
            };
            let label =
                serde_json::to_string(&bound).map_err(|e| AuthError::Failed(e.to_string()))?;
            self.vault.set(rt).map_err(AuthError::Failed)?;
            self.vault.set_label(&label).map_err(AuthError::Failed)?;
        }
        let life = t.expires_in.unwrap_or(3600);
        let renew_at = (self.clock)() + Duration::from_secs(life - life.min(300).min(life / 2));
        self.access = Some(Access {
            token: t.access_token.clone(),
            renew_at,
        });
        Ok(t.access_token)
    }
}

/// How long a sign-in waits before each further try of a Clerk call whose connection failed.
const CLERK_RETRY_WAITS: [Duration; 2] = [Duration::from_secs(1), Duration::from_secs(3)];

/// A token-endpoint failure as its OAuth `error` code only: the body may echo a token.
fn why(e: ureq::Error) -> AuthError {
    match e {
        ureq::Error::Status(code, resp) => {
            let err = resp.into_json::<serde_json::Value>().ok().and_then(|v| {
                v.get("error").and_then(|e| e.as_str()).map(|s| {
                    s.chars()
                        .filter(|c| c.is_ascii_alphanumeric() || *c == '_')
                        .take(40)
                        .collect::<String>()
                })
            });
            match err {
                Some(e) if code < 500 => AuthError::Refused(e),
                _ => AuthError::Failed(format!("{CLERK_ANSWERED} {code}")),
            }
        }
        ureq::Error::Transport(t) => {
            AuthError::Failed(format!("{CLERK_UNREACHABLE} ({})", t.kind()))
        }
    }
}

fn claims(jwt: &str) -> Option<serde_json::Value> {
    let body = B64.decode(jwt.split('.').nth(1)?).ok()?;
    serde_json::from_slice(&body).ok()
}

impl Auth {
    /// Org `id`'s name from the relay (`GET /api/orgs/<id>`), which asks Clerk for members only.
    /// Only for the chip: any failure leaves the name out and sign-in goes on.
    fn org_name_from_relay(&self, token: &str, id: &str) -> Option<String> {
        let relay = self.relay.as_deref()?.trim_end_matches('/');
        if !self.servers.covers(relay) {
            return None;
        }
        if !id.starts_with("org_") || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
            return None;
        }
        #[derive(Deserialize)]
        struct Answer {
            name: Option<String>,
        }
        let a: Answer = self
            .http
            .get(&format!("{relay}/api/orgs/{id}"))
            .timeout(ORG_NAME_TIMEOUT)
            .set("Authorization", &format!("Bearer {token}"))
            .call()
            .ok()?
            .into_json()
            .ok()?;
        a.name
            .map(|n| {
                let cut: String = n.trim().chars().take(ORG_NAME_CHARS).collect();
                cut.trim_end().to_string()
            })
            .filter(|n| !n.is_empty())
    }
}

/// Longest org name shown on the chip.
const ORG_NAME_CHARS: usize = 100;
/// How long the chip's org name may hold up reading who is signed in.
const ORG_NAME_TIMEOUT: Duration = Duration::from_secs(5);

/// The subject claimed by the access token; the relay still verifies the token.
pub(crate) fn sub_claim(jwt: &str) -> Option<String> {
    claims(jwt)?.get("sub")?.as_str().map(String::from)
}

/// The org the person picked on Clerk's consent screen, from the access token's claims.
fn org_claim(jwt: &str) -> Option<String> {
    claims(jwt)?.get("org_id")?.as_str().map(String::from)
}

/// The name of org `id`, from the token's `granted_orgs` (`[{id, name}]`).
fn org_name(jwt: &str, id: &str) -> Option<String> {
    claims(jwt)?
        .get("granted_orgs")?
        .as_array()?
        .iter()
        .find(|o| o.get("id").and_then(|v| v.as_str()) == Some(id))?
        .get("name")?
        .as_str()
        .map(str::trim)
        .filter(|n| !n.is_empty())
        .map(String::from)
}

fn random_b64(n: usize) -> String {
    let mut buf = vec![0u8; n];
    getrandom::getrandom(&mut buf).expect("system randomness");
    B64.encode(buf)
}

fn challenge(verifier: &str) -> String {
    B64.encode(Sha256::digest(verifier.as_bytes()))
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

/// The relay's "Signed in" page, where the browser goes once the callback has its code, so the
/// tab it leaves open doesn't show this Mac's loopback address.
fn signed_in_page(relay: &str) -> String {
    format!("{}/signed-in", relay.trim_end_matches('/'))
}

/// A browser grant: `(code, verifier, redirect_uri)`.
type Grant = (String, String, String);

/// A grant a tab brought back to the port of a sign-in whose wait had ended, left for the sign-in
/// still waiting (the flag is its cancel flag), which it wakes.
static HANDED: Mutex<Option<(Arc<AtomicBool>, Grant)>> = Mutex::new(None);

/// When a browser sign-in last got its grant, so a port whose own wait ended can still tell a tab
/// that this Mac signed in.
static LAST_GRANT: Mutex<Option<Instant>> = Mutex::new(None);

/// Open the browser on Clerk and wait for the one callback.
/// `done`: where to send the browser after a good callback; `None` answers on the loopback page.
/// Once the wait ends, however it ends, the port keeps answering for the rest of `wait`: a reload
/// of the callback, or a tab this sign-in opened and Yoke stopped waiting on, ends on a Yoke page.
fn authorize(
    cfg: &Config,
    open: impl FnOnce(&str) -> Result<(), String>,
    wait: Duration,
    cancel: &AtomicBool,
    done: Option<&str>,
) -> Result<Grant, AuthError> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .map_err(|e| AuthError::Failed(format!("loopback: {e}")))?;
    let port = listener
        .local_addr()
        .map_err(|e| AuthError::Failed(e.to_string()))?
        .port();
    let redirect = format!("http://127.0.0.1:{port}/callback");
    let (verifier, state) = (random_b64(32), random_b64(16));
    let url = format!(
        "{}/oauth/authorize?response_type=code&client_id={}&redirect_uri={}&scope={}&code_challenge={}&code_challenge_method=S256&state={}",
        cfg.issuer, enc(&cfg.client_id), enc(&redirect), enc(SCOPES), challenge(&verifier), state
    );
    if cancel.load(Ordering::SeqCst) {
        return Err(AuthError::Cancelled);
    }
    open(&url).map_err(AuthError::Failed)?;
    let (since, deadline) = (Instant::now(), Instant::now() + wait);
    let got = match await_callback(&listener, &state, deadline, cancel, done) {
        Ok(code) => Ok((code, verifier.clone(), redirect.clone())),
        Err(AuthError::Cancelled) => handed_to(cancel).ok_or(AuthError::Cancelled),
        Err(e) => Err(e),
    };
    let ended = Ended {
        grant: (String::new(), verifier, redirect),
        state,
        done: done.map(str::to_string),
        since,
        finished: got.is_ok(),
    };
    // one-shot: answers this sign-in's port until its wait would have ended.
    std::thread::spawn(move || ended.serve(&listener, deadline));
    got
}

/// The grant left for the sign-in whose cancel flag is `cancel`, if one was.
fn handed_to(cancel: &AtomicBool) -> Option<Grant> {
    let mut h = HANDED.lock().unwrap_or_else(|e| e.into_inner());
    if h.as_ref()
        .is_some_and(|(f, _)| std::ptr::eq(Arc::as_ptr(f), cancel))
    {
        return h.take().map(|(_, g)| g);
    }
    None
}

/// The port of a sign-in that stopped waiting, and what it may still do with a callback there.
struct Ended {
    /// Its own verifier and redirect, for a code that arrives now.
    grant: Grant,
    state: String,
    done: Option<String>,
    since: Instant,
    /// It has a grant, its own or one it passed on: a code that comes now is not new.
    finished: bool,
}

impl Ended {
    fn serve(mut self, l: &TcpListener, deadline: Instant) {
        let never = AtomicBool::new(false);
        while let Ok((mut stream, path, query)) = next_request(l, deadline, &never) {
            let s = &mut stream.0;
            if path != "/callback" {
                reply(s, "404 Not Found", "Not found.", "");
            } else if param(&query, "state").as_deref() != Some(self.state.as_str()) {
                reply(s, "400 Bad Request", NOT_THIS_COPY, "");
            } else if let Some(code) = param(&query, "code").filter(|c| !c.is_empty()) {
                if self.finished || self.signed_in_since() || self.pass_on(code) {
                    signed_in(s, self.done.as_deref());
                } else {
                    reply(s, "200 OK", STOPPED, "");
                }
            } else {
                reply(s, "400 Bad Request", NOT_FINISHED, "");
            }
        }
    }

    fn signed_in_since(&self) -> bool {
        LAST_GRANT
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_some_and(|at| at > self.since)
    }

    /// Hands `code` to the sign-in waiting now, if one is: it was made for this port's redirect
    /// and verifier, so it signs in there as it would have here.
    fn pass_on(&mut self, code: String) -> bool {
        let Some(live) = PENDING.lock().unwrap_or_else(|e| e.into_inner()).clone() else {
            return false;
        };
        let (_, verifier, redirect) = self.grant.clone();
        *HANDED.lock().unwrap_or_else(|e| e.into_inner()) =
            Some((live.clone(), (code, verifier, redirect)));
        live.store(true, Ordering::SeqCst);
        self.finished = true;
        true
    }
}

const NOT_THIS_COPY: &str =
    "This sign-in didn't start in this copy of Yoke. Start again from Yoke.";
const NOT_FINISHED: &str = "Sign-in didn't finish. Go back to Yoke to try again.";
const STOPPED: &str = "This sign-in was stopped in Yoke. Go back to Yoke and press Log in again.";

/// The value of `k` in a query string.
fn param(query: &str, k: &str) -> Option<String> {
    query
        .split('&')
        .filter_map(|kv| kv.split_once('='))
        .find(|(n, _)| *n == k)
        .map(|(_, v)| dec(v))
}

/// A small Yoke page with `text`.
fn reply(s: &mut TcpStream, status: &str, text: &str, head: &str) {
    let page = format!("<!doctype html><meta charset=utf-8><title>Yoke</title>{head}<p style=\"font:16px system-ui;margin:3em\">{text}</p>");
    let _ = write!(s, "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nContent-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{page}", page.len());
}

/// Sends the browser to `done`, or answers on the loopback page without one.
fn signed_in(s: &mut TcpStream, done: Option<&str>) {
    // A relay address with a control character in it can't go in a header.
    match done.filter(|u| !u.chars().any(char::is_control)) {
        Some(url) => {
            let _ = write!(s, "HTTP/1.1 303 See Other\r\nLocation: {url}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        }
        None => reply(
            s,
            "200 OK",
            &format!("Signed in. Back to Yoke. <a href=\"{OPEN_YOKE_URL}\">Open Yoke</a>"),
            &format!("<meta http-equiv=\"refresh\" content=\"0; url={OPEN_YOKE_URL}\">"),
        ),
    }
}

fn await_callback(
    l: &TcpListener,
    state: &str,
    deadline: Instant,
    cancel: &AtomicBool,
    done: Option<&str>,
) -> Result<String, AuthError> {
    loop {
        let (mut stream, path, query) = next_request(l, deadline, cancel)?;
        let s = &mut stream.0;
        if path != "/callback" {
            reply(s, "404 Not Found", "Not found.", "");
            continue;
        }
        if param(&query, "state").as_deref() != Some(state) {
            reply(s, "400 Bad Request", NOT_THIS_COPY, "");
            return Err(AuthError::Refused("state mismatch".into()));
        }
        if let Some(code) = param(&query, "code").filter(|c| !c.is_empty()) {
            signed_in(s, done);
            return Ok(code);
        }
        reply(s, "400 Bad Request", NOT_FINISHED, "");
        return Err(AuthError::Refused(
            param(&query, "error")
                .unwrap_or_else(|| "no code".into())
                .chars()
                .take(60)
                .collect(),
        ));
    }
}

/// The next request on `l`: its connection, path and query. Ends at `deadline` or on `cancel`.
fn next_request(
    l: &TcpListener,
    deadline: Instant,
    cancel: &AtomicBool,
) -> Result<(Answered, String, String), AuthError> {
    l.set_nonblocking(true)
        .map_err(|e| AuthError::Failed(e.to_string()))?;
    let stream = loop {
        match l.accept() {
            Ok((s, _)) => break s,
            Err(e)
                if e.kind() == std::io::ErrorKind::WouldBlock && cancel.load(Ordering::SeqCst) =>
            {
                return Err(AuthError::Cancelled)
            }
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock && Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                return Err(AuthError::Failed(
                    "timed out waiting for the browser".into(),
                ))
            }
            Err(e) => return Err(AuthError::Failed(e.to_string())),
        }
    };
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let stream = Answered(stream);
    let mut line = String::new();
    {
        // One budget for the whole request, so a slow or idle client (a browser's
        // preconnect sends nothing) holds the loop no longer than before.
        let until = Instant::now() + Duration::from_secs(5);
        let mut request = BufReader::new(&stream.0);
        let _ = request.read_line(&mut line);
        // Read the headers too, up to the blank line: closing with any of the request
        // still unread makes the kernel reset the connection, and the browser can lose
        // the reply.
        let mut header = String::new();
        while line.ends_with('\n') {
            let left = until.saturating_duration_since(Instant::now());
            if left.is_zero() || stream.0.set_read_timeout(Some(left)).is_err() {
                break;
            }
            header.clear();
            match request.read_line(&mut header) {
                Ok(n) if n > 0 && !header.trim_end().is_empty() => {}
                _ => break,
            }
        }
    }
    let target = line.split_whitespace().nth(1).unwrap_or("");
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    Ok((stream, path.to_string(), query.to_string()))
}

/// A loopback connection that has been answered. Dropping it ends the reply with a FIN and
/// reads what the browser still sends until it closes too (for a second at most), so the
/// close is never a reset that could cost the browser the reply.
struct Answered(TcpStream);

impl Drop for Answered {
    fn drop(&mut self) {
        let _ = self.0.shutdown(std::net::Shutdown::Write);
        let _ = self.0.set_read_timeout(Some(Duration::from_millis(250)));
        let until = Instant::now() + Duration::from_secs(1);
        let mut sink = [0u8; 4096];
        while Instant::now() < until {
            match self.0.read(&mut sink) {
                Ok(n) if n > 0 => {}
                _ => break,
            }
        }
    }
}

static AUTH: Mutex<Option<Auth>> = Mutex::new(None);

/// Each sign-in's person after its last call, on a lock no request is made under: Yoke's own under
/// `None`, a chosen server's under its choice.
static KNOWN: Mutex<Vec<Known>> = Mutex::new(Vec::new());
type Known = (Option<crate::server::Choice>, Person);

/// A dev build keeps its own refresh token, so signing in or out there never
/// replaces or deletes the installed app's.
fn keychain_service(dev: bool) -> &'static str {
    if dev {
        "is.yoke.app.dev.clerk"
    } else {
        "is.yoke.app.clerk"
    }
}

/// Yoke's own sign-in.
fn with_own<T>(f: impl FnOnce(&mut Auth) -> Result<T, AuthError>) -> Result<T, AuthError> {
    let mut guard = AUTH.lock().unwrap_or_else(|e| e.into_inner());
    if guard.is_none() {
        *guard = Some(Auth::new(Config::load()?, Box::new(vault_for(None))));
    }
    noting(guard.as_mut().expect("set above"), &KNOWN, None, f)
}

/// `f(auth)`, with whoever it leaves signed in to `chosen`'s server kept in `known`.
fn noting<T>(
    auth: &mut Auth,
    known: &Mutex<Vec<Known>>,
    chosen: Option<&crate::server::Choice>,
    f: impl FnOnce(&mut Auth) -> T,
) -> T {
    let done = f(auth);
    let mut known = known.lock().unwrap_or_else(|e| e.into_inner());
    known.retain(|(c, _)| c.as_ref() != chosen);
    known.extend(auth.person.clone().map(|p| (chosen.cloned(), p)));
    done
}

fn known_in(known: &Mutex<Vec<Known>>, chosen: Option<&crate::server::Choice>) -> Option<Person> {
    let known = known.lock().unwrap_or_else(|e| e.into_inner());
    let of = known.iter().find(|(c, _)| c.as_ref() == chosen);
    of.map(|(_, p)| p.clone())
}

/// Where a sign-in's refresh token is kept: Yoke's own under `refresh`, as it always was, and a
/// chosen server's in an item of its own.
fn vault_for(chosen: Option<&crate::server::Choice>) -> Keychain {
    Keychain {
        service: keychain_service(tauri::is_dev()).into(),
        account: chosen.map_or("refresh".into(), |c| format!("refresh:{}", c.address)),
    }
}

/// The sign-in of the server chosen in Settings, made again when the choice changes.
static CHOSEN: Mutex<Option<(crate::server::Choice, Auth)>> = Mutex::new(None);

fn with_chosen<T>(
    c: &crate::server::Choice,
    f: impl FnOnce(&mut Auth) -> Result<T, AuthError>,
) -> Result<T, AuthError> {
    if yokes_issuer(&c.issuer) {
        return Err(AuthError::NotConfigured(
            "a chosen server names Yoke's own sign-in".into(),
        ));
    }
    let mut guard = CHOSEN.lock().unwrap_or_else(|e| e.into_inner());
    if guard.as_ref().map(|(was, _)| was) != Some(c) {
        *guard = Some((c.clone(), Auth::for_choice(c, Box::new(vault_for(Some(c))))));
    }
    noting(
        &mut guard.as_mut().expect("set above").1,
        &KNOWN,
        Some(c),
        f,
    )
}

/// The sign-in this Mac uses now: the chosen server's, unless `YOKE_RELAY` names another.
fn with<T>(f: impl FnOnce(&mut Auth) -> Result<T, AuthError>) -> Result<T, AuthError> {
    with_for(crate::server::active().as_ref(), f)
}

/// The sign-in of `chosen`'s server, or Yoke's own for none.
fn with_for<T>(
    chosen: Option<&crate::server::Choice>,
    f: impl FnOnce(&mut Auth) -> Result<T, AuthError>,
) -> Result<T, AuthError> {
    match chosen {
        Some(c) => with_chosen(c, f),
        None => with_own(f),
    }
}

/// The sign-in a request to `server` takes its token from: the chosen server's for that server,
/// Yoke's own for any other (which refuses a server it isn't for).
fn for_server<T>(
    server: &str,
    f: impl FnOnce(&mut Auth) -> Result<T, AuthError>,
) -> Result<T, AuthError> {
    match chosen_for(server, crate::server::active()) {
        Some(c) => with_chosen(&c, f),
        None => with_own(f),
    }
}

/// The server in use (`server::active`), when `server` is that one.
fn chosen_for(
    server: &str,
    active: Option<crate::server::Choice>,
) -> Option<crate::server::Choice> {
    active.filter(|c| server_name(server) == server_name(&c.address))
}

/// The cancel flag of the sign-in waiting on a browser tab, if one is.
static PENDING: Mutex<Option<Arc<AtomicBool>>> = Mutex::new(None);

/// A new sign-in supersedes one whose tab was abandoned: the old wait ends as cancelled.
fn take_pending() -> Arc<AtomicBool> {
    let flag = Arc::new(AtomicBool::new(false));
    if let Some(old) = PENDING
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .replace(flag.clone())
    {
        old.store(true, Ordering::SeqCst);
    }
    flag
}

fn release_pending(flag: &Arc<AtomicBool>) {
    let mut p = PENDING.lock().unwrap_or_else(|e| e.into_inner());
    if p.as_ref().is_some_and(|f| Arc::ptr_eq(f, flag)) {
        *p = None;
    }
}

/// Stop waiting for the browser; the pending `sign_in()` returns `Cancelled`.
pub fn cancel_sign_in() {
    if let Some(f) = PENDING.lock().unwrap_or_else(|e| e.into_inner()).take() {
        f.store(true, Ordering::SeqCst);
    }
}

/// Whether there is a sign-in to use, a chosen server's or this build's, so signing in can work.
pub fn configured() -> Result<(), AuthError> {
    if crate::server::active().is_some() {
        return Ok(());
    }
    Config::load().map(|_| ())
}

/// Sign in through the system browser; the lock is not held while the browser is open.
/// Browser sign-in, through the relay's sign-in page when the sign-in is for that relay: it gives
/// an account without a project organization its first one, and asks a person in several teams
/// which one to use, before resuming the authorization. Clerk's own authorize URL would skip both
/// for someone already signed in there once a client's consent screen is off. A sign-in for another
/// server goes straight to Clerk.
/// With `log_in` the sign-in page opens on Log in rather than Sign up.
pub fn sign_in(log_in: bool) -> Result<Person, AuthError> {
    where_started(
        crate::server::active,
        |started| {
            if let Some(c) = started {
                unchanged(c, crate::server::announced(&c.address))?;
            }
            browser_grant(
                || with_for(started, |a| Ok((a.cfg.clone(), a.pages))),
                // The relay's page only for a sign-in meant for it: another server's goes straight to Clerk.
                |u, relay| {
                    crate::links::open(&sign_in_page(relay, u, log_in)).map_err(|e| e.to_string())
                },
                SIGN_IN_WAIT,
            )
        },
        |started, grant| with_for(started, |a| a.exchange(grant)),
    )
}

/// What a sign-in says when the server chosen in Settings changed while the browser was open.
pub const SERVER_CHANGED: &str =
    "The server Yoke uses changed while you were signing in. Sign in again.";

/// A browser sign-in finishes with the sign-in it started with: the code and its verifier go
/// only to the issuer that gave them, and not at all once the chosen server has changed.
fn where_started<G, T>(
    active: impl Fn() -> Option<crate::server::Choice>,
    grant: impl FnOnce(Option<&crate::server::Choice>) -> Result<G, AuthError>,
    exchange: impl FnOnce(Option<&crate::server::Choice>, G) -> Result<T, AuthError>,
) -> Result<T, AuthError> {
    let started = active();
    let g = grant(started.as_ref())?;
    if active() != started {
        return Err(AuthError::Account(SERVER_CHANGED.into()));
    }
    exchange(started.as_ref(), g)
}

/// Where the browser goes to authorize at `authorize_url`: straight there, or through
/// `relay`'s sign-in page, which resumes it once the person is signed in with an organization.
/// `resume`, not `redirect_url`: a development Clerk instance acts on a `redirect_url` naming its
/// own authorize URL before the page renders, which skips the organization step.
/// The page opens on Log in when its address ends in `#log-in`, which a browser keeps through
/// Clerk's redirect to it.
fn sign_in_page(relay: Option<&str>, authorize_url: &str, log_in: bool) -> String {
    let page = match relay {
        Some(relay) => format!(
            "{}/sign-in?resume={}",
            relay.trim_end_matches('/'),
            enc(authorize_url)
        ),
        None => authorize_url.to_string(),
    };
    page + if log_in { "#log-in" } else { "" }
}

/// The relay whose sign-in pages a browser sign-in covering `servers` may go through: `base`,
/// when the sign-in is for it; on another server the browser goes straight to Clerk.
fn relay_pages(servers: &Servers, base: &str) -> Option<String> {
    servers
        .covers(base)
        .then(|| base.trim_end_matches('/').to_string())
}

/// The browser half of `sign_in()`. Its cancel flag is registered before anything that
/// can wait (the `AUTH` lock, loading config), so an early Cancel still lands. `open` gets the
/// authorize URL and the relay whose pages it may use (`relay_pages`).
fn browser_grant(
    cfg: impl FnOnce() -> Result<(Config, bool), AuthError>,
    open: impl FnOnce(&str, Option<&str>) -> Result<(), String>,
    wait: Duration,
) -> Result<(String, String, String), AuthError> {
    let flag = take_pending();
    let grant = cfg().and_then(|(cfg, pages)| {
        let base = crate::relay::own_base();
        let relay = relay_pages(&Servers::for_config(&cfg, &base), &base).filter(|_| pages);
        let done = relay.as_deref().map(signed_in_page);
        let open = |u: &str| open(u, relay.as_deref());
        authorize(&cfg, open, wait, &flag, done.as_deref())
    });
    // Before the flag goes, so there is no time with neither set for a tab of an older sign-in.
    if grant.is_ok() {
        *LAST_GRANT.lock().unwrap_or_else(|e| e.into_inner()) = Some(Instant::now());
    }
    release_pending(&flag);
    grant
}

/// What a sign-in to a chosen server says when the server now names another sign-in than the
/// one the person confirmed.
pub const SIGN_IN_CHANGED: &str =
    " now asks for a different sign-in. Check it in Settings → Server before you sign in.";

/// Refuses a sign-in to `c`'s server unless it still names the sign-in the person confirmed.
pub(crate) fn unchanged(
    c: &crate::server::Choice,
    now: Result<crate::server::Choice, String>,
) -> Result<(), AuthError> {
    match now {
        Ok(now) if now == *c => Ok(()),
        Ok(_) => Err(AuthError::Account(format!(
            "{}{SIGN_IN_CHANGED}",
            c.address
        ))),
        Err(e) => Err(AuthError::Account(e)),
    }
}

/// Refused unless a sign-in on this Mac is `server`'s, so its token may go there.
pub fn covers(server: &str) -> Result<(), AuthError> {
    for_server(server, |a| a.check(server))
}

/// A current access token to send `server`, from the sign-in that is that server's; refused
/// when none is.
pub fn access_token_for(server: &str) -> Result<String, AuthError> {
    for_server(server, |a| a.token_for(server))
}

pub fn sign_out_as(expected: &str) -> Result<(), AuthError> {
    with(|a| a.sign_out_as(expected))
}

pub fn person() -> Result<Option<Person>, AuthError> {
    with(|a| a.person())
}

/// Who is signed in, if this launch has read it already: never the Keychain or a request, nor a
/// wait for a sign-in call under way, which changes the answer only once it ends.
pub fn last_known_person() -> Option<Person> {
    known_in(&KNOWN, crate::server::active().as_ref())
}

pub fn sign_out() -> Result<(), AuthError> {
    with(|a| a.sign_out())
}

/// Refused unless `expected` is who this Mac knows is signed in, without a network call.
pub fn is_signed_in(expected: &str) -> Result<(), AuthError> {
    local_user().is(expected)
}

/// Who is signed in, without a network call; see `Auth::local_user`. A build without
/// sign-in is signed out, and an unreadable Keychain is unresolved rather than a guess.
pub fn local_user() -> LocalUser {
    local_user_in(with(|a| a.local_user()))
}

/// `local_user`, of the sign-in that is `server`'s.
pub fn local_user_of(server: &str) -> LocalUser {
    local_user_in(for_server(server, |a| a.local_user()))
}

fn local_user_in(read: Result<LocalUser, AuthError>) -> LocalUser {
    match read {
        Ok(user) => user,
        Err(AuthError::NotConfigured(_)) => LocalUser::SignedOut,
        Err(_) => LocalUser::Unresolved,
    }
}

/// What a Memory read says when the account changed while it ran.
pub const READER_CHANGED: &str =
    "The signed-in account changed while Memory was reading. Open Memory again.";

/// Run `change` only while `who` is still who this Mac knows is signed in, holding the
/// session steady until it finishes, so a sign-out or removal can't land halfway through.
pub fn while_user(
    who: &LocalUser,
    change: &mut dyn FnMut() -> Result<(), String>,
) -> Result<(), AuthError> {
    let held = |a: &mut Auth| {
        if a.local_user()? != *who {
            return Err(AuthError::Account(READER_CHANGED.into()));
        }
        change().map_err(AuthError::Account)
    };
    match with(held) {
        // A build without sign-in has only the signed-out folder.
        Err(AuthError::NotConfigured(_)) if *who == LocalUser::SignedOut => {
            change().map_err(AuthError::Account)
        }
        other => other,
    }
}

pub fn remove_mac(
    expected: &str,
    clear: impl FnOnce(&str) -> Result<(), String>,
) -> Result<(), AuthError> {
    with(|a| a.remove_mac(expected, clear))
}

pub fn token_of(expected: &str, server: &str) -> Result<String, AuthError> {
    with(|a| a.token_of(expected, server))
}

/// Change `expected`'s own name or photo: `change` asks the relay with a current token and gives
/// back what Clerk then holds. The lock isn't held while it asks, so a slow upload holds up
/// nothing else that needs the sign-in.
pub fn edit_profile(
    expected: &str,
    server: &str,
    change: impl FnOnce(&str, &str) -> Result<Profile, String>,
) -> Result<Person, AuthError> {
    let token = token_of(expected, server)?;
    let kept = change(server, &token).map_err(AuthError::Account)?;
    with(|a| a.edited(expected, kept))
}

/// Find out `expected`'s own name and photo: `ask` gets them from the relay with a current token.
/// Returns who they are now. As in `edit_profile`, the lock isn't held while it asks.
pub fn read_profile(
    expected: &str,
    server: &str,
    ask: impl FnOnce(&str, &str) -> Result<Profile, String>,
) -> Result<Person, AuthError> {
    let (token, before) = with(|a| Ok((a.token_of(expected, server)?, a.confirm(expected)?)))?;
    let kept = ask(server, &token).map_err(AuthError::Account)?;
    with(|a| a.found(&before, kept))
}

pub fn delete_account(
    expected: &str,
    server: &str,
    delete: impl FnOnce(&str, &str) -> Result<(), String>,
    clear: impl FnOnce(&str) -> Result<(), String>,
) -> Result<(), AuthError> {
    with(|a| a.delete_account(expected, server, delete, clear))
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// Sign this process in as `name` with `token`, keeping the Keychain out of it: for a test that
    /// has a process of its own, since the session is the whole process's.
    pub(crate) fn sign_in_as(name: &str, token: &str) {
        let nowhere = Config {
            issuer: "http://127.0.0.1:9".into(),
            client_id: "client_yoke".into(),
        };
        let mut a = Auth::new(nowhere, Box::new(Mem::default()));
        a.access = Some(Access {
            token: token.into(),
            renew_at: SystemTime::now() + Duration::from_secs(3600),
        });
        a.person = Some(Person {
            user_id: sub_claim(token).unwrap(),
            name: name.into(),
            email: String::new(),
            email_verified: false,
            photo: None,
            org: org_claim(token),
            org_name: None,
            username: None,
        });
        noting(&mut a, &KNOWN, None, |_| ());
        *AUTH.lock().unwrap() = Some(a);
    }

    #[test]
    fn only_the_person_known_to_be_signed_in_is_taken_as_them() {
        let known = LocalUser::Known("user_ada".into());
        assert_eq!(known.is("user_ada"), Ok(()));
        assert_eq!(
            known.is("user_bo"),
            Err(AuthError::Account(ACCOUNT_CHANGED.into()))
        );
        assert_eq!(
            LocalUser::SignedOut.is("user_ada"),
            Err(AuthError::SignedOut)
        );
        // Not known yet is no yes.
        assert!(LocalUser::Unresolved.is("user_ada").is_err());
    }

    #[test]
    fn every_sign_in_resumes_through_the_relays_sign_in_page() {
        let authorize = "https://clerk.example/oauth/authorize?response_type=code&client_id=c1&redirect_uri=http%3A%2F%2F127.0.0.1%3A9%2Fcallback&state=s";
        let relay = Some("https://relay-staging.yoke.is/");
        let page = sign_in_page(relay, authorize, false);
        assert_eq!(
            sign_in_page(relay, authorize, true),
            format!("{page}#log-in")
        );
        let (at, query) = page.split_once('?').unwrap();
        assert_eq!(at, "https://relay-staging.yoke.is/sign-in");
        let resume = query.strip_prefix("resume=").unwrap();
        assert!(!resume.contains(['&', '?', '=']), "one parameter: {page}");
        assert_eq!(dec(resume), authorize);
    }
    use std::io::Read;
    use std::net::TcpStream;
    use std::sync::Arc;

    type Seen = Arc<Mutex<Vec<(String, String)>>>;

    /// A stand-in Clerk: answers each request with `answer(path, body)` and records it.
    fn fake_clerk(answer: impl Fn(&str, &str) -> (u16, String) + Send + 'static) -> (Config, Seen) {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let cfg = Config {
            issuer: format!("http://127.0.0.1:{}", l.local_addr().unwrap().port()),
            client_id: "client_yoke".into(),
        };
        (cfg, serve_clerk(l, answer))
    }

    /// Answers Clerk's requests on `l` with `answer(path, body)`, recording each.
    fn serve_clerk(
        l: TcpListener,
        answer: impl Fn(&str, &str) -> (u16, String) + Send + 'static,
    ) -> Seen {
        let seen: Seen = Arc::default();
        let log = seen.clone();
        std::thread::spawn(move || {
            for s in l.incoming() {
                let mut r = BufReader::new(s.unwrap());
                let (mut head, mut len) = (String::new(), 0);
                r.read_line(&mut head).unwrap();
                loop {
                    let mut h = String::new();
                    r.read_line(&mut h).unwrap();
                    if let Some(v) = h.to_ascii_lowercase().strip_prefix("content-length:") {
                        len = v.trim().parse().unwrap();
                    }
                    if h.trim().is_empty() {
                        break;
                    }
                }
                let mut body = vec![0; len];
                r.read_exact(&mut body).unwrap();
                let (path, body) = (
                    head.split_whitespace().nth(1).unwrap().to_string(),
                    String::from_utf8(body).unwrap(),
                );
                let (code, out) = answer(&path, &body);
                log.lock().unwrap().push((path, body));
                let _ = write!(r.get_mut(), "HTTP/1.1 {code} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{out}", out.len());
            }
        });
        seen
    }

    fn clerk_ok() -> (Config, Seen) {
        fake_clerk(clerk_ok_answers())
    }

    fn clerk_ok_answers() -> impl Fn(&str, &str) -> (u16, String) + Send + 'static {
        let at = format!(
            "h.{}.s",
            B64.encode(br#"{"sub":"user_1","org_id":"org_9"}"#)
        );
        move |path, body| {
            match path {
            "/oauth/token" if body.contains("grant_type=authorization_code") => (200, format!(r#"{{"access_token":"{at}","expires_in":86400,"refresh_token":"rt-1"}}"#)),
            "/oauth/token" => (200, format!(r#"{{"access_token":"{at}","expires_in":86400,"refresh_token":"rt-2"}}"#)),
            "/oauth/userinfo" => (200, r#"{"sub":"user_1","given_name":"Jane","family_name":"Doe","email":"jane@example.com","email_verified":true}"#.into()),
            _ => (200, "{}".into()),
        }
        }
    }

    /// A Clerk that refuses every connection: no port a test is given is as low as 9.
    fn unreachable_clerk() -> Config {
        Config {
            issuer: "http://127.0.0.1:9".into(),
            client_id: "client_yoke".into(),
        }
    }

    /// A port that refuses connections until `listen`. The open connection on it keeps it from every
    /// other test, which a port only looked up and let go is free to be given to.
    struct HeldPort {
        port: u16,
        _open: (TcpStream, TcpStream),
    }

    impl HeldPort {
        fn new() -> Self {
            let l = TcpListener::bind("127.0.0.1:0").unwrap();
            let addr = l.local_addr().unwrap();
            let near = TcpStream::connect(addr).unwrap();
            let (far, _) = l.accept().unwrap();
            HeldPort {
                port: addr.port(),
                _open: (near, far),
            }
        }

        fn clerk(&self) -> Config {
            Config {
                issuer: format!("http://127.0.0.1:{}", self.port),
                client_id: "client_yoke".into(),
            }
        }

        fn listen(&self) -> TcpListener {
            TcpListener::bind(("127.0.0.1", self.port)).unwrap()
        }
    }

    #[test]
    fn a_sign_in_whose_connection_to_clerk_fails_at_first_tries_again_and_finishes() {
        let held = HeldPort::new();
        let mut auth = Auth::new(held.clerk(), Box::new(Mem::default()));
        let waits: Arc<Mutex<Vec<Duration>>> = Arc::default();
        let seen: Arc<Mutex<Option<Seen>>> = Arc::default();
        let (w, s) = (waits.clone(), seen.clone());
        // Clerk becomes reachable during the first wait, as after a handshake that ran out of time.
        auth.pause = Box::new(move |d| {
            w.lock().unwrap().push(d);
            let mut s = s.lock().unwrap();
            if s.is_none() {
                *s = Some(serve_clerk(held.listen(), clerk_ok_answers()));
            }
        });
        let grant = (
            "c-1".into(),
            "v-1".into(),
            "http://127.0.0.1/callback".into(),
        );
        let person = auth.exchange(grant).unwrap();
        assert_eq!(
            (person.user_id.as_str(), person.name.as_str()),
            ("user_1", "Jane Doe")
        );
        assert_eq!(*waits.lock().unwrap(), [Duration::from_secs(1)]);
        let seen = seen.lock().unwrap().clone().unwrap();
        let paths: Vec<String> = seen
            .lock()
            .unwrap()
            .iter()
            .map(|(p, _)| p.clone())
            .collect();
        // The one-time code went to Clerk once, since the failed try never reached it.
        assert_eq!(paths, ["/oauth/token", "/oauth/userinfo"]);
    }

    #[test]
    fn a_clerk_that_stays_unreachable_is_tried_three_times_then_named() {
        let mut auth = Auth::new(unreachable_clerk(), Box::new(Mem::default()));
        let waits: Arc<Mutex<Vec<Duration>>> = Arc::default();
        let w = waits.clone();
        auth.pause = Box::new(move |d| w.lock().unwrap().push(d));
        let grant = (
            "c-1".into(),
            "v-1".into(),
            "http://127.0.0.1/callback".into(),
        );
        let err = auth.exchange(grant).unwrap_err().to_string();
        assert!(
            err.contains("couldn't reach Clerk (Connection Failed)"),
            "{err}"
        );
        assert!(clerk_down(&err));
        assert!(clerk_down("sign-in failed: Clerk answered 502"));
        assert!(!clerk_down("sign-in failed: Keychain read failed (-25300)"));
        assert!(!clerk_down(SIGNED_OUT));
        assert_eq!(*waits.lock().unwrap(), CLERK_RETRY_WAITS);
    }

    #[test]
    fn a_sign_in_retries_its_profile_read_too() {
        let held = HeldPort::new();
        let cfg = held.clerk();
        // Clerk takes the code, then can't be reached until the first wait.
        let l = held.listen();
        std::thread::spawn(move || {
            let (mut c, _) = l.accept().unwrap();
            drop(l);
            let (mut got, mut buf) = (String::new(), [0; 1024]);
            while !got.contains("code_verifier=v-1") {
                let n = c.read(&mut buf).unwrap();
                assert!(n > 0, "closed before sending the code");
                got.push_str(std::str::from_utf8(&buf[..n]).unwrap());
            }
            let (code, out) = clerk_ok_answers()("/oauth/token", &got);
            let len = out.len();
            write!(c, "HTTP/1.1 {code} X\r\nContent-Type: application/json\r\nContent-Length: {len}\r\nConnection: close\r\n\r\n{out}").unwrap();
        });
        let mut auth = Auth::new(cfg, Box::new(Mem::default()));
        let seen: Arc<Mutex<Option<Seen>>> = Arc::default();
        let s = seen.clone();
        auth.pause = Box::new(move |_| {
            *s.lock().unwrap() = Some(serve_clerk(held.listen(), clerk_ok_answers()));
        });
        let grant = (
            "c-1".into(),
            "v-1".into(),
            "http://127.0.0.1/callback".into(),
        );
        assert_eq!(auth.exchange(grant).unwrap().user_id, "user_1");
        let seen = seen.lock().unwrap().clone().expect("one wait");
        let paths: Vec<String> = seen
            .lock()
            .unwrap()
            .iter()
            .map(|(p, _)| p.clone())
            .collect();
        assert_eq!(paths, ["/oauth/userinfo"]);
    }

    #[test]
    fn outside_a_sign_in_a_failed_connection_is_tried_once() {
        let vault = Mem::default();
        let cfg = unreachable_clerk();
        signed_in(&vault, &cfg, "rt-1");
        let mut auth = Auth::new(cfg, Box::new(vault.clone()));
        auth.pause = Box::new(|_| panic!("no second try"));
        let unreached = |e: AuthError| {
            let e = e.to_string();
            assert!(
                e.contains("couldn't reach Clerk (Connection Failed)"),
                "{e}"
            );
        };
        unreached(auth.access_token().unwrap_err());
        assert_eq!(
            vault.get().unwrap().as_deref(),
            Some("rt-1"),
            "still signed in"
        );
        // With a token in hand, only the profile read is left to fail.
        auth.access = Some(Access {
            token: "at".into(),
            renew_at: SystemTime::now() + Duration::from_secs(600),
        });
        unreached(auth.person().unwrap_err());
    }

    #[test]
    fn an_answer_from_clerk_is_never_sent_again() {
        let (cfg, seen) = fake_clerk(|_, _| (503, "{}".into()));
        let mut auth = Auth::new(cfg, Box::new(Mem::default()));
        auth.pause = Box::new(|_| panic!("no second try"));
        let grant = (
            "c-1".into(),
            "v-1".into(),
            "http://127.0.0.1/callback".into(),
        );
        let err = auth.exchange(grant).unwrap_err().to_string();
        assert!(err.contains("Clerk answered 503"), "{err}");
        assert_eq!(seen.lock().unwrap().len(), 1);
    }

    /// A vault in memory: the token, and its label as the Keychain keeps it beside it.
    #[derive(Clone, Default)]
    struct Mem(Arc<Mutex<Option<String>>>, Arc<Mutex<Option<String>>>);
    impl Vault for Mem {
        fn get(&self) -> Result<Option<String>, String> {
            Ok(self.0.lock().unwrap().clone())
        }
        fn set(&self, t: &str) -> Result<(), String> {
            *self.0.lock().unwrap() = Some(t.into());
            Ok(())
        }
        fn clear(&self) -> Result<(), String> {
            *self.0.lock().unwrap() = None;
            *self.1.lock().unwrap() = None;
            Ok(())
        }
        fn label(&self) -> Result<Option<String>, String> {
            Ok(self.1.lock().unwrap().clone())
        }
        fn set_label(&self, label: &str) -> Result<(), String> {
            *self.1.lock().unwrap() = Some(label.into());
            Ok(())
        }
    }

    /// `token` saved by a sign-in with `cfg`, labelled as this version labels it.
    fn signed_in(vault: &dyn Vault, cfg: &Config, token: &str) {
        vault.set(token).unwrap();
        let label = serde_json::json!({
            "issuer": cfg.issuer, "client_id": cfg.client_id, "token": fingerprint(token)
        });
        vault.set_label(&label.to_string()).unwrap();
    }

    fn param(url: &str, k: &str) -> String {
        url.split_once('?')
            .unwrap()
            .1
            .split('&')
            .filter_map(|kv| kv.split_once('='))
            .find(|(n, _)| *n == k)
            .map(|(_, v)| dec(v))
            .unwrap()
    }

    /// The browser following Clerk's redirect: returns the loopback's status line.
    fn browse(url: String) -> std::thread::JoinHandle<String> {
        std::thread::spawn(move || {
            let rest = url.strip_prefix("http://").unwrap();
            let (host, path) = rest.split_once('/').unwrap();
            let mut s = TcpStream::connect(host).unwrap();
            write!(s, "GET /{path} HTTP/1.1\r\nHost: {host}\r\n\r\n").unwrap();
            let mut out = String::new();
            s.read_to_string(&mut out).unwrap();
            out.lines().next().unwrap().to_string()
        })
    }

    #[test]
    fn org_name_comes_only_from_granted_orgs() {
        let jwt = |claims: &str| format!("h.{}.s", B64.encode(claims));
        let one = jwt(r#"{"org_id":"org_1"}"#);
        assert_eq!(org_claim(&one).as_deref(), Some("org_1"));
        assert_eq!(org_name(&one, "org_1"), None);
        let two = jwt(
            r#"{"org_id":"org_2","granted_orgs":[{"id":"org_1","name":"Acme"},{"id":"org_2","name":" Globex "}]}"#,
        );
        assert_eq!(org_name(&two, "org_2").as_deref(), Some("Globex"));
        assert_eq!(org_name(&two, "org_3"), None);
        let blank = jwt(r#"{"org_id":"org_1","granted_orgs":[{"id":"org_1","name":"  "}]}"#);
        assert_eq!(org_name(&blank, "org_1"), None);
    }

    /// A signed-in Auth whose token names `org_9` alone, with the fake as its relay too.
    fn one_org(relay_answer: (u16, &'static str)) -> (Auth, Seen) {
        let at = format!(
            "h.{}.s",
            B64.encode(br#"{"sub":"user_1","org_id":"org_9"}"#)
        );
        let (cfg, seen) = fake_clerk(move |path, _| match path {
            "/oauth/token" => (
                200,
                format!(r#"{{"access_token":"{at}","expires_in":86400,"refresh_token":"rt-2"}}"#),
            ),
            "/oauth/userinfo" => (200, r#"{"sub":"user_1","name":"Jane Doe"}"#.into()),
            "/api/orgs/org_9" => (relay_answer.0, relay_answer.1.into()),
            _ => (404, "{}".into()),
        });
        let vault = Mem::default();
        signed_in(&vault, &cfg, "rt-1");
        let relay = cfg.issuer.clone();
        let mut auth = Auth::new(cfg, Box::new(vault));
        auth.servers = Servers::Only(relay.clone());
        auth.relay = Some(relay);
        (auth, seen)
    }

    #[test]
    fn a_relay_the_sign_in_isnt_for_is_not_asked_for_the_orgs_name() {
        let (mut auth, seen) = one_org((200, r#"{"name":"From the relay"}"#));
        auth.servers = Servers::Yokes;
        let p = auth.person().unwrap().unwrap();
        assert_eq!(p.org.as_deref(), Some("org_9"));
        assert_eq!(p.org_name, None);
        assert!(
            !seen
                .lock()
                .unwrap()
                .iter()
                .any(|c| c.0.starts_with("/api/")),
            "the token went to a relay it isn't for"
        );
    }

    #[test]
    fn a_sign_in_goes_only_to_the_servers_it_belongs_to() {
        use crate::relay::{PRODUCTION_RELAY, STAGING_RELAY};
        let yokes = Servers::of(true, None);
        for s in [
            PRODUCTION_RELAY,
            "https://yoke.is/",
            "HTTPS://Yoke.is",
            STAGING_RELAY,
        ] {
            assert!(yokes.covers(s), "{s}");
        }
        for s in [
            "https://my.server",
            "https://yoke.is.my.server",
            "http://yoke.is",
            "https://yoke.is:443",
            "https://yoke.is/api",
            "http://127.0.0.1:8787",
            "",
        ] {
            assert!(!yokes.covers(s), "{s}");
        }
        // Yoke's own sign-in pointed at another server still goes to Yoke's alone.
        assert_eq!(Servers::of(true, Some("https://my.server")), Servers::Yokes);
        // Another sign-in, set up for the server YOKE_RELAY names, goes to that one alone.
        let mine = Servers::of(false, Some("https://My.Server/"));
        assert!(mine.covers("https://my.server"));
        assert!(!mine.covers(PRODUCTION_RELAY));
        assert!(!mine.covers(STAGING_RELAY));
        assert!(!mine.covers("https://my.server.example"));
        // Local development, and a development sign-in for Yoke's servers.
        let local = Servers::of(false, Some("http://127.0.0.1:8787"));
        assert!(local.covers("http://127.0.0.1:8787/"));
        assert!(!local.covers("http://127.0.0.1:8788"));
        assert_eq!(Servers::of(false, None), Servers::Yokes);
        assert_eq!(Servers::of(false, Some(STAGING_RELAY)), Servers::Yokes);
    }

    #[test]
    fn a_chosen_servers_sign_in_goes_only_to_that_server() {
        use crate::relay::{PRODUCTION_RELAY, STAGING_RELAY};
        let (cfg, _) = clerk_ok();
        let vault = Mem::default();
        signed_in(&vault, &cfg, "rt-1");
        let mine = crate::server::Choice {
            address: "https://my.server".into(),
            issuer: cfg.issuer.clone(),
            client_id: cfg.client_id.clone(),
        };
        let mut chosen = Auth::for_choice(&mine, Box::new(vault));
        assert!(chosen.token_for("https://My.Server/").is_ok());
        for other in [PRODUCTION_RELAY, STAGING_RELAY, "https://my.server.example"] {
            assert_eq!(
                chosen.token_for(other),
                Err(AuthError::NotCovered(other.into()))
            );
        }
        assert!(
            !chosen.pages,
            "its browser sign-in goes straight to the issuer"
        );

        // A request takes the chosen sign-in only for that server; Yoke's own takes the rest.
        assert_eq!(
            chosen_for("https://MY.server/", Some(mine.clone())),
            Some(mine.clone())
        );
        assert_eq!(chosen_for(PRODUCTION_RELAY, Some(mine.clone())), None);
        assert_eq!(chosen_for("https://my.server", None), None);
        // Each keeps its refresh token in its own Keychain item; Yoke's own keeps today's.
        assert_eq!(vault_for(None).account, "refresh");
        assert_eq!(vault_for(Some(&mine)).account, "refresh:https://my.server");
        assert_eq!(vault_for(None).label_account(), "refresh-for");
        let label = vault_for(Some(&mine)).label_account();
        assert_eq!(label, "refresh-for:https://my.server");
        let lookalike = crate::server::Choice {
            address: "https://my.server-for".into(),
            ..mine.clone()
        };
        assert_ne!(vault_for(Some(&lookalike)).account, label);
    }

    #[test]
    fn a_sign_in_set_up_for_another_server_goes_to_that_one_alone() {
        let (cfg, seen) = clerk_ok();
        let vault = Mem::default();
        signed_in(&vault, &cfg, "rt-1");
        // Yoke's own sign-in, set up for the server YOKE_RELAY names, answers for that one alone.
        let mut own = Auth::new(cfg.clone(), Box::new(vault));
        own.servers = Servers::for_config(&cfg, "https://relay.override");
        assert!(own.token_for("https://relay.override").is_ok());
        let asked = seen.lock().unwrap().len();
        assert_eq!(
            own.token_for("https://my.server"),
            Err(AuthError::NotCovered("https://my.server".into()))
        );
        assert_eq!(seen.lock().unwrap().len(), asked, "Clerk was asked for it");
    }

    /// Two people signed in on this Mac, each to a server of their own, with fake tokens. It runs
    /// itself in processes of its own: the sign-ins and `YOKE_RELAY` are the whole process's.
    #[test]
    fn each_server_gets_only_its_own_sign_in_whichever_is_in_use() {
        use crate::relay::{base, PRODUCTION_RELAY, STAGING_RELAY};
        const MINE: &str = "https://my.server";
        const CASE: &str = "YOKE_TEST_SERVER_CASE";
        let Ok(case) = std::env::var(CASE) else {
            for (case, set) in [
                ("chosen", None),
                ("overridden", Some(("YOKE_RELAY", STAGING_RELAY))),
                (
                    "names Yoke's",
                    Some(("YOKE_CLERK_ISSUER", "https://clerk.yoke.test")),
                ),
            ] {
                let home = tempfile::tempdir().unwrap();
                let mut run = std::process::Command::new(std::env::current_exe().unwrap());
                run.args(["--exact", "--nocapture"])
                    .arg("auth::tests::each_server_gets_only_its_own_sign_in_whichever_is_in_use")
                    .env("HOME", home.path())
                    .env("YOKE_DATA_DIR", home.path())
                    .env(CASE, case)
                    .env("YOKE_CLERK_CLIENT_ID", "client_yoke")
                    .env("YOKE_CLERK_ISSUER", "https://clerk.other.test")
                    .env_remove("YOKE_RELAY")
                    .envs(set);
                let out = run.output().unwrap();
                let said = String::from_utf8_lossy(&out.stdout);
                assert!(out.status.success(), "{case}: {out:?}");
                assert!(said.contains("1 passed"), "{case} ran nothing: {said}");
            }
            return;
        };
        if case == "names Yoke's" {
            // However it got into server.json, a server naming Yoke's sign-in is never used.
            let c = crate::server::Choice {
                address: MINE.into(),
                issuer: "https://Clerk.yoke.test/".into(),
                client_id: "mac".into(),
            };
            let dir = crate::store::Store::default_dir();
            assert!(crate::server::choose(&dir, Some(c.clone()), 1).is_err());
            crate::store::write_json(&dir.join("server.json"), &c).unwrap();
            assert_eq!(crate::server::chosen_in(&dir), None);
            let why = crate::server::problem(&dir).unwrap();
            assert!(why.contains("Yoke's own sign-in"), "{why}");
            let used = with_chosen(&c, |a| Ok(a.cfg.clone()));
            assert!(matches!(used, Err(AuthError::NotConfigured(_))));
            return;
        }
        let token = |user: &str| {
            let claims = format!(r#"{{"sub":"{user}"}}"#);
            format!("h.{}.s", B64.encode(claims.as_bytes()))
        };
        let (yokes, mines) = (token("user_yoke"), token("user_mine"));
        let choice = crate::server::Choice {
            address: MINE.into(),
            issuer: "http://127.0.0.1:9".into(),
            client_id: "mac".into(),
        };
        // Signed in to the chosen server, over a vault in memory, then to Yoke.
        sign_in_as("Mine", &mines);
        let was = AUTH.lock().unwrap().take().unwrap();
        let mut a = Auth::for_choice(&choice, Box::new(Mem::default()));
        (a.access, a.person) = (was.access, was.person);
        noting(&mut a, &KNOWN, Some(&choice), |_| ());
        *CHOSEN.lock().unwrap() = Some((choice.clone(), a));
        sign_in_as("Yoke", &yokes);
        let choose = |c| crate::server::CHOSEN_HERE.with(|here| *here.borrow_mut() = c);
        let user = || person().unwrap().unwrap().user_id;
        let refused = |server: &str| Err(AuthError::NotCovered(server.into()));

        choose(Some(choice));
        if case == "overridden" {
            assert_eq!(base(), STAGING_RELAY, "YOKE_RELAY wins");
            assert_eq!(user(), "user_yoke");
            assert_eq!(last_known_person().unwrap().user_id, "user_yoke");
            assert_eq!(access_token_for(&base()), Ok(yokes));
            assert_eq!(access_token_for(MINE), refused(MINE));
            return;
        }
        assert_eq!(base(), MINE);
        assert_eq!(user(), "user_mine");
        assert_eq!(last_known_person().unwrap().user_id, "user_mine");
        assert_eq!(access_token_for(&base()), Ok(mines.clone()));
        // Projects already shared on Yoke's servers keep Yoke's own sign-in there, and what names
        // the person in use never takes it.
        for relay in [PRODUCTION_RELAY, STAGING_RELAY] {
            assert_eq!(access_token_for(relay), Ok(yokes.clone()));
            assert_eq!(local_user_of(relay), LocalUser::Known("user_yoke".into()));
            assert_eq!(token_of("user_mine", relay), refused(relay));
        }
        assert_eq!(local_user_of(MINE), LocalUser::Known("user_mine".into()));
        assert_eq!(
            access_token_for("https://other.server"),
            refused("https://other.server")
        );
        // Asking for the other sign-in's token changes no one's name.
        assert_eq!(last_known_person().unwrap().user_id, "user_mine");
        // Back on yoke.is, the server left behind gets nothing.
        choose(None);
        assert_eq!(base(), PRODUCTION_RELAY);
        assert_eq!(user(), "user_yoke");
        assert_eq!(last_known_person().unwrap().user_id, "user_yoke");
        assert_eq!(access_token_for(MINE), refused(MINE));
    }

    #[test]
    fn a_browser_sign_in_finishes_only_with_the_server_it_started_with() {
        let mine = crate::server::Choice {
            address: "https://my.server".into(),
            issuer: "https://clerk.my.server".into(),
            client_id: "mac".into(),
        };
        // The choice changes (Undo, Use yoke.is) while the browser is open.
        let now = Mutex::new(Some(mine.clone()));
        let got = where_started(
            || now.lock().unwrap().clone(),
            |started| {
                assert_eq!(started, Some(&mine));
                *now.lock().unwrap() = None;
                Ok("code")
            },
            |_, _: &str| -> Result<(), AuthError> { panic!("exchanged with another sign-in") },
        );
        assert_eq!(got, Err(AuthError::Account(SERVER_CHANGED.into())));
        // Unchanged, the exchange gets the sign-in the browser started with.
        let same = where_started(
            || Some(mine.clone()),
            |_| Ok("code"),
            |started, code| Ok((started.cloned(), code)),
        );
        assert_eq!(same, Ok((Some(mine.clone()), "code")));
    }

    #[test]
    fn a_sign_in_to_a_chosen_server_waits_for_the_person_to_confirm_a_changed_one() {
        let mine = crate::server::Choice {
            address: "https://my.server".into(),
            issuer: "https://clerk.my.server".into(),
            client_id: "mac".into(),
        };
        assert_eq!(unchanged(&mine, Ok(mine.clone())), Ok(()));
        let moved = crate::server::Choice {
            issuer: "https://clerk.elsewhere".into(),
            ..mine.clone()
        };
        let Err(AuthError::Account(why)) = unchanged(&mine, Ok(moved)) else {
            panic!("a changed sign-in went ahead");
        };
        assert_eq!(why, format!("https://my.server{SIGN_IN_CHANGED}"));
        assert_eq!(
            unchanged(&mine, Err("unreachable".into())),
            Err(AuthError::Account("unreachable".into()))
        );
    }

    #[test]
    fn a_browser_sign_in_uses_only_the_pages_of_a_relay_the_sign_in_is_for() {
        // A sign-in set up apart from Yoke's: on Yoke's server, or on the one it was set up for.
        let (cfg, _) = clerk_ok();
        let pages = |base: &str| relay_pages(&Servers::for_config(&cfg, base), base);
        assert_eq!(
            pages("https://yoke.is/").as_deref(),
            Some(crate::relay::PRODUCTION_RELAY)
        );
        assert_eq!(
            pages("https://my.server").as_deref(),
            Some("https://my.server")
        );
        // Yoke's own sign-in on another server: straight to Clerk.
        let own = Servers::of(true, Some("https://my.server"));
        assert_eq!(relay_pages(&own, "https://my.server"), None);
        assert_eq!(
            relay_pages(&own, crate::relay::STAGING_RELAY).as_deref(),
            Some(crate::relay::STAGING_RELAY)
        );
    }

    #[test]
    fn a_sign_in_for_another_server_opens_clerks_own_page_and_one_for_the_apps_relay_its_page() {
        let authorize =
            "https://clerk.example/oauth/authorize?response_type=code&client_id=c1&state=s";
        // Yoke's own sign-in on another server: no relay's pages, so Clerk's page as it is.
        let own = Servers::of(true, Some("https://my.server"));
        let other = relay_pages(&own, "https://my.server");
        assert_eq!(sign_in_page(other.as_deref(), authorize, false), authorize);
        assert_eq!(
            sign_in_page(other.as_deref(), authorize, true),
            format!("{authorize}#log-in")
        );
        // The same sign-in on the app's relay goes through that relay's sign-in page.
        let mine = relay_pages(&own, crate::relay::PRODUCTION_RELAY);
        let page = sign_in_page(mine.as_deref(), authorize, false);
        assert_eq!(
            page.split_once('?').unwrap().0,
            format!("{}/sign-in", crate::relay::PRODUCTION_RELAY)
        );
    }

    #[test]
    fn an_account_action_for_a_server_the_sign_in_isnt_for_sends_nothing() {
        let (cfg, seen) = clerk_ok();
        let vault = Mem::default();
        signed_in(&vault, &cfg, "rt-1");
        let mut auth = Auth::new(cfg, Box::new(vault.clone()));
        auth.servers = Servers::Only("https://my.server".into());
        assert_eq!(
            auth.delete_account(
                "user_1",
                crate::relay::PRODUCTION_RELAY,
                |_, _| panic!("asked a server the sign-in isn't for"),
                |_| panic!("cleared without a deletion"),
            ),
            Err(AuthError::NotCovered(crate::relay::PRODUCTION_RELAY.into()))
        );
        assert!(vault.get().unwrap().is_some(), "the session is kept");
        assert!(
            !seen.lock().unwrap().iter().any(|c| c.0 == "/oauth/token"),
            "a token was fetched for it"
        );
    }

    #[test]
    fn a_profile_token_for_a_server_the_sign_in_isnt_for_asks_clerk_nothing() {
        let (cfg, seen) = clerk_ok();
        let vault = Mem::default();
        signed_in(&vault, &cfg, "rt-1");
        let mut auth = Auth::new(cfg, Box::new(vault));
        auth.servers = Servers::Only("https://my.server".into());
        assert_eq!(
            auth.token_of("user_1", crate::relay::PRODUCTION_RELAY),
            Err(AuthError::NotCovered(crate::relay::PRODUCTION_RELAY.into()))
        );
        assert!(seen.lock().unwrap().is_empty(), "Clerk was asked");
    }

    #[test]
    fn a_token_for_a_server_the_sign_in_isnt_for_is_never_handed_out() {
        let (cfg, seen) = clerk_ok();
        let vault = Mem::default();
        signed_in(&vault, &cfg, "rt-1");
        let mut auth = Auth::new(cfg, Box::new(vault));
        auth.servers = Servers::Only("https://my.server".into());
        let refused = auth.token_for("https://yoke.is/").unwrap_err();
        assert_eq!(refused, AuthError::NotCovered("https://yoke.is".into()));
        assert!(
            refused.to_string().contains("isn't for https://yoke.is,"),
            "{refused}"
        );
        assert!(seen.lock().unwrap().is_empty(), "Clerk was asked for it");
        assert!(auth
            .token_for("https://my.server")
            .unwrap()
            .starts_with("h."));
        // Nor is the token it now holds.
        assert_eq!(
            auth.token_for(crate::relay::STAGING_RELAY),
            Err(AuthError::NotCovered(crate::relay::STAGING_RELAY.into()))
        );
        assert_eq!(
            auth.token_of("user_1", "https://other.server"),
            Err(AuthError::NotCovered("https://other.server".into()))
        );
    }

    #[test]
    fn with_one_org_the_relay_names_it() {
        let (mut auth, seen) = one_org((200, r#"{"org":"org_9","name":" Hooli hackathon "}"#));
        let p = auth.person().unwrap().unwrap();
        assert_eq!(p.org.as_deref(), Some("org_9"));
        assert_eq!(p.org_name.as_deref(), Some("Hooli hackathon"));
        let paths: Vec<String> = seen.lock().unwrap().iter().map(|c| c.0.clone()).collect();
        assert_eq!(paths.iter().filter(|p| *p == "/api/orgs/org_9").count(), 1);
        // Read once: asking again asks no one.
        auth.person().unwrap();
        assert_eq!(seen.lock().unwrap().len(), paths.len());
    }

    #[test]
    fn the_relay_is_not_asked_when_the_token_names_the_org() {
        let (mut auth, seen) = one_org((200, r#"{"name":"From the relay"}"#));
        let named = format!(
            "h.{}.s",
            B64.encode(br#"{"sub":"user_1","org_id":"org_9","granted_orgs":[{"id":"org_9","name":"Acme"},{"id":"org_2","name":"B"}]}"#)
        );
        auth.access = Some(Access {
            token: named,
            renew_at: SystemTime::now() + Duration::from_secs(3600),
        });
        assert_eq!(
            auth.person().unwrap().unwrap().org_name.as_deref(),
            Some("Acme")
        );
        let paths: Vec<String> = seen.lock().unwrap().iter().map(|c| c.0.clone()).collect();
        assert_eq!(paths, ["/oauth/userinfo"]);
    }

    #[test]
    fn a_long_org_name_is_cut_without_trailing_space() {
        let long = format!(r#"{{"name":"{} tail"}}"#, "x".repeat(ORG_NAME_CHARS - 1));
        let (mut auth, _) = one_org((200, Box::leak(long.into_boxed_str())));
        let name = auth.person().unwrap().unwrap().org_name.unwrap();
        assert_eq!(name, "x".repeat(ORG_NAME_CHARS - 1));
    }

    #[test]
    fn a_relay_that_cant_name_the_org_leaves_it_out_and_sign_in_goes_on() {
        for answer in [
            (500, "{}"),
            (403, r#"{"error":"not_member"}"#),
            (200, r#"{"org":"org_9","name":null}"#),
            (200, "not json"),
        ] {
            let (mut auth, _) = one_org(answer);
            let p = auth.person().unwrap().unwrap();
            assert_eq!(
                (p.name.as_str(), p.org_name),
                ("Jane Doe", None),
                "{answer:?}"
            );
        }
    }

    #[test]
    fn pkce_is_s256_and_state_is_fresh() {
        // RFC 7636 appendix B.
        assert_eq!(
            challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
        assert_eq!(random_b64(32).len(), 43);
        assert_ne!(random_b64(16), random_b64(16));
    }

    #[test]
    fn signs_in_through_one_loopback_callback() {
        let (cfg, seen) = clerk_ok();
        let vault = Mem::default();
        let mut auth = Auth::new(cfg, Box::new(vault.clone()));
        let (mut browser, mut redirect) = (None, String::new());
        let person = auth
            .sign_in(
                |url| {
                    assert_eq!(param(url, "code_challenge_method"), "S256");
                    assert_eq!(param(url, "client_id"), "client_yoke");
                    assert_eq!(param(url, "scope"), SCOPES);
                    redirect = param(url, "redirect_uri");
                    assert!(
                        redirect.starts_with("http://127.0.0.1:")
                            && !redirect.starts_with("http://127.0.0.1:0/")
                    );
                    let chal = param(url, "code_challenge");
                    browser = Some((
                        chal,
                        browse(format!("{redirect}?code=c-1&state={}", param(url, "state"))),
                    ));
                    Ok(())
                },
                Duration::from_secs(5),
                &AtomicBool::new(false),
            )
            .unwrap();
        assert_eq!(
            person,
            Person {
                user_id: "user_1".into(),
                name: "Jane Doe".into(),
                email: "jane@example.com".into(),
                email_verified: true,
                photo: None,
                org: Some("org_9".into()),
                org_name: None,
                username: None,
            }
        );
        let (chal, browser) = browser.unwrap();
        assert_eq!(browser.join().unwrap(), "HTTP/1.1 200 OK");
        let exchange = seen.lock().unwrap()[0].1.clone();
        assert!(exchange.contains("code=c-1"));
        assert_eq!(
            challenge(&dec(exchange.split("code_verifier=").nth(1).unwrap())),
            chal
        );
        assert!(vault.get().unwrap().is_some());
    }

    #[test]
    fn a_finished_sign_in_sends_the_browser_off_the_loopback_address() {
        let full = |url: String| {
            std::thread::spawn(move || {
                let rest = url.strip_prefix("http://").unwrap();
                let (host, path) = rest.split_once('/').unwrap();
                let mut s = TcpStream::connect(host).unwrap();
                write!(s, "GET /{path} HTTP/1.1\r\nHost: {host}\r\n\r\n").unwrap();
                let mut out = String::new();
                s.read_to_string(&mut out).unwrap();
                out
            })
        };
        let wait = || Instant::now() + Duration::from_secs(5);
        // With a page to go to, the browser is sent there instead of staying on 127.0.0.1.
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let browser = full(format!(
            "http://127.0.0.1:{port}/callback?code=c-1&state=s1"
        ));
        let done = Some("https://relay.test/signed-in");
        let code = await_callback(&l, "s1", wait(), &AtomicBool::new(false), done).unwrap();
        assert_eq!(code, "c-1");
        let out = browser.join().unwrap();
        assert!(out.starts_with("HTTP/1.1 303 See Other\r\n"), "{out}");
        assert!(
            out.contains("\r\nLocation: https://relay.test/signed-in\r\n"),
            "{out}"
        );
        // Without one, the loopback page still offers to open the app.
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let browser = full(format!(
            "http://127.0.0.1:{port}/callback?code=c-2&state=s2"
        ));
        await_callback(&l, "s2", wait(), &AtomicBool::new(false), None).unwrap();
        let out = browser.join().unwrap();
        assert!(out.starts_with("HTTP/1.1 200 OK"), "{out}");
        assert!(
            out.contains("http-equiv=\"refresh\" content=\"0; url=yoke://open\""),
            "{out}"
        );
        assert!(
            out.contains("<a href=\"yoke://open\">Open Yoke</a>"),
            "{out}"
        );
        assert!(
            out.contains("\r\nReferrer-Policy: no-referrer\r\n"),
            "{out}"
        );
        // An address that would split the header stays on the loopback page.
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let browser = full(format!(
            "http://127.0.0.1:{port}/callback?code=c-3&state=s3"
        ));
        let bad = Some("https://relay.test/x\r\nSet-Cookie: a=b");
        await_callback(&l, "s3", wait(), &AtomicBool::new(false), bad).unwrap();
        assert!(browser.join().unwrap().starts_with("HTTP/1.1 200 OK"));
        assert_eq!(
            signed_in_page("https://relay-staging.yoke.is/"),
            "https://relay-staging.yoke.is/signed-in"
        );
    }

    #[test]
    fn a_browser_whose_headers_arrive_late_still_reads_the_whole_reply() {
        // The request line first and its headers a moment later, as a slow or busy client
        // sends them: replying and closing with those still unread would reset the connection.
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let browser = std::thread::spawn(move || {
            let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
            write!(s, "GET /callback?code=c-9&state=s9 HTTP/1.1\r\n").unwrap();
            std::thread::sleep(Duration::from_millis(300));
            let _ = write!(
                s,
                "Host: 127.0.0.1:{port}\r\nUser-Agent: test\r\nAccept: text/html\r\n\r\n"
            );
            // Time for a reset, if one comes, to land before the reply is read.
            std::thread::sleep(Duration::from_millis(200));
            let mut out = String::new();
            s.read_to_string(&mut out).map(|_| out)
        });
        let wait = Instant::now() + Duration::from_secs(5);
        let code = await_callback(&l, "s9", wait, &AtomicBool::new(false), None).unwrap();
        assert_eq!(code, "c-9");
        let out = browser
            .join()
            .unwrap()
            .expect("the reply reads without a reset");
        assert!(out.starts_with("HTTP/1.1 200 OK"), "{out}");
        assert!(out.contains("Signed in. Back to Yoke."), "{out}");
    }

    #[test]
    fn an_idle_preconnect_holds_the_callback_up_for_one_read_budget_only() {
        // A browser may open a connection it never sends on, before the real callback.
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let idle = TcpStream::connect(("127.0.0.1", port)).unwrap();
        let browser = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(100));
            let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
            write!(
                s,
                "GET /callback?code=c-8&state=s8 HTTP/1.1\r\nHost: x\r\n\r\n"
            )
            .unwrap();
            let mut out = String::new();
            let _ = s.read_to_string(&mut out);
        });
        let start = Instant::now();
        let wait = start + Duration::from_secs(20);
        let code = await_callback(&l, "s8", wait, &AtomicBool::new(false), None).unwrap();
        assert_eq!(code, "c-8");
        // One 5 s budget plus the short drain; reading headers on its own timeout took 10 s.
        assert!(
            start.elapsed() < Duration::from_secs(8),
            "{:?}",
            start.elapsed()
        );
        browser.join().unwrap();
        drop(idle);
    }

    #[test]
    fn a_callback_with_the_wrong_state_is_refused() {
        let (cfg, seen) = clerk_ok();
        let vault = Mem::default();
        let mut auth = Auth::new(cfg, Box::new(vault.clone()));
        let mut browser = None;
        let err = auth
            .sign_in(
                |url| {
                    browser = Some(browse(format!(
                        "{}?code=c-1&state=forged",
                        param(url, "redirect_uri")
                    )));
                    Ok(())
                },
                Duration::from_secs(5),
                &AtomicBool::new(false),
            )
            .unwrap_err();
        assert_eq!(err, AuthError::Refused("state mismatch".into()));
        assert_eq!(browser.unwrap().join().unwrap(), "HTTP/1.1 400 Bad Request");
        assert!(seen.lock().unwrap().is_empty(), "no code exchange");
        assert_eq!(vault.get().unwrap(), None);
    }

    #[test]
    fn refresh_replaces_a_rotated_token_and_caches_the_access_token() {
        let (cfg, seen) = clerk_ok();
        let vault = Mem::default();
        signed_in(&vault, &cfg, "rt-1");
        let mut auth = Auth::new(cfg, Box::new(vault.clone()));
        let first = auth.access_token().unwrap();
        assert_eq!(auth.access_token().unwrap(), first);
        assert_eq!(vault.get().unwrap().as_deref(), Some("rt-2"));
        // The rotated token is labelled too, so the next launch still uses it.
        assert_eq!(auth.saved(), Ok(Some("rt-2".into())));
        let calls = seen.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert!(
            calls[0].1.contains("grant_type=refresh_token")
                && calls[0].1.contains("refresh_token=rt-1")
        );
    }

    #[test]
    fn a_token_that_expired_while_the_mac_slept_is_renewed() {
        let (cfg, seen) = clerk_ok();
        let vault = Mem::default();
        signed_in(&vault, &cfg, "rt-1");
        let mut auth = Auth::new(cfg, Box::new(vault));
        auth.access_token().unwrap();
        // Asleep for a day: the monotonic clock stood still, the wall clock did not.
        auth.clock = || SystemTime::now() + Duration::from_secs(86400);
        auth.access_token().unwrap();
        assert_eq!(seen.lock().unwrap().len(), 2, "refreshed after waking");
    }

    #[test]
    fn invalid_grant_signs_out() {
        let (cfg, _) = fake_clerk(|_, _| (400, r#"{"error":"invalid_grant"}"#.into()));
        let vault = Mem::default();
        signed_in(&vault, &cfg, "rt-old");
        let mut auth = Auth::new(cfg, Box::new(vault.clone()));
        assert_eq!(auth.access_token(), Err(AuthError::SignedOut));
        assert_eq!(vault.get().unwrap(), None);
        assert_eq!(auth.person(), Ok(None));
    }

    #[test]
    fn sign_out_revokes_and_clears_the_keychain() {
        let (cfg, seen) = clerk_ok();
        let vault = Mem::default();
        signed_in(&vault, &cfg, "rt-1");
        let mut auth = Auth::new(cfg, Box::new(vault.clone()));
        auth.access_token().unwrap();
        auth.sign_out().unwrap();
        assert_eq!(vault.get().unwrap(), None);
        let calls = seen.lock().unwrap();
        let (path, body) = calls.last().unwrap();
        assert_eq!(path, "/oauth/token/revoke");
        assert!(body.contains("token=rt-2"));
        drop(calls);
        assert_eq!(auth.access_token(), Err(AuthError::SignedOut));
    }

    /// A refresh token saved by an older version, which keeps no label: a JWT names its
    /// issuer (and maybe its client) in its claims, an opaque one names nothing.
    fn old_token(claims: &str) -> String {
        format!("h.{}.s", B64.encode(claims))
    }

    #[test]
    fn a_saved_sign_in_is_used_only_by_the_sign_in_it_came_from() {
        let (cfg, seen) = clerk_ok();
        let other_issuer = Config {
            issuer: "https://other.example".into(),
            ..cfg.clone()
        };
        let other_client = Config {
            client_id: "client_other".into(),
            ..cfg.clone()
        };
        for saved_by in [other_issuer, other_client.clone()] {
            let vault = Mem::default();
            signed_in(&vault, &saved_by, "rt-1");
            let mut auth = Auth::new(cfg.clone(), Box::new(vault.clone()));
            assert_eq!(auth.access_token(), Err(AuthError::SignedOut));
            assert_eq!(auth.local_user(), Ok(LocalUser::SignedOut));
            // Signing out drops it here without sending it to a sign-in it isn't for.
            assert_eq!(auth.sign_out(), Ok(()));
            assert_eq!(vault.get().unwrap(), None);
            assert!(
                seen.lock().unwrap().is_empty(),
                "{:?}",
                seen.lock().unwrap()
            );
        }
        // A mismatch leaves it saved for the sign-in it belongs to.
        let vault = Mem::default();
        signed_in(&vault, &other_client, "rt-1");
        let mut auth = Auth::new(cfg.clone(), Box::new(vault.clone()));
        assert_eq!(auth.access_token(), Err(AuthError::SignedOut));
        assert_eq!(vault.get().unwrap().as_deref(), Some("rt-1"));
        assert!(seen.lock().unwrap().is_empty());
        // The same issuer, written another way, is the same sign-in.
        let same = Config {
            issuer: format!("{}/", cfg.issuer),
            ..cfg.clone()
        };
        let vault = Mem::default();
        signed_in(&vault, &same, "rt-1");
        let mut auth = Auth::new(cfg, Box::new(vault));
        assert!(auth.access_token().is_ok());
        assert_eq!(seen.lock().unwrap().len(), 1);
    }

    #[test]
    fn a_sign_in_set_up_separately_takes_one_saved_before_labels_only_when_it_names_both() {
        let (cfg, seen) = clerk_ok();
        let fixtures = [
            // v0.1.29's only Keychain item: the bare refresh token.
            ("rt-opaque".to_string(), false),
            // One that names no client can't be told for this sign-in's.
            (old_token(&format!(r#"{{"iss":"{}"}}"#, cfg.issuer)), false),
            (
                old_token(&format!(r#"{{"client_id":"{}"}}"#, cfg.client_id)),
                false,
            ),
            (
                old_token(&format!(
                    r#"{{"iss":"{}/","client_id":"{}"}}"#,
                    cfg.issuer, cfg.client_id
                )),
                true,
            ),
            (
                old_token(&format!(
                    r#"{{"iss":"{}","azp":"{}"}}"#,
                    cfg.issuer, cfg.client_id
                )),
                true,
            ),
            (
                old_token(&format!(
                    r#"{{"iss":"{}","client_id":"{}"}}"#,
                    cfg.issuer, cfg.client_id
                )),
                true,
            ),
            (
                old_token(&format!(
                    r#"{{"iss":"{}","client_id":"client_other"}}"#,
                    cfg.issuer
                )),
                false,
            ),
            (old_token(r#"{"iss":"https://other.example"}"#), false),
        ];
        for (token, kept) in fixtures {
            seen.lock().unwrap().clear();
            let vault = Mem::default();
            vault.set(&token).unwrap();
            let mut auth = Auth::new(cfg.clone(), Box::new(vault.clone()));
            assert_eq!(auth.access_token().is_ok(), kept, "{token}");
            let sent = seen.lock().unwrap().clone();
            assert_eq!(sent.len(), usize::from(kept), "{token}: {sent:?}");
            if !kept {
                assert_eq!(
                    vault.get().unwrap(),
                    Some(token),
                    "a mismatch deletes nothing"
                );
            }
        }
    }

    /// `cfg`'s sign-in as the one this build was made with, over `vault`.
    fn yokes(cfg: &Config, vault: &Mem) -> Auth {
        Auth::built_with(cfg.clone(), Box::new(vault.clone()), Some(cfg.clone()))
    }

    #[test]
    fn a_build_made_with_another_sign_in_takes_no_token_that_names_none() {
        let (cfg, seen) = clerk_ok();
        let vault = Mem::default();
        vault.set("rt-1").unwrap();
        let other_client = Config {
            client_id: "client_other".into(),
            ..cfg.clone()
        };
        for built in [None, Some(other_client)] {
            let mut auth = Auth::built_with(cfg.clone(), Box::new(vault.clone()), built);
            assert_eq!(auth.access_token(), Err(AuthError::SignedOut));
        }
        assert!(seen.lock().unwrap().is_empty(), "sends nothing");
        assert_eq!(vault.get().unwrap().as_deref(), Some("rt-1"));
    }

    #[test]
    fn a_refused_sign_in_that_names_none_stays_saved_and_is_asked_about_once() {
        let (cfg, seen) = fake_clerk(|_, _| (400, r#"{"error":"invalid_grant"}"#.into()));
        let vault = Mem::default();
        vault.set("rt-1").unwrap();
        let mut auth = yokes(&cfg, &vault);
        assert_eq!(auth.access_token(), Err(AuthError::SignedOut));
        assert_eq!(auth.access_token(), Err(AuthError::SignedOut));
        assert_eq!(auth.local_user(), Ok(LocalUser::SignedOut));
        assert_eq!(seen.lock().unwrap().len(), 1);
        assert_eq!(vault.get().unwrap().as_deref(), Some("rt-1"), "kept");

        // One this sign-in saved itself is gone once Clerk ends its session.
        signed_in(&vault, &cfg, "rt-2");
        assert_eq!(auth.access_token(), Err(AuthError::SignedOut));
        assert_eq!(vault.get().unwrap(), None);
    }

    #[test]
    fn an_update_keeps_the_sign_in_an_earlier_version_saved() {
        let (cfg, seen) = clerk_ok();
        // All v0.1.37 saved: a bare refresh token that says nothing of where it came from.
        let vault = Mem::default();
        vault.set("rt-1").unwrap();
        let mut auth = yokes(&cfg, &vault);
        assert_eq!(auth.local_user(), Ok(LocalUser::Unresolved));
        assert_eq!(auth.person().unwrap().unwrap().user_id, "user_1");
        assert!(seen.lock().unwrap()[0].1.contains("refresh_token=rt-1"));
        // Its first refresh labels it, so the next launch needs no such guess.
        let mut next = Auth::new(cfg.clone(), Box::new(vault.clone()));
        assert!(next.access_token().is_ok());

        // Back on v0.1.37 for a while, which saves a new token and leaves the label as it was.
        vault.set("rt-older-version").unwrap();
        assert!(yokes(&cfg, &vault).access_token().is_ok());
    }

    #[test]
    fn yokes_own_sign_in_takes_no_token_known_to_be_anothers() {
        let (cfg, seen) = clerk_ok();
        let other = Config {
            issuer: "https://other.example".into(),
            ..cfg.clone()
        };
        let named = |claims: String| {
            let vault = Mem::default();
            vault.set(&old_token(&claims)).unwrap();
            vault
        };
        // Labelled for another sign-in, then saved again by a version that keeps no label.
        let relabelled = Mem::default();
        signed_in(&relabelled, &other, "rt-1");
        relabelled.set("rt-2").unwrap();
        for (what, vault) in [
            (
                "another issuer",
                named(r#"{"iss":"https://other.example"}"#.into()),
            ),
            (
                "another client",
                named(r#"{"client_id":"client_other"}"#.into()),
            ),
            (
                "this issuer, another client",
                named(format!(
                    r#"{{"iss":"{}","azp":"client_other"}}"#,
                    cfg.issuer
                )),
            ),
            ("another's label", relabelled),
        ] {
            let before = vault.get().unwrap();
            let mut auth = yokes(&cfg, &vault);
            assert_eq!(auth.access_token(), Err(AuthError::SignedOut), "{what}");
            assert_eq!(vault.get().unwrap(), before, "{what}: deletes nothing");
            assert!(seen.lock().unwrap().is_empty(), "{what}: sends nothing");
        }
    }

    #[test]
    fn what_this_version_saves_an_older_one_still_reads_and_the_reverse() {
        let (cfg, _seen) = clerk_ok();
        let vault = Mem::default();
        let mut auth = Auth::new(cfg.clone(), Box::new(vault.clone()));
        auth.adopt(TokenResponse {
            access_token: "at".into(),
            expires_in: None,
            refresh_token: Some("rt-new".into()),
        })
        .unwrap();
        // v0.1.29 reads the token item alone: still the bare token.
        assert_eq!(vault.get().unwrap().as_deref(), Some("rt-new"));
        let label: serde_json::Value =
            serde_json::from_str(&vault.label().unwrap().unwrap()).unwrap();
        assert_eq!(label["issuer"], cfg.issuer.as_str());
        assert_eq!(label["client_id"], cfg.client_id.as_str());
        // v0.1.29 then saves a token of its own over it, leaving this version's label: that
        // label names the token it was written for, not this one.
        vault.set("rt-from-old-version").unwrap();
        let auth = Auth::new(cfg, Box::new(vault));
        assert_eq!(auth.saved(), Ok(None));
    }

    #[test]
    fn issuers_written_differently_are_one_issuer_and_lookalikes_are_not() {
        let a = "https://clerk.example.com";
        for same in [
            "https://Clerk.Example.com/",
            "https://clerk.example.com:443",
            " https://clerk.example.com",
        ] {
            assert!(same_issuer(a, same), "{same}");
        }
        for other in [
            "http://clerk.example.com",
            "https://clerk.example.com:8443",
            "https://clerk.example.com.evil.test",
            "https://user@clerk.example.com",
            "https://clerk.example.com/?x=1",
            "https://clerk.example.com/other",
            "not an address",
        ] {
            assert!(!same_issuer(a, other), "{other}");
        }
    }

    #[test]
    fn a_refusal_names_only_the_servers_scheme_host_and_port() {
        let said =
            AuthError::NotCovered("https://me:pw@My.Server:8443/path?k=v#f".into()).to_string();
        assert!(
            said.starts_with("This Mac's sign-in isn't for https://my.server:8443, "),
            "{said}"
        );
        for hidden in ["me:", "pw", "/path", "k=v", "#f"] {
            assert!(!said.contains(hidden), "{said}");
        }
        let said = AuthError::NotCovered("not an address".into()).to_string();
        assert!(
            said.starts_with("This Mac's sign-in isn't for that address, "),
            "{said}"
        );
        assert!(said.ends_with(", or use yoke.is."), "{said}");
        assert_eq!(
            AuthError::NotCovered("https://yoke.is".into()).to_string(),
            "This Mac's sign-in isn't for https://yoke.is, so Yoke doesn't send it there. This needs Yoke's own sign-in."
        );
    }

    #[test]
    fn a_missing_token_says_whether_the_keychain_or_the_connection_failed() {
        #[derive(Clone)]
        struct Broken(Result<Option<String>, String>, Result<(), String>);
        impl Vault for Broken {
            fn get(&self) -> Result<Option<String>, String> {
                self.0.clone()
            }
            fn set(&self, _: &str) -> Result<(), String> {
                self.1.clone()
            }
            fn clear(&self) -> Result<(), String> {
                Ok(())
            }
        }
        // A refresh token that says it is for `cfg`: one that names nobody reads as signed out.
        let saved = |cfg: &Config| {
            let claims = format!(
                r#"{{"iss":"{}","client_id":"{}"}}"#,
                cfg.issuer, cfg.client_id
            );
            Ok(Some(old_token(&claims)))
        };
        let clerk = clerk_ok().0;
        let kind = |cfg: Config, vault: Broken| {
            let e = Auth::new(cfg, Box::new(vault)).access_token().unwrap_err();
            no_token(&e.to_string())
        };
        for vault in [
            Broken(Err(keychain_failed("read", -128)), Ok(())),
            Broken(Err(NOT_TEXT.into()), Ok(())),
            Broken(saved(&clerk), Err(keychain_failed("write", -25308))),
        ] {
            assert_eq!(kind(clerk.clone(), vault), NoToken::Keychain);
        }
        let nowhere = Config {
            issuer: "http://127.0.0.1:9".into(),
            client_id: "c".into(),
        };
        let kept = Broken(saved(&nowhere), Ok(()));
        assert_eq!(kind(nowhere, kept), NoToken::Unchecked);
        assert_eq!(kind(clerk, Broken(Ok(None), Ok(()))), NoToken::SignedOut);
        let unset = AuthError::NotConfigured("no issuer".into());
        assert_eq!(no_token(&unset.to_string()), NoToken::NotSetUp);
    }

    #[test]
    fn a_sign_out_the_keychain_refuses_keeps_the_session_and_says_so() {
        #[derive(Clone, Default)]
        struct Stuck(Mem);
        impl Vault for Stuck {
            fn get(&self) -> Result<Option<String>, String> {
                self.0.get()
            }
            fn label(&self) -> Result<Option<String>, String> {
                self.0.label()
            }
            fn set_label(&self, l: &str) -> Result<(), String> {
                self.0.set_label(l)
            }
            fn set(&self, t: &str) -> Result<(), String> {
                self.0.set(t)
            }
            fn clear(&self) -> Result<(), String> {
                Err("keychain locked".into())
            }
        }
        let (cfg, seen) = clerk_ok();
        let vault = Stuck::default();
        signed_in(&vault, &cfg, "rt-1");
        let mut auth = Auth::new(cfg, Box::new(vault.clone()));
        let who = auth.person().unwrap().unwrap();
        assert_eq!(
            auth.sign_out(),
            Err(AuthError::Account(SIGN_OUT_KEPT.into()))
        );
        // The saved sign-in is still in the Keychain and was never revoked at Clerk, so the
        // window keeps showing who it is.
        assert!(vault.get().unwrap().is_some());
        assert!(!seen
            .lock()
            .unwrap()
            .iter()
            .any(|(p, _)| p == "/oauth/token/revoke"));
        assert_eq!(auth.person(), Ok(Some(who)));
    }

    #[test]
    fn a_remove_the_keychain_refuses_keeps_the_session_and_says_so() {
        #[derive(Clone, Default)]
        struct Stuck(Mem);
        impl Vault for Stuck {
            fn get(&self) -> Result<Option<String>, String> {
                self.0.get()
            }
            fn label(&self) -> Result<Option<String>, String> {
                self.0.label()
            }
            fn set_label(&self, l: &str) -> Result<(), String> {
                self.0.set_label(l)
            }
            fn set(&self, t: &str) -> Result<(), String> {
                self.0.set(t)
            }
            fn clear(&self) -> Result<(), String> {
                Err("keychain locked".into())
            }
        }
        let (cfg, seen) = clerk_ok();
        let vault = Stuck::default();
        signed_in(&vault, &cfg, "rt-1");
        let mut auth = Auth::new(cfg, Box::new(vault.clone()));
        let who = auth.person().unwrap().unwrap();
        assert_eq!(
            auth.remove_mac("user_1", |_| Ok(())),
            Err(AuthError::Account(REMOVE_KEPT.into()))
        );
        // The next launch would sign back in with the saved sign-in, so this window keeps
        // showing who it is, and Clerk wasn't told to end a session this Mac still holds.
        assert!(vault.get().unwrap().is_some());
        assert!(!seen
            .lock()
            .unwrap()
            .iter()
            .any(|(p, _)| p == "/oauth/token/revoke"));
        assert_eq!(auth.person(), Ok(Some(who)));
    }

    #[test]
    fn a_keychain_that_refuses_the_read_still_lets_sign_out_clear_it() {
        #[derive(Clone, Default)]
        struct Unreadable(Mem);
        impl Vault for Unreadable {
            fn get(&self) -> Result<Option<String>, String> {
                Err("denied".into())
            }
            fn set(&self, t: &str) -> Result<(), String> {
                self.0.set(t)
            }
            fn clear(&self) -> Result<(), String> {
                self.0.clear()
            }
        }
        let (cfg, seen) = clerk_ok();
        let vault = Unreadable::default();
        signed_in(&vault.0, &cfg, "rt-1");
        let mut auth = Auth::new(cfg, Box::new(vault.clone()));
        assert_eq!(auth.sign_out(), Ok(()));
        assert_eq!(vault.0.get().unwrap(), None);
        assert!(seen.lock().unwrap().is_empty());
    }

    #[test]
    fn the_local_user_never_asks_clerk_or_refreshes() {
        let (cfg, seen) = clerk_ok();
        let vault = Mem::default();
        assert_eq!(
            Auth::new(cfg.clone(), Box::new(vault.clone())).local_user(),
            Ok(LocalUser::SignedOut)
        );
        signed_in(&vault, &cfg, "rt-1");
        let mut auth = Auth::new(cfg, Box::new(vault.clone()));
        // A saved session this launch hasn't loaded is not looked up just to name a folder.
        assert_eq!(auth.local_user(), Ok(LocalUser::Unresolved));
        assert!(seen.lock().unwrap().is_empty());
        // A token from this launch names its person even before the profile is read...
        auth.access_token().unwrap();
        seen.lock().unwrap().clear();
        assert_eq!(auth.local_user(), Ok(LocalUser::Known("user_1".into())));
        // ...and once it is due for renewal, still without a refresh.
        auth.person().unwrap();
        auth.access.as_mut().unwrap().renew_at = SystemTime::UNIX_EPOCH;
        seen.lock().unwrap().clear();
        assert_eq!(auth.local_user(), Ok(LocalUser::Known("user_1".into())));
        auth.person = None;
        assert_eq!(auth.local_user(), Ok(LocalUser::Known("user_1".into())));
        assert!(
            seen.lock().unwrap().is_empty(),
            "the local user called Clerk"
        );
        auth.forget().unwrap();
        assert_eq!(auth.local_user(), Ok(LocalUser::SignedOut));
    }

    #[test]
    fn a_sign_out_for_one_person_leaves_another_signed_in() {
        let (cfg, _) = clerk_ok();
        let vault = Mem::default();
        signed_in(&vault, &cfg, "rt-1");
        let mut auth = Auth::new(cfg, Box::new(vault.clone()));
        auth.person().unwrap();
        assert_eq!(
            auth.sign_out_as("user_other"),
            Err(AuthError::Account(ACCOUNT_CHANGED.into()))
        );
        assert!(vault.get().unwrap().is_some());
        auth.sign_out_as("user_1").unwrap();
        assert!(vault.get().unwrap().is_none());
    }

    #[test]
    fn removing_this_mac_clears_only_after_confirming_the_same_person() {
        let (cfg, seen) = clerk_ok();
        let vault = Mem::default();
        signed_in(&vault, &cfg, "rt-1");
        let mut auth = Auth::new(cfg, Box::new(vault.clone()));
        let refused = auth.remove_mac("user_other", |_| panic!("cleared another account"));
        assert_eq!(refused, Err(AuthError::Account(ACCOUNT_CHANGED.into())));
        assert!(vault.get().unwrap().is_some());
        // A failed clear keeps the person signed in, with words fit to show, to retry.
        assert_eq!(
            auth.remove_mac("user_1", |_| Err("Couldn't remove.".into())),
            Err(AuthError::Account("Couldn't remove.".into()))
        );
        assert!(vault.get().unwrap().is_some());
        let cleared = std::cell::RefCell::new(Vec::new());
        auth.remove_mac("user_1", |u| {
            cleared.borrow_mut().push(u.to_string());
            Ok(())
        })
        .unwrap();
        assert_eq!(*cleared.borrow(), ["user_1"]);
        assert_eq!(vault.get().unwrap(), None);
        assert_eq!(auth.local_user(), Ok(LocalUser::SignedOut));
        assert_eq!(
            seen.lock().unwrap().last().unwrap().0,
            "/oauth/token/revoke"
        );
    }

    #[test]
    fn a_username_is_kept_apart_from_the_name() {
        let token = format!("h.{}.s", B64.encode(br#"{"sub":"user_1"}"#));
        let (cfg, _) = fake_clerk(move |path, _| match path {
            "/oauth/token" => (
                200,
                format!(r#"{{"access_token":"{token}","expires_in":3600}}"#),
            ),
            "/oauth/userinfo" => (200, r#"{"sub":"user_1","preferred_username":"sam"}"#.into()),
            _ => (404, "{}".into()),
        });
        let vault = Mem::default();
        signed_in(&vault, &cfg, "rt-1");
        let p = Auth::new(cfg, Box::new(vault)).person().unwrap().unwrap();
        assert_eq!((p.name.as_str(), p.username.as_deref()), ("", Some("sam")));
    }

    #[test]
    fn removing_this_mac_signs_out_even_when_clerk_cant_revoke() {
        let token = format!("h.{}.s", B64.encode(br#"{"sub":"user_1"}"#));
        let (cfg, _) = fake_clerk(move |path, _| match path {
            "/oauth/token" => (
                200,
                format!(r#"{{"access_token":"{token}","expires_in":3600}}"#),
            ),
            "/oauth/userinfo" => (200, r#"{"sub":"user_1"}"#.into()),
            _ => (503, "{}".into()),
        });
        let vault = Mem::default();
        signed_in(&vault, &cfg, "rt-1");
        let mut auth = Auth::new(cfg, Box::new(vault.clone()));
        auth.remove_mac("user_1", |_| Ok(())).unwrap();
        assert_eq!(vault.get().unwrap(), None);
    }

    /// Clerk refuses every grant of an account deleted elsewhere (web, another Mac).
    fn clerk_deleted_after_sign_in() -> (Config, Seen, Arc<AtomicBool>) {
        let token = format!("h.{}.s", B64.encode(br#"{"sub":"user_1"}"#));
        let deleted = Arc::new(AtomicBool::new(false));
        let gone = deleted.clone();
        let (cfg, seen) = fake_clerk(move |path, _| match path {
            _ if gone.load(Ordering::SeqCst) => (400, r#"{"error":"invalid_grant"}"#.into()),
            "/oauth/token" => (
                200,
                format!(r#"{{"access_token":"{token}","expires_in":3600}}"#),
            ),
            "/oauth/userinfo" => (200, r#"{"sub":"user_1"}"#.into()),
            _ => (200, "{}".into()),
        });
        (cfg, seen, deleted)
    }

    #[test]
    fn a_saved_sign_in_that_cant_reach_clerk_is_a_failure_not_signed_out() {
        let vault = Mem::default();
        let cfg = unreachable_clerk();
        signed_in(&vault, &cfg, "rt-1");
        let mut auth = Auth::new(cfg, Box::new(vault.clone()));
        assert!(matches!(auth.person(), Err(AuthError::Failed(_))));
        assert_eq!(
            vault.get(),
            Ok(Some("rt-1".into())),
            "the saved sign-in stays"
        );
    }

    #[test]
    fn a_refused_refresh_signs_out_here_even_when_the_keychain_keeps_it() {
        #[derive(Clone, Default)]
        struct Stuck(Mem);
        impl Vault for Stuck {
            fn get(&self) -> Result<Option<String>, String> {
                self.0.get()
            }
            fn label(&self) -> Result<Option<String>, String> {
                self.0.label()
            }
            fn set_label(&self, l: &str) -> Result<(), String> {
                self.0.set_label(l)
            }
            fn set(&self, t: &str) -> Result<(), String> {
                self.0.set(t)
            }
            fn clear(&self) -> Result<(), String> {
                Err("keychain locked".into())
            }
        }
        let (cfg, _, deleted) = clerk_deleted_after_sign_in();
        let vault = Stuck::default();
        signed_in(&vault, &cfg, "rt-1");
        let mut auth = Auth::new(cfg, Box::new(vault));
        auth.person().unwrap();
        deleted.store(true, Ordering::SeqCst);
        auth.access.as_mut().unwrap().renew_at = SystemTime::UNIX_EPOCH;
        // Clerk ended the session, so no token can come from it: the window says signed out.
        assert_eq!(auth.access_token(), Err(AuthError::SignedOut));
        assert_eq!(auth.person(), Ok(None));
    }

    #[test]
    fn removing_this_mac_after_the_account_was_deleted_elsewhere_still_signs_out() {
        let (cfg, seen, deleted) = clerk_deleted_after_sign_in();
        let vault = Mem::default();
        signed_in(&vault, &cfg, "rt-1");
        let mut auth = Auth::new(cfg, Box::new(vault.clone()));
        auth.person().unwrap();
        deleted.store(true, Ordering::SeqCst);
        let cleared = std::cell::RefCell::new(Vec::new());
        auth.remove_mac("user_1", |u| {
            cleared.borrow_mut().push(u.to_string());
            Ok(())
        })
        .unwrap();
        assert_eq!(*cleared.borrow(), ["user_1"]);
        assert_eq!(vault.get().unwrap(), None);
        assert_eq!(auth.local_user(), Ok(LocalUser::SignedOut));
        assert_eq!(
            seen.lock().unwrap().last().unwrap().0,
            "/oauth/token/revoke",
            "asked Clerk to revoke even though the account is gone"
        );
    }

    #[test]
    fn a_new_launch_for_an_account_deleted_elsewhere_is_signed_out_before_removal() {
        let (cfg, _, deleted) = clerk_deleted_after_sign_in();
        deleted.store(true, Ordering::SeqCst);
        let vault = Mem::default();
        signed_in(&vault, &cfg, "rt-1");
        let mut auth = Auth::new(cfg, Box::new(vault.clone()));
        // The refused refresh already forgets the session, so there is no one to confirm.
        assert_eq!(
            auth.remove_mac("user_1", |_| panic!("cleared without a confirmed person")),
            Err(AuthError::SignedOut)
        );
        assert_eq!(vault.get().unwrap(), None);
    }

    #[test]
    fn a_token_is_handed_out_only_for_the_person_it_was_asked_for() {
        let (cfg, _) = clerk_ok();
        let vault = Mem::default();
        signed_in(&vault, &cfg, "rt-1");
        let mut auth = Auth::new(cfg, Box::new(vault));
        assert_eq!(
            auth.token_of("user_other", crate::relay::PRODUCTION_RELAY),
            Err(AuthError::Account(ACCOUNT_CHANGED.into()))
        );
        assert!(auth
            .token_of("user_1", crate::relay::PRODUCTION_RELAY)
            .unwrap()
            .starts_with("h."));
    }

    #[test]
    fn an_edited_name_shows_at_once_and_never_on_someone_elses_sign_in() {
        let (cfg, _) = clerk_ok();
        let vault = Mem::default();
        signed_in(&vault, &cfg, "rt-1");
        let mut auth = Auth::new(cfg, Box::new(vault));
        let before = auth.person().unwrap().unwrap();
        let kept = |name: &str| Profile {
            name: name.into(),
            photo: None,
        };
        // Someone else signed in while the relay was saving it.
        assert_eq!(
            auth.edited("user_other", kept("OTHER")),
            Err(AuthError::Account(ACCOUNT_CHANGED.into()))
        );
        assert_eq!(auth.person().unwrap(), Some(before.clone()));
        let after = auth.edited("user_1", kept("JANE")).unwrap();
        assert_eq!(
            after,
            Person {
                name: "JANE".into(),
                ..before
            }
        );
        assert_eq!(auth.person().unwrap(), Some(after.clone()));
        // Someone with no name in Clerk keeps showing as they did.
        assert_eq!(auth.edited("user_1", kept("")), Ok(after));
    }

    #[test]
    fn a_profile_read_never_undoes_an_edit_saved_while_it_was_being_read() {
        let (cfg, _) = clerk_ok();
        let vault = Mem::default();
        signed_in(&vault, &cfg, "rt-1");
        let mut auth = Auth::new(cfg, Box::new(vault));
        let held = |name: &str, photo: Option<&str>| Profile {
            name: name.into(),
            photo: photo.map(String::from),
        };
        let asked = auth.person().unwrap().unwrap();
        assert_eq!(asked.photo, None, "not asked yet");
        let found = auth.found(&asked, held("Jane Doe", Some("old"))).unwrap();
        assert_eq!(found.photo.as_deref(), Some("old"));
        assert_eq!(auth.person().unwrap(), Some(found.clone()));
        // Asked again, and the photo is removed before the answer comes.
        let edited = auth.edited("user_1", held("JANE", None)).unwrap();
        assert_eq!(
            auth.found(&found, held("Jane Doe", Some("old"))),
            Ok(edited.clone())
        );
        assert_eq!(auth.person().unwrap(), Some(edited.clone()));
        // Someone else signed in meanwhile: nothing of the first person's lands on them.
        let first = Person {
            user_id: "user_other".into(),
            ..edited.clone()
        };
        assert_eq!(
            auth.found(&first, held("OTHER", Some("theirs"))),
            Err(AuthError::Account(ACCOUNT_CHANGED.into()))
        );
        assert_eq!(auth.person().unwrap(), Some(edited));
    }

    #[test]
    fn deleting_the_account_clears_and_signs_out_only_after_the_relay_succeeds() {
        let (cfg, _) = clerk_ok();
        let vault = Mem::default();
        signed_in(&vault, &cfg, "rt-1");
        let mut auth = Auth::new(cfg, Box::new(vault.clone()));
        assert_eq!(
            auth.delete_account(
                "user_other",
                crate::relay::PRODUCTION_RELAY,
                |_, _| panic!("deleted another account"),
                |_| panic!("cleared another account"),
            ),
            Err(AuthError::Account(ACCOUNT_CHANGED.into()))
        );
        assert_eq!(
            auth.delete_account(
                "user_1",
                crate::relay::PRODUCTION_RELAY,
                |_, _| Err("Try again.".into()),
                |_| panic!("cleared before the account was deleted"),
            ),
            Err(AuthError::Account("Try again.".into()))
        );
        assert!(
            vault.get().unwrap().is_some(),
            "a failed deletion keeps the session"
        );
        let order = std::cell::RefCell::new(Vec::new());
        auth.delete_account(
            "user_1",
            crate::relay::PRODUCTION_RELAY,
            |_, token| {
                assert!(token.starts_with("h."), "sent a current access token");
                order.borrow_mut().push("delete".to_string());
                Ok(())
            },
            |user| {
                order.borrow_mut().push(format!("clear {user}"));
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(*order.borrow(), ["delete", "clear user_1"]);
        assert_eq!(vault.get().unwrap(), None);
    }

    #[test]
    fn a_deleted_account_signs_out_even_when_its_local_files_stay() {
        let (cfg, _) = clerk_ok();
        let vault = Mem::default();
        signed_in(&vault, &cfg, "rt-1");
        let mut auth = Auth::new(cfg, Box::new(vault.clone()));
        let e = auth
            .delete_account(
                "user_1",
                crate::relay::PRODUCTION_RELAY,
                |_, _| Ok(()),
                |_| Err("Couldn't remove.".into()),
            )
            .unwrap_err();
        assert_eq!(e.to_string(), "Your account was deleted. Couldn't remove.");
        assert_eq!(vault.get().unwrap(), None);
    }

    #[test]
    fn a_deleted_account_says_so_first_even_when_the_keychain_keeps_its_sign_in() {
        #[derive(Clone, Default)]
        struct Stuck(Mem);
        impl Vault for Stuck {
            fn get(&self) -> Result<Option<String>, String> {
                self.0.get()
            }
            fn label(&self) -> Result<Option<String>, String> {
                self.0.label()
            }
            fn set_label(&self, l: &str) -> Result<(), String> {
                self.0.set_label(l)
            }
            fn set(&self, t: &str) -> Result<(), String> {
                self.0.set(t)
            }
            fn clear(&self) -> Result<(), String> {
                Err("keychain locked".into())
            }
        }
        let (cfg, _) = clerk_ok();
        let vault = Stuck::default();
        signed_in(&vault, &cfg, "rt-1");
        let mut auth = Auth::new(cfg, Box::new(vault));
        let e = auth
            .delete_account(
                "user_1",
                crate::relay::PRODUCTION_RELAY,
                |_, _| Ok(()),
                |_| Err("Couldn't remove.".into()),
            )
            .unwrap_err();
        assert_eq!(
            e,
            AuthError::Account(format!(
                "Your account was deleted. Couldn't remove. {FORGET_FAILED}"
            ))
        );
        assert!(!e.to_string().contains("keychain locked"));
        assert_eq!(auth.local_user(), Ok(LocalUser::Unresolved));
    }

    #[test]
    fn errors_never_carry_a_token() {
        let (cfg, _) = fake_clerk(|_, _| {
            (
                500,
                r#"{"error":"rt-secret-echo","refresh_token":"rt-secret"}"#.into(),
            )
        });
        let vault = Mem::default();
        signed_in(&vault, &cfg, "rt-secret");
        let err = Auth::new(cfg, Box::new(vault)).access_token().unwrap_err();
        assert!(!format!("{err} {err:?}").contains("rt-secret"), "{err:?}");
        let src = include_str!("auth.rs");
        let code = &src[..src.find("#[cfg(test)]").unwrap()];
        for mac in ["println!", "eprintln!", "dbg!", "log::"] {
            assert!(!code.contains(mac), "{mac} in auth.rs");
        }
    }

    #[test]
    fn config_from_env_or_file() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("clerk.json");
        let none = |_: &str| None;
        assert!(matches!(
            Config::from_sources(none, &file, None),
            Err(AuthError::NotConfigured(_))
        ));
        std::fs::write(
            &file,
            r#"{"issuer":"https://clerk.yoke.is/","client_id":"from_file"}"#,
        )
        .unwrap();
        assert_eq!(
            Config::from_sources(none, &file, None).unwrap(),
            Config {
                issuer: "https://clerk.yoke.is".into(),
                client_id: "from_file".into()
            }
        );
        let env = |k: &str| {
            Some(if k == "YOKE_CLERK_ISSUER" {
                "https://dev.clerk.accounts.dev".into()
            } else {
                "from_env".into()
            })
        };
        assert_eq!(
            Config::from_sources(env, &file, None).unwrap().client_id,
            "from_env"
        );
        let plain = |k: &str| {
            Some(if k == "YOKE_CLERK_ISSUER" {
                "http://clerk.example".into()
            } else {
                "x".into()
            })
        };
        assert!(Config::from_sources(plain, &file, None).is_err());
    }

    #[test]
    fn a_release_build_uses_its_compiled_in_config_unless_env_says_otherwise() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("clerk.json");
        let built = || {
            Some(Config {
                issuer: "https://clerk.yoke.is".into(),
                client_id: "built_in".into(),
            })
        };
        let none = |_: &str| None;
        let id = |env: &dyn Fn(&str) -> Option<String>| {
            Config::from_sources(env, &file, built()).unwrap().client_id
        };
        assert_eq!(id(&none), "built_in");
        // The built-in issuer still has to be https.
        let plain = Config {
            issuer: "http://clerk.example".into(),
            client_id: "x".into(),
        };
        assert!(Config::from_sources(none, &file, Some(plain)).is_err());
        let env = |k: &str| {
            Some(if k == "YOKE_CLERK_ISSUER" {
                "https://dev.clerk.accounts.dev".into()
            } else {
                "from_env".into()
            })
        };
        assert_eq!(id(&env), "from_env");
        // Half an override is a mistake, not a reason to fall back to the built-in instance.
        for only in ["YOKE_CLERK_ISSUER", "YOKE_CLERK_CLIENT_ID"] {
            let half = |k: &str| (k == only).then(|| "https://dev.clerk.accounts.dev".into());
            assert!(matches!(
                Config::from_sources(half, &file, built()),
                Err(AuthError::NotConfigured(_))
            ));
        }
        // A clerk.json left from testing names another instance: a release ignores it, or that
        // Mac would sign in there and lose the rooms it hosts under the built-in one.
        std::fs::write(
            &file,
            r#"{"issuer":"https://x.clerk.accounts.dev","client_id":"from_file"}"#,
        )
        .unwrap();
        assert_eq!(id(&none), "built_in");
        assert_eq!(id(&env), "from_env");
    }

    #[test]
    fn a_dev_build_keeps_its_own_refresh_token() {
        assert_eq!(keychain_service(false), "is.yoke.app.clerk");
        assert_ne!(keychain_service(true), keychain_service(false));
    }

    #[test]
    fn an_abandoned_tab_times_out() {
        let (cfg, seen) = clerk_ok();
        let mut auth = Auth::new(cfg, Box::new(Mem::default()));
        let started = Instant::now();
        let err = auth
            .sign_in(
                |_| Ok(()),
                Duration::from_millis(200),
                &AtomicBool::new(false),
            )
            .unwrap_err();
        assert_eq!(
            err,
            AuthError::Failed("timed out waiting for the browser".into())
        );
        assert!(started.elapsed() < Duration::from_secs(3));
        assert!(seen.lock().unwrap().is_empty());
    }

    /// Held by each test that starts sign-ins through `browser_grant`: the whole process shares its
    /// PENDING and LAST_GRANT. `Auth::sign_in` touches neither.
    static PENDING_TESTS: Mutex<()> = Mutex::new(());

    /// The loopback port and state an authorize URL sends the browser back with.
    fn callback_of(url: &str) -> (u16, String) {
        let q = url.split_once('?').unwrap().1;
        let param = |k: &str| {
            q.split('&')
                .find_map(|kv| kv.strip_prefix(&format!("{k}=")))
                .map(dec)
                .unwrap()
        };
        let redirect = param("redirect_uri");
        let port = redirect
            .strip_prefix("http://127.0.0.1:")
            .and_then(|r| r.strip_suffix("/callback"))
            .unwrap()
            .parse()
            .unwrap();
        (port, param("state"))
    }

    /// What a browser tab gets for loading `path` on the loopback `port`.
    fn load(port: u16, path: &str) -> std::io::Result<String> {
        let mut s = TcpStream::connect(("127.0.0.1", port))?;
        write!(s, "GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n")?;
        let mut out = String::new();
        s.read_to_string(&mut out)?;
        Ok(out)
    }

    /// Starts a browser sign-in on its own thread: its handle, and the authorize URL it opened.
    fn start_sign_in(cfg: &Config) -> (std::thread::JoinHandle<Result<Grant, AuthError>>, String) {
        let (tx, rx) = std::sync::mpsc::channel();
        let cfg = cfg.clone();
        let run = std::thread::spawn(move || {
            browser_grant(
                || Ok((cfg, true)),
                |u, _| {
                    tx.send(u.to_string()).unwrap();
                    Ok(())
                },
                Duration::from_secs(60),
            )
        });
        (run, rx.recv().unwrap())
    }

    #[test]
    fn a_tab_left_by_a_cancelled_sign_in_still_signs_in_through_the_newer_one() {
        let _one = PENDING_TESTS.lock().unwrap_or_else(|e| e.into_inner());
        let (cfg, _) = clerk_ok();
        // Log in, then X in Yoke, then Log in again: the first tab is still open in the browser.
        let (first, url) = start_sign_in(&cfg);
        let (port, state) = callback_of(&url);
        cancel_sign_in();
        assert_eq!(first.join().unwrap().unwrap_err(), AuthError::Cancelled);
        let (second, _) = start_sign_in(&cfg);
        // The person finishes in the first tab.
        let out = load(port, &format!("/callback?code=c-old&state={state}"))
            .expect("the first tab reaches Yoke, not a refused connection");
        assert!(out.starts_with("HTTP/1.1 303"), "{out}");
        assert!(out.contains("/signed-in\r\n"), "{out}");
        // Its code, with the first attempt's own PKCE verifier and redirect, signs the Mac in.
        let (code, verifier, redirect) = second.join().unwrap().unwrap();
        assert_eq!(code, "c-old");
        assert_eq!(redirect, format!("http://127.0.0.1:{port}/callback"));
        assert!(
            url.contains(&format!("code_challenge={}&", challenge(&verifier))),
            "{url}"
        );
        assert!(PENDING.lock().unwrap().is_none());
    }

    #[test]
    fn a_second_load_of_a_finished_callback_lands_on_the_signed_in_page_again() {
        let _one = PENDING_TESTS.lock().unwrap_or_else(|e| e.into_inner());
        let (cfg, _) = clerk_ok();
        let (run, url) = start_sign_in(&cfg);
        let (port, state) = callback_of(&url);
        let path = format!("/callback?code=c-1&state={state}");
        let first = load(port, &path).unwrap();
        assert_eq!(run.join().unwrap().unwrap().0, "c-1");
        // A reload, or the browser sending the navigation again, finds Yoke still there.
        let again =
            load(port, &path).expect("a second load reaches Yoke, not a refused connection");
        assert!(first.starts_with("HTTP/1.1 303"), "{first}");
        assert_eq!(again, first);
    }

    #[test]
    fn a_tab_left_by_a_cancelled_sign_in_says_signed_in_once_a_newer_one_has_finished() {
        let _one = PENDING_TESTS.lock().unwrap_or_else(|e| e.into_inner());
        let (cfg, _) = clerk_ok();
        let (first, url) = start_sign_in(&cfg);
        let (port, state) = callback_of(&url);
        cancel_sign_in();
        assert_eq!(first.join().unwrap().unwrap_err(), AuthError::Cancelled);
        let (second, newer) = start_sign_in(&cfg);
        let (newer_port, newer_state) = callback_of(&newer);
        load(
            newer_port,
            &format!("/callback?code=c-2&state={newer_state}"),
        )
        .unwrap();
        assert_eq!(second.join().unwrap().unwrap().0, "c-2");
        let out = load(port, &format!("/callback?code=c-1&state={state}")).unwrap();
        assert!(out.starts_with("HTTP/1.1 303"), "{out}");
    }

    #[test]
    fn a_tab_whose_sign_in_was_cancelled_says_what_to_do() {
        let _one = PENDING_TESTS.lock().unwrap_or_else(|e| e.into_inner());
        let (cfg, _) = clerk_ok();
        let (run, url) = start_sign_in(&cfg);
        let (port, state) = callback_of(&url);
        cancel_sign_in();
        assert_eq!(run.join().unwrap().unwrap_err(), AuthError::Cancelled);
        // As another test may: a sign-in of its own finishes meanwhile, outside PENDING.
        let (other, _) = clerk_ok();
        let mut browser = None;
        Auth::new(other, Box::new(Mem::default()))
            .sign_in(
                |url| {
                    let (port, state) = callback_of(url);
                    browser = Some(browse(format!(
                        "http://127.0.0.1:{port}/callback?code=c-1&state={state}"
                    )));
                    Ok(())
                },
                Duration::from_secs(5),
                &AtomicBool::new(false),
            )
            .unwrap();
        browser.unwrap().join().unwrap();
        let out = load(port, &format!("/callback?code=c-2&state={state}"))
            .expect("the tab reaches Yoke, not a refused connection");
        assert!(out.starts_with("HTTP/1.1 200"), "{out}");
        assert!(
            out.contains(
                "This sign-in was stopped in Yoke. Go back to Yoke and press Log in again."
            ),
            "{out}"
        );
        // A forged state still gets nothing but the refusal page.
        let forged = load(port, "/callback?code=c-3&state=forged").unwrap();
        assert!(forged.starts_with("HTTP/1.1 400"), "{forged}");
    }

    #[test]
    fn cancel_ends_the_wait_and_a_new_sign_in_supersedes_the_old() {
        // One test, since PENDING is shared by every sign-in in the process.
        let _one = PENDING_TESTS.lock().unwrap_or_else(|e| e.into_inner());
        let (cfg, _) = clerk_ok();
        let canceller = std::thread::spawn(|| {
            std::thread::sleep(Duration::from_millis(100));
            cancel_sign_in();
        });
        let started = Instant::now();
        let err = browser_grant(
            || Ok((cfg.clone(), true)),
            |_, _| Ok(()),
            Duration::from_secs(60),
        )
        .unwrap_err();
        canceller.join().unwrap();
        assert_eq!(err, AuthError::Cancelled);
        assert!(started.elapsed() < Duration::from_secs(5));
        assert!(PENDING.lock().unwrap().is_none());

        // A Cancel while the sign-in is still starting (waiting on the AUTH lock) sticks,
        // and the browser never opens.
        let err = browser_grant(
            || {
                cancel_sign_in();
                Ok((cfg.clone(), true))
            },
            |_, _| panic!("opened the browser after Cancel"),
            Duration::from_secs(60),
        )
        .unwrap_err();
        assert_eq!(err, AuthError::Cancelled);
        assert!(PENDING.lock().unwrap().is_none());

        // Starting again cancels a wait that is still pending, and finishing clears only its own flag.
        let (old, new) = (take_pending(), take_pending());
        assert!(old.load(Ordering::SeqCst) && !new.load(Ordering::SeqCst));
        release_pending(&old);
        assert!(PENDING
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|f| Arc::ptr_eq(f, &new)));
        release_pending(&new);
        assert!(PENDING.lock().unwrap().is_none());
    }

    /// Writes, reads and deletes a throwaway item in the login Keychain.
    #[test]
    #[ignore = "touches the real login Keychain"]
    fn keychain_round_trip() {
        let k = Keychain {
            service: "is.yoke.app.clerk.test".into(),
            account: "refresh".into(),
        };
        k.clear().unwrap();
        k.set("rt_A-1.b~c").unwrap();
        assert_eq!(k.get().unwrap().as_deref(), Some("rt_A-1.b~c"));
        k.set("").unwrap();
        assert_eq!(k.get().unwrap(), None, "an empty token is no token");
        k.clear().unwrap();
        assert_eq!(k.get().unwrap(), None);
        k.clear().unwrap();
    }

    #[test]
    fn who_is_known_to_be_signed_in_never_waits_for_a_sign_in_under_way() {
        let dir = tempfile::tempdir().unwrap();
        let store = crate::store::Store::new(dir.path().to_path_buf());
        let (held, holding) = std::sync::mpsc::channel();
        let sign_in = std::thread::spawn(move || {
            let _auth = AUTH.lock().unwrap_or_else(|e| e.into_inner());
            held.send(()).unwrap();
            std::thread::sleep(Duration::from_secs(3));
        });
        holding.recv().unwrap();
        let asked = Instant::now();
        last_known_person();
        // Nor does a caller that asks through `owners`.
        assert!(crate::owners::claim(&store, "user_nobody", "user_other", Some(true)).is_err());
        assert!(asked.elapsed() < Duration::from_secs(1));
        sign_in.join().unwrap();
    }

    #[test]
    fn who_is_signed_in_is_kept_after_each_call_and_dropped_on_sign_out() {
        let (mut auth, _) = one_org((200, "{}"));
        let known = Mutex::new(Vec::new());
        let person = noting(&mut auth, &known, None, |a| a.person()).unwrap();
        assert_eq!(person.as_ref().unwrap().name, "Jane Doe");
        assert_eq!(known_in(&known, None), person);
        // Signed out here even when Clerk, as this fake does, refuses the revoke.
        let _ = noting(&mut auth, &known, None, |a| a.sign_out());
        assert_eq!(known_in(&known, None), None);
    }
}
