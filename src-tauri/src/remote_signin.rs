//! Signing in to a Claude subscription on another of the person's Macs, from this one.
//!
//! Yoke runs Claude's own sign-in (`claude auth login`) on that Mac over the existing SSH
//! connection, in a new folder only its owner can read, and shows its link here. The person signs
//! in in their own browser and pastes the code its page shows; Yoke passes it to Claude there.
//! Claude saves the login on that Mac. Yoke never reads or copies it, and neither the link, the
//! code nor the email is logged.
//!
//! The finished login is named in that Mac's `kitchen.json`, which is what lets its Kitchen start
//! agents on it, only once `claude auth status` there says it is signed in and it isn't a login
//! that Mac already has. The emails are compared on that Mac. A sign-in that is cancelled, refused
//! or fails leaves no entry and no folder
//! ([`Job::undo`]), unless an agent there is already on it or that can't be checked: then the next
//! sign-in there takes it away once it is free.
//!
//! One sign-in at a time. One left open for [`LIMIT`] is stopped.

use crate::account_launch::{hire_help_has_account, launcher_of};
use crate::account_signin::{pasted_code, screen_text, spawn_pty, stop_child, wipe};
use crate::accounts::SignIn;
use crate::bridge::{BridgeError, KitchenBridge, CALL_TIMEOUT};
use crate::limit_move::{now_secs, per_kitchen, remote_accounts, remote_hosts, Mover, Remote};
use crate::owners::Who;
use crate::quote::{sh_join, sh_quote};
use crate::stop::Stop;
use crate::store::new_id;
use serde::Serialize;
use serde_json::{json, Value};
use std::fs::File;
use std::io::{self, Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

const LIMIT: Duration = Duration::from_secs(15 * 60);
/// How long Claude may take to show its link.
const LINK_LIMIT: Duration = Duration::from_secs(90);
/// How long asking every login on that Mac who it is may take.
const CHECK_LIMIT: Duration = Duration::from_secs(90);
const LOOK_EVERY: Duration = Duration::from_millis(200);
/// How often the entry is tried again when `kitchen.json` changes while Yoke adds to it.
const TRIES: usize = 3;

/// Where a sign-in may send the person: Claude's own pages.
const LINKS: [&str; 2] = [
    "https://claude.com/cai/oauth/authorize?",
    "https://claude.ai/oauth/authorize?",
];

/// Where the logins Yoke makes on another Mac live there, and its Kitchen's config. A folder holds
/// `yoke-signin/` until its sign-in is finished.
const PLACES: &str = r#"umask 077
root="$HOME/Library/Application Support/is.yoke.app/remote-logins"
config="${KITCHEN_HOME:-$HOME/.kitchen}/kitchen.json"
"#;

/// `forget DIR`: stops the sign-in still running in a login folder Yoke made, and deletes the
/// folder with what Claude saved for it in the Keychain, whose item is named after the folder
/// ([`crate::spend::claude_service`]). Not `claude auth logout`, which could end more than this login.
const FORGET: &str = r#"forget() {
  case $1 in "$root"/?*) ;; *) return 1 ;; esac
  [ -d "$1" ] || return 0
  pid=$(sed -n 1p "$1/yoke-signin/pid" 2>/dev/null)
  began=$(sed -n 2p "$1/yoke-signin/pid" 2>/dev/null)
  if [ -n "$pid" ] && [ -n "$began" ]; then
    n=0
    while [ "$(LC_ALL=C ps -o lstart= -p "$pid" 2>/dev/null)" = "$began" ] && [ $n -lt 20 ]; do
      kill -9 "$pid" 2>/dev/null
      n=$((n + 1)); sleep 0.1
    done
  fi
  hash=$(printf %s "$1" | shasum -a 256 2>/dev/null | cut -c1-8)
  [ ${#hash} -eq 8 ] && security delete-generic-password -s "Claude Code-credentials-$hash" >/dev/null 2>&1
  rm -rf -- "$1"
}
"#;

/// Runs Claude's sign-in in the folder it sits in. The stub `open` beside it shows the page's link
/// instead of opening it on that Mac, where nobody may be.
const RUN: &str = r#"#!/bin/sh
signin=${0%/run}
{ echo $$; LC_ALL=C ps -o lstart= -p $$; } > "$signin/pid"
for v in $(env | sed -n 's/^\(CLAUDE[A-Za-z0-9_]*\)=.*/\1/p'); do unset "$v"; done
unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN
PATH="$signin:$(cat "$signin/path")"
CLAUDE_CONFIG_DIR=${signin%/yoke-signin}
BROWSER="$signin/open"
export PATH CLAUDE_CONFIG_DIR BROWSER
cd "$CLAUDE_CONFIG_DIR" && exec claude auth login --claudeai
"#;

/// Gives the new login the answers that Mac's own login already has to the two questions Claude Code
/// asks before it starts working, so an agent on it doesn't stop at one nobody sees: its first-run
/// setup, and trust in the folders named (or a folder above one). It trusts nothing that login doesn't.
const ANSWERS: &str = r#"use strict; use JSON::PP;
my ($own, $new, @folders) = @ARGV;
sub config {
  open(my $f, '<', $_[0]) or return {};
  local $/;
  my $v = eval { JSON::PP->new->utf8->decode(<$f>) };
  exit 1 unless ref $v eq 'HASH';
  return $v;
}
my ($o, $n) = (config($own), config($new));
$n->{hasCompletedOnboarding} = JSON::PP::true if $o->{hasCompletedOnboarding};
my $known = ref $o->{projects} eq 'HASH' ? $o->{projects} : {};
for my $key (keys %$known) {
  next unless ref $known->{$key} eq 'HASH' && $known->{$key}{hasTrustDialogAccepted};
  next unless grep { $_ eq $key || index($_, $key eq '/' ? '/' : "$key/") == 0 } @folders;
  $n->{projects}{$key}{hasTrustDialogAccepted} = JSON::PP::true;
}
umask 077;
open(my $f, '>', "$new.tmp") or exit 1;
print $f JSON::PP->new->utf8->pretty->canonical->encode($n);
close($f) && rename("$new.tmp", $new) or exit 1;
"#;

/// `who LAUNCHER…` asks a login whose it is. `known`: it is signed out or gave its email. `mine`: it
/// is the login in `my_email` and `my_org`.
const WHO: &str = r#"field() { printf '%s' "$said" | tr ',{}' '\n\n\n' | sed -n 's/^[[:space:]]*"'"$1"'"[[:space:]]*:[[:space:]]*"\{0,1\}\([^"]*[^"[:space:]]\)"\{0,1\}[[:space:]]*$/\1/p' | head -n 1; }
who() {
  said=$("$@" auth status --json </dev/null 2>/dev/null)
  in=$(field loggedIn) email=$(field email | tr '[:upper:]' '[:lower:]') org=$(field orgId)
}
known() { [ "$in" = false ] || { [ "$in" = true ] && [ -n "$email" ]; }; }
mine() { [ "$in" = true ] && [ -n "$email" ] && [ "$email" = "$my_email" ] && { [ -z "$org" ] || [ -z "$my_org" ] || [ "$org" = "$my_org" ]; }; }
"#;

/// Where a sign-in stands, as the window shows it (the same shape as [`crate::account_signin`]'s).
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum Signin {
    Idle,
    Starting {
        provider: &'static str,
    },
    /// The person signs in at `url` and pastes the code its page shows.
    Open {
        provider: &'static str,
        url: String,
        code: Option<String>,
    },
    /// That Mac's Kitchen can now start agents on the new login. `logins`: how many it has.
    SavedThere {
        host: String,
        logins: usize,
    },
    Failed {
        provider: &'static str,
        message: String,
    },
}

const CLAUDE: &str = "claude";

struct Run {
    state: Mutex<Signin>,
    cancelled: AtomicBool,
    /// The terminal Claude's sign-in runs in, while it runs.
    tty: Mutex<Option<File>>,
}

impl Run {
    fn new(state: Signin) -> Run {
        Run {
            state: Mutex::new(state),
            cancelled: AtomicBool::new(false),
            tty: Mutex::new(None),
        }
    }
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// The sign-in in progress, if any.
#[derive(Default)]
pub struct RemoteSignins(Mutex<Option<Arc<Run>>>);

impl RemoteSignins {
    /// Begin a sign-in on `host`, replacing any still running.
    pub fn start(
        &self,
        b: Arc<KitchenBridge>,
        stop: Arc<Stop>,
        me: Option<Who>,
        host: &str,
    ) -> crate::bridge::Result<Signin> {
        if !remote_hosts(&b)?.contains(host) {
            return Err(BridgeError::Invalid(format!(
                "{host} isn't one of your Macs"
            )));
        }
        let first = Signin::Starting { provider: CLAUDE };
        let run = Arc::new(Run::new(first.clone()));
        if let Some(old) = lock(&self.0).replace(Arc::clone(&run)) {
            old.cancelled.store(true, Ordering::SeqCst);
        }
        let host = host.to_string();
        // one-shot: one sign-in, at most LIMIT and its checks
        std::thread::spawn(move || {
            let end = match (Job {
                b: &b,
                stop: &stop,
                me,
                host: &host,
                run: &run,
            })
            .run()
            {
                Ok(logins) => {
                    crate::applog::write(&format!("Signed in to another Claude login on {host}"));
                    Signin::SavedThere { host, logins }
                }
                Err(message) => Signin::Failed {
                    provider: CLAUDE,
                    message,
                },
            };
            *lock(&run.state) = end;
        });
        Ok(first)
    }

    pub fn poll(&self) -> Signin {
        lock(&self.0)
            .as_ref()
            .map_or(Signin::Idle, |r| lock(&r.state).clone())
    }

    /// Pass the code the sign-in page showed to Claude on that Mac.
    pub fn code(&self, code: &str) -> io::Result<()> {
        let code = pasted_code(code)?;
        let run = lock(&self.0).clone();
        let gone = || io::Error::new(io::ErrorKind::NotFound, "No Claude sign-in is running");
        let run = run.ok_or_else(gone)?;
        let mut tty = lock(&run.tty);
        let tty = tty.as_mut().ok_or_else(gone)?;
        tty.write_all(code.as_bytes())?;
        tty.write_all(b"\r")
    }

    /// Stop the sign-in; its own thread removes what it made on that Mac.
    pub fn cancel(&self) {
        if let Some(run) = lock(&self.0).take() {
            run.cancelled.store(true, Ordering::SeqCst);
        }
    }
}

/// Claude's sign-in link in what it printed, once whole: one of [`LINKS`], ending in white space.
/// One that comes back to `localhost` is skipped: that is the other Mac, not the person's browser.
fn signin_link(screen: &str) -> Option<String> {
    screen.match_indices("https://").find_map(|(i, _)| {
        let rest = &screen[i..];
        let url = &rest[..rest.find(char::is_whitespace)?];
        let ours = LINKS.iter().any(|l| url.starts_with(l))
            && url.chars().all(|c| c.is_ascii_graphic())
            && !["localhost", "127.0.0.1"].iter().any(|l| url.contains(l));
        ours.then(|| url.to_string())
    })
}

/// `config` with the login `id` added under `accounts`, everything else kept; `None` when it isn't
/// a file Yoke can add to. `entry` `None` takes the login out instead.
fn with_login(config: &str, id: &str, entry: Option<Value>) -> Option<String> {
    let mut v: Value = if config.trim().is_empty() {
        json!({})
    } else {
        serde_json::from_str(config).ok()?
    };
    let accounts = v
        .as_object_mut()?
        .entry("accounts")
        .or_insert_with(|| json!({}))
        .as_object_mut()?;
    match entry {
        Some(e) => accounts.insert(id.into(), e),
        None => accounts.remove(id),
    };
    Some(format!("{}\n", serde_json::to_string_pretty(&v).ok()?))
}

struct Job<'a> {
    b: &'a KitchenBridge,
    stop: &'a Stop,
    me: Option<Who>,
    host: &'a str,
    run: &'a Run,
}

type Step<T> = Result<T, String>;

impl Job<'_> {
    fn quit(&self) -> bool {
        self.run.cancelled.load(Ordering::SeqCst) || self.stop.is_stopped()
    }

    fn go_on(&self) -> Step<()> {
        if self.quit() {
            return Err("The sign-in was stopped.".into());
        }
        Ok(())
    }

    /// Run `script` there after [`PLACES`]; its exit code and output.
    fn sh(&self, script: &str, limit: Duration) -> Step<(Option<i32>, String)> {
        let unreachable = || {
            format!(
                "Yoke can't reach {} right now. Try again when it's awake.",
                self.host
            )
        };
        let out = self
            .b
            .ssh(self.host, &format!("{PLACES}{script}"), limit)
            .map_err(|_| unreachable())?;
        if out.code == Some(255) {
            return Err(unreachable());
        }
        Ok((out.code, out.stdout))
    }

    fn run(&self) -> Step<usize> {
        self.kitchen_takes_logins()?;
        self.go_on()?;
        self.sweep()?;
        self.known_logins()?;
        self.go_on()?;
        let id = new_id().to_lowercase();
        let made = self.prepare(&id).and_then(|dir| self.finish(&id, &dir));
        made.map_err(|why| {
            let later = "A sign-in there an hour or more from now removes what is left.";
            match self.undo(&id, later) {
                Ok(()) => why,
                Err(left) => format!("{why} {left}"),
            }
        })
    }

    /// An older Kitchen can't start an agent on a named login, so a sign-in there would gain nothing.
    fn kitchen_takes_logins(&self) -> Step<()> {
        match kitchen_takes_logins(self.b, self.host) {
            Some(true) => Ok(()),
            Some(false) => Err(old_kitchen(self.host)),
            None => Err(format!(
                "Yoke can't reach the agents on {} right now. Try again when it's awake.",
                self.host
            )),
        }
    }

    /// Take away what an earlier sign-in there left when its Mac couldn't be reached to undo it. A
    /// finished login has no `yoke-signin/`.
    fn sweep(&self) -> Step<()> {
        let (_, left) = self.sh(
            "find \"$root\" -mindepth 2 -maxdepth 2 -name yoke-signin -mmin +60 2>/dev/null\n",
            CALL_TIMEOUT,
        )?;
        let names = left.lines().filter_map(|l| l.rsplit('/').nth(1));
        // Only names Yoke gives its folders: they go into the scripts below as they are.
        for id in names.filter(|n| ulid::Ulid::from_string(n).is_ok()) {
            // One that can't go yet, or that an agent is on, is left for the next sign-in.
            if self.in_use(id) == Ok(false) {
                let _ = self.undo(id, "");
            }
        }
        Ok(())
    }

    /// Make the login's folder there.
    fn prepare(&self, id: &str) -> Step<String> {
        let script = format!(
            r#"mkdir -p "$root" || exit 11
dir="$root/{id}"
mkdir "$dir" "$dir/yoke-signin" || exit 11
printf %s "$PATH" > "$dir/yoke-signin/path"
printf '#!/bin/sh\necho "$1" > /dev/tty\n' > "$dir/yoke-signin/open"
printf %s {run} > "$dir/yoke-signin/run"
chmod 700 "$dir/yoke-signin/open" || exit 11
printf %s "$dir"
"#,
            run = sh_quote(RUN)
        );
        match self.sh(&script, CALL_TIMEOUT)? {
            (Some(0), dir) if dir.starts_with('/') && dir.ends_with(id) => Ok(dir),
            _ => Err(format!(
                "Yoke couldn't make a folder for the login on {}.",
                self.host
            )),
        }
    }

    fn finish(&self, id: &str, dir: &str) -> Step<usize> {
        self.go_on()?;
        self.sign_in(dir)?;
        self.go_on()?;
        self.check(dir)?;
        self.go_on()?;
        self.answer(dir)?;
        self.go_on()?;
        self.register(id, dir)?;
        let logins = self.confirm(id)?;
        self.go_on()?;
        // Its sign-in is over: what ran it isn't part of the login.
        let done = format!("rm -rf -- {}\n", sh_quote(&format!("{dir}/yoke-signin")));
        self.sh(&done, CALL_TIMEOUT)?;
        Ok(logins)
    }

    /// Run Claude's sign-in there until it ends, showing its link meanwhile.
    fn sign_in(&self, dir: &str) -> Step<()> {
        let couldnt = |_| format!("Yoke couldn't start Claude's sign-in on {}.", self.host);
        let command = sh_join(&["/bin/sh".to_string(), format!("{dir}/yoke-signin/run")]);
        let (ssh, args, env) = self
            .b
            .ssh_terminal(self.host, &command)
            .map_err(|e| couldnt(io::Error::other(e.to_string())))?;
        let args: Vec<&str> = args.iter().map(String::as_str).collect();
        let (mut child, master) =
            spawn_pty(&ssh, &args, &env, std::path::Path::new("/")).map_err(couldnt)?;
        let out = Arc::new(Mutex::new(Vec::new()));
        let ended = (|| {
            let mut reader = master.try_clone().map_err(couldnt)?;
            let sink = Arc::clone(&out);
            // one-shot: reads one sign-in's output until it exits
            std::thread::spawn(move || {
                let mut buf = [0u8; 8192];
                while let Ok(n @ 1..) = reader.read(&mut buf) {
                    let mut o = lock(&sink);
                    if o.len() < 1 << 20 {
                        o.extend_from_slice(&buf[..n]);
                    }
                }
            });
            *lock(&self.run.tty) = Some(master);
            self.wait(&mut child, &out)
        })();
        *lock(&self.run.tty) = None;
        stop_child(&mut child);
        lock(&out).fill(0);
        ended
    }

    fn wait(&self, child: &mut std::process::Child, out: &Mutex<Vec<u8>>) -> Step<()> {
        let started = Instant::now();
        let mut shown = false;
        loop {
            self.go_on()?;
            if started.elapsed() > LIMIT {
                return Err("The sign-in timed out. Start it again when you're ready.".into());
            }
            match child.try_wait() {
                Ok(None) => {}
                Ok(Some(s)) if s.success() => return Ok(()),
                Ok(Some(s)) if s.code() == Some(255) => {
                    return Err(format!(
                        "Yoke lost its connection to {}. Start the sign-in again.",
                        self.host
                    ))
                }
                _ => {
                    return Err("Claude's sign-in ended before it finished. Start it again.".into())
                }
            }
            if !shown {
                let mut screen = screen_text(&lock(out));
                if let Some(url) = signin_link(&screen) {
                    shown = true;
                    *lock(&self.run.state) = Signin::Open {
                        provider: CLAUDE,
                        url,
                        code: None,
                    };
                } else if started.elapsed() > LINK_LIMIT {
                    return Err(format!("Claude on {} didn't show a sign-in link Yoke knows. Update Claude Code there, then try again.", self.host));
                }
                wipe(&mut screen);
            }
            std::thread::sleep(LOOK_EVERY);
        }
    }

    fn config(&self) -> Step<String> {
        let (code, text) = self.sh(
            "[ -e \"$config\" ] || exit 0\nexec cat \"$config\"\n",
            CALL_TIMEOUT,
        )?;
        if code != Some(0) {
            return Err(self.unreadable());
        }
        Ok(text)
    }

    fn unreadable(&self) -> String {
        format!(
            "Yoke couldn't read or change the list of accounts on {}, which is its kitchen.json.",
            self.host
        )
    }

    /// Whether every login that Mac has can say whose it is, asked before anyone signs in: a new one
    /// couldn't be compared with one that can't.
    fn known_logins(&self) -> Step<()> {
        let script = format!(
            "{WHO}command -v claude >/dev/null || {{ echo missing; exit 0; }}\n{}echo new\n",
            self.others("")?
        );
        self.compared(self.sh(&script, CHECK_LIMIT)?.1.trim())
    }

    /// Shell that asks each login that Mac has whose it is, says `unsure` and its name for one that
    /// can't say, then runs `then`.
    fn others(&self, then: &str) -> Step<String> {
        let config = self.config()?;
        with_login(&config, "", None).ok_or_else(|| self.unreadable())?;
        let (_, launchers) = remote_accounts(self.host, &config, &[], now_secs());
        Ok(launchers
            .iter()
            .map(|(id, l)| {
                let ask = format!(
                    "who {}\nknown || {{ echo unsure {}; exit 0; }}\n{then}",
                    sh_join(l),
                    sh_quote(id)
                );
                if !per_kitchen(l) {
                    return ask;
                }
                // Each kitchen there can hold another login for it. With none, it is asked once as it is.
                format!(
                    r#"set --
for k in "${{config%/*}}"/kitchens/*; do [ -d "$k/accounts/"{} ] && set -- "$@" "${{k##*/}}"; done
[ $# -gt 0 ] || set -- ""
for YOKE_KITCHEN do export YOKE_KITCHEN
{ask}done
"#,
                    sh_quote(id)
                )
            })
            .collect())
    }

    /// What that Mac's one-word answer about its logins means.
    fn compared(&self, said: &str) -> Step<()> {
        let host = self.host;
        Err(match said.split_once(' ').unwrap_or((said, "")) {
            ("new", _) => return Ok(()),
            ("same", _) => format!("{host} already has that Claude login, so adding it again would gain nothing. Start again and sign in with another account."),
            ("unsure", id) => {
                let which = if id == crate::accounts::default_id(CLAUDE) {
                    "That Mac's own Claude login".to_string()
                } else {
                    format!("The login named {id} in that Mac's kitchen.json")
                };
                format!("{which} can't say whose it is, so Yoke couldn't tell whether a new one on {host} is the same. Sign in to it again there or take it out, then try again.")
            }
            ("missing", _) => format!("Claude Code isn't on {host}. Install it there, then try again."),
            ("out", _) => format!("Claude on {host} didn't keep the sign-in. Its Keychain may be locked: log in at that Mac's screen, then try again."),
            _ => format!("Yoke couldn't check the Claude logins on {host}. Start the sign-in again."),
        })
    }

    /// Whether the new login works there and is none that Mac already has. Who each login is stays
    /// on that Mac. Same email in another organization is another login.
    fn check(&self, dir: &str) -> Step<()> {
        let others = self.others("mine && { echo same; exit 0; }\n")?;
        let mut new = self.launcher(dir);
        new.push(CLAUDE.into());
        let script = format!(
            r#"{WHO}who {new}
[ "$in" = true ] || {{ echo out; exit 0; }}
[ -n "$email" ] || {{ echo unknown; exit 0; }}
my_email=$email my_org=$org
{others}echo new
"#,
            new = sh_join(&new)
        );
        self.compared(self.sh(&script, CHECK_LIMIT)?.1.trim())
    }

    /// Copy that Mac's own login's [`ANSWERS`] for the person's projects there.
    fn answer(&self, dir: &str) -> Step<()> {
        let projects = self.b.store().load_projects().ok().flatten();
        let mut args = vec!["-e".to_string(), ANSWERS.into(), "--".into()];
        let folders: Vec<String> = projects
            .unwrap_or_default()
            .into_iter()
            .filter(|p| p.kitchen.host == self.host)
            .map(|p| p.folder)
            .collect();
        args.insert(0, "perl".into());
        let script = format!(
            "{} \"$HOME/.claude.json\" {} {}\n",
            sh_join(&args),
            sh_quote(&format!("{dir}/.claude.json")),
            sh_join(&folders)
        );
        match self.sh(&script, CALL_TIMEOUT)?.0 {
            Some(0) => Ok(()),
            _ => Err(format!(
                "Yoke couldn't get the new login on {} ready for agents. Start the sign-in again.",
                self.host
            )),
        }
    }

    /// What starts Claude on the login in `dir`, as Yoke names a folder login on this Mac.
    fn launcher(&self, dir: &str) -> Vec<String> {
        let account = crate::limit_move::folder_account(dir);
        launcher_of(self.b.store(), &account)
    }

    fn register(&self, id: &str, dir: &str) -> Step<()> {
        let entry = json!({ "launcher": self.launcher(dir), "config_dir": dir });
        self.change_config(id, Some(entry))
    }

    /// Put the login's entry in `kitchen.json` there, or take it out. The file is replaced whole,
    /// readable by its owner only, and only while it is still what the change was made from.
    fn change_config(&self, id: &str, entry: Option<Value>) -> Step<()> {
        for _ in 0..TRIES {
            let was = self.config()?;
            if entry.is_none() && !was.contains(id) {
                return Ok(());
            }
            let now = with_login(&was, id, entry.clone()).ok_or_else(|| self.unreadable())?;
            let script = format!(
                r#"mkdir -p "${{config%/*}}" || exit 11
was={was}
if [ -e "$config" ]; then printf %s "$was" | cmp -s - "$config" || exit 12; else [ -z "$was" ] || exit 12; fi
new="$config.{id}.tmp"
printf %s {now} > "$new" && mv -f "$new" "$config" || {{ rm -f "$new"; exit 11; }}
"#,
                was = sh_quote(&was),
                now = sh_quote(&now),
            );
            match self.sh(&script, CALL_TIMEOUT)?.0 {
                Some(0) => return Ok(()),
                Some(12) => {}
                _ => return Err(self.unreadable()),
            }
        }
        Err(self.unreadable())
    }

    /// The usage-limit mover's own read has to list the login, signed in. How many that Mac has.
    fn confirm(&self, id: &str) -> Step<usize> {
        let mover = Remote::new(self.b, self.stop, self.host, self.me.clone());
        let unsure = || {
            format!(
                "Yoke couldn't use the new login on {}. Start the sign-in again.",
                self.host
            )
        };
        let (_, accounts, _) = mover.read().map_err(|_| unsure())?;
        let new = accounts.iter().find(|a| a.view.account.id == id);
        match new.and_then(|a| mover.signed_in(&a.view)) {
            Some(SignIn::In) => Ok(accounts.len()),
            _ => Err(unsure()),
        }
    }

    /// Take away everything the sign-in made there: the entry, then the folder and its saved login.
    /// The folder stays while the entry can't go, so no entry names a login that isn't there. Both
    /// stay while an agent is on the login. One can start on it until its entry is out, so that is
    /// asked again then, and the entry put back if one did.
    ///
    /// It is marked as long unfinished first, so the next sign-in there finishes what this can't.
    /// `unmarked` says what does when even that fails.
    fn undo(&self, id: &str, unmarked: &str) -> Step<()> {
        let host = self.host;
        let mark = format!(
            "d=\"$root/{id}\"\n[ -d \"$d\" ] || exit 0\nmkdir -p \"$d/yoke-signin\" && touch -t 202001010000 \"$d/yoke-signin\"\n"
        );
        if !matches!(self.sh(&mark, CALL_TIMEOUT), Ok((Some(0), _))) {
            return Err(format!(
                "Yoke couldn't remove the login on {host}. {unmarked}"
            ));
        }
        self.take_away(id).map_err(|why| {
            format!("{why} Yoke finishes removing the login at the next sign-in on {host}.")
        })
    }

    fn take_away(&self, id: &str) -> Step<()> {
        let config: Value = serde_json::from_str(&self.config()?).unwrap_or_default();
        let entry = config["accounts"].get(id).cloned();
        if entry.is_some() {
            self.unused(id)?;
        }
        self.change_config(id, None)?;
        if let Some(entry) = entry {
            if let Err(why) = self.unused(id) {
                self.change_config(id, Some(entry))?;
                return Err(why);
            }
        }
        let script = format!("{FORGET}forget \"$root/{id}\"\n");
        match self.sh(&script, CALL_TIMEOUT)?.0 {
            Some(0) => Ok(()),
            _ => Err(format!(
                "Yoke couldn't delete the login's folder on {}.",
                self.host
            )),
        }
    }

    /// Refuses when an agent there is on the login, or that can't be checked.
    fn unused(&self, id: &str) -> Step<()> {
        if self.in_use(id)? {
            return Err(format!("An agent on {} is using that login.", self.host));
        }
        Ok(())
    }

    /// Whether an agent there is on the login: running now, in any Kitchen, or paused in one of the
    /// person's projects.
    fn in_use(&self, id: &str) -> Step<bool> {
        let script = format!(
            r#"all=$(ps -axEww -o command=) || exit 11
printf '%s\n' "$all" | {{
  while IFS= read -r p; do
    # A sign-in left running isn't an agent.
    case ${{p%% auth login --claudeai*}} in *" "*) ;; *) continue ;; esac
    case $p in *"CLAUDE_CONFIG_DIR=$root/{id}"*) echo used; exit 0 ;; esac
  done
  echo free
}}
"#
        );
        match self.sh(&script, CALL_TIMEOUT)? {
            (Some(0), said) if said.trim() == "used" => return Ok(true),
            (Some(0), _) => {}
            _ => return Err(self.unsure_of_use()),
        }
        let projects = self.b.store().load_projects().ok().flatten();
        for p in projects.unwrap_or_default() {
            if p.kitchen.host != self.host {
                continue;
            }
            let status = self
                .b
                .kitchen_of(&p)
                .and_then(|k| self.b.kitchen_call(&k.host, &k.name, &["status"]))
                .and_then(|raw| crate::bridge::parse_status(&raw))
                .map_err(|_| self.unsure_of_use())?;
            if status
                .agents
                .iter()
                .any(|a| a.kitchen_account.as_deref() == Some(id))
            {
                return Ok(true);
            }
        }
        Ok(false)
    }

    fn unsure_of_use(&self) -> String {
        format!(
            "Yoke couldn't check whether agents on {} are using that login, so it kept it.",
            self.host
        )
    }
}

/// Whether `kitchen.json`'s entry `id` is a login Yoke signed in: it names the folder Yoke made for it.
fn is_ours(id: &str, entry: &Value) -> bool {
    ulid::Ulid::from_string(id).is_ok()
        && entry["config_dir"]
            .as_str()
            .is_some_and(|d| d.ends_with(&format!("/is.yoke.app/remote-logins/{id}")))
}

/// Take away the login `id` that Yoke signed in on `host`: its entry, its folder and what Claude
/// saved for it. Only one of Yoke's own, and none an agent is on.
pub fn remove(b: &KitchenBridge, stop: &Stop, host: &str, id: &str) -> crate::bridge::Result<()> {
    if !remote_hosts(b)?.contains(host) {
        return Err(BridgeError::Invalid(format!(
            "{host} isn't one of your Macs"
        )));
    }
    let run = Run::new(Signin::Idle);
    let job = Job {
        b,
        stop,
        me: None,
        host,
        run: &run,
    };
    let gone = || -> Step<()> {
        let config = match job.config()? {
            c if c.trim().is_empty() => Value::Null,
            c => serde_json::from_str(&c).map_err(|_| job.unreadable())?,
        };
        if !is_ours(id, &config["accounts"][id]) {
            return Err(format!("{host} has no such login from Yoke any more."));
        }
        if job.in_use(id).map_err(|why| format!("{why} Try again."))? {
            return Err(format!(
                "An agent on {host} is using that login. Remove or move the agent first."
            ));
        }
        job.undo(id, "Try again.")
    };
    gone().map_err(BridgeError::Invalid)?;
    crate::applog::write(&format!("Removed a Claude login on {host}"));
    Ok(())
}

fn old_kitchen(host: &str) -> String {
    format!("The Kitchen on {host} is too old to start agents on a second login. Update it there first.")
}

/// Whether the Kitchen on `host` can start an agent on a named login; `None` when it can't be asked.
fn kitchen_takes_logins(b: &KitchenBridge, host: &str) -> Option<bool> {
    let projects = b.store().load_projects().ok()??;
    projects
        .iter()
        .filter(|p| p.kitchen.host == host)
        .find_map(|p| {
            let k = b.kitchen_of(p).ok()?;
            let help = b.kitchen_call(&k.host, &k.name, &["hire", "--help"]).ok()?;
            Some(hire_help_has_account(&help))
        })
}

/// A login Yoke signed in on another Mac. Whose it is stays there, so it is known by when.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Added {
    pub id: String,
    /// When its sign-in began, in milliseconds since 1970.
    pub at: u64,
}

fn added(config: &str) -> Vec<Added> {
    let config: Value = serde_json::from_str(config).unwrap_or_default();
    let entries = config["accounts"].as_object().into_iter().flatten();
    entries
        .filter(|(id, e)| is_ours(id, e))
        .filter_map(|(id, _)| {
            let at = ulid::Ulid::from_string(id).ok()?.timestamp_ms();
            Some(Added { id: id.clone(), at })
        })
        .collect()
}

/// One of the person's other Macs in Settings → Accounts.
#[derive(Debug, Serialize, PartialEq)]
pub struct MacLogins {
    pub host: String,
    /// How many Claude logins its Kitchen can start agents on, its own login included.
    pub logins: usize,
    /// Those Yoke signed in, which it can take away.
    pub added: Vec<Added>,
    /// Why nobody can sign in there now.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub problem: Option<String>,
}

/// The person's other Macs, with how many Claude logins each has. Each is asked at the same
/// time, and none while everything is stopped.
pub fn list(b: &KitchenBridge, stop: &Stop) -> crate::bridge::Result<Vec<MacLogins>> {
    let hosts = remote_hosts(b)?;
    let ask = |host: String| {
        if stop.is_stopped() {
            let problem = Some("Everything is stopped, so Yoke isn't asking this Mac.".into());
            return MacLogins {
                host,
                logins: 0,
                added: Vec::new(),
                problem,
            };
        }
        let config = b.ssh(
            &host,
            &format!("{PLACES}cat \"$config\" 2>/dev/null || true\n"),
            CALL_TIMEOUT,
        );
        let (logins, added, problem) = match (config, kitchen_takes_logins(b, &host)) {
            (Ok(c), Some(takes)) if c.success() => (
                remote_accounts(&host, &c.stdout, &[], now_secs()).0.len(),
                added(&c.stdout),
                (!takes).then(|| old_kitchen(&host)),
            ),
            _ => (
                0,
                Vec::new(),
                Some(format!("Yoke can't reach {host} right now.")),
            ),
        };
        MacLogins {
            host,
            logins,
            added,
            problem,
        }
    };
    // one-shot: asks each Mac once, within the calls' timeouts
    Ok(std::thread::scope(|s| {
        let asked: Vec<_> = hosts.into_iter().map(|h| s.spawn(|| ask(h))).collect();
        asked.into_iter().filter_map(|t| t.join().ok()).collect()
    }))
}

#[cfg(test)]
mod tests;
