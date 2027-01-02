//! One front-line session: the account it runs on, which never changes, and the one conversation
//! it is bound to.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use super::scope::{Epoch, Epochs, Scope, Writer};
use crate::account_launch;
use crate::accounts::{self, Account};
use crate::adapters;
use crate::store::Store;

/// Whose words and view a session has: the host, or one invited person by member id.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "id", rename_all = "snake_case")]
pub enum Audience {
    Host,
    Guest(String),
}

impl Audience {
    fn of(author: &Writer) -> Audience {
        match author {
            Writer::Host => Audience::Host,
            Writer::Guest { id, .. } => Audience::Guest(id.clone()),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Bound {
    pub project: String,
    pub channel: String,
    pub audience: Audience,
    pub epoch: Epoch,
}

impl Bound {
    /// Whether nothing about its person's access, or the channel's readers and agents, changed
    /// since. A session whose binding isn't current is ended and its output thrown away.
    pub fn is_current(&self, project: &str, epochs: &Epochs) -> bool {
        let author = match &self.audience {
            Audience::Host => Writer::Host,
            Audience::Guest(id) => Writer::Guest {
                id: id.clone(),
                name: String::new(),
            },
        };
        self.project == project && epochs.now(&author, &self.channel) == self.epoch
    }
}

/// The id of the account a session runs on: never empty, so a session can't be made without one.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct AccountId(String);

impl AccountId {
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl TryFrom<String> for AccountId {
    type Error = &'static str;
    fn try_from(id: String) -> Result<Self, Self::Error> {
        if id.trim().is_empty() {
            return Err("a front-line session needs an account");
        }
        Ok(AccountId(id))
    }
}

impl From<AccountId> for String {
    fn from(id: AccountId) -> String {
        id.0
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Session {
    pub session: String,
    pub node: String,
    pub runtime: String,
    pub model: String,
    account: AccountId,
    /// Empty for a spare, which has seen no project content.
    #[serde(default)]
    bound: Option<Bound>,
}

impl Session {
    pub fn spare(
        session: &str,
        node: &str,
        runtime: &str,
        model: &str,
        account: AccountId,
    ) -> Session {
        Session {
            session: session.into(),
            node: node.into(),
            runtime: runtime.into(),
            model: model.into(),
            account,
            bound: None,
        }
    }

    pub fn account(&self) -> &AccountId {
        &self.account
    }

    pub fn bound(&self) -> Option<&Bound> {
        self.bound.as_ref()
    }

    /// Bind a spare to `scope`'s conversation, or say whether a bound session is already that
    /// one. A binding is never changed, so `false` means: use another session.
    pub fn serve(&mut self, scope: &Scope) -> bool {
        let wanted = Bound {
            project: scope.project.clone(),
            channel: scope.channel.clone(),
            audience: Audience::of(&scope.author),
            epoch: scope.epoch,
        };
        *self.bound.get_or_insert_with(|| wanted.clone()) == wanted
    }
}

/// How to start a process on one account: the command that starts it, the variables it sets, and
/// nothing of any other login. It holds no token: Yoke's launcher reads that itself.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Login {
    pub account: AccountId,
    /// What the runtime's own command line is added to; empty when it is started directly.
    pub command: Vec<String>,
    pub set: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NoLogin {
    Unknown,
    /// Not signed in, or its token is missing or past its end date.
    SignedOut,
    /// The front line can't run on this vendor's accounts yet.
    Vendor,
}

impl std::fmt::Display for NoLogin {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            NoLogin::Unknown => "That account isn't in Yoke any more. Choose another one.",
            NoLogin::SignedOut => "That account is signed out. Sign in to it again in Settings.",
            NoLogin::Vendor => "Instant replies can't run on this kind of account yet.",
        })
    }
}

/// Whether `name` is a variable that could choose Claude Code's login or where it sends requests.
/// By prefix, so a provider or token variable added later is covered too.
fn chooses_a_login(name: &str) -> bool {
    ["ANTHROPIC_", "CLAUDE_CODE_", "AWS_BEARER_TOKEN_"]
        .iter()
        .any(|p| name.starts_with(p))
        || name == "CLAUDE_CONFIG_DIR"
        || name == "YOKE_ACCOUNT_LAUNCHED"
}

/// Every variable this process has that could choose a login.
fn login_variables() -> Vec<String> {
    std::env::vars_os()
        .filter_map(|(name, _)| name.into_string().ok())
        .filter(|name| chooses_a_login(name))
        .collect()
}

/// This Mac's own login, whatever other one this process was started on.
pub fn this_macs_own() -> adapters::Login {
    adapters::Login {
        clear: login_variables(),
        ..Default::default()
    }
}

/// The login of account `id`. An account that is unknown or signed out is an error: it never
/// means this Mac's own login, which has an id of its own and is used only by it.
pub fn login(store: &Store, id: &AccountId) -> Result<Login, NoLogin> {
    let acc = accounts::find(store, id.as_str()).map_err(|_| NoLogin::Unknown)?;
    let ready = if acc.keychain {
        account_launch::has_live_token(&acc.id)
    } else {
        accounts::signed_in(&acc)
    };
    if acc.provider == "claude" && acc.keychain && ready {
        account_launch::install_launcher(store).map_err(|_| NoLogin::SignedOut)?;
    }
    login_of(store, &acc, ready)
}

/// The login of saved account `id` for an agent on `runtime`: [`login`], or a Codex account's own
/// folder. An account of another vendor is no account for it.
pub fn agent_login(
    store: &Store,
    id: &AccountId,
    runtime: &str,
) -> Result<adapters::Login, NoLogin> {
    let acc = accounts::find(store, id.as_str()).map_err(|_| NoLogin::Unknown)?;
    if acc.provider != runtime {
        return Err(NoLogin::Unknown);
    }
    if runtime != "codex" {
        return login(store, id).map(|l| l.as_wanted());
    }
    if acc.dir.is_empty() || !accounts::signed_in(&acc) {
        return Err(NoLogin::SignedOut);
    }
    let chooses = |k: &String| k.starts_with("OPENAI_") || k.starts_with("CODEX_");
    Ok(adapters::Login {
        command: Vec::new(),
        set: [("CODEX_HOME".to_string(), acc.dir)].into(),
        clear: std::env::vars_os()
            .filter_map(|(k, _)| k.into_string().ok())
            .filter(chooses)
            .collect(),
    })
}

fn login_of(store: &Store, acc: &Account, ready: bool) -> Result<Login, NoLogin> {
    if acc.provider != "claude" {
        return Err(NoLogin::Vendor);
    }
    if !ready {
        return Err(NoLogin::SignedOut);
    }
    let account = AccountId::try_from(acc.id.clone()).map_err(|_| NoLogin::Unknown)?;
    // This Mac's own login: no folder and no token, so nothing to set.
    if acc.dir.is_empty() && !acc.keychain {
        return Ok(Login {
            account,
            command: Vec::new(),
            set: BTreeMap::new(),
        });
    }
    let mut argv = account_launch::launcher_of(store, acc)
        .into_iter()
        .peekable();
    let mut set = BTreeMap::new();
    if argv.next_if(|a| a == "/usr/bin/env").is_some() {
        while let Some(pair) = argv.next_if(|a| a.contains('=') && !a.starts_with('/')) {
            if let Some((k, v)) = pair.split_once('=') {
                set.insert(k.to_string(), v.to_string());
            }
        }
    }
    Ok(Login {
        account,
        command: argv.collect(),
        set,
    })
}

impl Login {
    /// The login as the runtime's adapter takes it. Every variable this process has that could
    /// choose another login is cleared, for each kind of account.
    pub fn as_wanted(&self) -> adapters::Login {
        adapters::Login {
            command: self.command.clone(),
            set: self.set.clone(),
            clear: login_variables(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    fn scope(channel: &str, author: Writer, epoch: Epoch) -> Scope {
        Scope {
            project: "P".into(),
            channel: channel.into(),
            author,
            epoch,
        }
    }

    fn sam() -> Writer {
        Writer::Guest {
            id: "m7".into(),
            name: "Sam".into(),
        }
    }

    fn acc(id: &str) -> AccountId {
        AccountId::try_from(id.to_string()).unwrap()
    }

    #[test]
    fn a_session_without_an_account_can_t_be_made_or_read() {
        assert!(AccountId::try_from(" ".to_string()).is_err());
        let good = r#"{"session":"fl-01","node":"mac-1","runtime":"claude","model":"m","account":"acc-2","bound":null}"#;
        let s: Session = serde_json::from_str(good).unwrap();
        assert_eq!(s.account().as_str(), "acc-2");
        assert!(s.bound().is_none());
        for bad in [
            good.replace(r#""account":"acc-2","#, ""),
            good.replace(r#""acc-2""#, r#""""#),
            good.replace(r#""acc-2""#, "null"),
        ] {
            assert!(serde_json::from_str::<Session>(&bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_session_serves_the_one_conversation_it_is_bound_to() {
        let e = Epoch::default();
        let mut s = Session::spare("fl-01", "mac-1", "claude", "m", acc("a"));
        assert!(s.serve(&scope("general", sam(), e)));
        assert!(s.serve(&scope("general", sam(), e)));
        assert!(!s.serve(&scope("design", sam(), e)), "another channel");
        assert!(!s.serve(&scope("general", Writer::Host, e)), "the host");
        let other = Writer::Guest {
            id: "m8".into(),
            name: "Sam".into(),
        };
        assert!(
            !s.serve(&scope("general", other, e)),
            "same name, other person"
        );
        let mut elsewhere = scope("general", sam(), e);
        elsewhere.project = "Q".into();
        assert!(!s.serve(&elsewhere), "another project");
        let newer = Epoch { person: 1, ..e };
        assert!(!s.serve(&scope("general", sam(), newer)), "access changed");
        assert_eq!(s.bound().unwrap().channel, "general", "never rebound");
    }

    #[test]
    fn a_change_to_a_person_or_channel_ends_the_sessions_that_knew_it_before() {
        let d = tempfile::tempdir().unwrap();
        let bound = |author: Writer, channel: &str| {
            let epochs = Epochs::load(d.path(), "P").unwrap();
            let mut s = Session::spare("fl", "mac", "claude", "m", acc("a"));
            s.serve(&scope(
                channel,
                author.clone(),
                epochs.now(&author, channel),
            ));
            s.bound().unwrap().clone()
        };
        let (sams, hosts, design) = (
            bound(sam(), "general"),
            bound(Writer::Host, "general"),
            bound(Writer::Host, "design"),
        );
        let now = Epochs::person_changed(d.path(), "P", "m7").unwrap();
        assert!(!sams.is_current("P", &now));
        assert!(hosts.is_current("P", &now) && design.is_current("P", &now));
        // Someone let in to General ends the host's session there too.
        let now = Epochs::channel_changed(d.path(), "P", "general").unwrap();
        assert!(!hosts.is_current("P", &now));
        assert!(design.is_current("P", &now));
        assert_eq!(Epochs::load(d.path(), "P").unwrap(), now, "saved");
        assert!(Epochs::load(d.path(), "../x").is_err());
    }

    fn account(id: &str, json: serde_json::Value) -> Account {
        let mut v = serde_json::json!({"id": id, "provider": "claude", "label": id, "dir": "", "expected_email": null});
        for (k, x) in json.as_object().unwrap() {
            v[k] = x.clone();
        }
        serde_json::from_value(v).unwrap()
    }

    #[test]
    fn an_account_that_is_unknown_signed_out_or_another_vendor_s_is_an_error() {
        let d = tempfile::tempdir().unwrap();
        let store = Store::new(d.path().join("s"));
        assert_eq!(login(&store, &acc("gone")), Err(NoLogin::Unknown));
        let folder = account("f", serde_json::json!({"dir": "/accounts/f"}));
        assert_eq!(login_of(&store, &folder, false), Err(NoLogin::SignedOut));
        let token = account("t", serde_json::json!({"keychain": true}));
        assert_eq!(login_of(&store, &token, false), Err(NoLogin::SignedOut));
        let codex = account("c", serde_json::json!({"provider": "codex"}));
        assert_eq!(login_of(&store, &codex, true), Err(NoLogin::Vendor));
    }

    /// The variables of another login, set around a child of this test.
    const OTHERS: [&str; 9] = [
        "CLAUDE_CONFIG_DIR",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_AUTH_TOKEN",
        "ANTHROPIC_BASE_URL",
        "CLAUDE_CODE_USE_BEDROCK",
        "CLAUDE_CODE_USE_VERTEX",
        "CLAUDE_CODE_USE_FOUNDRY",
        "AWS_BEARER_TOKEN_BEDROCK",
    ];

    /// Not a test by itself: run by the one below in a process that has another login's
    /// variables, it prints what a process started on each kind of account sees.
    #[test]
    fn child_prints_what_each_account_s_process_sees() {
        let Some(dir) = std::env::var_os("YOKE_TEST_LOGINS") else {
            return;
        };
        let store = Store::new(std::path::PathBuf::from(dir));
        for (kind, acc) in [
            ("own", account("own", serde_json::json!({}))),
            (
                "folder",
                account("f", serde_json::json!({"dir": "/accounts/f"})),
            ),
            ("token", account("t", serde_json::json!({"keychain": true}))),
            (
                "both",
                account(
                    "b",
                    serde_json::json!({"keychain": true, "keeps_folder": true, "dir": "/accounts/b"}),
                ),
            ),
        ] {
            let login = login_of(&store, &acc, true).unwrap();
            let program = adapters::Launch {
                program: "/usr/bin/env".into(),
                ..Default::default()
            };
            let on = program.on(Some(&login.as_wanted()));
            let out = on.command().output().unwrap();
            assert!(out.status.success());
            for line in String::from_utf8(out.stdout).unwrap().lines() {
                println!("SAW {kind} {line}");
            }
        }
    }

    #[test]
    fn a_session_runs_on_its_own_account_whatever_other_login_the_environment_holds() {
        use std::os::unix::fs::PermissionsExt;
        let d = tempfile::tempdir().unwrap();
        // Stands in for Yoke's launcher, which reads the Keychain: it says whose token it was
        // asked for, and like it `exec`s the command it is given.
        let bin = d.path().join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let launcher = bin.join(account_launch::LAUNCHER);
        std::fs::write(
            &launcher,
            "#!/bin/sh\nexport CLAUDE_CODE_OAUTH_TOKEN=\"token-of-$2\"\nshift 2\nexec \"$@\"\n",
        )
        .unwrap();
        std::fs::set_permissions(&launcher, std::fs::Permissions::from_mode(0o755)).unwrap();
        let mut child = Command::new(std::env::current_exe().unwrap());
        child
            .args(["--exact", "--nocapture"])
            .arg("instant::session::tests::child_prints_what_each_account_s_process_sees")
            .env("YOKE_TEST_LOGINS", d.path());
        for name in OTHERS {
            child.env(name, "another-login");
        }
        let out = child.output().unwrap();
        let text = String::from_utf8(out.stdout).unwrap();
        assert!(out.status.success(), "{text}");
        assert!(!text.contains("another-login"), "{text}");
        let seen = |kind: &str| {
            let head = format!("SAW {kind} ");
            let all = text
                .lines()
                .filter_map(|l| l.split_once(&head).map(|x| x.1));
            let mut logins: Vec<&str> = all
                .filter(|l| l.split_once('=').is_some_and(|(k, _)| chooses_a_login(k)))
                .filter(|l| !l.starts_with("YOKE_"))
                .collect();
            logins.sort_unstable();
            logins
        };
        assert!(text.contains("SAW own PATH="), "{text}");
        assert_eq!(seen("own"), Vec::<&str>::new());
        assert_eq!(seen("folder"), ["CLAUDE_CONFIG_DIR=/accounts/f"]);
        assert_eq!(seen("token"), ["CLAUDE_CODE_OAUTH_TOKEN=token-of-t"]);
        assert_eq!(
            seen("both"),
            [
                "CLAUDE_CODE_OAUTH_TOKEN=token-of-b",
                "CLAUDE_CONFIG_DIR=/accounts/b"
            ]
        );
    }
}
