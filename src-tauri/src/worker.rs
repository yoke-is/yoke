//! Worker bootstrap over the existing bridge. Never copies a login or removes user files.
use crate::app_release::AppRelease;
use crate::bridge::{BridgeError, KitchenBridge, Result};
use crate::exec::Output;
use crate::quote::sh_quote;
use crate::store::KitchenRef;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex, OnceLock,
};
use std::time::{Duration, Instant};

#[derive(Clone, Deserialize)]
pub struct Target {
    pub host: String,
    pub folder: String,
    pub name: String,
    #[serde(default)]
    pub signin_code: Option<String>,
}
impl Target {
    fn validate(&self) -> Result<()> {
        let host = self.host.as_bytes();
        let address = self
            .host
            .rsplit('@')
            .next()
            .unwrap_or_default()
            .to_ascii_lowercase();
        if host.is_empty()
            || host.len() > 253
            || !host[0].is_ascii_alphanumeric()
            || !host
                .iter()
                .all(|c| c.is_ascii_alphanumeric() || b"_.@-".contains(c))
            || ["local", "localhost", "0.0.0.0", "127.1"].contains(&address.as_str())
            || address.is_empty()
            || address.parse::<u32>().is_ok()
            || address.starts_with("0x")
            || address.starts_with("127.")
            || !self.folder.starts_with('/')
            || self.folder.contains(['\n', '\r', '\0'])
            || self.name.trim().is_empty()
        {
            return Err(BridgeError::Invalid(
                "Choose the other Mac's SSH address, full project folder and swarm name.".into(),
            ));
        }
        Ok(())
    }
    fn key(&self) -> String {
        format!(
            "{:x}",
            Sha256::digest(format!("{}\n{}", self.host, self.folder))
        )
    }
    fn cook(&self) -> String {
        format!("worker-{}", &self.key()[..8])
    }
}
#[derive(Clone, Debug, Serialize)]
pub struct Tool {
    id: &'static str,
    ready: bool,
    /// Runs from the copy setup installed for Yoke under `~/.local/share/yoke-worker`, which
    /// isn't on the person's own PATH.
    for_yoke: bool,
    /// Why setup leaves Yoke's own copy there as it is.
    #[serde(skip_serializing_if = "Option::is_none")]
    kept: Option<&'static str>,
}
#[derive(Clone, Debug, Serialize)]
pub struct Check {
    #[serde(skip)]
    arch: String,
    #[serde(skip)]
    folder: String,
    /// Claude is signed in on the worker itself; a reused engine stands in for it only while
    /// that engine keeps running.
    #[serde(skip)]
    supervisor_signed_in: bool,
    phase: &'static str,
    cleanup_pending: bool,
    tools: Vec<Tool>,
    free_gb: f64,
    detail: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    url: Option<String>,
    provider: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    project: Option<String>,
}
#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Action {
    Check,
    Install,
    Login,
    LoginCode,
    Status,
    Start,
    Cancel,
    Disconnect,
    Cleanup,
    RepairHistory,
}

trait Remote {
    fn run(&self, script: &str, timeout: Duration) -> Result<Output>;
    /// Look the Mac's tools up again before the next script: the kitchen path was gone.
    fn forget_kitchen(&self) {}
    /// Yoke's own kitchen shim is now at `path`: look the Mac's tools up again, which finds it
    /// first (`RESOLVE_SCRIPT` in bridge.rs), so the app and Start run it from now on.
    fn use_kitchen(&self, _path: &str) -> Result<()> {
        Ok(())
    }
    fn artifact(&self, _name: &str, _arch: &str) -> Result<Vec<u8>> {
        Err(failed("No verified worker artifact is available."))
    }
    /// The latest Yoke app, checked on this Mac.
    fn app_release(&self) -> Result<AppRelease> {
        Err(failed("No verified Yoke app is available."))
    }
    /// Records what setup does with the Yoke app there.
    fn log_app(&self, _target: &Target, _what: &str) -> Result<()> {
        Ok(())
    }
}
/// Every worker script starts here. `kitchen` in it is `$yoke_kitchen`, when `with_kitchen` set
/// one: the path the app itself lists and calls swarms with on that Mac, so setup checks and starts
/// the same swarm engine as the app, not the worker's own copy first on PATH. A path that went
/// missing fails the call rather than falling back to that copy. A call that starts with
/// `--kitchen-id` runs the build that serves that swarm (`kitchen_builds`). `$login_path` is the PATH the
/// bridge's `login_script` left (the person's login shell's, then the usual folders), Yoke's bd last.
fn script(target: &Target, body: &str) -> String {
    format!("{{\numask 077\nroot=\"$HOME/.local/share/yoke-worker\"\nexport CLAUDE_CONFIG_DIR=\"$root/claude\"\nfolder={}\nlogin_path=\"${{PATH:+$PATH:}}$root/bd/bin\"\nexport PATH=\"$root/bin:$root/node/bin:$root/cargo/bin:$root/npm/bin:$HOME/.local/bin:$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin${{PATH:+:$PATH}}:$HOME/bin:$root/bd/bin\"\n[ ! -d \"$root/rustup\" ] || export CARGO_HOME=\"$root/cargo\" RUSTUP_HOME=\"$root/rustup\"\n{}[ -z \"${{yoke_kitchen-}}\" ] || kitchen() {{ if [ \"$1\" = --kitchen-id ]; then \"$(yoke_build \"$2\" \"$yoke_kitchen\")\" \"$@\"; else \"$yoke_kitchen\" \"$@\"; fi; }}\n{}\n}}\n", sh_quote(&target.folder), crate::kitchen_builds::SHELL, body)
}
/// `script` with the kitchen the app runs on that Mac (none yet: empty).
fn with_kitchen(kitchen: &str, script: &str) -> String {
    format!("yoke_kitchen={}\n{script}", sh_quote(kitchen))
}
const PROBE: &str = concat!(
    include_str!("worker/app-find.sh"),
    include_str!("worker/probe.sh")
);
const PLACE_APP: &str = concat!(
    include_str!("worker/app-find.sh"),
    include_str!("worker/app.sh")
);
/// `body` with what tells the build of Yoke's own kitchen there from the one this Yoke names.
fn with_own_kitchen(body: &str) -> String {
    format!(
        "kitchen_build={}\n{}{body}",
        crate::setup::KITCHEN_VERSION,
        include_str!("worker/kitchen-own.sh")
    )
}
/// Writes the idle check and backlog drain (`keep_busy`) to the worker and adds them to its swarm
/// `engine`, so an idle agent there gets work while the board has some. False when that didn't
/// work.
fn keep_busy(remote: &impl Remote, target: &Target, engine: &str) -> bool {
    let line =
        crate::keep_busy::keep_line(&target.folder, crate::bridge::CHIEF_OF_STAFF, Some(engine));
    // The checks run later in shells of their own, so install keeps the kitchen's path for them.
    let body = format!(
        "YOKE_KITCHEN=\"${{yoke_kitchen-}}\"\n{}{line} </dev/null",
        crate::keep_busy::install()
    );
    remote
        .run(&script(target, &body), Duration::from_secs(60))
        .is_ok_and(|out| out.success())
}

#[cfg(test)]
fn inspect(remote: &impl Remote, target: &Target) -> Result<Check> {
    inspect_with(remote, target, &Mac::default())
}
/// What this Mac's records and the swarms on the other Mac say, beside what its probe reads.
struct Mac<'a> {
    /// Whether a swarm engine already runs for this canonical folder. Start reuses such an engine
    /// instead of opening one, so the supervisor's own Claude sign-in is only needed when there is
    /// none.
    running_engine: &'a dyn Fn(&str) -> bool,
    /// Whether any swarm runs there, or that couldn't be read. A kitchen and tmux that work are
    /// then kept: another version of either could cut those swarms' agents off.
    swarms_run: &'a dyn Fn() -> bool,
    /// Yoke already connected a worker in this folder, so checking it again asks for no install.
    connected: bool,
}
#[cfg(test)]
impl Default for Mac<'_> {
    fn default() -> Self {
        Mac {
            running_engine: &|_| false,
            swarms_run: &|| true,
            connected: false,
        }
    }
}
fn inspect_with(remote: &impl Remote, target: &Target, mac: &Mac) -> Result<Check> {
    target.validate()?;
    let probe = || {
        let out = remote.run(
            &script(
                target,
                &with_own_kitchen(&format!(
                    "printf 'own_kitchen=%s\\n' \"$(own_age)\"\n\
                     [ \"${{yoke_kitchen-}}\" != \"$root/shim/kitchen\" ] || printf 'runs_own=1\\n'\n\
                     {PROBE}"
                )),
            ),
            Duration::from_secs(30),
        )?;
        if !out.success() || out.stdout.len() > 65536 {
            return Err(failed("Couldn't read the worker Mac."));
        }
        Ok(out)
    };
    let mut out = probe()?;
    if out.stdout.lines().any(|l| l == "kitchen_stale=1") {
        remote.forget_kitchen();
        out = probe()?;
    }
    let fields: HashMap<_, _> = out
        .stdout
        .lines()
        .filter_map(|l| l.split_once('='))
        .collect();
    let yes = |key: &str| fields.get(key) == Some(&"1");
    let free_gb = fields
        .get("free_kb")
        .and_then(|s| s.parse::<u64>().ok())
        .ok_or_else(|| failed("Couldn't read free disk space."))? as f64
        / 1048576.0;
    let mut tools: Vec<_> = [
        ("Codex", "codex"),
        ("Rust", "rustc"),
        ("Node.js", "node"),
        ("Swarm engine", "kitchen"),
        ("Session host", "tmux"),
        ("Supervisor", "claude"),
        ("Task tracker", "bd"),
    ]
    .into_iter()
    .map(|(id, key)| Tool {
        id,
        ready: yes(key),
        for_yoke: yes(key) && yes(&format!("{key}_for_yoke")),
        kept: match fields.get("own_kitchen") {
            Some(&"newer") if key == "kitchen" => Some("newer than this Yoke's, so left as it is"),
            Some(&"unread") if key == "kitchen" => {
                Some("its version can't be read, so left as it is")
            }
            _ => None,
        },
    })
    .collect();
    let folder = fields
        .get("folder_real")
        .filter(|p| p.starts_with('/') && !p.chars().any(char::is_control))
        .map_or_else(|| target.folder.clone(), |p| p.to_string());
    let supervisor_signed_in = yes("supervisor_signed_in");
    let usable = fields.get("os") == Some(&"Darwin")
        && matches!(fields.get("arch"), Some(&"arm64" | &"x86_64"))
        && yes("folder")
        && free_gb >= 6.0
        && tools.iter().all(|t| t.ready);
    let recent = mac.connected || yes("latest");
    let engine_runs = usable && !(supervisor_signed_in && recent) && (mac.running_engine)(&folder);
    let supervisor = supervisor_signed_in || engine_runs;
    let outdated = usable && !recent && !engine_runs;
    let (mut phase, detail) = if fields.get("os") != Some(&"Darwin")
        || !matches!(fields.get("arch"), Some(&"arm64" | &"x86_64"))
    {
        (
            "blocked",
            "This setup supports Apple silicon and Intel Macs.",
        )
    } else if !yes("folder") {
        (
            "blocked",
            "That project folder isn't on this Mac. Check its full path.",
        )
    } else if free_gb < 6.0 {
        ("blocked","At least 6 GB is needed. Setup removes only its own temporary downloads; your files were kept.")
    } else if yes("kitchen_stale") {
        ("blocked", "This Mac's swarm engine (kitchen) moved or was removed while Yoke was checking. Check again.")
    } else if yes("kitchen_failed") && yes("runs_own") && tools.iter().any(|t| t.kept.is_some()) {
        ("blocked", KEPT_CANT_LIST)
    } else if yes("kitchen_failed") {
        ("missing", KITCHEN_CANT_LIST)
    } else if tools.iter().any(|t| !t.ready) {
        ("missing", "Yoke can install the missing tools on this Mac.")
    } else if outdated {
        ("missing", LATEST_TOOLS)
    } else if !supervisor {
        (
            "signin",
            "Tools are ready. Sign in to Claude for the swarm supervisor, then Codex for workers.",
        )
    } else if !yes("signed_in") {
        (
            "signin",
            "Tools are ready. Sign in once to run Codex agents.",
        )
    } else {
        ("ready", "Signed in. Ready to start worker agents.")
    };
    // No worker needs the app, so a Mac without one isn't held up for it: the next press of
    // Set up this Mac installs it.
    let mut detail = detail.to_string();
    let lacks_app = fields.get("app") == Some(&"0");
    if lacks_app && phase == "missing" {
        detail.push_str(" The latest Yoke app goes in that Mac's Applications folder, unopened.");
    }
    if yes("app") || lacks_app {
        tools.push(Tool {
            id: APP,
            ready: yes("app"),
            for_yoke: false,
            kept: None,
        });
    }
    let mut code = fields
        .get("code")
        .filter(|s| {
            s.len() <= 10
                && s.bytes()
                    .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == b'-')
        })
        .map(|s| s.to_string());
    let provider = if supervisor { "codex" } else { "claude" };
    if provider == "claude" {
        code = None;
    }
    let url = if provider == "codex" {
        code.as_ref()
            .map(|_| "https://auth.openai.com/codex/device".to_string())
    } else {
        fields
            .get("signin_url")
            .filter(|url| {
                url.len() < 8192
                    && (url.starts_with("https://claude.ai/oauth/authorize?")
                        || url.starts_with("https://claude.com/cai/oauth/authorize?")
                        || url.starts_with("https://console.anthropic.com/oauth/authorize?"))
                    && !url.chars().any(char::is_control)
            })
            .map(|s| s.to_string())
    };
    if phase == "signin"
        && provider == "claude"
        && fields.contains_key("signin_url")
        && url.is_none()
    {
        phase = "blocked";
        detail = "Claude's sign-in link couldn't be read. Cancel setup and try again.".into();
    }
    Ok(Check {
        cleanup_pending: false,
        arch: fields.get("arch").unwrap_or(&"").to_string(),
        folder,
        supervisor_signed_in,
        provider,
        phase,
        tools,
        free_gb,
        detail,
        code,
        url,
        project: None,
    })
}
#[cfg(test)]
fn prepare(remote: &impl Remote, target: &Target) -> Result<Check> {
    prepare_with(remote, target, &Mac::default())
}
/// Whether a swarm runs there, from listing them. With no kitchen there is none; one that couldn't
/// be listed may run.
fn any_swarm_runs(listed: Result<Vec<crate::bridge::KitchenInfo>>) -> bool {
    match listed {
        Ok(all) => all.iter().any(|k| k.running),
        Err(e) => !matches!(e, BridgeError::MissingTool(_)),
    }
}
/// `check`, after closing in Yoke's own kitchen there (`close_own`) when nothing needs installing.
/// Checking a Mac changes nothing on it, so this is for Install and Start. A copy that couldn't be
/// closed in works as it did, so that stops neither.
fn close_when_usable(remote: &impl Remote, target: &Target, check: Check) -> Check {
    if matches!(check.phase, "ready" | "signin") {
        let _ = remote.run(
            &script(target, &with_own_kitchen("set -eu\nclose_own\n")),
            Duration::from_secs(30),
        );
    }
    check
}
/// What Start goes by: the check, with Yoke's own kitchen there closed in.
fn check_to_start(remote: &impl Remote, target: &Target, mac: &Mac) -> Result<Check> {
    Ok(close_when_usable(
        remote,
        target,
        inspect_with(remote, target, mac)?,
    ))
}
/// Puts the latest of Yoke's tools in Yoke's own folder, whatever else that Mac has.
fn prepare_with(remote: &impl Remote, target: &Target, mac: &Mac) -> Result<Check> {
    let before = close_when_usable(remote, target, inspect_with(remote, target, mac)?);
    if before.phase != "missing" {
        return Ok(before);
    }
    let mut own_kitchen = None;
    let engine = [("Swarm engine", "kitchen"), ("Session host", "tmux")];
    let works = |id: &str| before.tools.iter().any(|t| t.id == id && t.ready);
    let keep = engine.iter().any(|(id, _)| works(id)) && (mac.swarms_run)();
    for (id, name) in engine {
        if !(keep && works(id)) {
            let bytes = remote.artifact(name, &before.arch)?;
            let path = install_artifact(remote, target, name, &bytes, keep)?;
            if name == "kitchen" {
                own_kitchen = path;
            }
        }
    }
    let out = remote.run(
        &script(
            target,
            // Here, not with the kitchen's own step: that is skipped for one swarms run on.
            &with_own_kitchen(&format!(
                "set -eu\nclose_own\nbd_version={}\n{}",
                crate::setup::BD_VERSION,
                include_str!("worker/install.sh")
            )),
        ),
        Duration::from_secs(900),
    )?;
    // The Mac may have a bd now where the last lookup found none.
    remote.forget_kitchen();
    if out.code == Some(24) {
        return Err(failed("The bd already on that Mac doesn't run, so agents there can't use the project's tasks. Reinstall or remove it, then set up this Mac again."));
    }
    if !out.success() {
        return Err(failed(
            "Tool installation didn't finish. Existing tools and project files were kept.",
        ));
    }
    if let Some(path) = &own_kitchen {
        remote.use_kitchen(path)?;
    }
    // Last, and never in the way of the agents: no worker needs the app.
    let lacks_app = before.tools.iter().any(|t| t.id == APP && !t.ready);
    let app = if lacks_app {
        place_app(remote, target)
    } else {
        Ok(())
    };
    let mut after = inspect_with(remote, target, mac)?;
    if let Err(e) = app {
        // Its row then says it is optional and not installed.
        eprintln!("yoke: the app wasn't put on a worker Mac: {e}");
    }
    if own_kitchen.is_none() {
        return Ok(after);
    }
    // It may say after that where the Yoke app goes.
    if after.phase == "missing" && after.detail.starts_with(KITCHEN_CANT_LIST) {
        after.phase = "blocked";
        after.detail = "Yoke installed its own swarm engine (kitchen) here, but it can't list its swarms either. Check again in a moment.".into();
    }
    Ok(after)
}
/// Puts the latest Yoke app in the Mac's Applications folder, unless it has one: that one, running
/// or not, keeps itself up to date and is left alone. The app is never opened.
fn place_app(remote: &impl Remote, target: &Target) -> Result<()> {
    let app = remote.app_release()?;
    // Before it goes there, so one placed as the connection drops is on record too.
    remote.log_app(
        target,
        &format!(
            "put Yoke {} in that Mac's Applications folder if it has none; to undo a copy setup put there, move it to the Trash",
            app.version
        ),
    )?;
    let out = remote.run(
        &script(
            target,
            &format!(
                "app_url={}\napp_sha256={}\n{PLACE_APP}",
                sh_quote(&app.url),
                sh_quote(&app.sha256)
            ),
        ),
        Duration::from_secs(900),
    )?;
    if !out.success() {
        remote.log_app(target, "the Yoke app wasn't installed")?;
        return Err(failed("The Yoke app couldn't be installed on that Mac."));
    }
    match (out.stdout.lines())
        .find_map(|l| l.strip_prefix("app_placed="))
        .filter(|p| p.starts_with('/') && !p.chars().any(char::is_control))
    {
        Some(path) => remote.log_app(
            target,
            &format!(
                "Yoke {} is at {path}; to undo, move it to the Trash there",
                app.version
            ),
        ),
        None => remote.log_app(target, "that Mac already had a Yoke app, which was kept"),
    }
}
/// The row for the Yoke app itself in setup's list.
const APP: &str = "Yoke app";
const LATEST_TOOLS: &str = "Yoke can install the latest of its tools here, in its own folder. The copies already on this Mac stay as they are, and a swarm engine with swarms running isn't replaced.";
/// The probe's word for a kitchen that ran but couldn't list its swarms.
const KITCHEN_CANT_LIST: &str = "This Mac's swarm engine (kitchen) can't list its swarms, so Yoke can't use it; it may be too old. Yoke can install its own beside it and leave the old one as it is.";
/// The same of Yoke's own copy there, when setup leaves it alone (`Tool::kept`).
const KEPT_CANT_LIST: &str = "Yoke's own swarm engine (kitchen) on this Mac can't list its swarms, and setup left it as it is, because it is newer than this Yoke's or its version can't be read. Update Yoke if there is an update. Or, on that Mac, rename ~/.local/share/yoke-worker/bin/kitchen and set up this Mac again to get this Yoke's.";

/// Install a verified `kitchen` or `tmux` in Yoke's worker folder, over an older one of Yoke's.
/// For the kitchen, the path of Yoke's own shim for it, which the app then runs instead of any
/// other kitchen the Mac has. Yoke's own kitchen stays when it is newer than this one or doesn't
/// say its version, and with `keep` (swarms may run there) when it lists its swarms now, even if
/// it didn't when it was checked.
fn install_artifact(
    remote: &impl Remote,
    target: &Target,
    name: &str,
    bytes: &[u8],
    keep: bool,
) -> Result<Option<String>> {
    use base64::Engine;
    if !["kitchen", "tmux"].contains(&name) || bytes.is_empty() {
        return Err(failed("Invalid worker artifact."));
    }
    let hash = format!("{:x}", Sha256::digest(bytes));
    let kitchen = name == "kitchen";
    // The shim gives Yoke's kitchen the worker folder's tools, as install.sh's shims do. It is
    // written beside and renamed over, so a call running it never reads half a file.
    let after = if kitchen {
        format!(
            r#"mkdir -p "$root/shim"
[ ! -L "$root/shim" ] || exit 22
shim=$(mktemp "$root/shim/kitchen.XXXXXX")
printf '#!/bin/sh\n# Yoke worker kitchen\nexport PATH="{}"\nexec "$HOME/.local/share/yoke-worker/bin/kitchen" "$@"\n' > "$shim"
chmod 700 "$shim"
mv -f "$shim" "$root/shim/kitchen"
printf 'kitchen_path=%s\n' "$root/shim/kitchen"
"#,
            crate::kitchen_builds::WORKER_PATH
        )
    } else {
        String::new()
    };
    let raw_encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
    // Short heredoc lines keep /bin/sh's parser fast for real release-sized executables.
    let mut encoded = String::with_capacity(raw_encoded.len() + raw_encoded.len() / 76 + 1);
    for line in raw_encoded.as_bytes().chunks(76) {
        encoded.push_str(std::str::from_utf8(line).expect("base64 is ASCII"));
        encoded.push('\n');
    }
    // Only Yoke's own copy is looked at: one found elsewhere is the person's, and stays.
    let put = if kitchen {
        with_own_kitchen(&format!(
            "hash={hash}\nkeep={}\n{}",
            if keep { "1" } else { "" },
            include_str!("worker/kitchen-install.sh")
        ))
    } else {
        // An older one is renamed over, so its path is never missing between. A hard link publishes
        // completely written bytes without replacing an existing file.
        format!(
            r#"if ! {{ [ -x "$root/bin/{name}" ] && printf '%s  %s\n' {hash} "$root/bin/{name}" | shasum -a 256 -c - >/dev/null 2>&1; }}; then
fetch_artifact
if [ -e "$root/bin/{name}" ] && [ ! -L "$root/bin/{name}" ]; then
  rm -f "$root/bin/{name}.new.$$"
  ln "$scratch/{name}" "$root/bin/{name}.new.$$"
  mv -f "$root/bin/{name}.new.$$" "$root/bin/{name}"
fi
if [ ! -e "$root/bin/{name}" ] && [ ! -L "$root/bin/{name}" ]; then
  ln "$scratch/{name}" "$root/bin/{name}"
fi
fi
"#
        )
    };
    let body = format!(
        r#"set -eu
[ ! -L "$root" ] && [ ! -L "$root/bin" ] || exit 22
mkdir -p "$root/bin"
fetch_artifact() {{
scratch=$(mktemp -d "$root/download.XXXXXX")
printf 'Yoke worker download scratch\n' > "$scratch/.yoke-owned"
trap 'rm -rf "$scratch"' EXIT HUP INT TERM
base64 -D > "$scratch/{name}" <<'YOKE_ARTIFACT'
{encoded}
YOKE_ARTIFACT
printf '%s  %s\n' {hash} "$scratch/{name}" | shasum -a 256 -c - >/dev/null
chmod 700 "$scratch/{name}"
}}
{put}{after}"#
    );
    let out = remote.run(
        &script(target, &body),
        Duration::from_secs(90 + (bytes.len() as u64 / 32768).min(810)),
    )?;
    if !out.success() {
        return Err(failed(
            "Verified worker tools couldn't be installed. Existing files were kept.",
        ));
    }
    Ok(out
        .stdout
        .lines()
        .find_map(|l| l.strip_prefix("kitchen_path="))
        .filter(|p| kitchen && p.starts_with('/') && !p.chars().any(char::is_control))
        .map(str::to_string))
}

/// A Start that fails other than by one of its own refusals says which step it was on and,
/// when it can tell, why. Only fixed words reach the screen, never the tool's own output.
fn at_step(step: &'static str, error: BridgeError) -> BridgeError {
    let cause = match &error {
        // Kinds a caller may act on keep their kind.
        BridgeError::Refused(_) | BridgeError::Unconfirmed(_) | BridgeError::NotDelivered(_) => {
            return error
        }
        BridgeError::Timeout(_) => " That Mac didn't answer in time.",
        BridgeError::Unreachable(_) => " Yoke couldn't reach that Mac.",
        BridgeError::MissingTool(_) => " A tool Yoke uses there is missing or has moved.",
        BridgeError::Failed(detail) if outdated_kitchen(detail) => {
            " That Mac's kitchen command is an old version Yoke can't use."
        }
        _ => "",
    };
    // From the hire on, the connection is saved, as the arm's own refusals there say.
    let after = if matches!(
        step,
        "starting the Codex worker" | "confirming the worker is running" | "finishing setup"
    ) {
        " Its connection is recorded; retry or disconnect it."
    } else {
        ""
    };
    BridgeError::Refused(format!("Start stopped while {step}.{cause}{after}"))
}

/// A kitchen too old for the commands Yoke runs answers them with its usage error.
/// The detail is the bridge's `kitchen SUB on HOST: MESSAGE` (`kitchen_call_within`).
fn outdated_kitchen(detail: &str) -> bool {
    let Some((head, message)) = detail.split_once(": ") else {
        return false;
    };
    let mut words = head.split(' ');
    let shaped = words.next() == Some("kitchen")
        && words.next().is_some_and(|sub| !sub.is_empty())
        && words.next() == Some("on");
    shaped
        && [
            "invalid choice: '",
            "unrecognized subcommand '",
            "unexpected argument '",
        ]
        .iter()
        .any(|s| message.contains(s))
}

/// Worker setup's own refusals are written for the person, so the UI shows them.
/// Only fixed sentences: a runtime string could carry raw tool output onto the screen.
fn failed(message: &'static str) -> BridgeError {
    BridgeError::Refused(message.into())
}
/// Each setup's cancel flag, and whether its last Start left the worker running.
type Jobs = Mutex<HashMap<String, (Arc<AtomicBool>, bool)>>;
static CONNECTION_LOCK: Mutex<()> = Mutex::new(());
static INSTALLING: Mutex<Vec<String>> = Mutex::new(Vec::new());
struct InstallGuard(String);
impl Drop for InstallGuard {
    fn drop(&mut self) {
        INSTALLING.lock().unwrap().retain(|h| h != &self.0);
    }
}
static JOBS: OnceLock<Jobs> = OnceLock::new();
/// Each new Claude sign-in first retires any earlier attempt it can prove is its own.
const SUPERVISOR_LOGIN: &str = concat!(
    include_str!("worker/supervisor-stop.sh"),
    include_str!("worker/supervisor-login.sh")
);
static LOGINS: OnceLock<Mutex<std::collections::HashSet<String>>> = OnceLock::new();
static LOGIN_ERRORS: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
fn jobs() -> &'static Jobs {
    JOBS.get_or_init(|| Mutex::new(HashMap::new()))
}
struct BridgeRemote<'a> {
    bridge: &'a KitchenBridge,
    host: &'a str,
    stop: Arc<crate::stop::Stop>,
    cancel: Arc<AtomicBool>,
}
impl BridgeRemote<'_> {
    /// `work`'s answer, unless Stop or Cancel comes first, which drops it.
    fn obtain<T: Send + 'static>(
        &self,
        work: impl FnOnce() -> std::result::Result<T, String> + Send + 'static,
    ) -> Result<std::result::Result<T, String>> {
        let stopped = || self.stop.is_stopped() || self.cancel.load(Ordering::SeqCst);
        if stopped() {
            return Err(failed("Worker setup stopped."));
        }
        let (send, receive) = std::sync::mpsc::sync_channel(1);
        // one-shot: bounded download; a cancelled request drops the result without installing it.
        std::thread::spawn(move || {
            let _ = send.send(work());
        });
        loop {
            if stopped() {
                return Err(failed("Worker setup stopped."));
            }
            match receive.recv_timeout(Duration::from_millis(100)) {
                Ok(result) => return Ok(result),
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                Err(_) => return Err(failed("Worker artifact download didn't finish.")),
            }
        }
    }
}
impl Remote for BridgeRemote<'_> {
    fn artifact(&self, name: &str, arch: &str) -> Result<Vec<u8>> {
        let arch = arch.to_string();
        let name = name.to_string();
        let got = self.obtain(move || match name.as_str() {
            "kitchen" => crate::setup::kitchen_binary_for(&arch),
            "tmux" => crate::setup::worker_tmux_for(&arch),
            _ => Err("unknown worker artifact".into()),
        })?;
        got.map_err(|_| {
            failed("A verified tool for this Mac couldn't be obtained. Try an updated Yoke build.")
        })
    }
    fn app_release(&self) -> Result<AppRelease> {
        self.obtain(crate::app_release::latest)?.map_err(|why| {
            eprintln!("yoke: the latest app for a worker Mac was refused: {why}");
            failed("The latest Yoke app couldn't be downloaded and checked.")
        })
    }
    fn log_app(&self, target: &Target, what: &str) -> Result<()> {
        log_request(self.bridge, self.host, &target.folder, what)
    }
    fn run(&self, script: &str, timeout: Duration) -> Result<Output> {
        let kitchen = self.bridge.tools(self.host).ok().and_then(|t| t.kitchen);
        let script = with_kitchen(kitchen.as_deref().unwrap_or(""), script);
        self.bridge.worker_script(self.host, &script, timeout, &|| {
            self.stop.is_stopped() || self.cancel.load(Ordering::SeqCst)
        })
    }
    fn forget_kitchen(&self) {
        let _ = self.bridge.forget_tools(self.host);
    }
    fn use_kitchen(&self, _path: &str) -> Result<()> {
        self.bridge.forget_tools(self.host)
    }
}

#[derive(Serialize, Deserialize)]
struct Connection {
    host: String,
    folder: String,
    project: String,
    cook: String,
    kitchen: String,
    created_project: bool,
    #[serde(default)]
    created_engine: bool,
}
fn connections(b: &KitchenBridge) -> std::path::PathBuf {
    b.store().dir().join("worker-connections.json")
}
fn load(b: &KitchenBridge) -> Result<Vec<Connection>> {
    match std::fs::read(connections(b)) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map_err(|_| failed("Worker connection history couldn't be read.")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(vec![]),
        Err(e) => Err(e.into()),
    }
}
fn save(b: &KitchenBridge, all: &[Connection]) -> Result<()> {
    crate::store::write_json(&connections(b), &all).map_err(Into::into)
}

#[derive(Serialize, Deserialize)]
struct OwnedEngine {
    host: String,
    folder: String,
    kitchen: String,
}
fn owned_engines(b: &KitchenBridge) -> Result<Vec<OwnedEngine>> {
    match std::fs::read(b.store().dir().join("worker-engines.json")) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map_err(|_| failed("Worker engine history couldn't be read.")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(vec![]),
        Err(e) => Err(e.into()),
    }
}
fn remember_engine(b: &KitchenBridge, target: &Target, id: &str) -> Result<()> {
    let mut engines = owned_engines(b)?;
    if !engines
        .iter()
        .any(|e| e.host == target.host && e.kitchen == id)
    {
        engines.push(OwnedEngine {
            host: target.host.clone(),
            folder: target.folder.clone(),
            kitchen: id.into(),
        });
        crate::store::write_json(&b.store().dir().join("worker-engines.json"), &engines)?;
    }
    Ok(())
}
static CLEANUP_WARNINGS: OnceLock<Mutex<std::collections::HashSet<String>>> = OnceLock::new();
fn cleanup_memory_key(b: &KitchenBridge, target: &Target) -> String {
    format!("{}:{}", b.store().dir().display(), target.key())
}
fn cleanup_entries(b: &KitchenBridge) -> Result<Vec<String>> {
    match std::fs::read(b.store().dir().join("worker-cleanup.json")) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map_err(|_| failed("Worker cleanup history couldn't be read.")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(vec![]),
        Err(e) => Err(e.into()),
    }
}
fn cleanup_detail(b: &KitchenBridge, target: &Target) -> Option<&'static str> {
    let in_memory = CLEANUP_WARNINGS
        .get_or_init(|| Mutex::new(Default::default()))
        .lock()
        .unwrap()
        .contains(&cleanup_memory_key(b, target));
    match cleanup_entries(b) {
        Ok(entries) if in_memory || entries.contains(&target.key()) => Some("The supervisor may still be running. Retry setup or disconnect this worker to confirm it stopped."),
        Ok(_) => None,
        Err(_) => Some("Worker cleanup history couldn't be read. Existing agents were kept."),
    }
}
/// Forgets the project a disconnected connection made, as [`crate::project_forget`] does for any
/// removal that doesn't ask. When it is kept instead, for what only a removal that asks first
/// deletes ([`crate::project_forget::held`]), what to tell the person.
fn forget_created(b: &KitchenBridge, c: &Connection) -> Result<Option<String>> {
    if !c.created_project {
        return Ok(None);
    }
    let projects = b.store().load_projects()?.unwrap_or_default();
    let Some(p) = projects.iter().find(|p| p.id == c.project) else {
        return Ok(None);
    };
    let Some(what) = crate::project_forget::held(b, &c.project)? else {
        crate::project_forget::remove_unasked(b, &c.project)?;
        return Ok(None);
    };
    // The sidebar doesn't list a Mac: it is removed from the agents panel or Settings.
    Ok(Some(if p.remote_agent == Some(true) {
        format!("Yoke still lists this Mac, because it has {what}: choose Forget this Mac to delete them.")
    } else {
        format!("Its project was kept too, because it has {what}: remove it from the sidebar to delete them.")
    }))
}

/// What a finished Disconnect says, with why its project was `kept`, if it was ([`forget_created`]).
fn disconnected(kept: Option<String>) -> String {
    let done = "Worker disconnected. Installed tools and project files were kept.";
    kept.map_or(done.into(), |why| format!("{done} {why}"))
}

fn clear_cleanup(b: &KitchenBridge, target: &Target) -> Result<()> {
    let mut entries = cleanup_entries(b)?;
    let key = target.key();
    if entries.contains(&key) {
        entries.retain(|entry| entry != &key);
        crate::store::write_json(&b.store().dir().join("worker-cleanup.json"), &entries)?;
    }
    CLEANUP_WARNINGS
        .get_or_init(|| Mutex::new(Default::default()))
        .lock()
        .unwrap()
        .remove(&cleanup_memory_key(b, target));
    Ok(())
}
/// A history file, the words the person sees for it, and whether its loader reads it.
type History = (&'static str, &'static str, fn(&KitchenBridge) -> bool);
/// Set aside every setup history Yoke can't parse, keeping its bytes beside it, and start each
/// one again without claiming anything it can't confirm: no engine counts as Yoke's, and every
/// worker still known keeps its pending cleanup until a retry or disconnect reaches that Mac.
/// Changes nothing if a history can't even be read (permissions, say).
fn repair_history(b: &KitchenBridge, target: &Target) -> Result<String> {
    let dir = b.store().dir();
    // Each history with the loader that reads it, so a file of the wrong shape counts as broken.
    let histories: [History; 4] = [
        ("worker-connections.json", "worker connections", |b| {
            load(b).is_ok()
        }),
        ("worker-engines.json", "swarm engines", |b| {
            owned_engines(b).is_ok()
        }),
        ("worker-cleanup.json", "pending cleanups", |b| {
            cleanup_entries(b).is_ok()
        }),
        (
            "worker-attempts.json",
            "unconfirmed supervisor starts",
            |b| attempts(b).is_ok(),
        ),
    ];
    let mut broken = vec![];
    for (name, label, reads) in histories {
        match std::fs::File::open(dir.join(name)) {
            Ok(_) if reads(b) => {}
            Ok(_) => broken.push((name, label)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => {
                return Err(failed(
                    "Yoke can't open its worker setup history. Check the permissions of the worker files in Yoke's data folder; nothing was changed.",
                ))
            }
        }
    }
    if broken.is_empty() {
        return Ok("Setup history reads correctly; nothing needed repair.".into());
    }
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    for (name, _) in &broken {
        std::fs::rename(
            dir.join(name),
            dir.join(format!("{name}.unreadable-{stamp}")),
        )?;
    }
    let mut lost = vec![];
    let was_broken = |name: &str| broken.iter().any(|(n, _)| *n == name);
    if was_broken("worker-connections.json") {
        save(b, &[])?;
        lost.push("which worker projects Yoke created");
    }
    if was_broken("worker-engines.json") {
        crate::store::write_json(&dir.join("worker-engines.json"), &Vec::<OwnedEngine>::new())?;
        lost.push("which swarm engines Yoke started, so none is treated as Yoke's");
    }
    if was_broken("worker-attempts.json") {
        crate::store::write_json(&attempts_path(b), &Vec::<Attempt>::new())?;
        lost.push("which supervisor starts hadn't reported back");
    }
    let mut pending = cleanup_entries(b)?;
    for key in load(b)?
        .iter()
        .map(|c| Target {
            host: c.host.clone(),
            folder: c.folder.clone(),
            ..target.clone()
        })
        .map(|t| t.key())
        .chain([target.key()])
    {
        if !pending.contains(&key) {
            pending.push(key);
        }
    }
    crate::store::write_json(&dir.join("worker-cleanup.json"), &pending)?;
    let mut detail = format!(
        "Set aside setup history Yoke couldn't read ({}), keeping copies of the originals in Yoke's data folder.",
        broken
            .iter()
            .map(|(_, label)| *label)
            .collect::<Vec<_>>()
            .join(", ")
    );
    if !lost.is_empty() {
        detail.push_str(&format!(" Yoke can't confirm {}.", lost.join(", or ")));
    }
    Ok(detail)
}
fn empty_check(target: &Target, detail: &str) -> Check {
    Check {
        arch: String::new(),
        folder: target.folder.clone(),
        supervisor_signed_in: false,
        provider: "codex",
        phase: "blocked",
        cleanup_pending: false,
        tools: vec![],
        free_gb: 0.0,
        detail: detail.into(),
        code: None,
        url: None,
        project: None,
    }
}

fn cleanup_note(b: &KitchenBridge, target: &Target, id: Option<&str>) {
    CLEANUP_WARNINGS
        .get_or_init(|| Mutex::new(Default::default()))
        .lock()
        .unwrap()
        .insert(cleanup_memory_key(b, target));
    let _ = std::fs::create_dir_all(b.store().dir());
    if let Ok(mut entries) = cleanup_entries(b) {
        let key = target.key();
        if !entries.contains(&key) {
            entries.push(key);
            let _ =
                crate::store::write_json(&b.store().dir().join("worker-cleanup.json"), &entries);
        }
    }
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .append(true)
        .create(true)
        .mode(0o600)
        .open(b.store().dir().join("worker-actions.jsonl"))
    {
        let event = serde_json::json!({"outcome":"supervisor cleanup needs attention","host":target.host,"folder":target.folder,"engine":id});
        if let Ok(mut bytes) = serde_json::to_vec(&event) {
            bytes.push(b'\n');
            let _ = file.write_all(&bytes);
        }
    }
}

/// One `kitchen open` whose new engine id Yoke may not have seen. The worker writes a receipt
/// named after the attempt, so the exact id can be read back after a lost SSH reply.
#[derive(Serialize, Deserialize, Clone)]
struct Attempt {
    host: String,
    folder: String,
    attempt: String,
    /// Engine ids on that Mac before the open, besides stopped ones Yoke made; none of them is
    /// ever this attempt's.
    before: Vec<String>,
}
fn attempts_path(b: &KitchenBridge) -> std::path::PathBuf {
    b.store().dir().join("worker-attempts.json")
}
fn attempts(b: &KitchenBridge) -> Result<Vec<Attempt>> {
    match std::fs::read(attempts_path(b)) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map_err(|_| failed("Worker start history couldn't be read.")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(vec![]),
        Err(e) => Err(e.into()),
    }
}
fn record_attempt(b: &KitchenBridge, attempt: Attempt) -> Result<()> {
    let mut all = attempts(b)?;
    all.push(attempt);
    crate::store::write_json(&attempts_path(b), &all).map_err(Into::into)
}
fn forget_attempts(b: &KitchenBridge, keep: impl Fn(&Attempt) -> bool) -> Result<()> {
    let mut all = attempts(b)?;
    let before = all.len();
    all.retain(keep);
    if all.len() != before {
        crate::store::write_json(&attempts_path(b), &all)?;
    }
    Ok(())
}
fn new_attempt_id() -> String {
    let mut bytes = [0u8; 12];
    getrandom::getrandom(&mut bytes).expect("the system random source failed");
    bytes.iter().map(|x| format!("{x:02x}")).collect()
}
const RECEIPTS: &str = "receipts=\"$root/receipts\"";
/// The open, wrapped so the worker records which engine it made even if SSH drops: an
/// `.opening` marker first, then `kitchen status` from the folder once the open returns.
/// `kitchen open` starts the swarm with its supervisor (an agent with role `sous`), so a worker's
/// swarm always has one beside the cook Start hires; Disconnect suspends the swarm once only the
/// sous is left. A test's stubbed `status` should list it too.
fn open_with_receipt(target: &Target, attempt: &str) -> String {
    format!(
        "trap '' HUP\n{RECEIPTS}\nr=\"$receipts/\"{a}\nmkdir -p \"$receipts\" || exit 1\nfind \"$receipts\" -type f -mtime +30 -exec rm -f {{}} + 2>/dev/null\n: > \"$r.opening\" || exit 1\ncd {f} || exit 1\nstarted=$(date +%s)\nnowait=\nkitchen open --help </dev/null 2>/dev/null | grep -q -- --no-wait && nowait=--no-wait\nkitchen open --detach $nowait </dev/null\nopened=$?\nkitchen status </dev/null > \"$r.tmp\" 2>/dev/null || : > \"$r.tmp\"\nmv -f \"$r.tmp\" \"$r\"\nprintf '\\n%s %s\\n' {STATUS_MARK} \"$started\"\ncat \"$r\" 2>/dev/null\nexit $opened",
        a = sh_quote(attempt),
        f = sh_quote(&target.folder)
    )
}
/// Printed, with the time the open began, before the folder's `kitchen status` in the open's
/// own output.
const STATUS_MARK: &str = "YOKE-WORKER-STATUS";
/// Why kitchen says the supervisor is stuck, from the status after a failed open: kitchen's
/// own sentence for a person, kept to one line of at most 600 characters. Only a block kitchen
/// marked since this open began counts, so an earlier attempt's reason isn't shown as this one's.
fn supervisor_blocked(stdout: &str) -> Option<String> {
    let (_, rest) = stdout.rsplit_once(&format!("\n{STATUS_MARK} "))?;
    let (_, status) = rest.split_once('\n')?;
    let status: serde_json::Value = serde_json::from_str(status.trim()).ok()?;
    sous_blocked(&status, open_started(stdout)?)
}
/// When the open began, by the worker's own clock (the one kitchen's `blocked.since` uses), from
/// the mark the open prints.
fn open_started(stdout: &str) -> Option<u64> {
    let (_, rest) = stdout.rsplit_once(&format!("\n{STATUS_MARK} "))?;
    rest.split_once('\n')?.0.trim().parse().ok()
}
fn supervisor_blocked_error(reason: &str) -> BridgeError {
    BridgeError::Refused(format!(
        "The swarm supervisor cannot take work yet. {reason} Existing swarms were kept."
    ))
}
/// Why the sous in a `kitchen status` is blocked, cleaned up for the person, when it blocked at
/// or after `not_before` (seconds since the epoch).
fn sous_blocked(status: &serde_json::Value, not_before: u64) -> Option<String> {
    let blocked = status
        .get("agents")?
        .as_array()?
        .iter()
        .find(|a| a.get("role").and_then(|r| r.as_str()) == Some("sous"))?
        .get("blocked")?;
    if blocked.get("since").and_then(|s| s.as_u64())? < not_before {
        return None;
    }
    let reason = blocked.get("reason")?.as_str()?;
    // Terminal colour codes would leave stray text on screen; the plain message is better.
    if reason.contains('\u{1b}') {
        return None;
    }
    let line: String = reason
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .filter(|c| !c.is_control())
        .take(600)
        .collect();
    if line.is_empty() {
        return None;
    }
    Some(if line.ends_with(['.', '!', '?']) {
        line
    } else {
        format!("{line}.")
    })
}
enum Receipt {
    /// The open never started on the worker, so it made nothing.
    None,
    /// The open started but hasn't finished (or was killed): its engine is unknown.
    Opening,
    /// The open finished; the folder's engine afterwards, if any.
    Done(Option<String>),
}
fn read_receipt(b: &KitchenBridge, target: &Target, attempt: &str) -> Result<Receipt> {
    let body = format!(
        "{RECEIPTS}\nr=\"$receipts/\"{}\nif [ -f \"$r\" ]; then echo done; cat \"$r\"; elif [ -f \"$r.opening\" ]; then echo opening; else echo none; fi",
        sh_quote(attempt)
    );
    let out = b.worker_script(
        &target.host,
        &script(target, &body),
        Duration::from_secs(30),
        &|| false,
    )?;
    if !out.success() {
        return Err(failed("The worker's start receipt couldn't be read."));
    }
    let (head, rest) = out
        .stdout
        .split_once('\n')
        .unwrap_or((out.stdout.trim(), ""));
    Ok(match head.trim() {
        "none" => Receipt::None,
        "opening" => Receipt::Opening,
        "done" => Receipt::Done(
            serde_json::from_str::<serde_json::Value>(rest)
                .ok()
                .and_then(|v| v.get("kitchen_id")?.as_str().map(str::to_owned))
                .filter(|id| !id.is_empty()),
        ),
        _ => return Err(failed("The worker's start receipt couldn't be read.")),
    })
}
fn suspend_engine(b: &KitchenBridge, target: &Target, id: &str) -> bool {
    // One suspended on purpose stays down even if its Mac then restarts.
    crate::kitchen_revive::forget(b.store().dir(), &target.host, id);
    let body = format!("kitchen --kitchen-id {} suspend </dev/null", sh_quote(id));
    b.worker_script(
        &target.host,
        &script(target, &body),
        Duration::from_secs(30),
        &|| false,
    )
    .is_ok_and(|out| out.success())
}
/// Resolve this worker's unconfirmed opens from their receipts: an engine one of them made is
/// remembered as Yoke's and suspended, like a failed start's. Engines listed before the open,
/// or that no receipt names, are left alone. An open still in progress stays pending. Returns
/// the opens that finished without naming an engine: one of those may still have made one.
fn settle_attempts(b: &KitchenBridge, target: &Target) -> Result<Vec<String>> {
    let mut unnamed = Vec::new();
    for a in attempts(b)?
        .into_iter()
        .filter(|a| a.host == target.host && a.folder == target.folder)
    {
        let made = match read_receipt(b, target, &a.attempt)? {
            Receipt::Opening => continue,
            Receipt::None => None,
            Receipt::Done(None) => {
                unnamed.push(a.attempt.clone());
                None
            }
            Receipt::Done(Some(id)) => Some(id).filter(|id| !a.before.contains(id)),
        };
        if let Some(id) = made {
            remember_engine(b, target, &id)?;
            if !suspend_engine(b, target, &id) {
                cleanup_note(b, target, Some(&id));
                return Err(failed("The supervisor this setup started didn't confirm it stopped. Existing agents were kept."));
            }
        }
        forget_attempts(b, |other| other.attempt != a.attempt)?;
    }
    Ok(unnamed)
}

/// Failed setup must not strand a supervisor it just created. Suspending preserves its work.
struct NewEngine<'a> {
    bridge: &'a KitchenBridge,
    target: &'a Target,
    armed: bool,
    id: Option<String>,
    canonical: String,
    before: Vec<String>,
    attempt: Option<String>,
    recovery: Option<(KitchenRef, Instant)>,
}
impl Drop for NewEngine<'_> {
    fn drop(&mut self) {
        self.unless_claimed(|| self.cleanup());
    }
}
impl NewEngine<'_> {
    /// Run `f` unless someone else has started this swarm too; until it returns, nobody can.
    fn unless_claimed(&self, f: impl FnOnce()) {
        if let Some((k, since)) = &self.recovery {
            crate::agents_start::cleanup_unclaimed(self.bridge, k, *since, f);
        } else {
            f();
        }
    }
    fn cleanup(&self) {
        if self.armed {
            if let (None, Some(attempt)) = (&self.id, &self.attempt) {
                // A receipt that names no engine settles nothing: the folder's engines decide.
                let settled = settle_attempts(self.bridge, self.target)
                    .is_ok_and(|unnamed| !unnamed.contains(attempt))
                    && attempts(self.bridge)
                        .is_ok_and(|all| !all.iter().any(|a| &a.attempt == attempt));
                if settled {
                    return;
                }
            }
            let id = self.id.clone().or_else(|| {
                let engines = self.bridge.list_kitchens(&self.target.host).ok()?;
                select_engine(&engines, self.target, &self.canonical, None)
                    .filter(|k| !self.before.contains(&k.id))
                    .map(|k| k.id.clone())
            });
            let Some(id) = id else {
                cleanup_note(self.bridge, self.target, None);
                return;
            };
            if remember_engine(self.bridge, self.target, &id).is_err() {
                cleanup_note(self.bridge, self.target, Some(&id));
            } else if self.id.is_some() {
                let _ = forget_attempts(self.bridge, |a| Some(&a.attempt) != self.attempt.as_ref());
            }
            if !suspend_engine(self.bridge, self.target, &id) {
                cleanup_note(self.bridge, self.target, Some(&id));
            }
        }
    }
}

fn select_engine<'a>(
    kitchens: &'a [crate::bridge::KitchenInfo],
    target: &Target,
    canonical: &str,
    saved: Option<&str>,
) -> Option<&'a crate::bridge::KitchenInfo> {
    kitchens
        .iter()
        .filter(|k| {
            saved == Some(k.id.as_str())
                || saved == Some(k.name.as_str())
                || k.cwd
                    .as_deref()
                    .is_some_and(|cwd| cwd == canonical || cwd == target.folder)
        })
        .max_by_key(|k| {
            (
                k.running,
                saved == Some(k.id.as_str()) || saved == Some(k.name.as_str()),
            )
        })
}
/// The engine setup would use for this folder: one whose cwd is the folder, or the one the
/// saved project for that folder names. Setup check, Start and cleanup all decide from this.
fn matching_engine<'a>(
    b: &KitchenBridge,
    kitchens: &'a [crate::bridge::KitchenInfo],
    target: &Target,
    canonical: &str,
) -> Result<Option<&'a crate::bridge::KitchenInfo>> {
    let projects = b.store().load_projects()?.unwrap_or_default();
    let saved = projects.iter().find(|p| {
        p.kitchen.host == target.host && (p.folder == target.folder || p.folder == canonical)
    });
    let owned = owned_engines(b)?;
    let owned = owned.iter().find(|e| {
        e.host == target.host
            && (e.folder == target.folder || e.folder == canonical)
            && kitchens.iter().any(|k| k.id == e.kitchen)
    });
    Ok(select_engine(
        kitchens,
        target,
        canonical,
        saved
            .map(|p| p.kitchen.name.as_str())
            .or_else(|| owned.map(|e| e.kitchen.as_str())),
    ))
}
fn wait_for_engine(
    mut list: impl FnMut() -> Result<Vec<crate::bridge::KitchenInfo>>,
    target: &Target,
    canonical: &str,
    cancelled: impl Fn() -> bool,
    pause: Duration,
) -> Result<crate::bridge::KitchenInfo> {
    for _ in 0..20 {
        if cancelled() {
            return Err(failed("Worker setup stopped."));
        }
        let engines = list()?;
        if let Some(engine) = select_engine(&engines, target, canonical, None).filter(|k| k.running)
        {
            return Ok(engine.clone());
        }
        std::thread::sleep(pause);
    }
    Err(failed("The new supervisor hasn't confirmed it is running."))
}

/// How long setup waits for a new supervisor to take tickets: long enough for Claude Code to
/// update itself on its first launch on a Mac, which can outlast the half minute the swarm engine
/// itself would wait.
const SUPERVISOR_WAIT: Duration = Duration::from_secs(180);
fn supervisor_wait() -> Duration {
    if cfg!(test) {
        Duration::from_secs(3)
    } else {
        SUPERVISOR_WAIT
    }
}

#[derive(Clone, Copy)]
enum SupervisorStart {
    Existing,
    Opened(Option<u64>),
}

/// Waits until the folder's supervisor (the swarm's `sous`) is ready to take tickets. A read that
/// fails counts as not ready yet. A kitchen too old to say whether its sous is ready also opened
/// without `--no-wait`, so its open has already waited: its listed sous counts as ready. A sous
/// kitchen marks blocked at or after `open_began` (the worker's clock) fails at once with kitchen's
/// reason; an older block (a resumed swarm's) is left to clear, and with no start time read none
/// counts. An existing supervisor at a prompt or pause is reported immediately.
fn wait_for_supervisor(
    mut status: impl FnMut() -> Result<String>,
    cancelled: impl Fn() -> bool,
    start: SupervisorStart,
    pause: Duration,
    wait: Duration,
) -> Result<()> {
    let open_began = match start {
        SupervisorStart::Existing => None,
        SupervisorStart::Opened(at) => at,
    };
    let deadline = std::time::Instant::now() + wait;
    loop {
        if cancelled() {
            return Err(failed("Worker setup stopped."));
        }
        let status = status()
            .ok()
            .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok());
        if let Some(reason) =
            open_began.and_then(|since| status.as_ref().and_then(|v| sous_blocked(v, since)))
        {
            return Err(supervisor_blocked_error(&reason));
        }
        if matches!(start, SupervisorStart::Existing) {
            if let Some(reason) = status.as_ref().and_then(|v| sous_blocked(v, 0)) {
                let reason = reason.trim_end_matches('.');
                return Err(BridgeError::Refused(format!("The swarm supervisor is running but cannot take work. {reason}. Add its folder as a project, use Start agents to resolve this, then retry connecting the worker.")));
            }
            if let Some(a) = status
                .as_ref()
                .and_then(|v| v["agents"].as_array())
                .and_then(|all| all.iter().find(|a| a["role"] == "sous"))
            {
                let held =
                    if a.get("paused").is_some_and(|v| !v.is_null()) || a["state"] == "paused" {
                        Some("paused. Resolve its pause")
                    } else if a.get("blocked").is_some_and(|v| !v.is_null()) {
                        Some("waiting for attention. Answer its prompt")
                    } else {
                        None
                    };
                if let Some(held) = held {
                    return Err(BridgeError::Refused(format!("The swarm supervisor is running but {held} by adding its folder as a project and using Start agents, then retry connecting the worker.")));
                }
            }
        }
        let ready = status.and_then(|v| {
            v.get("agents")?.as_array()?.iter().find_map(|a| {
                (a.get("role").and_then(|r| r.as_str()) == Some("sous")).then(|| {
                    a.get("ready").and_then(|r| r.as_bool()).unwrap_or(true)
                        && a.get("blocked").is_none_or(serde_json::Value::is_null)
                        && a.get("paused").is_none_or(serde_json::Value::is_null)
                        && !matches!(
                            a.get("state").and_then(|v| v.as_str()),
                            Some("starting" | "paused" | "exited")
                        )
                })
            })
        });
        if ready == Some(true) {
            return Ok(());
        }
        if cancelled() {
            return Err(failed("Worker setup stopped."));
        }
        if std::time::Instant::now() >= deadline {
            break;
        }
        std::thread::sleep(pause);
    }
    Err(failed(
        "The swarm supervisor couldn't start. Existing swarms were kept.",
    ))
}

fn valid_signin_code(code: &str) -> bool {
    !code.is_empty()
        && code.len() <= 4096
        && code
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-_.#~+/=%".contains(&c))
}

fn connected(b: &KitchenBridge, target: &Target, mut check: Check) -> Check {
    if let Some(detail) = cleanup_detail(b, target) {
        check.cleanup_pending = true;
        check.phase = "blocked";
        check.detail = detail.into();
    }
    if let Ok(all) = load(b) {
        check.project = all
            .iter()
            .find(|c| c.host == target.host && c.folder == target.folder)
            .map(|c| c.project.clone());
    }
    check
}

fn signin_result(target: &Target, mut check: Check) -> Check {
    let key = format!("{}:{}", target.host, check.provider);
    if check.phase == "signin"
        && LOGIN_ERRORS
            .get_or_init(|| Mutex::new(HashMap::new()))
            .lock()
            .unwrap()
            .contains_key(&key)
    {
        check.phase = "blocked";
        check.detail = "Sign-in didn't finish. Cancel setup and try again.".into();
    }
    check
}

fn log_action(b: &KitchenBridge, target: &Target, action: Action) -> Result<()> {
    let label = match action {
        Action::Install => "install tools",
        Action::Login => "device sign-in",
        Action::LoginCode => "complete supervisor sign-in",
        Action::Start => "start worker",
        Action::Disconnect => "disconnect worker",
        Action::Cleanup => "clean owned downloads",
        Action::RepairHistory => "repair unreadable history",
        Action::Cancel => "cancel setup",
        _ => return Ok(()),
    };
    log_request(b, &target.host, &target.folder, label)
}

fn log_request(b: &KitchenBridge, host: &str, folder: &str, label: &str) -> Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    std::fs::create_dir_all(b.store().dir())?;
    let mut file = std::fs::OpenOptions::new()
        .append(true)
        .create(true)
        .mode(0o600)
        .open(b.store().dir().join("worker-actions.jsonl"))?;
    let event = serde_json::json!({"at":std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis(),"requested":label,"host":host,"folder":folder});
    let mut bytes =
        serde_json::to_vec(&event).map_err(|_| failed("Couldn't record worker setup."))?;
    bytes.push(b'\n');
    file.write_all(&bytes)?;
    Ok(())
}

/// One folder on the worker and the folders inside it, for the folder picker.
#[derive(Debug, Serialize, PartialEq)]
pub struct Folders {
    path: String,
    folders: Vec<String>,
}

/// The folders inside `path` on `host`, or inside its home folder when `path` is empty. Reads only.
pub fn folders(
    b: &KitchenBridge,
    stop: Arc<crate::stop::Stop>,
    host: &str,
    path: &str,
) -> Result<Folders> {
    let target = Target {
        host: host.into(),
        folder: "/".into(),
        name: "folders".into(),
        signin_code: None,
    };
    target.validate()?;
    let remote = BridgeRemote {
        bridge: b,
        host,
        stop,
        cancel: Arc::new(AtomicBool::new(false)),
    };
    list_folders(&remote, path)
}

/// The project folder setup uses when the person chooses none: `~/Projects` on the worker.
#[derive(Debug, Serialize, PartialEq)]
pub struct DefaultFolder {
    path: String,
    /// Yoke made it just now; it wasn't there before.
    made: bool,
}

/// `~/Projects` on `host`, made there first when it is missing. Only that one folder is ever made;
/// anything already at that name is left as it is.
pub fn default_folder(
    b: &KitchenBridge,
    stop: Arc<crate::stop::Stop>,
    host: &str,
) -> Result<DefaultFolder> {
    let target = Target {
        host: host.into(),
        folder: "/".into(),
        name: "default folder".into(),
        signin_code: None,
    };
    target.validate()?;
    log_request(b, host, "~/Projects", "make ~/Projects if missing")?;
    let remote = BridgeRemote {
        bridge: b,
        host,
        stop,
        cancel: Arc::new(AtomicBool::new(false)),
    };
    let got = make_default_folder(&remote)?;
    if got.made {
        log_request(b, host, &got.path, "made ~/Projects")?;
    }
    Ok(got)
}

fn make_default_folder(remote: &dyn Remote) -> Result<DefaultFolder> {
    let out = remote.run(
        include_str!("worker/default-folder.sh"),
        Duration::from_secs(20),
    )?;
    let mut parts = out.stdout.split('\0');
    let path = parts
        .next()
        .filter(|p| {
            out.success() && p.starts_with('/') && *p != "/" && !p.chars().any(char::is_control)
        })
        .ok_or_else(|| {
            failed("Yoke couldn't make a Projects folder on that Mac. Choose a folder instead.")
        })?
        .to_string();
    Ok(DefaultFolder {
        path,
        made: parts.next() == Some("1"),
    })
}

fn list_folders(remote: &dyn Remote, path: &str) -> Result<Folders> {
    if !(path.is_empty() || path.starts_with('/')) || path.chars().any(char::is_control) {
        return Err(failed("Choose a folder from the list."));
    }
    let body = format!(
        "dir={}\n{}",
        sh_quote(path),
        include_str!("worker/folders.sh")
    );
    let out = remote.run(&body, Duration::from_secs(20))?;
    let mut parts = out.stdout.split('\0');
    let path = parts
        .next()
        .filter(|p| out.success() && p.starts_with('/'))
        .ok_or_else(|| failed("Yoke couldn't open that folder on the worker Mac."))?
        .to_string();
    let mut folders: Vec<String> = parts
        .filter(|n| !n.is_empty() && !n.chars().any(char::is_control))
        .map(String::from)
        .collect();
    folders.sort_by_key(|n| n.to_lowercase());
    Ok(Folders { path, folders })
}

/// `act`, then `close` each project a Disconnect forgot: one its setup made, which may have been
/// shared since, so its room is closed as Remove closes it.
pub fn act_closing(
    b: Arc<KitchenBridge>,
    stop: Arc<crate::stop::Stop>,
    target: Target,
    action: Action,
    close: impl FnMut(String),
) -> Result<Check> {
    let run = || act(Arc::clone(&b), stop, target, action);
    if !matches!(action, Action::Disconnect) {
        return run();
    }
    crate::closing_dropped(&b, run, close)
}

pub fn act(
    b: Arc<KitchenBridge>,
    stop: Arc<crate::stop::Stop>,
    target: Target,
    action: Action,
) -> Result<Check> {
    target.validate()?;
    let audit = log_action(&b, &target, action);
    if !matches!(action, Action::Cancel) {
        audit?;
    }
    let key = target.key();
    if matches!(action, Action::Cancel) {
        LOGIN_ERRORS
            .get_or_init(|| Mutex::new(HashMap::new()))
            .lock()
            .unwrap()
            .retain(|key, _| {
                key != &format!("{}:claude", target.host)
                    && key != &format!("{}:codex", target.host)
            });
        if let Some((flag, finished)) = jobs().lock().unwrap().get(&key) {
            if *finished && !stop.is_stopped() {
                let mut check = empty_check(&target, "Setup had already finished, so the worker is running on your other Mac. Press Disconnect worker to stop it.");
                check.phase = "running";
                return Ok(connected(&b, &target, check));
            }
            flag.store(true, Ordering::SeqCst);
        }
        // Dropping SSH can leave the remote shell and its sign-in running; end that
        // attempt now so its link disappears and a retry starts at once. The budget
        // covers the stop script's longest wait (25 s).
        let signin_stopped = b
            .worker_script(
                &target.host,
                &script(&target, include_str!("worker/supervisor-stop.sh")),
                Duration::from_secs(40),
                // The global Stop still wins; a sign-in it interrupts ends at its watchdog's limit.
                &|| stop.is_stopped(),
            )
            .is_ok_and(|out| out.success());
        let detail = if signin_stopped {
            "Cancellation requested. Check this Mac to confirm setup stopped. Installed tools and project files were kept."
        } else {
            "Cancellation requested, but Yoke couldn't confirm that a Claude sign-in on this Mac ended. Check this Mac to confirm setup stopped. Installed tools and project files were kept."
        };
        return Ok(connected(&b, &target, empty_check(&target, detail)));
    }
    if matches!(action, Action::RepairHistory) {
        let _connection = CONNECTION_LOCK.lock().unwrap();
        let repaired = repair_history(&b, &target)?;
        let mut check = connected(&b, &target, empty_check(&target, &repaired));
        if check.detail != repaired {
            check.detail = format!("{repaired} {}", check.detail);
        }
        return Ok(check);
    }
    if stop.is_stopped() {
        return Err(failed(
            "Yoke is stopped. Resume before setting up a worker.",
        ));
    }
    let (cancel, fresh) = {
        let mut all = jobs().lock().unwrap();
        let fresh = (all.get(&key)).is_none_or(|(f, _)| f.load(Ordering::SeqCst));
        if fresh {
            all.insert(key.clone(), Default::default());
        }
        let job = all.get_mut(&key).unwrap();
        job.1 = false;
        (Arc::clone(&job.0), fresh)
    };
    if fresh {
        let flag = Arc::clone(&cancel);
        stop.subscribe(move |stopped| {
            if stopped {
                flag.store(true, Ordering::SeqCst);
            }
        });
    }
    let remote = BridgeRemote {
        bridge: &b,
        host: &target.host,
        stop: Arc::clone(&stop),
        cancel: Arc::clone(&cancel),
    };
    let swarms_run = || {
        any_swarm_runs(b.list_kitchens(&target.host).or_else(|e| match e {
            // Also said of a kitchen that only moved: the next call looks it up again.
            BridgeError::MissingTool(_) => b.list_kitchens(&target.host),
            e => Err(e),
        }))
    };
    // A failed read counts as no engine: the person is asked to sign in rather than misled.
    let running_engine = |canonical: &str| {
        b.list_kitchens(&target.host).is_ok_and(|kitchens| {
            matching_engine(&b, &kitchens, &target, canonical)
                .is_ok_and(|k| k.is_some_and(|k| k.running))
        })
    };
    let mac = Mac {
        running_engine: &running_engine,
        swarms_run: &swarms_run,
        // A history that can't be read is reported by the steps that need it, not as old tools.
        connected: load(&b).map_or(true, |all| {
            all.iter()
                .any(|c| c.host == target.host && c.folder == target.folder)
        }),
    };
    match action {
        Action::Cleanup => {
            {
                let mut hosts = INSTALLING.lock().unwrap();
                if hosts.contains(&target.host) {
                    return Err(failed("Setup is still using its downloads on this Mac."));
                }
                hosts.push(target.host.clone());
            }
            let _guard = InstallGuard(target.host.clone());
            if !remote
                .run(
                    &script(&target, include_str!("worker/cleanup.sh")),
                    Duration::from_secs(30),
                )?
                .success()
            {
                return Err(failed(
                    "Old setup downloads couldn't be cleaned. Your files were kept.",
                ));
            }
            inspect_with(&remote, &target, &mac)
        }
        Action::Install => {
            {
                let mut hosts = INSTALLING.lock().unwrap();
                if hosts.contains(&target.host) {
                    return Err(failed("Setup is already running on this Mac."));
                }
                hosts.push(target.host.clone());
            }
            let _guard = InstallGuard(target.host.clone());
            let check = inspect_with(&remote, &target, &mac)?;
            if check.phase == "blocked" {
                return Ok(check);
            }
            prepare_with(&remote, &target, &mac)
        }
        Action::Check | Action::Status => {
            let check = if let Some(detail) = cleanup_detail(&b, &target) {
                empty_check(&target, detail)
            } else {
                inspect_with(&remote, &target, &mac)?
            };
            Ok(signin_result(&target, connected(&b, &target, check)))
        }
        Action::Login => {
            let check = inspect_with(&remote, &target, &mac)?;
            if check.phase != "signin" {
                return Ok(check);
            }
            let login_key = format!("{}:{}", target.host, check.provider);
            if !LOGINS
                .get_or_init(|| Mutex::new(Default::default()))
                .lock()
                .unwrap()
                .insert(login_key.clone())
            {
                return Ok(check);
            }
            LOGIN_ERRORS
                .get_or_init(|| Mutex::new(HashMap::new()))
                .lock()
                .unwrap()
                .remove(&login_key);
            let bridge = Arc::clone(&b);
            let host = target.host.clone();
            let body = if check.provider == "claude" {
                script(&target, SUPERVISOR_LOGIN)
            } else {
                script(&target, include_str!("worker/login.sh"))
            };
            // one-shot: one cancellable device-auth attempt; never restarted on Resume.
            std::thread::spawn(move || {
                let finished = bridge
                    .worker_script(&host, &body, Duration::from_secs(600), &|| {
                        stop.is_stopped() || cancel.load(Ordering::SeqCst)
                    })
                    .is_ok_and(|out| out.success());
                if !finished && !stop.is_stopped() && !cancel.load(Ordering::SeqCst) {
                    LOGIN_ERRORS
                        .get_or_init(|| Mutex::new(HashMap::new()))
                        .lock()
                        .unwrap()
                        .insert(login_key.clone(), "Sign-in didn't finish.".into());
                }
                LOGINS.get().unwrap().lock().unwrap().remove(&login_key);
            });
            Ok(check)
        }
        Action::LoginCode => {
            let code = target.signin_code.as_deref().unwrap_or_default();
            if !valid_signin_code(code) {
                return Err(failed("Paste the sign-in code shown by Claude."));
            }
            let body = format!(
                "code={}\n{}",
                sh_quote(code),
                include_str!("worker/supervisor-code.sh")
            );
            if !remote
                .run(&script(&target, &body), Duration::from_secs(30))?
                .success()
            {
                return Err(failed("The sign-in attempt ended. Start sign-in again."));
            }
            inspect_with(&remote, &target, &mac)
        }
        Action::Start => {
            let step = std::cell::Cell::new("checking your worker Mac");
            let started = (|| -> Result<Check> {
                let _connection = CONNECTION_LOCK.lock().unwrap();
                let mut check = check_to_start(&remote, &target, &mac)?;
                if check.phase != "ready" {
                    return Ok(check);
                }
                // Before an engine opens for it. A Mac already added under it can start again.
                if let Err(e) = crate::preamble::refuse_help(&target.name) {
                    let projects = b.store().load_projects()?.unwrap_or_default();
                    if !(projects.iter())
                        .any(|p| p.kitchen.host == target.host && p.folder == target.folder)
                    {
                        return Err(BridgeError::Refused(e.to_string()));
                    }
                }
                step.set("settling an earlier start");
                settle_attempts(&b, &target)?;
                step.set("listing the swarms on that Mac");
                // Distinguish an absent engine from a failed remote read; never open on an error.
                let recovering_since = Instant::now();
                let mut kitchens = b.list_kitchens(&target.host)?;
                step.set("reading Yoke's worker records");
                let matching = matching_engine(&b, &kitchens, &target, &check.folder)?;
                let previous = load(&b)?;
                let engines_owned = owned_engines(&b)?;
                let made_here = |id: &str| {
                    (engines_owned.iter()).any(|e| e.host == target.host && e.kitchen == id)
                };
                let owned = matching.is_some_and(|k| {
                    previous.iter().any(|c| {
                        c.host == target.host
                            && c.folder == target.folder
                            && c.kitchen == k.id
                            && c.created_engine
                    }) || made_here(&k.id)
                });
                if matching.is_some_and(|k| !k.running) && !owned {
                    return Err(failed("This folder has stopped agents Yoke did not create. Add the folder as a project, then use Start agents there before connecting a worker."));
                }
                let before = kitchens
                    .iter()
                    .filter(|k| k.running || !made_here(&k.id))
                    .map(|k| k.id.clone())
                    .collect();
                let resumed = matching.is_some_and(|k| !k.running);
                let mut created_engine = matching.is_none() || owned;
                let mut new_engine = NewEngine {
                    bridge: &b,
                    target: &target,
                    armed: resumed && created_engine,
                    id: matching.filter(|_| owned).map(|k| k.id.clone()),
                    canonical: check.folder.clone(),
                    before,
                    attempt: None,
                    recovery: matching.filter(|_| resumed).map(|k| {
                        (
                            KitchenRef {
                                host: target.host.clone(),
                                name: k.id.clone(),
                            },
                            recovering_since,
                        )
                    }),
                };
                if let Some(engine) = matching.filter(|k| !k.running) {
                    if !check.supervisor_signed_in {
                        new_engine.armed = false;
                        return Err(failed("The swarm supervisor for this folder stopped. Check again to sign in to Claude before bringing it back."));
                    }
                    step.set("bringing back the saved supervisor");
                    let resumed_id = engine.id.clone();
                    let kitchen = crate::store::KitchenRef {
                        host: target.host.clone(),
                        name: engine.name.clone(),
                    };
                    let started = crate::agents_start::bring_back_within(
                        &b,
                        &stop,
                        &kitchen,
                        Some(&resumed_id),
                        crate::agents_start::START_TIMEOUT,
                        &|| cancel.load(Ordering::SeqCst),
                    );
                    if stop.is_stopped() || cancel.load(Ordering::SeqCst) {
                        return Err(failed("Worker setup stopped."));
                    }
                    let resumed = match started {
                        crate::agents_start::Started::Up { .. } => true,
                        crate::agents_start::Started::Stopped => { new_engine.armed = false; return Err(failed("Worker setup stopped.")); }
                        crate::agents_start::Started::Unsupported => { new_engine.armed = false; return Err(failed("Yoke can't bring this folder's saved supervisor back safely yet. Its conversation was kept. File a ticket from Help to finish connecting this worker.")); }
                        crate::agents_start::Started::Refused { code, .. } if matches!(code.as_str(), "closed" | "nothing_saved") => { new_engine.armed = false; new_engine.id = None; new_engine.recovery = None; false }
                        crate::agents_start::Started::Refused { code, .. } if matches!(code.as_str(), "lead_blocked" | "lead_paused") => return Err(BridgeError::Refused("The saved supervisor needs attention before a worker can connect. Its conversation was kept. Setup is being stopped; check cleanup, then add its folder as a project and use Start agents to resolve its prompt or pause.".into())),
                        crate::agents_start::Started::Refused { code, .. } if code != "lead_not_ready" => { new_engine.armed = false; return Err(BridgeError::Refused("The saved supervisor could not resume safely. Its conversation was kept. Add its folder as a project and file a ticket from Help there to check its saved account or unfinished change.".into())); }
                        _ => return Err(failed("The saved supervisor hasn't confirmed it can take work. Its conversation was kept. Check the Mac's agent sign-in, then retry.")),
                    };
                    if stop.is_stopped() || cancel.load(Ordering::SeqCst) {
                        return Err(failed("Worker setup stopped."));
                    }
                    if resumed {
                        kitchens = b.list_kitchens(&target.host)?;
                        if !kitchens.iter().any(|k| k.id == resumed_id && k.running) {
                            return Err(failed("The saved supervisor is not listed as running yet. Retry connecting this worker; its conversation was kept."));
                        }
                    }
                }
                let matching = matching_engine(&b, &kitchens, &target, &check.folder)?;
                let needs_open = matching.is_none_or(|k| !k.running);
                let engine = if needs_open {
                    if !check.supervisor_signed_in {
                        return Err(failed("The swarm supervisor for this folder stopped. Check again to sign in to Claude for a new one."));
                    }
                    step.set("preparing the supervisor's profile");
                    if !remote
                        .run(
                            &script(&target, include_str!("worker/supervisor-ready.sh")),
                            Duration::from_secs(30),
                        )?
                        .success()
                    {
                        return Err(failed("The supervisor's private project profile couldn't be prepared. Existing profiles were kept."));
                    }
                    if stop.is_stopped() || cancel.load(Ordering::SeqCst) {
                        return Err(failed("Worker setup stopped."));
                    }
                    step.set("opening the swarm supervisor");
                    let attempt = new_attempt_id();
                    record_attempt(
                        &b,
                        Attempt {
                            host: target.host.clone(),
                            folder: target.folder.clone(),
                            attempt: attempt.clone(),
                            before: new_engine.before.clone(),
                        },
                    )?;
                    new_engine.attempt = Some(attempt.clone());
                    new_engine.armed = created_engine;
                    let body = open_with_receipt(&target, &attempt);
                    let opened = remote.run(&script(&target, &body), Duration::from_secs(90))?;
                    if !opened.success() {
                        return Err(match supervisor_blocked(&opened.stdout) {
                            Some(reason) => supervisor_blocked_error(&reason),
                            None => failed(
                                "The swarm supervisor couldn't start. Existing swarms were kept.",
                            ),
                        });
                    }
                    let engine = wait_for_engine(
                        || b.list_kitchens(&target.host),
                        &target,
                        &check.folder,
                        || stop.is_stopped() || cancel.load(Ordering::SeqCst),
                        Duration::from_millis(500),
                    )?;
                    // From here a failed Start suspends this engine by its id: with --no-wait, the
                    // receipt's status was read before the supervisor settled and may not name it.
                    if new_engine.armed && !new_engine.before.contains(&engine.id) {
                        new_engine.id = Some(engine.id.clone());
                    }
                    let cancelled = || stop.is_stopped() || cancel.load(Ordering::SeqCst);
                    wait_for_supervisor(
                        || b.kitchen_call_until(&target.host, &engine.id, &["status"], &cancelled),
                        cancelled,
                        SupervisorStart::Opened(open_started(&opened.stdout)),
                        Duration::from_secs(1),
                        supervisor_wait(),
                    )?;
                    engine
                } else {
                    let engine = matching.unwrap().clone();
                    let cancelled = || stop.is_stopped() || cancel.load(Ordering::SeqCst);
                    wait_for_supervisor(
                        || b.kitchen_call_until(&target.host, &engine.id, &["status"], &cancelled),
                        cancelled,
                        SupervisorStart::Existing,
                        Duration::from_secs(1),
                        supervisor_wait(),
                    )?;
                    engine
                };
                if stop.is_stopped() || cancel.load(Ordering::SeqCst) {
                    return Err(failed("Worker setup stopped."));
                }
                if created_engine && !owned && new_engine.before.contains(&engine.id) {
                    created_engine = false;
                    new_engine.armed = false;
                }
                step.set("recording the swarm supervisor");
                new_engine.id = Some(engine.id.clone());
                if created_engine {
                    remember_engine(&b, &target, &engine.id)?;
                }
                if let Some(attempt) = &new_engine.attempt {
                    forget_attempts(&b, |a| &a.attempt != attempt)?;
                }
                let mut all = load(&b)?;
                let owned_before = all
                    .iter()
                    .any(|c| c.host == target.host && c.folder == target.folder);
                let projects = b.store().load_projects()?.unwrap_or_default();
                all.retain(|c| {
                    c.host != target.host
                        || c.folder != target.folder
                        || projects.iter().any(|p| p.id == c.project)
                });
                let existing = all
                    .iter()
                    .position(|c| c.host == target.host && c.folder == target.folder);
                if !owned_before {
                    step.set("reading the swarm's agents");
                    let text = b.kitchen_call(&target.host, &engine.id, &["status"])?;
                    let status: serde_json::Value = serde_json::from_str(&text)
                        .map_err(|_| failed("Couldn't read existing workers."))?;
                    if status
                        .get("agents")
                        .and_then(|a| a.as_array())
                        .is_some_and(|a| {
                            a.iter().any(|a| {
                                a.get("name").and_then(|n| n.as_str())
                                    == Some(target.cook().as_str())
                            })
                        })
                    {
                        return Err(failed(
                            "That worker name is already in use. Existing agents were kept.",
                        ));
                    }
                }
                step.set("adding the project to Yoke");
                let project = if let Some(i) = existing {
                    b.store().get_project(&all[i].project)?
                } else {
                    let projects = b.store().load_projects()?.unwrap_or_default();
                    let old = projects
                        .iter()
                        .find(|p| p.kitchen.host == target.host && p.folder == target.folder);
                    let created = old.is_none();
                    let p = if let Some(p) = old {
                        p.clone()
                    } else {
                        // A Mac, not a project: it shows with the person's Macs in every project,
                        // whatever its folder, and only New project makes a project.
                        b.store().add_mac(
                            &target.name,
                            &target.folder,
                            KitchenRef {
                                host: target.host.clone(),
                                name: engine.id.clone(),
                            },
                        )?
                    };
                    all.push(Connection {
                        host: target.host.clone(),
                        folder: target.folder.clone(),
                        project: p.id.clone(),
                        cook: target.cook(),
                        kitchen: engine.id.clone(),
                        created_project: created,
                        created_engine,
                    });
                    if let Err(error) = save(&b, &all) {
                        if created {
                            let _ = crate::project_forget::remove_unasked(&b, &p.id);
                        }
                        return Err(error);
                    }
                    p
                };
                step.set("starting the Codex worker");
                let cook = target.cook();
                let start=format!("cd {} || exit 1\nkitchen --kitchen-id {} hire --backend codex --cwd {} {} </dev/null",sh_quote(&target.folder),sh_quote(&engine.id),sh_quote(&target.folder),sh_quote(&cook));
                if !b.status(&project)?.agents.iter().any(|a| a.name == cook) {
                    let out = remote.run(&script(&target, &start), Duration::from_secs(90))?;
                    if !out.success() {
                        return Err(failed("Worker couldn't start. Its connection is recorded; retry or disconnect it."));
                    }
                }
                step.set("confirming the worker is running");
                let mut confirmed = false;
                for _ in 0..20 {
                    if stop.is_stopped() || cancel.load(Ordering::SeqCst) {
                        return Err(failed("Worker setup stopped."));
                    }
                    let status = b.status(&project)?;
                    if status.agents.iter().any(|a| {
                        a.name == cook
                            && a.backend.as_deref() == Some("codex")
                            && a.blocked.is_none()
                            && matches!(a.state.as_str(), "idle" | "busy")
                    }) {
                        confirmed = true;
                        break;
                    }
                    if status
                        .agents
                        .iter()
                        .any(|a| a.name == cook && (a.blocked.is_some() || a.state == "blocked"))
                    {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(250));
                }
                if !confirmed {
                    return Err(failed("The worker hasn't confirmed it is running. Check its live screen before continuing."));
                }
                let stopped = || stop.is_stopped() || cancel.load(Ordering::SeqCst);
                // The last moment a Cancel counts; a later one is told that the worker runs.
                let finish = |heed: bool| {
                    let mut all = jobs().lock().unwrap();
                    if heed && stopped() {
                        return Err(failed("Worker setup stopped."));
                    }
                    all.entry(key.clone()).or_default().1 = true;
                    Ok(())
                };
                // A swarm that ran before, or that someone else started too, isn't Cancel's to end.
                let mut ours = false;
                if new_engine.armed {
                    new_engine.unless_claimed(|| ours = true);
                }
                if !ours {
                    finish(true)?;
                    new_engine.armed = false;
                }
                // Its Concierge hears the project's id now, before anyone tickets it.
                if let Err(e) = crate::concierge_brief::brief(&b, &project, &stopped) {
                    crate::applog::write(&format!("Concierge brief for {}: {e}", project.name));
                }
                step.set("finishing setup");
                clear_cleanup(&b, &target)?;
                check.phase = "running";
                check.detail="Worker agent is running on your other Mac. Disconnect stops only this worker; installed tools stay.".into();
                if !keep_busy(&remote, &target, &engine.id) {
                    check.detail.push_str(" Its idle check and backlog drain couldn't be added: press Start again to add them.");
                }
                if ours {
                    // Settled once: a cancelled swarm ends here, or someone else's start keeps it.
                    let mut ended = None;
                    new_engine.unless_claimed(|| {
                        ended = Some(finish(true).inspect_err(|_| new_engine.cleanup()));
                    });
                    new_engine.armed = false;
                    ended.unwrap_or_else(|| finish(false))?;
                }
                check.project = Some(project.id);
                Ok(check)
            })();
            started.map_err(|e| at_step(step.get(), e))
        }
        Action::Disconnect => {
            let _connection = CONNECTION_LOCK.lock().unwrap();
            let mut all = load(&b)?;
            let i = match all
                .iter()
                .position(|c| c.host == target.host && c.folder == target.folder)
            {
                Some(i) => i,
                None => {
                    settle_attempts(&b, &target)?;
                    let engines = owned_engines(&b)?;
                    let owned: Vec<_> = engines
                        .iter()
                        .filter(|e| e.host == target.host && e.folder == target.folder)
                        .collect();
                    if !owned.is_empty() {
                        let listed = b.list_kitchens(&target.host)?;
                        if owned.iter().any(|engine| {
                            listed.iter().any(|k| k.id == engine.kitchen && k.running)
                        }) {
                            return Err(failed("The supervisor is still running. Retry setup to reconnect, then disconnect it."));
                        }
                        clear_cleanup(&b, &target)?;
                        return Ok(empty_check(&target, "Setup disconnected before a worker connection was added. Installed tools and project files were kept."));
                    }
                    if cleanup_detail(&b, &target).is_some() {
                        let out = remote.run(
                            &script(&target, "cd \"$folder\" || exit 1\npwd -P"),
                            Duration::from_secs(30),
                        )?;
                        let canonical = out.stdout.trim_end_matches(['\r', '\n']);
                        if !out.success()
                            || canonical.len() > 8192
                            || !canonical.starts_with('/')
                            || canonical.chars().any(char::is_control)
                        {
                            return Err(failed("The project folder couldn't be checked. Cleanup attention was kept."));
                        }
                        let listed = b.list_kitchens(&target.host)?;
                        if let Some(k) =
                            matching_engine(&b, &listed, &target, canonical)?.filter(|k| k.running)
                        {
                            return Err(failed(match k.cwd.as_deref() {
                                Some(cwd) if cwd == canonical || cwd == target.folder => "A supervisor is running in that folder. Existing agents were kept; retry setup to reconnect before disconnecting.",
                                Some(_) => "The swarm saved for this project is running from another folder on that Mac. Existing agents were kept; retry setup to reconnect before disconnecting.",
                                None => "A swarm for this project is still running on that Mac. Existing agents were kept; retry setup to reconnect before disconnecting.",
                            }));
                        }
                        clear_cleanup(&b, &target)?;
                        forget_attempts(&b, |a| {
                            a.host != target.host || a.folder != target.folder
                        })?;
                        return Ok(empty_check(&target, "Setup disconnected. No running supervisor was found for this folder; installed tools and project files were kept."));
                    }
                    return Err(failed("No worker connection is recorded for this folder."));
                }
            };
            let c = &all[i];
            let body = format!(
                "kitchen --kitchen-id {} clock-out {} </dev/null",
                sh_quote(&c.kitchen),
                sh_quote(&c.cook)
            );
            let already_stopped = c.created_engine
                && !b
                    .list_kitchens(&c.host)?
                    .iter()
                    .any(|k| k.id == c.kitchen && k.running);
            if !already_stopped {
                let status: serde_json::Value =
                    serde_json::from_str(&b.kitchen_call(&c.host, &c.kitchen, &["status"])?)
                        .map_err(|_| {
                            failed("Couldn't confirm worker state. Its connection was kept.")
                        })?;
                let agents = status
                    .get("agents")
                    .and_then(|a| a.as_array())
                    .ok_or_else(|| {
                        failed("Couldn't confirm worker state. Its connection was kept.")
                    })?;
                let present = agents
                    .iter()
                    .any(|a| a.get("name").and_then(|n| n.as_str()) == Some(c.cook.as_str()));
                if present
                    && !remote
                        .run(&script(&target, &body), Duration::from_secs(30))?
                        .success()
                {
                    return Err(failed(
                        "The worker didn't confirm it stopped. Its connection was kept.",
                    ));
                }
                if c.created_engine {
                    let current: serde_json::Value =
                        serde_json::from_str(&b.kitchen_call(&c.host, &c.kitchen, &["status"])?)
                            .map_err(|_| {
                                failed("Couldn't confirm swarm state. Its connection was kept.")
                            })?;
                    let agents = current
                        .get("agents")
                        .and_then(|a| a.as_array())
                        .ok_or_else(|| {
                            failed("Couldn't confirm swarm state. Its connection was kept.")
                        })?;
                    if agents
                        .iter()
                        .all(|a| a.get("role").and_then(|r| r.as_str()) == Some("sous"))
                    {
                        let body = format!(
                            "kitchen --kitchen-id {} suspend </dev/null",
                            sh_quote(&c.kitchen)
                        );
                        if !remote
                            .run(&script(&target, &body), Duration::from_secs(30))?
                            .success()
                        {
                            return Err(failed(
                            "The supervisor didn't confirm it stopped. Its connection was kept.",
                        ));
                        }
                    }
                }
            }
            clear_cleanup(&b, &target)?;
            let kept = forget_created(&b, c)?;
            all.remove(i);
            save(&b, &all)?;
            Ok(Check {
                cleanup_pending: false,
                arch: String::new(),
                folder: target.folder.clone(),
                supervisor_signed_in: false,
                provider: "codex",
                phase: "blocked",
                tools: vec![],
                free_gb: 0.0,
                detail: disconnected(kept),
                code: None,
                url: None,
                project: None,
            })
        }
        Action::Cancel | Action::RepairHistory => unreachable!(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;
    #[test]
    fn setup_refusals_are_marked_for_the_person() {
        assert_eq!(
            failed("Worker setup stopped."),
            BridgeError::Refused("Worker setup stopped.".into())
        );
    }

    struct Fake {
        replies: Mutex<VecDeque<Output>>,
        scripts: Mutex<Vec<String>>,
        artifacts: Mutex<Vec<(String, String)>>,
        forgot: Mutex<usize>,
        pinned: Mutex<Vec<String>>,
        placed: Mutex<Vec<String>>,
    }
    impl Remote for Fake {
        fn forget_kitchen(&self) {
            *self.forgot.lock().unwrap() += 1;
        }
        fn use_kitchen(&self, path: &str) -> Result<()> {
            self.pinned.lock().unwrap().push(path.into());
            Ok(())
        }
        fn artifact(&self, name: &str, arch: &str) -> Result<Vec<u8>> {
            self.artifacts
                .lock()
                .unwrap()
                .push((name.into(), arch.into()));
            Ok(format!("fake {name} for {arch}").into_bytes())
        }
        fn app_release(&self) -> Result<AppRelease> {
            Ok(AppRelease {
                version: "9.9.9".into(),
                url: "https://example.test/yoke.tar.gz".into(),
                sha256: "abc".into(),
            })
        }
        fn log_app(&self, _: &Target, what: &str) -> Result<()> {
            self.placed.lock().unwrap().push(what.into());
            Ok(())
        }
        fn run(&self, body: &str, _: Duration) -> Result<Output> {
            self.scripts.lock().unwrap().push(body.into());
            let reply = self.replies.lock().unwrap().pop_front();
            let reply = reply.expect("unexpected remote call");
            // No exit code: the connection dropped.
            if reply.code.is_none() {
                return Err(BridgeError::Timeout("fake".into()));
            }
            Ok(reply)
        }
    }
    fn out(text: String) -> Output {
        Output {
            code: Some(0),
            stdout: text,
            stderr: String::new(),
        }
    }
    fn facts(ready: bool, signed: bool) -> String {
        format!("os=Darwin\narch=arm64\nfree_kb=41943040\nfolder=1\napp=1\nkitchen=1\ntmux=1\nclaude=1\nbd=1\nlatest=1\nsupervisor_signed_in=1\ncodex={}\nrustc={}\nnode={}\nsigned_in={}\n",u8::from(ready),u8::from(ready),u8::from(ready),u8::from(signed))
    }
    fn fake(replies: Vec<Output>) -> Fake {
        Fake {
            replies: Mutex::new(replies.into()),
            scripts: Mutex::new(vec![]),
            artifacts: Mutex::new(vec![]),
            forgot: Mutex::new(0),
            pinned: Mutex::new(vec![]),
            placed: Mutex::new(vec![]),
        }
    }
    #[test]
    fn folder_picker_lists_subfolders_of_the_real_path_and_skips_files() {
        let home = tempfile::tempdir().unwrap();
        for d in ["projects", "Apps", "with space", ".hidden"] {
            std::fs::create_dir(home.path().join(d)).unwrap();
        }
        std::fs::write(home.path().join("notes.txt"), "x").unwrap();
        std::fs::create_dir(home.path().join("projects/app")).unwrap();
        let run = |path: &str| {
            let body = format!(
                "dir={}\n{}",
                sh_quote(path),
                include_str!("worker/folders.sh")
            );
            let out = std::process::Command::new("/bin/sh")
                .args(["-c", &body])
                .env("HOME", home.path())
                .output()
                .unwrap();
            Output {
                code: out.status.code(),
                stdout: String::from_utf8(out.stdout).unwrap(),
                stderr: String::new(),
            }
        };
        let real = home.path().canonicalize().unwrap().display().to_string();
        let listed = |path: &str| list_folders(&shell(run(path)), path);
        assert_eq!(
            listed("").unwrap(),
            Folders {
                path: real.clone(),
                folders: vec!["Apps".into(), "projects".into(), "with space".into()]
            }
        );
        assert_eq!(
            listed(&format!("{real}/projects")).unwrap().folders,
            vec!["app".to_string()]
        );
        assert!(listed(&format!("{real}/projects/app"))
            .unwrap()
            .folders
            .is_empty());
        assert!(listed(&format!("{real}/missing")).is_err());
    }

    #[test]
    fn default_folder_makes_projects_in_home_once_and_leaves_anything_there() {
        let home = tempfile::tempdir().unwrap();
        let run = || {
            let out = std::process::Command::new("/bin/sh")
                .args(["-c", include_str!("worker/default-folder.sh")])
                .env("HOME", home.path())
                .output()
                .unwrap();
            Output {
                code: out.status.code(),
                stdout: String::from_utf8(out.stdout).unwrap(),
                stderr: String::new(),
            }
        };
        let real = home
            .path()
            .canonicalize()
            .unwrap()
            .join("Projects")
            .display()
            .to_string();
        assert_eq!(
            make_default_folder(&shell(run())).unwrap(),
            DefaultFolder {
                path: real.clone(),
                made: true
            }
        );
        std::fs::write(home.path().join("Projects/keep.txt"), "x").unwrap();
        assert_eq!(
            make_default_folder(&shell(run())).unwrap(),
            DefaultFolder {
                path: real,
                made: false
            }
        );
        assert_eq!(
            std::fs::read_to_string(home.path().join("Projects/keep.txt")).unwrap(),
            "x"
        );

        let file_home = tempfile::tempdir().unwrap();
        std::fs::write(file_home.path().join("Projects"), "a file").unwrap();
        let out = std::process::Command::new("/bin/sh")
            .args(["-c", include_str!("worker/default-folder.sh")])
            .env("HOME", file_home.path())
            .output()
            .unwrap();
        let out = Output {
            code: out.status.code(),
            stdout: String::from_utf8(out.stdout).unwrap(),
            stderr: String::new(),
        };
        assert!(make_default_folder(&shell(out)).is_err());
        assert_eq!(
            std::fs::read_to_string(file_home.path().join("Projects")).unwrap(),
            "a file"
        );
        // A ~/Projects that leads to the top of the disk is never taken as the project folder.
        assert!(make_default_folder(&shell(out_of("/\u{0}0"))).is_err());
    }
    fn out_of(text: &str) -> Output {
        Output {
            code: Some(0),
            stdout: text.into(),
            stderr: String::new(),
        }
    }

    #[test]
    fn folder_picker_refuses_relative_or_multiline_paths_without_contacting_the_mac() {
        let remote = shell(Output {
            code: Some(0),
            stdout: "/Users/fake".into(),
            stderr: String::new(),
        });
        assert!(list_folders(&remote, "projects").is_err());
        assert!(list_folders(&remote, "/Users/fake\n/etc").is_err());
        assert_eq!(remote.calls.get(), 0);
    }

    /// A worker Mac that answers every script with the same output, counting the calls.
    struct Shell {
        out: Output,
        calls: std::cell::Cell<usize>,
    }
    fn shell(out: Output) -> Shell {
        Shell {
            out,
            calls: std::cell::Cell::new(0),
        }
    }
    impl Remote for Shell {
        fn run(&self, _: &str, _: Duration) -> Result<Output> {
            self.calls.set(self.calls.get() + 1);
            Ok(Output {
                code: self.out.code,
                stdout: self.out.stdout.clone(),
                stderr: String::new(),
            })
        }
    }

    #[test]
    fn worker_path_never_searches_the_current_folder_when_path_is_empty() {
        let out = std::process::Command::new("/bin/sh")
            .args(["-c", &script(&target(), "printf '%s' \"$PATH\"")])
            .env_clear()
            .env("HOME", "/nonexistent")
            .env("PATH", "")
            .output()
            .unwrap();
        let path = String::from_utf8(out.stdout).unwrap();
        assert!(
            path.starts_with("/nonexistent/.local/share/yoke-worker/bin:"),
            "{path}"
        );
        assert!(path.split(':').all(|dir| !dir.is_empty()), "{path}");
    }

    fn target() -> Target {
        Target {
            host: "fake-worker.local".into(),
            folder: "/Users/test/project 'quoted'".into(),
            name: "Worker".into(),
            signin_code: None,
        }
    }
    fn sous(ready: bool) -> Result<String> {
        Ok(format!(
            r#"{{"agents":[{{"name":"sous","role":"sous","ready":{ready},"state":"idle"}}]}}"#
        ))
    }
    #[test]
    fn the_supervisor_open_returns_once_it_starts_and_setup_waits_for_it() {
        // Claude Code updating itself on its first launch can outlast the swarm engine's own
        // half-minute wait, so setup does the waiting.
        let body = open_with_receipt(&target(), "attempt-1");
        assert!(body.contains("grep -q -- --no-wait && nowait=--no-wait"));
        const { assert!(SUPERVISOR_WAIT.as_secs() >= 120) };
    }
    /// Runs the open's script against a kitchen whose `open` does `open`; gives how it ended and
    /// each `open` it was asked for.
    fn run_open(open: &str) -> (std::process::Output, Vec<String>) {
        use std::os::unix::fs::PermissionsExt;
        let home = tempfile::tempdir().unwrap();
        let mut target = target();
        target.folder = home.path().display().to_string();
        let kitchen = home.path().join("kitchen");
        std::fs::write(
            &kitchen,
            format!(
                "#!/bin/sh\ncase \"$*\" in\n  *--help*) echo ' --no-wait' ;;\n  open*) echo \"$*\" >> \"$HOME/opens\"; {open} ;;\n  status) echo '{{\"kitchen_id\":\"saved\"}}' ;;\nesac\n"
            ),
        )
        .unwrap();
        std::fs::set_permissions(&kitchen, std::fs::Permissions::from_mode(0o755)).unwrap();
        let body = script(&target, &open_with_receipt(&target, "attempt-1"));
        let out = std::process::Command::new("/bin/sh")
            .args(["-c", &with_kitchen(&kitchen.display().to_string(), &body)])
            .env("HOME", home.path())
            .output()
            .unwrap();
        let receipts = home.path().join(".local/share/yoke-worker/receipts");
        assert!(!receipts.join("attempt-1.err").exists());
        let receipt = std::fs::read_to_string(receipts.join("attempt-1")).unwrap();
        assert!(receipt.contains("saved"), "{receipt}");
        let opens = std::fs::read_to_string(home.path().join("opens")).unwrap();
        (out, opens.lines().map(str::to_owned).collect())
    }
    #[test]
    fn a_supervisor_open_refusal_never_retries_with_a_different_command() {
        let (out, opens) = run_open("echo 'saved conversation: kitchen open --resume' >&2; exit 4");
        assert_eq!(out.status.code(), Some(4));
        assert_eq!(opens, ["open --detach --no-wait"]);
        assert!(String::from_utf8_lossy(&out.stderr).contains("saved conversation"));
    }
    #[test]
    fn a_kitchen_that_doesnt_say_whether_its_sous_is_ready_counts_it_ready() {
        let old = r#"{"agents":[{"name":"sous","role":"sous","state":"idle"}]}"#;
        wait_for_supervisor(
            || Ok(old.to_string()),
            || false,
            SupervisorStart::Opened(None),
            Duration::ZERO,
            Duration::ZERO,
        )
        .unwrap();
    }
    #[test]
    fn setup_waits_through_a_slow_first_launch_until_the_supervisor_is_ready() {
        let mut replies = vec![
            Err(failed("ssh dropped")),
            sous(false),
            Ok("not json".into()),
            sous(false),
            sous(true),
        ]
        .into_iter();
        let mut reads = 0;
        wait_for_supervisor(
            || {
                reads += 1;
                replies.next().unwrap()
            },
            || false,
            SupervisorStart::Opened(None),
            Duration::ZERO,
            Duration::from_secs(5),
        )
        .unwrap();
        assert_eq!(reads, 5);
    }
    #[test]
    fn a_supervisor_that_never_gets_ready_fails_start() {
        let err = wait_for_supervisor(
            || sous(false),
            || false,
            SupervisorStart::Opened(None),
            Duration::from_millis(1),
            Duration::from_millis(30),
        )
        .unwrap_err();
        assert!(err
            .to_string()
            .contains("The swarm supervisor couldn't start"));
    }
    #[test]
    fn a_supervisor_blocked_while_setup_waits_fails_at_once_with_kitchens_reason() {
        // The open returns as soon as the sous starts, so a sous that then blocks (a sign-in, a
        // dialog) shows only here: say why straight away, as a failed open does.
        let blocked = r#"{"agents":[{"name":"sous","role":"sous","ready":false,"blocked":{"since":5,"reason":"Claude Code needs you to sign in"}}]}"#;
        let mut reads = 0;
        let err = wait_for_supervisor(
            || {
                reads += 1;
                Ok(blocked.to_string())
            },
            || false,
            SupervisorStart::Opened(Some(5)),
            Duration::ZERO,
            Duration::from_secs(5),
        )
        .unwrap_err();
        assert_eq!(
            err.to_string(),
            "The swarm supervisor cannot take work yet. Claude Code needs you to sign in. Existing swarms were kept."
        );
        assert_eq!(reads, 1);
    }
    #[test]
    fn a_block_from_before_this_open_is_left_to_clear() {
        // A resumed swarm's sous can still carry the block it stopped on.
        let stale = r#"{"agents":[{"name":"sous","role":"sous","ready":false,"blocked":{"since":5,"reason":"Claude Code needs you to sign in"}}]}"#;
        let mut replies = vec![Ok(stale.to_string()), sous(true)].into_iter();
        wait_for_supervisor(
            || replies.next().unwrap(),
            || false,
            SupervisorStart::Opened(Some(10)),
            Duration::ZERO,
            Duration::from_secs(5),
        )
        .unwrap();
    }
    #[test]
    fn no_reason_or_no_start_time_keeps_waiting_for_the_supervisor() {
        let cases = [
            (
                r#"{"agents":[{"name":"sous","role":"sous","ready":false,"blocked":{"since":5,"reason":"Claude Code needs you to sign in"}}]}"#,
                None,
            ),
            (
                r#"{"agents":[{"name":"sous","role":"sous","ready":false,"blocked":null}]}"#,
                Some(1),
            ),
            (
                r#"{"agents":[{"name":"sous","role":"sous","ready":false,"blocked":{"since":5,"reason":"\u001b[31mred"}}]}"#,
                Some(1),
            ),
        ];
        for (first, began) in cases {
            let mut replies = vec![Ok(first.to_string()), sous(true)].into_iter();
            wait_for_supervisor(
                || replies.next().unwrap(),
                || false,
                SupervisorStart::Opened(began),
                Duration::ZERO,
                Duration::from_secs(5),
            )
            .unwrap_or_else(|e| panic!("{first} with {began:?}: {e}"));
        }
    }
    #[test]
    fn a_running_supervisor_at_a_prompt_or_pause_is_named_without_waiting() {
        for held in [
            r#""paused":"usage limit""#,
            r#""blocked":{"reason":"\u001b[31msign in"}"#,
        ] {
            let mut reads = 0;
            let error = wait_for_supervisor(|| {
                reads += 1;
                Ok(format!(r#"{{"agents":[{{"name":"sous","role":"sous","state":"idle","ready":true,{held}}}]}}"#))
            }, || false, SupervisorStart::Existing, Duration::ZERO, Duration::from_secs(5)).unwrap_err();
            assert_eq!(reads, 1);
            assert!(error.to_string().contains("running but"));
            assert!(error.to_string().contains("then retry"));
            assert!(!error.to_string().contains('\u{1b}'));
        }
    }

    #[test]
    fn an_existing_plain_paused_supervisor_is_refused_without_a_pause_reason() {
        let status = r#"{"agents":[{"name":"sous","role":"sous","state":"paused","ready":true}]}"#;
        let error = wait_for_supervisor(
            || Ok(status.into()),
            || false,
            SupervisorStart::Existing,
            Duration::ZERO,
            Duration::ZERO,
        )
        .unwrap_err();
        assert!(matches!(&error, BridgeError::Refused(_)), "{error}");
        assert!(error.to_string().contains("paused"), "{error}");
    }

    #[test]
    fn a_new_supervisor_waits_until_a_reasonless_pause_clears() {
        let mut reads = 0;
        wait_for_supervisor(
            || {
                reads += 1;
                let state = if reads == 1 { "paused" } else { "idle" };
                Ok(format!(r#"{{"agents":[{{"name":"sous","role":"sous","state":"{state}","ready":true}}]}}"#))
            },
            || false,
            SupervisorStart::Opened(None),
            Duration::ZERO,
            Duration::from_secs(5),
        ).unwrap();
        assert_eq!(reads, 2);
    }

    #[test]
    fn a_stopped_setup_stops_waiting_for_the_supervisor() {
        let mut reads = 0;
        let err = wait_for_supervisor(
            || {
                reads += 1;
                sous(false)
            },
            || true,
            SupervisorStart::Opened(None),
            Duration::ZERO,
            Duration::from_secs(5),
        )
        .unwrap_err();
        assert!(err.to_string().contains("Worker setup stopped."));
        assert_eq!(reads, 0);
    }
    #[test]
    fn installs_missing_tools_then_requires_signin_on_the_fake_remote() {
        let f = fake(vec![
            out(facts(false, false)),
            out(String::new()),
            out(facts(true, false)),
        ]);
        let check = prepare(&f, &target()).unwrap();
        assert_eq!(check.phase, "signin");
        let scripts = f.scripts.lock().unwrap();
        assert_eq!(scripts.len(), 3);
        assert!(scripts[1].contains("shasum -a 256 -c"));
        assert!(scripts[1].contains("--ignore-scripts"));
        assert!(scripts[1].contains("folder='/Users/test/project '\\''quoted'\\'''"));
        assert!(!scripts[1].contains("sudo"));
        assert!(!scripts[1].contains("rm -rf \"$HOME"));
    }
    #[test]
    fn a_bare_mac_offers_setup_instead_of_requiring_a_running_engine() {
        for arch in ["arm64", "x86_64"] {
            let text = facts(false, false)
                .replace("arch=arm64", &format!("arch={arch}"))
                .replace("kitchen=1", "kitchen=0")
                .replace("tmux=1", "tmux=0");
            let f = fake(vec![out(text)]);
            assert_eq!(inspect(&f, &target()).unwrap().phase, "missing");
            assert_eq!(f.scripts.lock().unwrap().len(), 1);
        }
    }
    #[test]
    fn a_bare_mac_installs_verified_engine_and_session_host_for_its_own_architecture() {
        for arch in ["arm64", "x86_64"] {
            let missing = facts(false, false)
                .replace("arch=arm64", &format!("arch={arch}"))
                .replace("kitchen=1", "kitchen=0")
                .replace("tmux=1", "tmux=0")
                .replace("claude=1", "claude=0")
                .replace("supervisor_signed_in=1", "supervisor_signed_in=0");
            let installed =
                facts(true, false).replace("supervisor_signed_in=1", "supervisor_signed_in=0");
            let f = fake(vec![
                out(missing),
                out(String::new()),
                out(String::new()),
                out(String::new()),
                out(installed),
            ]);
            let check = prepare(&f, &target()).unwrap();
            assert_eq!(check.phase, "signin");
            assert_eq!(check.provider, "claude");
            assert_eq!(
                *f.artifacts.lock().unwrap(),
                vec![
                    ("kitchen".into(), arch.into()),
                    ("tmux".into(), arch.into())
                ]
            );
            let scripts = f.scripts.lock().unwrap();
            for body in &scripts[1..3] {
                assert!(body.contains("shasum -a 256 -c"));
                assert!(body.contains("ln \"$scratch/") || body.contains("ln \"$1\" \"$dir/new\""));
                // The verified file is published by a hard link, never moved over another.
                assert!(!body.contains("mv \"$scratch") && !body.contains("mv -f \"$scratch"));
            }
            assert!(scripts[3].contains("@anthropic-ai/claude-code"));
        }
    }
    #[test]
    fn supervisor_then_codex_signin_keeps_credentials_on_the_worker() {
        let text = facts(true, false).replace("supervisor_signed_in=1", "supervisor_signed_in=0");
        let text = format!(
            "{text}signin_url=https://claude.ai/oauth/authorize?code=true\ntoken=private\n"
        );
        let check = inspect(&fake(vec![out(text)]), &target()).unwrap();
        assert_eq!(check.provider, "claude");
        assert_eq!(check.phase, "signin");
        assert!(check.url.unwrap().starts_with("https://claude.ai/"));
        let check = inspect(&fake(vec![out(facts(true, false))]), &target()).unwrap();
        assert_eq!(check.provider, "codex");
        assert_eq!(check.phase, "signin");
        assert!(!serde_json::to_string(&check).unwrap().contains("private"));
        let check = inspect(&fake(vec![out(facts(true, true))]), &target()).unwrap();
        assert_eq!(check.phase, "ready");
    }
    #[test]
    fn low_disk_never_runs_an_installer() {
        let f = fake(vec![out(facts(false, false).replace("41943040", "1024"))]);
        assert_eq!(prepare(&f, &target()).unwrap().phase, "blocked");
        assert_eq!(f.scripts.lock().unwrap().len(), 1);
    }
    #[test]
    fn a_kitchen_too_old_to_list_its_swarms_is_needed_and_replaced_by_yokes_own() {
        let own = "/Users/w/.local/share/yoke-worker/shim/kitchen";
        let f = fake(vec![
            out(facts(true, true).replace("kitchen=1", "kitchen=0\nkitchen_failed=1")),
            out(format!("kitchen_path={own}\n")),
            out("Tools installed\n".into()),
            out(facts(true, true)),
        ]);
        let before = inspect(
            &fake(vec![out(
                facts(true, true).replace("kitchen=1", "kitchen=0\nkitchen_failed=1")
            )]),
            &target(),
        )
        .unwrap();
        assert_eq!(before.phase, "missing");
        assert!(before.detail.contains("too old"), "{}", before.detail);
        assert!(
            !before
                .tools
                .iter()
                .find(|t| t.id == "Swarm engine")
                .unwrap()
                .ready
        );
        let check = prepare(&f, &target()).unwrap();
        assert_eq!(check.phase, "ready");
        assert_eq!(f.artifacts.lock().unwrap()[0].0, "kitchen");
        // The app, and so Start, runs Yoke's copy from now on, not the old one first on PATH.
        assert_eq!(*f.pinned.lock().unwrap(), [own]);
        // Yoke's copy goes in its own folder even though another kitchen is found.
        let install = &f.scripts.lock().unwrap()[1];
        assert!(install.contains(r#"own="$root/bin/kitchen""#), "{install}");
        assert!(!install.contains("command -v kitchen"), "{install}");
        // Swarms may run there, so one of Yoke's that lists them after all is left alone.
        assert!(install.contains("\nkeep=1\n"), "{install}");
    }
    #[test]
    fn yokes_own_kitchen_that_still_cant_list_says_so_instead_of_offering_install_again() {
        let failed = || out(facts(true, true).replace("kitchen=1", "kitchen=0\nkitchen_failed=1"));
        let f = fake(vec![
            failed(),
            out("kitchen_path=/Users/w/.local/share/yoke-worker/shim/kitchen\n".into()),
            out("Tools installed\n".into()),
            failed(),
        ]);
        let check = prepare(&f, &target()).unwrap();
        assert_eq!(check.phase, "blocked");
        assert!(
            check.detail.contains("Yoke installed its own"),
            "{}",
            check.detail
        );
        // Nor is it hidden by the Yoke app not having got there either.
        let lacking = || {
            let mut out = failed();
            out.stdout = out.stdout.replace("app=1", "app=0");
            out
        };
        let f = fake(vec![
            lacking(),
            out("kitchen_path=/Users/w/.local/share/yoke-worker/shim/kitchen\n".into()),
            out("Tools installed\n".into()),
            Output {
                code: Some(1),
                stdout: String::new(),
                stderr: String::new(),
            },
            lacking(),
        ]);
        let check = prepare(&f, &target()).unwrap();
        assert_eq!(check.phase, "blocked", "{}", check.detail);
        assert!(check.detail.contains("Yoke installed its own"));
        // Not found at all afterwards (a lookup that failed) isn't blamed on Yoke's copy.
        let f = fake(vec![
            failed(),
            out("kitchen_path=/Users/w/.local/share/yoke-worker/shim/kitchen\n".into()),
            out("Tools installed\n".into()),
            out(facts(true, true).replace("kitchen=1", "kitchen=0")),
        ]);
        let check = prepare(&f, &target()).unwrap();
        assert_eq!(check.phase, "missing");
        assert!(
            !check.detail.contains("Yoke installed its own"),
            "{}",
            check.detail
        );
    }
    /// A stand-in kitchen that names its build as the real one does, then runs `body`.
    fn kitchen_saying(version: &str, body: &str) -> Vec<u8> {
        format!(
            "#!/bin/sh\n[ \"$1\" != --version ] || {{ echo 'kitchen {version}'; exit; }}\n{body}\n"
        )
        .into_bytes()
    }
    /// The build this Yoke names, as its kitchen says it: `0.1.0 (39)`.
    fn named_build() -> String {
        let (version, build) = crate::setup::KITCHEN_VERSION.split_once('-').unwrap();
        format!("{version} ({build})")
    }
    /// Lets the closed folders under `dir` be deleted, or written to by someone.
    fn open_up(dir: &std::path::Path) {
        let _ = std::process::Command::new("chmod")
            .args(["-R", "u+w"])
            .arg(dir)
            .status();
    }
    /// The Mac mini of yoke-e26bf.11: an old kitchen on the login path, which can't list swarms.
    /// Yoke's copy goes in its own folder anyway, and the shim the app is told to run is Yoke's.
    #[test]
    fn yokes_kitchen_installs_beside_an_old_one_and_its_shim_runs_it() {
        use std::os::unix::fs::PermissionsExt;
        struct Sh(std::path::PathBuf);
        impl Remote for Sh {
            fn run(&self, script: &str, _: Duration) -> Result<Output> {
                let out = std::process::Command::new("/bin/sh")
                    .args(["-c", script])
                    .env("HOME", &self.0)
                    .output()
                    .unwrap();
                Ok(Output {
                    code: out.status.code(),
                    stdout: String::from_utf8(out.stdout).unwrap(),
                    stderr: String::from_utf8(out.stderr).unwrap(),
                })
            }
        }
        let dir = tempfile::tempdir().unwrap();
        let old = dir.path().join(".local/bin/kitchen");
        std::fs::create_dir_all(old.parent().unwrap()).unwrap();
        std::fs::write(
            &old,
            "#!/bin/sh\n[ \"$1\" = ls ] && exit 2\necho old-kitchen\n",
        )
        .unwrap();
        std::fs::set_permissions(&old, std::fs::Permissions::from_mode(0o755)).unwrap();
        let sh = Sh(dir.path().to_path_buf());
        let named = |body: &str| kitchen_saying(&named_build(), body);
        let path =
            with_kitchen_run(&sh, &old, &named("echo yoke-kitchen \"$1\"")).expect("a shim path");
        let shim = dir.path().join(".local/share/yoke-worker/shim/kitchen");
        assert_eq!(std::path::Path::new(&path), shim);
        let ran = std::process::Command::new(&shim)
            .arg("ls")
            .env("HOME", dir.path())
            .output()
            .unwrap();
        assert_eq!(String::from_utf8(ran.stdout).unwrap(), "yoke-kitchen ls\n");
        // Its agents find Yoke's bd, and the person's before it, even one only in ~/bin.
        let finds_bd = || {
            with_kitchen_run(&sh, &old, &named("command -v bd")).unwrap();
            let ran = std::process::Command::new(&shim)
                .env_clear()
                .env("HOME", dir.path())
                .env("PATH", "/usr/bin:/bin")
                .output()
                .unwrap();
            String::from_utf8(ran.stdout).unwrap().trim().to_string()
        };
        for at in [".local/share/yoke-worker/bd/bin/bd", "bin/bd"] {
            let bd = dir.path().join(at);
            std::fs::create_dir_all(bd.parent().unwrap()).unwrap();
            std::fs::write(&bd, "#!/bin/sh\n").unwrap();
            std::fs::set_permissions(&bd, std::fs::Permissions::from_mode(0o755)).unwrap();
            assert_eq!(finds_bd(), bd.display().to_string());
        }
        // The old one is left as it was.
        assert!(std::fs::read_to_string(&old)
            .unwrap()
            .contains("old-kitchen"));
        // Run again with another build: it takes the place of Yoke's copy, behind the same shim.
        assert_eq!(
            with_kitchen_run(&sh, &old, &named("echo newer \"$1\"")).as_deref(),
            Some(path.as_str())
        );
        let ran = std::process::Command::new(&shim)
            .arg("ls")
            .env("HOME", dir.path())
            .output()
            .unwrap();
        assert_eq!(String::from_utf8(ran.stdout).unwrap(), "newer ls\n");
        open_up(dir.path());
    }
    /// `install_artifact` for the kitchen, with `old` as the kitchen the app runs there.
    fn with_kitchen_run(sh: &impl Remote, old: &std::path::Path, bytes: &[u8]) -> Option<String> {
        struct Old<'a, R: Remote>(&'a R, String);
        impl<R: Remote> Remote for Old<'_, R> {
            fn run(&self, script: &str, timeout: Duration) -> Result<Output> {
                self.0.run(&with_kitchen(&self.1, script), timeout)
            }
        }
        install_artifact(
            &Old(sh, old.display().to_string()),
            &target(),
            "kitchen",
            bytes,
            false,
        )
        .unwrap()
    }
    #[test]
    fn a_kitchen_path_that_went_missing_is_looked_up_again() {
        let f = fake(vec![
            out(facts(true, true).replace("kitchen=1", "kitchen=0\nkitchen_stale=1")),
            out(facts(true, true)),
            out(String::new()),
        ]);
        assert_eq!(prepare(&f, &target()).unwrap().phase, "ready");
        assert_eq!(*f.forgot.lock().unwrap(), 1);
        // Still gone after looking again: said so, and nothing is installed over it.
        let stale = || out(facts(true, true).replace("kitchen=1", "kitchen=0\nkitchen_stale=1"));
        let f = fake(vec![stale(), stale()]);
        let check = prepare(&f, &target()).unwrap();
        assert_eq!(check.phase, "blocked");
        assert!(
            check.detail.contains("moved or was removed"),
            "{}",
            check.detail
        );
        assert_eq!(*f.forgot.lock().unwrap(), 1);
        assert!(f.artifacts.lock().unwrap().is_empty());
    }
    /// The worker Mac of yoke-e26bf.10: Yoke's own kitchen in its folder works, but the one the
    /// app runs there (`with_kitchen`, from the bridge's lookup) is an old one without `ls`.
    #[test]
    fn setup_checks_and_runs_the_kitchen_the_app_runs_not_its_own() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let root = fake_claude_worker(dir.path());
        let tool = |path: std::path::PathBuf, body: &str| {
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, body).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        };
        tool(root.join("bin/kitchen"), "#!/bin/sh\necho worker-kitchen\n");
        let login = dir.path().join(".local/bin/kitchen");
        tool(
            login.clone(),
            "#!/bin/sh\n[ \"$1\" = ls ] && exit 2\necho login-kitchen\n",
        );
        let run = |kitchen: &str, body: &str| {
            let out = std::process::Command::new("/bin/sh")
                .args(["-c", &with_kitchen(kitchen, &script(&target(), body))])
                .env("HOME", dir.path())
                .output()
                .unwrap();
            String::from_utf8(out.stdout).unwrap()
        };
        let app = login.display().to_string();
        let probe = run(&app, PROBE);
        assert!(probe.lines().any(|l| l == "kitchen=0"), "{probe}");
        assert!(probe.lines().any(|l| l == "kitchen_failed=1"), "{probe}");
        assert_eq!(run(&app, "kitchen status").trim(), "login-kitchen");
        // Gone since the app looked it up: the probe says so instead of blaming the kitchen.
        let gone = dir.path().join("gone/kitchen").display().to_string();
        let probe = run(&gone, PROBE);
        assert!(probe.lines().any(|l| l == "kitchen_stale=1"), "{probe}");
        assert!(!probe.contains("kitchen_failed"), "{probe}");
        // Before the app has found one, nothing counts as ready, so Install runs.
        assert!(run("", PROBE).lines().any(|l| l == "kitchen=0"));
        // The shim install.sh leaves on the login path, once the app finds it.
        tool(
            login,
            "#!/bin/sh\nexec \"$HOME/.local/share/yoke-worker/bin/kitchen\" \"$@\"\n",
        );
        let probe = run(&app, PROBE);
        assert!(probe.lines().any(|l| l == "kitchen=1"), "{probe}");
        assert_eq!(run(&app, "kitchen status").trim(), "worker-kitchen");
    }
    #[test]
    fn a_failed_installer_is_not_reported_ready() {
        let f = fake(vec![
            out(facts(false, false)),
            Output {
                code: Some(1),
                stdout: String::new(),
                stderr: "private raw failure".into(),
            },
        ]);
        let error = prepare(&f, &target()).unwrap_err().to_string();
        assert!(!error.contains("private raw"));
        assert!(error.contains("didn't finish"));
    }
    #[test]
    fn invalid_and_local_hosts_never_reach_the_remote() {
        let f = fake(vec![]);
        for host in [
            "local",
            "localhost",
            "127.0.0.1",
            "user@LocalHost",
            "127.1",
            "0.0.0.0",
            "-oProxyCommand=touch x",
            "host;evil",
        ] {
            let mut t = target();
            t.host = host.into();
            assert!(inspect(&f, &t).is_err());
        }
        assert!(f.scripts.lock().unwrap().is_empty());
    }
    #[test]
    fn signin_never_returns_tokens_or_unrecognized_device_codes() {
        let mut text = facts(true, false);
        text.push_str("token=secret\ncode=FAKE-CODE\n");
        let c = inspect(&fake(vec![out(text)]), &target()).unwrap();
        let json = serde_json::to_string(&c).unwrap();
        assert!(!json.contains("secret"));
        assert_eq!(c.code.as_deref(), Some("FAKE-CODE"));
        assert_eq!(
            c.url.as_deref(),
            Some("https://auth.openai.com/codex/device")
        );
    }
    #[test]
    fn bridge_uses_only_its_fake_ssh_and_can_be_cancelled() {
        let rig = crate::bridge::tests::Rig::new();
        let out = rig
            .bridge
            .worker_script("box", "printf fake-worker", Duration::from_secs(2), &|| {
                false
            })
            .unwrap();
        assert_eq!(out.stdout, "fake-worker");
        let before = std::time::Instant::now();
        assert!(rig
            .bridge
            .worker_script("box", "sleep 20", Duration::from_secs(2), &|| true)
            .is_err());
        assert!(before.elapsed() < Duration::from_secs(2));
    }
    #[test]
    fn artifact_transfer_runs_atomically_and_rejects_corrupted_bytes_without_touching_existing_files(
    ) {
        struct Shell {
            home: std::path::PathBuf,
            corrupt: bool,
        }
        impl Remote for Shell {
            fn run(&self, body: &str, _: Duration) -> Result<Output> {
                let mut body = body
                    .lines()
                    .map(|line| {
                        if line.starts_with("export PATH=") {
                            "export PATH=\"$root/bin:/usr/bin:/bin\""
                        } else {
                            line
                        }
                    })
                    .collect::<Vec<_>>()
                    .join("\n");
                if self.corrupt {
                    body = body.replace("IyEvYmluL3NoCg==", "YmFk");
                }
                use std::io::Write;
                let mut child = std::process::Command::new("/bin/sh")
                    .arg("-s")
                    .env_clear()
                    .env("HOME", &self.home)
                    .stdin(std::process::Stdio::piped())
                    .stdout(std::process::Stdio::piped())
                    .stderr(std::process::Stdio::piped())
                    .spawn()?;
                child.stdin.take().unwrap().write_all(body.as_bytes())?;
                let output = child.wait_with_output()?;
                Ok(Output {
                    code: output.status.code(),
                    stdout: String::from_utf8_lossy(&output.stdout).into(),
                    stderr: String::from_utf8_lossy(&output.stderr).into(),
                })
            }
        }
        for (corrupt, large) in [(false, false), (true, false), (false, true)] {
            let dir = tempfile::tempdir().unwrap();
            let remote = Shell {
                home: dir.path().into(),
                corrupt,
            };
            let payload = if large {
                vec![b'x'; 8 * 1024 * 1024]
            } else {
                b"#!/bin/sh\n".to_vec()
            };
            let result = install_artifact(&remote, &target(), "kitchen", &payload, false);
            let dest = dir.path().join(".local/share/yoke-worker/bin/kitchen");
            assert_eq!(result.is_ok(), !corrupt);
            assert_eq!(dest.exists(), !corrupt);
            if !corrupt {
                let install = |bytes: &[u8], keep| {
                    install_artifact(&remote, &target(), "kitchen", bytes, keep).unwrap()
                };
                let [works, broken, other] = ["exit 0", "exit 1", "echo other"]
                    .map(|body| kitchen_saying(&named_build(), body));
                std::fs::remove_file(&dest).unwrap();
                install(&works, false);
                // Another build takes the place of Yoke's own copy, but not of one that lists its
                // swarms while some may run.
                install(&other, true);
                assert_eq!(std::fs::read(&dest).unwrap(), works);
                install(&broken, false);
                assert_eq!(std::fs::read(&dest).unwrap(), broken);
                install(&other, true);
                assert_eq!(std::fs::read(&dest).unwrap(), other);
            }
            open_up(dir.path());
            let root = dest.parent().unwrap().parent().unwrap();
            assert!(!std::fs::read_dir(root).unwrap().any(|entry| entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with("download.")));
        }
    }
    #[test]
    fn supervisor_signin_script_receives_the_browser_code_without_returning_credentials() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join("fake-bin");
        std::fs::create_dir(&bin).unwrap();
        let claude = bin.join("claude");
        std::fs::write(
            &claude,
            r#"#!/bin/sh
[ "$1 $2" = 'auth login' ] || exit 1
"$BROWSER" 'https://claude.ai/oauth/authorize?fake=1'
IFS= read -r code
[ "$code" = 'fake-once#state' ] || exit 2
printf 'credential remains remote' > "$HOME/signed-in"
"#,
        )
        .unwrap();
        std::fs::set_permissions(&claude, std::fs::Permissions::from_mode(0o755)).unwrap();
        link_node(&bin);
        let root = dir.path().join(".local/share/yoke-worker");
        let stale = root.join("auth.claude.stale1");
        std::fs::create_dir_all(&stale).unwrap();
        std::fs::write(stale.join(".yoke-owned"), "Yoke worker Claude sign-in\n").unwrap();
        std::fs::write(stale.join("pid"), "999999990\n").unwrap();
        std::fs::write(root.join("claude-current"), stale.display().to_string()).unwrap();
        let keep = root.join("auth.claude.personal");
        std::fs::create_dir(&keep).unwrap();
        std::fs::write(keep.join("notes"), "keep").unwrap();
        let body = script(&target(), SUPERVISOR_LOGIN).replacen(
            "export PATH=\"",
            &format!("export PATH=\"{}:", bin.display()),
            1,
        );
        let mut child = std::process::Command::new("/bin/sh")
            .args(["-c", &body])
            .env_clear()
            .env("HOME", dir.path())
            .env("PATH", "/usr/bin:/bin")
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        // Only a hang guard: the loop ends as soon as the URL appears. macOS checks each newly
        // written executable on its first run, about 1-1.5 s apiece on a loaded Mac, and this
        // run starts two (the fake claude and the script's own browser stub), so a healthy
        // run can take 3 s or more.
        let deadline = std::time::Instant::now() + Duration::from_secs(30);
        let attempt = loop {
            let attempt = std::fs::read_to_string(root.join("claude-current"))
                .ok()
                .map(|s| std::path::PathBuf::from(s.trim()));
            if let Some(attempt) = attempt.filter(|p| p.join("url").exists()) {
                break attempt;
            }
            if std::time::Instant::now() > deadline {
                let _ = child.kill();
                let _ = child.wait();
                panic!("fake sign-in never published its browser URL");
            }
            std::thread::sleep(Duration::from_millis(10));
        };
        let code_body = format!(
            "code={}\n{}",
            sh_quote("fake-once#state"),
            include_str!("worker/supervisor-code.sh")
        );
        let delivered = std::process::Command::new("/bin/sh")
            .args(["-c", &script(&target(), &code_body)])
            .env_clear()
            .env("HOME", dir.path())
            .env("PATH", "/usr/bin:/bin")
            .output()
            .unwrap();
        if !delivered.status.success() {
            let _ = child.kill();
            let _ = child.wait();
            panic!("fake code delivery failed");
        }
        let output = child.wait_with_output().unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(output.stdout.is_empty());
        assert!(output.stderr.is_empty());
        assert!(dir.path().join("signed-in").exists());
        assert!(!attempt.exists());
        assert!(!stale.exists());
        assert!(!root.join("claude-current").exists());
        assert_eq!(std::fs::read_to_string(keep.join("notes")).unwrap(), "keep");
    }
    /// What the fake worker's `df` reports free: 40 GB, well over setup's 6 GB.
    const FAKE_FREE_KB: u64 = 41_943_040;
    /// Fake worker tools under `home`; each `claude auth login` records its PID and a
    /// helper that ignores SIGTERM, so only a group drain that escalates can end it.
    fn fake_claude_worker(home: &std::path::Path) -> std::path::PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let root = home.join(".local/share/yoke-worker");
        let bin = root.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let tool = |name: &str, body: &str| {
            std::fs::write(bin.join(name), body).unwrap();
            std::fs::set_permissions(bin.join(name), std::fs::Permissions::from_mode(0o755))
                .unwrap();
        };
        tool(
            "claude",
            r#"#!/bin/sh
case "$1 $2" in
'--version ') exit 0 ;;
'auth status') if [ -f "$HOME/signed-in" ]; then echo '{"loggedIn":true}'; else echo '{"loggedIn":false}'; fi; exit 0 ;;
'auth login') ;;
*) exit 1 ;;
esac
n=$(ls "$HOME" | grep -c '^leader\.')
(trap '' TERM; exec sleep 60) &
printf '%s\n' "$!" > "$HOME/helper.$n"
printf '%s\n' "$$" > "$HOME/leader.$n"
"$BROWSER" "https://claude.ai/oauth/authorize?fake=$n"
IFS= read -r code
[ "$code" = fake-once ] || exit 2
: > "$HOME/signed-in"
"#,
        );
        tool("codex", "#!/bin/sh\n[ \"$1\" = --version ]\n");
        tool("rustc", "#!/bin/sh\nexit 0\n");
        tool("kitchen", "#!/bin/sh\nexit 0\n");
        tool("tmux", "#!/bin/sh\nexit 0\n");
        let bd = root.join("bd/bin/bd");
        std::fs::create_dir_all(bd.parent().unwrap()).unwrap();
        std::fs::copy(bin.join("tmux"), bd).unwrap();
        std::fs::write(root.join("latest"), "").unwrap();
        // The probe reads free space with `df -Pk "$HOME"`: report a fixed amount, so the tests
        // don't turn on how full the Mac running them is.
        tool(
            "df",
            &format!("#!/bin/sh\necho 'Filesystem 1024-blocks Used Available Capacity Mounted on'\necho \"disk 99999999 0 {FAKE_FREE_KB} 1% /\"\n"),
        );
        link_node(&bin);
        root
    }
    /// Puts this Mac's Node in `bin`, wherever it is installed: the worker's scripts run real Node
    /// ones on a PATH that may not reach it. The probe counts only Node 18 or later as ready.
    fn link_node(bin: &std::path::Path) {
        let path = std::env::var("PATH").unwrap_or_default();
        let node = node_18_on(&path).unwrap_or_else(|| {
            panic!("these worker tests need Node 18 or later on PATH; none in {path}")
        });
        std::os::unix::fs::symlink(node, bin.join("node")).unwrap();
    }
    /// Runs a script as the worker would, in `home`, seeing only the worker's own tools and the
    /// system's: none of this Mac's Homebrew or ~/.local tools.
    struct LocalWorker {
        home: std::path::PathBuf,
    }
    impl Remote for LocalWorker {
        fn run(&self, body: &str, _: Duration) -> Result<Output> {
            let body = body
                .lines()
                .map(|line| {
                    if line.starts_with("export PATH=") {
                        // ~/own-bin stands in for the person's own tools, such as Homebrew's.
                        "export PATH=\"$root/bin:$HOME/.local/bin:$HOME/own-bin:/usr/bin:/bin\""
                    } else {
                        line
                    }
                })
                .collect::<Vec<_>>()
                .join("\n");
            let out = std::process::Command::new("/bin/sh")
                .args(["-c", &body])
                .env_clear()
                .env("HOME", &self.home)
                .env("PATH", "/usr/bin:/bin")
                .output()
                .unwrap();
            Ok(Output {
                code: out.status.code(),
                stdout: String::from_utf8_lossy(&out.stdout).into(),
                stderr: String::from_utf8_lossy(&out.stderr).into(),
            })
        }
    }
    #[test]
    fn a_tool_that_is_on_path_but_does_not_run_is_needed_not_ready() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let bin = fake_claude_worker(dir.path()).join("bin");
        // A leftover shim whose program is gone: found on PATH, but it can't run.
        for name in ["codex", "tmux"] {
            std::fs::write(bin.join(name), "#!/bin/sh\nexit 127\n").unwrap();
            std::fs::set_permissions(bin.join(name), std::fs::Permissions::from_mode(0o755))
                .unwrap();
        }
        let mut t = target();
        t.folder = dir.path().display().to_string();
        let check = inspect(
            &LocalWorker {
                home: dir.path().into(),
            },
            &t,
        )
        .unwrap();
        let ready: Vec<_> = (check.tools.iter().filter(|t| t.id != APP))
            .map(|t| (t.id, t.ready))
            .collect();
        assert_eq!(
            ready,
            [
                ("Codex", false),
                ("Rust", true),
                ("Node.js", true),
                ("Swarm engine", false),
                ("Session host", false),
                ("Supervisor", true),
                ("Task tracker", true),
            ]
        );
        assert_eq!(check.phase, "missing");

        // Each runs once it answers its own version flag, and only that one. The swarm engine is
        // the kitchen the app runs there, checked with `kitchen ls`, and this worker has none yet.
        for (name, flag) in [("codex", "--version"), ("tmux", "-V")] {
            std::fs::write(bin.join(name), format!("#!/bin/sh\n[ \"$1\" = {flag} ]\n")).unwrap();
        }
        let check = inspect(
            &LocalWorker {
                home: dir.path().into(),
            },
            &t,
        )
        .unwrap();
        assert!(
            check
                .tools
                .iter()
                .filter(|t| t.id != APP)
                .all(|t| t.ready == (t.id != "Swarm engine")),
            "{:?}",
            check.tools
        );
    }
    #[test]
    fn a_tool_installed_for_yoke_is_marked_so_and_the_persons_own_is_not() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let bin = fake_claude_worker(dir.path()).join("bin");
        let write = |path: &std::path::Path, body: &str| {
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, body).unwrap();
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
        };
        // The person's own swarm engine, and a tmux that only setup's shim in ~/.local/bin reaches.
        std::fs::remove_file(bin.join("kitchen")).unwrap();
        write(&dir.path().join("own-bin/kitchen"), "#!/bin/sh\nexit 0\n");
        std::fs::rename(bin.join("tmux"), dir.path().join("private-tmux")).unwrap();
        write(
            &dir.path().join(".local/bin/tmux"),
            "#!/bin/sh\n# Yoke worker tool shim\nexec \"$HOME/private-tmux\" \"$@\"\n",
        );
        // A tool of the person's that happens to sit in ~/.local/bin is theirs.
        std::fs::remove_file(bin.join("rustc")).unwrap();
        write(&dir.path().join(".local/bin/rustc"), "#!/bin/sh\nexit 0\n");
        let mut t = target();
        t.folder = dir.path().display().to_string();
        // The app runs the person's own swarm engine there.
        struct AppKitchen(LocalWorker, String);
        impl Remote for AppKitchen {
            fn run(&self, body: &str, timeout: Duration) -> Result<Output> {
                self.0.run(&with_kitchen(&self.1, body), timeout)
            }
        }
        let worker = AppKitchen(
            LocalWorker {
                home: dir.path().into(),
            },
            dir.path().join("own-bin/kitchen").display().to_string(),
        );
        let check = inspect(&worker, &t).unwrap();
        let for_yoke: Vec<_> = check
            .tools
            .iter()
            // Read from the Mac running this test.
            .filter(|t| t.id != APP)
            .map(|t| (t.id, t.ready, t.for_yoke))
            .collect();
        assert_eq!(
            for_yoke,
            [
                ("Codex", true, true),
                ("Rust", true, false),
                ("Node.js", true, true),
                ("Swarm engine", true, false),
                ("Session host", true, true),
                ("Supervisor", true, true),
                ("Task tracker", true, true),
            ]
        );
        // A swarm engine setup installed for Yoke, off PATH, is Yoke's when the app runs it, while
        // PATH still finds the person's own.
        let ours = dir.path().join(".local/share/yoke-worker/tools/kitchen");
        write(&ours, "#!/bin/sh\nexit 0\n");
        let worker = AppKitchen(
            LocalWorker {
                home: dir.path().into(),
            },
            ours.display().to_string(),
        );
        let check = inspect(&worker, &t).unwrap();
        let engine = check.tools.iter().find(|t| t.id == "Swarm engine").unwrap();
        assert_eq!((engine.ready, engine.for_yoke), (true, true));
    }
    #[test]
    fn the_fake_worker_probe_reads_the_faked_free_space_not_the_macs() {
        let dir = tempfile::tempdir().unwrap();
        fake_claude_worker(dir.path());
        let out = std::process::Command::new("/bin/sh")
            .args(["-c", &script(&target(), PROBE)])
            .env("HOME", dir.path())
            .output()
            .unwrap();
        let out = String::from_utf8(out.stdout).unwrap();
        assert!(
            out.lines().any(|l| l == format!("free_kb={FAKE_FREE_KB}")),
            "{out}"
        );
    }
    /// The first `node` on `path` that worker/probe.sh would count as ready, skipping older ones.
    fn node_18_on(path: &str) -> Option<std::path::PathBuf> {
        std::env::split_paths(path)
            .filter(|dir| dir.is_absolute())
            .map(|dir| dir.join("node"))
            .filter(|node| node.is_file())
            .find(|node| {
                std::process::Command::new(node)
                    .args([
                        "-e",
                        "process.exit(Number(process.versions.node.split('.')[0]) >= 18 ? 0 : 1)",
                    ])
                    .output()
                    .is_ok_and(|o| o.status.success())
            })
    }
    #[test]
    fn the_fake_worker_takes_the_first_node_18_on_path_not_an_older_one() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let node = |name: &str, code: u8| {
            let d = dir.path().join(name);
            std::fs::create_dir(&d).unwrap();
            std::fs::write(d.join("node"), format!("#!/bin/sh\nexit {code}\n")).unwrap();
            std::fs::set_permissions(d.join("node"), std::fs::Permissions::from_mode(0o755))
                .unwrap();
            d
        };
        let (old, new, empty) = (node("v16", 1), node("v22", 0), dir.path().join("none"));
        let path = std::env::join_paths([&empty, &old, &new]).unwrap();
        assert_eq!(node_18_on(path.to_str().unwrap()), Some(new.join("node")));
        assert_eq!(node_18_on(old.to_str().unwrap()), None);
    }
    fn read_pid(path: &std::path::Path) -> i32 {
        std::fs::read_to_string(path)
            .unwrap()
            .lines()
            .next()
            .unwrap()
            .parse()
            .unwrap()
    }
    fn alive(pid: i32) -> bool {
        // SAFETY: signal zero only probes a PID this test's fake processes recorded.
        unsafe { libc::kill(pid, 0) == 0 }
    }
    fn wait_until(what: &str, secs: u64, mut ok: impl FnMut() -> bool) {
        let deadline = std::time::Instant::now() + Duration::from_secs(secs);
        while !ok() {
            assert!(std::time::Instant::now() < deadline, "timed out: {what}");
            std::thread::sleep(Duration::from_millis(20));
        }
    }
    /// The attempt the marker names, once its browser link is published.
    fn published_attempt(root: &std::path::Path) -> Option<std::path::PathBuf> {
        std::fs::read_to_string(root.join("claude-current"))
            .ok()
            .map(|s| std::path::PathBuf::from(s.trim()))
            .filter(|p| p.join("url").exists())
    }
    /// End a sign-in shell through its own trap, which drains its auth group.
    fn end_signin(child: &mut std::process::Child) {
        if child.try_wait().unwrap().is_none() {
            // SAFETY: the child is this test's own unreaped process.
            unsafe {
                libc::kill(child.id() as i32, libc::SIGTERM);
            }
        }
        let _ = child.wait();
    }
    /// Last resort after a failed assertion; a passing test leaves nothing to kill.
    fn kill_recorded(home: &std::path::Path) {
        for entry in std::fs::read_dir(home).unwrap().flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with("leader.") || name.starts_with("helper.") {
                // SAFETY: these PIDs were written by this test's own fake CLI.
                unsafe {
                    libc::kill(read_pid(&entry.path()), libc::SIGKILL);
                }
            }
        }
    }
    #[cfg(target_os = "macos")]
    #[test]
    fn canceled_claude_signin_over_fake_ssh_stops_the_remote_attempt_and_retries_at_once() {
        use std::os::unix::fs::PermissionsExt;
        let crate::bridge::tests::Rig { dir, bridge } = crate::bridge::tests::Rig::new();
        let home = dir.path().to_path_buf();
        let root = fake_claude_worker(&home);
        let folder = home.join("project");
        std::fs::create_dir(&folder).unwrap();
        // Like sshd without a terminal: dropping the connection leaves the remote shell running.
        let ssh = format!(
            "#!/bin/sh\nbody=$(cat)\nprintf '%s\\n' \"$body\" | HOME={home} SHELL=/bin/sh /bin/sh -s &\nwait\n",
            home = sh_quote(&home.display().to_string())
        );
        std::fs::write(home.join("ssh"), ssh).unwrap();
        std::fs::set_permissions(home.join("ssh"), std::fs::Permissions::from_mode(0o755)).unwrap();
        let bridge = Arc::new(bridge);
        let stop = Arc::new(crate::stop::Stop::load(&home));
        let target = Target {
            host: "box".into(),
            folder: folder.display().to_string(),
            name: "Worker".into(),
            signin_code: None,
        };
        let run = |action, target: &Target| {
            act(
                Arc::clone(&bridge),
                Arc::clone(&stop),
                target.clone(),
                action,
            )
        };
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let check = run(Action::Login, &target).unwrap();
            assert_eq!((check.phase, check.provider), ("signin", "claude"));
            wait_until("first sign-in link", 10, || {
                published_attempt(&root).is_some() && home.join("helper.0").exists()
            });
            let first = published_attempt(&root).unwrap();
            let owner = read_pid(&first.join("pid"));
            let (leader, helper) = (
                read_pid(&home.join("leader.0")),
                read_pid(&home.join("helper.0")),
            );
            run(Action::Cancel, &target).unwrap();
            for pid in [owner, leader, helper] {
                wait_until("canceled attempt's processes exit", 10, || !alive(pid));
            }
            assert!(!first.exists());
            assert!(!root.join("claude-current").exists());
            let check = run(Action::Check, &target).unwrap();
            assert_eq!(check.phase, "signin");
            assert!(check.url.is_none(), "a canceled attempt's link is gone");
            run(Action::Login, &target).unwrap();
            wait_until("retried sign-in link", 10, || {
                published_attempt(&root).is_some_and(|a| a != first)
                    && home.join("helper.1").exists()
            });
            let check = run(Action::Check, &target).unwrap();
            assert!(check.url.unwrap().ends_with("fake=1"));
            let helper = read_pid(&home.join("helper.1"));
            let mut with_code = target.clone();
            with_code.signin_code = Some("fake-once".into());
            run(Action::LoginCode, &with_code).unwrap();
            wait_until("retried sign-in finishes", 15, || {
                !root.join("claude-current").exists()
            });
            assert!(home.join("signed-in").exists());
            // The leader exited first; its helper ignored SIGTERM and was still drained.
            wait_until("helper drained", 5, || !alive(helper));
        }));
        if let Err(panic) = result {
            kill_recorded(&home);
            std::panic::resume_unwind(panic);
        }
    }
    #[test]
    fn a_new_claude_signin_retires_a_surviving_attempt_and_drains_its_auth_group() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().to_path_buf();
        let root = fake_claude_worker(&home);
        // Separate sessions may differ in zone and locale; identities must still match.
        let spawn = |zone: &str| {
            std::process::Command::new("/bin/sh")
                .args(["-c", &script(&target(), SUPERVISOR_LOGIN)])
                .env_clear()
                .env("HOME", &home)
                .env("PATH", "/usr/bin:/bin")
                .env("TZ", zone)
                .env("LC_ALL", "fr_FR.UTF-8")
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .unwrap()
        };
        let first = Arc::new(Mutex::new(spawn("Asia/Tokyo")));
        let first_pid = first.lock().unwrap().id() as i32;
        // Reap the surviving shell as soon as it exits, as sshd would.
        let reaper = {
            let first = Arc::clone(&first);
            std::thread::spawn(move || {
                while first.lock().unwrap().try_wait().unwrap().is_none() {
                    std::thread::sleep(Duration::from_millis(10));
                }
            })
        };
        let mut second = None;
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            wait_until("first sign-in link", 10, || {
                published_attempt(&root).is_some() && home.join("helper.0").exists()
            });
            let attempt = published_attempt(&root).unwrap();
            let (leader, helper) = (
                read_pid(&home.join("leader.0")),
                read_pid(&home.join("helper.0")),
            );
            second = Some(spawn("America/Los_Angeles"));
            wait_until("retried sign-in link", 15, || {
                published_attempt(&root).is_some_and(|a| a != attempt)
                    && home.join("helper.1").exists()
            });
            for pid in [first_pid, leader, helper] {
                assert!(!alive(pid), "a retired attempt's process {pid} remains");
            }
            assert!(!attempt.exists());
        }));
        for child in second.iter_mut() {
            end_signin(child);
        }
        {
            // Holding the lock keeps the reaper from freeing the PID while it is signaled.
            let mut first = first.lock().unwrap();
            if first.try_wait().unwrap().is_none() {
                let _ = first.kill();
            }
        }
        let _ = reaper.join();
        if let Err(panic) = result {
            kill_recorded(&home);
            std::panic::resume_unwind(panic);
        }
    }
    #[test]
    fn stopping_a_signin_drains_auth_helpers_that_outlived_their_leader_and_watchdog() {
        use std::os::unix::process::CommandExt;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join(".local/share/yoke-worker");
        let attempt = root.join("auth.claude.orphan");
        std::fs::create_dir_all(&attempt).unwrap();
        std::fs::write(attempt.join(".yoke-owned"), "Yoke worker Claude sign-in\n").unwrap();
        std::fs::write(attempt.join("pid"), "999999990\n").unwrap();
        // A group leader that records itself as the auth group, leaves a helper that
        // ignores SIGTERM, and exits; its watchdog is already gone.
        let leader = std::process::Command::new("/bin/sh")
            .args([
                "-c",
                r#"printf '%s %s\n' "$$" "$(LC_ALL=C TZ=UTC ps -o lstart= -p $$ | sed 's/^ *//; s/ *$//')" > "$1/group"
(trap '' TERM; exec sleep 60) &
printf '%s\n' "$!" > "$1/helper""#,
                "sh",
            ])
            .arg(&attempt)
            .process_group(0)
            .status()
            .unwrap();
        assert!(leader.success());
        let helper = read_pid(&attempt.join("helper"));
        std::fs::write(root.join("claude-current"), attempt.display().to_string()).unwrap();
        let stopped = std::process::Command::new("/bin/sh")
            .args([
                "-c",
                &script(&target(), include_str!("worker/supervisor-stop.sh")),
            ])
            .env_clear()
            .env("HOME", dir.path())
            .env("PATH", "/usr/bin:/bin")
            .status()
            .unwrap();
        let result = std::panic::catch_unwind(|| {
            assert!(stopped.success());
            wait_until("orphaned helper drained", 5, || !alive(helper));
            assert!(!attempt.exists());
            assert!(!root.join("claude-current").exists());
        });
        if let Err(panic) = result {
            // SAFETY: the helper PID was recorded by this test's own fixture.
            unsafe {
                libc::kill(helper, libc::SIGKILL);
            }
            std::panic::resume_unwind(panic);
        }
    }
    #[test]
    fn a_recycled_signin_pid_is_never_signaled() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().to_path_buf();
        let root = fake_claude_worker(&home);
        let mut unrelated = std::process::Command::new("/bin/sleep")
            .arg("30")
            .spawn()
            .unwrap();
        let pid = unrelated.id();
        let stale = root.join("auth.claude.recyc1");
        std::fs::create_dir_all(&stale).unwrap();
        std::fs::write(stale.join(".yoke-owned"), "Yoke worker Claude sign-in\n").unwrap();
        std::fs::write(stale.join("pid"), format!("{pid}\n")).unwrap();
        // The PID now names an unrelated process: its start time does not match.
        let identity = format!("{pid} Thu Jan  1 00:00:00 1970\n");
        for file in ["owner", "watchdog", "group"] {
            std::fs::write(stale.join(file), &identity).unwrap();
        }
        std::fs::write(root.join("claude-current"), stale.display().to_string()).unwrap();
        let mut login = std::process::Command::new("/bin/sh")
            .args(["-c", &script(&target(), SUPERVISOR_LOGIN)])
            .env_clear()
            .env("HOME", &home)
            .env("PATH", "/usr/bin:/bin")
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            wait_until("sign-in proceeds past the recycled PID", 10, || {
                published_attempt(&root).is_some_and(|a| a != stale)
            });
            assert!(unrelated.try_wait().unwrap().is_none());
            assert!(!stale.exists());
        }));
        end_signin(&mut login);
        let still_running = unrelated.try_wait().unwrap().is_none();
        let _ = unrelated.kill();
        let _ = unrelated.wait();
        if let Err(panic) = result {
            kill_recorded(&home);
            std::panic::resume_unwind(panic);
        }
        assert!(still_running, "the unrelated process was signaled");
    }
    #[test]
    fn remote_signin_watchdog_terminates_its_own_child_group_without_an_ssh_disconnect() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let pid_file = dir.path().join("auth.pid");
        let claude = dir.path().join("claude");
        std::fs::write(
            &claude,
            "#!/bin/sh\n[ -n \"$TEST_PID_FILE\" ] || exit 0\nprintf '%s\\n' \"$$\" > \"$TEST_PID_FILE\"\nsleep 20\n",
        )
        .unwrap();
        std::fs::set_permissions(&claude, std::fs::Permissions::from_mode(0o755)).unwrap();
        // macOS checks a newly written script the first time it runs, which can take over a
        // second under load; run it once (it exits at once without TEST_PID_FILE) before timing.
        warm_scripts(&[&claude]);
        // Arm the fixture deadline only after its fake CLI reports starting, independent of scheduling delay.
        let shell = include_str!("worker/supervisor-login.sh");
        let js = shell
            .split("<<'NODE'\n")
            .nth(1)
            .unwrap()
            .split("\nNODE\n")
            .next()
            .unwrap()
            .replace("const timeoutMs = 600000;", "const timeoutMs = 100;")
            .replace("const timer = setTimeout(terminate, timeoutMs);", "let timer; const receipt = setInterval(function () { if (require('fs').existsSync(process.env.TEST_PID_FILE)) { clearInterval(receipt); timer = setTimeout(terminate, timeoutMs); } }, 10);");
        let js = js.replace(
            "function finish(code) {",
            "function finish(code) { clearInterval(receipt);",
        );
        assert!(js.contains("const receipt = setInterval"));
        assert!(js.contains("function finish(code) { clearInterval(receipt);"));
        let mut child = std::process::Command::new("node")
            .args(["-e", &js])
            .env(
                "PATH",
                format!(
                    "{}:{}",
                    dir.path().display(),
                    std::env::var("PATH").unwrap()
                ),
            )
            .env("TEST_PID_FILE", &pid_file)
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(4);
        while child.try_wait().unwrap().is_none() {
            if std::time::Instant::now() >= deadline {
                if let Ok(pid) = std::fs::read_to_string(&pid_file)
                    .unwrap_or_default()
                    .trim()
                    .parse::<i32>()
                {
                    // SAFETY: the PID was recorded by this test's own detached fake CLI.
                    unsafe {
                        libc::kill(-pid, libc::SIGKILL);
                    }
                }
                let _ = child.kill();
                let _ = child.wait();
                panic!("remote watchdog did not end its fake login");
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(!child.wait_with_output().unwrap().status.success());
        let pid = std::fs::read_to_string(pid_file)
            .unwrap()
            .trim()
            .parse::<i32>()
            .unwrap();
        // SAFETY: signal zero only checks the fake CLI PID, which Node should have reaped.
        assert_ne!(unsafe { libc::kill(pid, 0) }, 0);
    }
    #[test]
    fn supervisor_preparation_trusts_only_the_selected_project_in_its_private_profile() {
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join("project");
        std::fs::create_dir(&project).unwrap();
        let global = dir.path().join(".claude.json");
        std::fs::write(&global, "global account kept byte-for-byte").unwrap();
        let profile = dir.path().join(".local/share/yoke-worker/claude");
        std::fs::create_dir_all(&profile).unwrap();
        let config = profile.join(".claude.json");
        std::fs::write(
            &config,
            r#"{"account":"kept","projects":{"/other":{"setting":"kept"}}}"#,
        )
        .unwrap();
        let mut t = target();
        t.folder = project.display().to_string();
        let run = |t: &Target| {
            std::process::Command::new("/bin/sh")
                .args(["-c", &script(t, include_str!("worker/supervisor-ready.sh"))])
                .env("HOME", dir.path())
                .output()
                .unwrap()
        };
        let result = run(&t);
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
        let value: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&config).unwrap()).unwrap();
        assert_eq!(value["account"], "kept");
        assert_eq!(value["projects"]["/other"]["setting"], "kept");
        let canonical = std::fs::canonicalize(&project).unwrap();
        assert_eq!(
            value["projects"][canonical.display().to_string()]["hasTrustDialogAccepted"],
            true
        );
        let before = std::fs::read(&config).unwrap();
        t.folder = dir.path().display().to_string();
        assert!(!run(&t).status.success());
        assert_eq!(std::fs::read(&config).unwrap(), before);
        assert_eq!(
            std::fs::read_to_string(global).unwrap(),
            "global account kept byte-for-byte"
        );
    }
    #[test]
    fn leftover_mcp_servers_above_the_project_are_declined_in_the_supervisor_profile_only() {
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join("projects");
        std::fs::create_dir(&project).unwrap();
        std::fs::write(
            dir.path().join(".mcp.json"),
            r#"{"mcpServers":{"swarm":{"command":"old"}}}"#,
        )
        .unwrap();
        std::fs::write(
            project.join(".mcp.json"),
            r#"{"mcpServers":{"tools":{"command":"x"}}}"#,
        )
        .unwrap();
        let profile = dir.path().join(".local/share/yoke-worker/claude");
        std::fs::create_dir_all(&profile).unwrap();
        std::fs::write(
            profile.join("settings.json"),
            r#"{"theme":"kept","disabledMcpjsonServers":["earlier"]}"#,
        )
        .unwrap();
        let personal = dir.path().join(".claude.json");
        std::fs::write(&personal, "personal profile kept byte-for-byte").unwrap();
        let mut t = target();
        t.folder = project.display().to_string();
        let result = std::process::Command::new("/bin/sh")
            .args([
                "-c",
                &script(&t, include_str!("worker/supervisor-ready.sh")),
            ])
            .env("HOME", dir.path())
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
        let settings: serde_json::Value =
            serde_json::from_slice(&std::fs::read(profile.join("settings.json")).unwrap()).unwrap();
        assert_eq!(settings["theme"], "kept");
        let names = |v: &serde_json::Value| -> Vec<String> {
            v.as_array()
                .unwrap()
                .iter()
                .map(|n| n.as_str().unwrap().to_string())
                .collect()
        };
        // Other folders above the temp dir may hold a .mcp.json too, so only these are pinned.
        let declined = names(&settings["disabledMcpjsonServers"]);
        assert!(declined.contains(&"earlier".to_string()), "{declined:?}");
        assert!(declined.contains(&"swarm".to_string()), "{declined:?}");
        assert!(!declined.contains(&"tools".to_string()), "{declined:?}");
        let config: serde_json::Value =
            serde_json::from_slice(&std::fs::read(profile.join(".claude.json")).unwrap()).unwrap();
        let canonical = std::fs::canonicalize(&project).unwrap();
        let per_project = &config["projects"][canonical.display().to_string()];
        assert_eq!(per_project["hasTrustDialogAccepted"], true);
        let declined = names(&per_project["disabledMcpjsonServers"]);
        assert!(declined.contains(&"swarm".to_string()), "{declined:?}");
        assert!(!declined.contains(&"tools".to_string()), "{declined:?}");
        // A settings file that can't be read changes neither file.
        std::fs::write(profile.join("settings.json"), "{not json").unwrap();
        let before = std::fs::read(profile.join(".claude.json")).unwrap();
        let mut other = target();
        let second = dir.path().join("projects/second");
        std::fs::create_dir(&second).unwrap();
        other.folder = second.display().to_string();
        let refused = std::process::Command::new("/bin/sh")
            .args([
                "-c",
                &script(&other, include_str!("worker/supervisor-ready.sh")),
            ])
            .env("HOME", dir.path())
            .output()
            .unwrap();
        assert_eq!(refused.status.code(), Some(22));
        assert_eq!(std::fs::read(profile.join(".claude.json")).unwrap(), before);
        assert_eq!(
            std::fs::read_to_string(personal).unwrap(),
            "personal profile kept byte-for-byte"
        );
        assert!(std::fs::read_to_string(dir.path().join(".mcp.json"))
            .unwrap()
            .contains("swarm"));
    }
    #[test]
    fn kitchens_blocked_reason_is_read_from_the_status_after_the_open() {
        let out = |since: u64, reason: &str| {
            let status = serde_json::json!({"agents":[
                {"name":"worker","role":"eng","blocked":{"since":200,"reason":"not this one"}},
                {"name":"sous","role":"sous","blocked":{"id":"startup","since":since,"reason":reason}}
            ]});
            format!("opening...\n{STATUS_MARK} 100\n{status}\n")
        };
        assert_eq!(
            supervisor_blocked(&out(150, "Claude may be\nwaiting at a popup")).as_deref(),
            Some("Claude may be waiting at a popup.")
        );
        assert_eq!(
            supervisor_blocked(&out(100, "Stuck at a prompt.")).as_deref(),
            Some("Stuck at a prompt.")
        );
        // A block from before this open began belongs to an earlier attempt.
        assert_eq!(supervisor_blocked(&out(99, "old reason")), None);
        assert_eq!(
            supervisor_blocked(&out(150, "\u{1b}[31mred\u{1b}[0m")),
            None
        );
        assert_eq!(supervisor_blocked("no marker at all"), None);
        let ready = serde_json::json!({"agents":[{"role":"sous","blocked":null}]});
        assert_eq!(
            supervisor_blocked(&format!("\n{STATUS_MARK} 100\n{ready}")),
            None
        );
        let long = supervisor_blocked(&out(150, &"x".repeat(5000))).unwrap();
        assert_eq!(long.chars().count(), 601);
        assert!(long.ends_with("x."));
    }
    #[test]
    fn a_supervisor_blocked_at_startup_says_what_kitchen_says() {
        let (dir, bridge, stop, target, log) = reuse_rig(&[]);
        link_node(&dir.path().join(".local/bin"));
        let blocked = serde_json::json!({"kitchen_id":"i1","agents":[{"name":"sous","role":"sous","state":"blocked","backend":"claude","blocked":{"id":"startup","since":4_000_000_000_u64,"reason":"Claude may be waiting at a popup: check with kitchen peek."}}]}).to_string();
        let kitchen = dir.path().join("kitchen");
        let before = std::fs::read_to_string(&kitchen).unwrap();
        let body = before
            .replacen("hire) ", "open) exit 3 ;;\nhire) ", 1)
            .replacen(
                "status) ",
                &format!("status) printf '%s\\n' {} ;;\nnever) ", sh_quote(&blocked)),
                1,
            );
        assert_ne!(body, before);
        std::fs::write(&kitchen, body).unwrap();
        let ssh = dir.path().join("ssh");
        let rig = std::fs::read_to_string(&ssh).unwrap();
        let signed_in = rig.replace("supervisor_signed_in=0", "supervisor_signed_in=1");
        assert_ne!(signed_in, rig);
        std::fs::write(&ssh, signed_in).unwrap();
        let error = act(bridge, stop, target, Action::Start).unwrap_err();
        assert!(matches!(error, BridgeError::Refused(_)), "{error:?}");
        assert_eq!(
            error.to_string(),
            "The swarm supervisor cannot take work yet. Claude may be waiting at a popup: check with kitchen peek. Existing swarms were kept."
        );
        let actions = std::fs::read_to_string(&log).unwrap_or_default();
        assert!(actions.lines().any(|l| l == "open"), "{actions}");
        assert!(!actions.lines().any(|l| l == "hire"), "{actions}");
    }
    #[test]
    fn invalid_auth_codes_and_unexpected_signin_urls_are_rejected() {
        for code in [
            String::new(),
            "x".repeat(4097),
            "$(id)".into(),
            "one\ntwo".into(),
            "code;id".into(),
        ] {
            assert!(!valid_signin_code(&code));
        }
        assert!(valid_signin_code("one-use_code#state"));
        assert!(valid_signin_code("one-use~+/=%#state"));
        for url in [
            "https://hostile.test/oauth/authorize?code=1",
            "https://claude.ai.attacker.test/oauth/authorize?x=1",
            "file:///private/key",
            "http://claude.com/cai/oauth/authorize?code=true",
            "https://claude.com.evil.test/cai/oauth/authorize?code=true",
            "https://evil.test/claude.com/cai/oauth/authorize?code=true",
            "https://claude.com/cai/oauth/authorizex?code=true",
            "https://claude.com/cai/oauth/authorize/../x?code=true",
            "https://claude.com/oauth/authorize?code=true",
            "https://claude.com/cai/other?code=true",
            "https://claude.com@evil.test/cai/oauth/authorize?code=true",
            "https://claude.com:8443/cai/oauth/authorize?code=true",
            "https://CLAUDE.COM/cai/oauth/authorize?code=true",
        ] {
            let text =
                facts(true, false).replace("supervisor_signed_in=1", "supervisor_signed_in=0");
            let check = inspect(
                &fake(vec![out(format!("{text}signin_url={url}\n"))]),
                &target(),
            )
            .unwrap();
            assert_eq!(check.phase, "blocked", "{url}");
            assert!(check.url.is_none());
        }
        for url in [
            "https://claude.ai/oauth/authorize?code=true",
            "https://console.anthropic.com/oauth/authorize?code=true",
            "https://claude.com/cai/oauth/authorize?code=true&client_id=fake&state=fake",
        ] {
            let text =
                facts(true, false).replace("supervisor_signed_in=1", "supervisor_signed_in=0");
            let check = inspect(
                &fake(vec![out(format!("{text}signin_url={url}\n"))]),
                &target(),
            )
            .unwrap();
            assert_eq!(check.phase, "signin", "{url}");
            assert_eq!(check.url.as_deref(), Some(url));
        }
    }
    #[test]
    fn engine_selection_prefers_running_and_accepts_typed_canonical_and_saved_paths() {
        let t = target();
        let make = |id: &str, cwd: &str, running| crate::bridge::KitchenInfo {
            id: id.into(),
            name: id.into(),
            cwd: Some(cwd.into()),
            running,
        };
        let engines = vec![
            make("old", &t.folder, false),
            make("running", &t.folder, true),
        ];
        assert_eq!(
            select_engine(&engines, &t, "/canonical", None).unwrap().id,
            "running"
        );
        let engines = vec![
            make("canonical", "/canonical", true),
            make("saved", "/alias", true),
        ];
        assert_eq!(
            select_engine(&engines, &t, "/canonical", Some("saved"))
                .unwrap()
                .id,
            "saved"
        );
        assert_eq!(
            select_engine(&engines, &t, "/canonical", None).unwrap().id,
            "canonical"
        );
    }
    #[test]
    fn a_supervisor_may_register_after_open_returns_but_stop_ends_the_wait() {
        let t = target();
        let mut calls = 0;
        let found = wait_for_engine(
            || {
                calls += 1;
                Ok(if calls < 3 {
                    vec![]
                } else {
                    vec![crate::bridge::KitchenInfo {
                        id: "new".into(),
                        name: "new".into(),
                        cwd: Some(t.folder.clone()),
                        running: true,
                    }]
                })
            },
            &t,
            &t.folder,
            || false,
            Duration::ZERO,
        )
        .unwrap();
        assert_eq!(found.id, "new");
        assert_eq!(calls, 3);
        assert!(wait_for_engine(
            || panic!("cancelled setup must not poll"),
            &t,
            &t.folder,
            || true,
            Duration::ZERO
        )
        .is_err());
    }
    #[test]
    fn generated_scripts_are_valid_shell_without_executing_them() {
        use std::io::Write;
        use std::process::{Command, Stdio};
        for body in [
            PROBE,
            PLACE_APP,
            include_str!("worker/kitchen-own.sh"),
            include_str!("worker/kitchen-install.sh"),
            include_str!("worker/install.sh"),
            include_str!("worker/login.sh"),
            SUPERVISOR_LOGIN,
            include_str!("worker/supervisor-stop.sh"),
            include_str!("worker/supervisor-ready.sh"),
            include_str!("worker/cleanup.sh"),
        ] {
            let mut child = Command::new("/bin/sh")
                .arg("-n")
                .stdin(Stdio::piped())
                .spawn()
                .unwrap();
            child
                .stdin
                .take()
                .unwrap()
                .write_all(script(&target(), body).as_bytes())
                .unwrap();
            assert!(child.wait().unwrap().success());
        }
    }
    #[test]
    fn fake_remote_starts_confirms_and_disconnects_only_its_worker() {
        use std::os::unix::fs::PermissionsExt;
        let crate::bridge::tests::Rig { dir, bridge } = crate::bridge::tests::Rig::new();
        let folder = dir.path().join("project");
        std::fs::create_dir(&folder).unwrap();
        let target = Target {
            host: "box".into(),
            folder: folder.display().to_string(),
            name: "Worker".into(),
            signin_code: None,
        };
        let cook = target.cook();
        let marker = dir.path().join("worker.started");
        let log = dir.path().join("worker.actions");
        let status=serde_json::json!({"kitchen_id":"i1","agents":[{"name":"sous","role":"sous","state":"idle","ready":true,"alive":true},{"name":cook,"role":"eng","state":"idle","backend":"codex"}]}).to_string();
        let kitchens=serde_json::json!({"kitchens":[{"id":"i1","name":"chef","cwd":target.folder,"running":true}]}).to_string();
        let body=format!("#!/bin/sh\n[ \"$1\" != --kitchen-id ] || shift 2\nprintf '%s\\n' \"$1\" >> {log}\ncase \"$1\" in\nls) printf '%s\\n' {kitchens} ;;\nstatus) if [ -f {marker} ]; then printf '%s\\n' {status}; else printf '%s\\n' '{{\"kitchen_id\":\"i1\",\"agents\":[{{\"name\":\"sous\",\"role\":\"sous\",\"state\":\"idle\",\"ready\":true,\"alive\":true}}]}}'; fi ;;\nhire) touch {marker} ;;\nclock-out) rm -f {marker} ;;\nschedule) [ \"$2\" = ls ] && echo '[]'; printf '%s\\n' \"$*\" >> {log}.schedules ;;\nesac\n",log=sh_quote(&log.display().to_string()),marker=sh_quote(&marker.display().to_string()),status=sh_quote(&status),kitchens=sh_quote(&kitchens));
        std::fs::write(dir.path().join("kitchen"), body).unwrap();
        let bin = dir.path().join(".local/bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::os::unix::fs::symlink(dir.path().join("kitchen"), bin.join("kitchen")).unwrap();
        let ssh=format!("#!/bin/sh\nbody=$(cat)\ncase \"$body\" in *'Only machine facts'*) printf '%s' {facts} ;; *) printf '%s' \"$body\" | HOME={home} SHELL=/bin/sh /bin/sh -s ;; esac\n",facts=sh_quote(&facts(true,true)),home=sh_quote(&dir.path().display().to_string()));
        std::fs::write(dir.path().join("ssh"), ssh).unwrap();
        std::fs::set_permissions(
            dir.path().join("ssh"),
            std::fs::Permissions::from_mode(0o755),
        )
        .unwrap();
        let bridge = Arc::new(bridge);
        let stop = Arc::new(crate::stop::Stop::load(dir.path()));
        let check = act(
            Arc::clone(&bridge),
            Arc::clone(&stop),
            target.clone(),
            Action::Start,
        )
        .unwrap();
        assert_eq!(check.phase, "running");
        assert!(marker.exists());
        // The new worker's swarm gets the idle check and backlog drain.
        assert!(
            !check.detail.contains("couldn't be added"),
            "{}",
            check.detail
        );
        let schedules = std::fs::read_to_string(format!("{}.schedules", log.display())).unwrap();
        let adds: Vec<&str> = schedules
            .lines()
            .filter(|l| l.starts_with("schedule add"))
            .collect();
        assert_eq!(adds.len(), 2, "{schedules}");
        // Each runs its script, written to the worker, in the swarm it was added to.
        let home = dir.path().display();
        assert_eq!(
            adds,
            [
                format!("schedule add idle-check --every 5m --to sous --cwd {} --run sh \"{home}/.yoke/keep-busy/idle-check.sh\" i1", target.folder),
                format!("schedule add backlog-drain --every 30m --to sous --cwd {} --run sh \"{home}/.yoke/keep-busy/backlog-drain.sh\" i1", target.folder),
            ]
        );
        assert!(dir.path().join(".yoke/keep-busy/idle-check.sh").exists());
        let status_text = std::fs::read_to_string(dir.path().join("kitchen")).unwrap();
        for held in [
            r#""blocked":{"reason":"login"}"#,
            r#""paused":"usage limit""#,
        ] {
            let body =
                status_text.replace("\"state\":\"idle\"", &format!("\"state\":\"idle\",{held}"));
            std::fs::write(dir.path().join("kitchen"), body).unwrap();
            let error = act(
                Arc::clone(&bridge),
                Arc::clone(&stop),
                target.clone(),
                Action::Start,
            )
            .unwrap_err();
            assert!(error.to_string().contains("running but"), "{error}");
            assert!(error.to_string().contains("then retry"), "{error}");
        }
        std::fs::write(dir.path().join("kitchen"), status_text).unwrap();
        let record = load(&bridge).unwrap();
        assert_eq!(record.len(), 1);
        let again = act(
            Arc::clone(&bridge),
            Arc::clone(&stop),
            target.clone(),
            Action::Start,
        )
        .unwrap();
        assert_eq!(again.phase, "running");
        // The Mac it set up shows with the person's Macs in every project, never as a project.
        let made = bridge.store().load_projects().unwrap().unwrap_or_default();
        assert_eq!(made.len(), 1);
        assert_eq!(made[0].remote_agent, Some(true));
        assert_eq!(
            std::fs::read_to_string(&log)
                .unwrap()
                .lines()
                .filter(|l| *l == "hire")
                .count(),
            1
        );
        crate::project_forget::tests::seed(&bridge, &made[0].id, false);
        let mut closed = Vec::new();
        let close = |id| closed.push(id);
        act_closing(Arc::clone(&bridge), stop, target, Action::Disconnect, close).unwrap();
        crate::project_forget::tests::assert_forgotten(&bridge, &made[0].id);
        assert_eq!(
            closed,
            [made[0].id.clone()],
            "the project its setup made is closed"
        );
        assert!(!marker.exists());
        assert!(load(&bridge).unwrap().is_empty());
        assert!(folder.is_dir());
        assert!(bridge
            .store()
            .load_projects()
            .unwrap()
            .unwrap_or_default()
            .is_empty());
    }
    /// Run each newly written fake script once, with no arguments or input, so macOS's
    /// first-run check of a new file isn't counted against a test's deadline. Each fake must
    /// exit 0 in that case; the caller clears anything it logged.
    fn warm_scripts(scripts: &[&std::path::Path]) {
        for script in scripts {
            let status = std::process::Command::new(script)
                .env_remove("TEST_PID_FILE")
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .unwrap();
            assert!(status.success(), "{script:?} warm-up: {status}");
        }
    }
    #[test]
    fn fake_mac_starts_its_own_supervisor_and_undo_or_failed_start_suspends_only_that_engine() {
        use std::os::unix::fs::PermissionsExt;
        for mode in [
            "ready",
            "blocked",
            "blocked_disconnect",
            "stopped",
            "never_ready",
        ] {
            let blocked = mode.starts_with("blocked");
            let sous_ready = mode != "never_ready";
            let crate::bridge::tests::Rig { dir, bridge } = crate::bridge::tests::Rig::new();
            let folder = dir.path().join("project");
            std::fs::create_dir(&folder).unwrap();
            let target = Target {
                host: "box".into(),
                folder: folder.display().to_string(),
                name: "New worker".into(),
                signin_code: None,
            };
            let engine = dir.path().join("engine.started");
            let registered = dir.path().join("engine.registered");
            let cook = dir.path().join("cook.started");
            let log = dir.path().join("actions");
            let kitchens = serde_json::json!({"operations":["resume-only","start-delivery"],"kitchens":[{"id":"new","name":"new","cwd":target.folder,"running":true},{"id":"other","name":"other","cwd":"/untouched","running":true}]}).to_string();
            let suspended = kitchens.replace("\"running\":true", "\"running\":false");
            let other = serde_json::json!({"operations":["resume-only","start-delivery"],"kitchens":[{"id":"other","name":"other","cwd":"/untouched","running":true}]}).to_string();
            let state = if blocked { "blocked" } else { "idle" };
            let status = serde_json::json!({"kitchen_id":"new","agents":[{"name":"sous","role":"sous","state":"idle","ready":sous_ready,"alive":true,"backend":"claude"},{"name":target.cook(),"role":"eng","state":state,"backend":"codex"}]}).to_string();
            let empty = serde_json::json!({"kitchen_id":"new","agents":[{"name":"sous","role":"sous","state":"idle","ready":sous_ready,"alive":true,"backend":"claude"}]}).to_string();
            let body = format!(
                r#"#!/bin/sh
id=''
if [ "$1" = --kitchen-id ]; then id="$2"; shift 2; fi
printf '%s %s\n' "$1" "$id" >> {log}
[ "$id" != other ] || exit 99
case "$1" in
ls) if [ -f {engine} ]; then printf '%s\n' {kitchens}; elif [ -f {registered} ]; then printf '%s\n' {suspended}; else printf '%s\n' {other}; fi ;;
open) [ "$2" != --help ] || {{ echo '      --no-wait  return once the sous starts'; exit 0; }}; printf 'open-args %s\n' "$*" >> {log}; touch {registered} {engine}; {open_pause} ;;
resume-only) touch {engine}; echo '{{"code":"resumed","attempt":"a1"}}' ;;
start-delivery) echo '{{"code":"released"}}' ;;
status) [ -f {engine} ] || exit 44; {receipt_read} if [ -f {cook} ]; then printf '%s\n' {status}; else printf '%s\n' {empty}; fi ;;
hire) touch {cook} ;;
clock-out) rm -f {cook} ;;
suspend) rm -f {engine} ;;
esac
"#,
                open_pause = if mode == "stopped" { "sleep 10" } else { ":" },
                // The receipt's bare status read fails, so it can't name the new engine.
                receipt_read = if mode == "never_ready" {
                    "[ -n \"$2\" ] || exit 44;"
                } else {
                    ""
                },
                log = sh_quote(&log.display().to_string()),
                engine = sh_quote(&engine.display().to_string()),
                registered = sh_quote(&registered.display().to_string()),
                suspended = sh_quote(&suspended),
                cook = sh_quote(&cook.display().to_string()),
                kitchens = sh_quote(&kitchens),
                other = sh_quote(&other),
                status = sh_quote(&status),
                empty = sh_quote(&empty)
            );
            std::fs::write(dir.path().join("kitchen"), body).unwrap();
            let bin = dir.path().join(".local/bin");
            std::fs::create_dir_all(&bin).unwrap();
            std::os::unix::fs::symlink(dir.path().join("kitchen"), bin.join("kitchen")).unwrap();
            // Only the project-ready Node step is stubbed; the real shell executes the start/undo path.
            std::fs::write(bin.join("node"), "#!/bin/sh\ncat >/dev/null\n").unwrap();
            std::fs::set_permissions(bin.join("node"), std::fs::Permissions::from_mode(0o755))
                .unwrap();
            let ssh = format!("#!/bin/sh\nbody=$(cat)\ncase \"$body\" in *'Only machine facts'*) printf '%s' {facts} ;; *) printf '%s' \"$body\" | HOME={home} SHELL=/bin/sh /bin/sh -s ;; esac\n",facts=sh_quote(&facts(true,true)),home=sh_quote(&dir.path().display().to_string()));
            std::fs::write(dir.path().join("ssh"), ssh).unwrap();
            std::fs::set_permissions(
                dir.path().join("ssh"),
                std::fs::Permissions::from_mode(0o755),
            )
            .unwrap();
            warm_scripts(&[
                &dir.path().join("ssh"),
                &dir.path().join("kitchen"),
                &bin.join("node"),
            ]);
            assert!(
                !engine.exists() && !registered.exists() && !cook.exists(),
                "the warm-up left an engine, registration or cook marker"
            );
            // The fake kitchen logged its no-argument warm-up run.
            std::fs::remove_file(&log).unwrap();
            let b = Arc::new(bridge);
            let stop = Arc::new(crate::stop::Stop::load(dir.path()));
            let stopper = if mode == "stopped" {
                let stop = Arc::clone(&stop);
                let marker = engine.clone();
                Some(std::thread::spawn(move || {
                    // Only a hang guard: Stop must land while the new engine is starting.
                    let until = std::time::Instant::now() + Duration::from_secs(30);
                    while !marker.exists() && std::time::Instant::now() < until {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    let started = marker.exists();
                    stop.stop("fake worker regression");
                    started
                }))
            } else {
                None
            };
            let result = act(
                Arc::clone(&b),
                Arc::clone(&stop),
                target.clone(),
                Action::Start,
            );
            if let Some(stopper) = stopper {
                assert!(
                    stopper.join().unwrap(),
                    "Stop was pressed before the fake engine started"
                );
            }
            if blocked || mode == "stopped" || mode == "never_ready" {
                assert!(result.is_err());
                if mode == "never_ready" {
                    assert!(result
                        .as_ref()
                        .unwrap_err()
                        .to_string()
                        .contains("The swarm supervisor couldn't start"));
                }
                assert!(
                    !engine.exists(),
                    "failed setup must suspend its newly created supervisor"
                );
                if mode == "stopped" {
                    stop.resume(&[]).unwrap();
                    let path = dir.path().join("kitchen");
                    let body = std::fs::read_to_string(&path)
                        .unwrap()
                        .replace("sleep 10", ":");
                    std::fs::write(path, body).unwrap();
                    assert_eq!(
                        act(
                            Arc::clone(&b),
                            Arc::clone(&stop),
                            target.clone(),
                            Action::Start
                        )
                        .unwrap()
                        .phase,
                        "running"
                    );
                    act(
                        Arc::clone(&b),
                        Arc::clone(&stop),
                        target.clone(),
                        Action::Disconnect,
                    )
                    .unwrap();
                    assert!(load(&b).unwrap().is_empty());
                    assert!(!engine.exists());
                }
                if blocked {
                    if mode == "blocked" {
                        let path = dir.path().join("kitchen");
                        let body = std::fs::read_to_string(&path)
                            .unwrap()
                            .replace("\"state\":\"blocked\"", "\"state\":\"idle\"");
                        std::fs::write(path, body).unwrap();
                        assert_eq!(
                            act(
                                Arc::clone(&b),
                                Arc::clone(&stop),
                                target.clone(),
                                Action::Start
                            )
                            .unwrap()
                            .phase,
                            "running"
                        );
                    }
                    act(
                        Arc::clone(&b),
                        Arc::clone(&stop),
                        target.clone(),
                        Action::Disconnect,
                    )
                    .unwrap();
                    assert!(load(&b).unwrap().is_empty());
                    assert!(!engine.exists());
                }
            } else {
                assert_eq!(result.unwrap().phase, "running");
                let actions = std::fs::read_to_string(&log).unwrap();
                assert!(
                    actions.contains("open-args open --detach --no-wait"),
                    "{actions}"
                );
                assert!(engine.exists());
                assert!(load(&b).unwrap()[0].created_engine);
                act(Arc::clone(&b), stop, target, Action::Disconnect).unwrap();
                assert!(!engine.exists());
                assert!(!cook.exists());
            }
            let actions = std::fs::read_to_string(log).unwrap();
            assert!(actions.contains("open "));
            assert!(actions.contains("suspend "));
            assert!(!actions.lines().any(|line| line.ends_with(" other")));
            assert!(folder.is_dir());
        }
    }
    /// The pinned engine lists stopped folders; an older or incomplete listing may omit one.
    /// Saved ownership still identifies that swarm across Disconnect, Cancel, and a failed Start.
    #[test]
    fn start_disconnect_start_resumes_the_owned_swarm_without_its_folder_in_ls() {
        reconnect_owned_swarm(false);
    }

    #[test]
    fn cancelling_worker_reconnect_keeps_an_independent_start_agents_running() {
        reconnect_owned_swarm(true);
    }

    fn reconnect_owned_swarm(independent: bool) {
        use std::os::unix::fs::PermissionsExt;
        for nothing_saved in [false, true] {
            if independent && nothing_saved {
                continue;
            }
            let crate::bridge::tests::Rig { dir, bridge } = crate::bridge::tests::Rig::new();
            let folder = dir.path().join("project");
            std::fs::create_dir(&folder).unwrap();
            let target = Target {
                host: "box".into(),
                folder: folder.display().to_string(),
                name: "Worker".into(),
                signin_code: None,
            };
            let path = |name: &str| sh_quote(&dir.path().join(name).display().to_string());
            let sous = serde_json::json!({"name":"sous","role":"sous","state":"idle","ready":true,"alive":true});
            let cook = serde_json::json!({"name":target.cook(),"role":"eng","state":"idle","backend":"codex"});
            let agents =
                |a: &[&serde_json::Value]| serde_json::json!({"kitchen_id":"mine","agents":a});
            let body = format!(
            r#"#!/bin/sh
id=''
if [ "$1" = --kitchen-id ]; then id="$2"; shift 2; fi
printf '%s\n' "$*" >> {log}
case "$1" in
ls) if [ -f {engine} ]; then printf '%s\n' {on}; elif [ -e {saved} ] || [ -e "$HOME/empty-swarm" ]; then printf '%s\n' {off}; else echo '{{"operations":["resume-only","start-delivery"],"kitchens":[]}}'; fi ;;
open) case "$*" in
  *--help*) echo --no-wait ;;
  *) [ ! -e {saved} ] || exit 1; printf session-1 > {saved}; touch {engine} ;;
  esac ;;
resume-only) if [ -e "$HOME/empty-swarm" ]; then echo '{{"code":"nothing_saved"}}'; exit 0; fi; [ -e {saved} ] || exit 1; if [ -e "$HOME/resume-block" ]; then touch "$HOME/resuming"; while [ -e "$HOME/resume-block" ]; do sleep 0.02; done; fi; touch {engine}; echo '{{"code":"resumed","attempt":"a1"}}' ;;
ticket|schedule) while [ -e "$HOME/hold-$1" ]; do touch "$HOME/held"; sleep 0.02; done ;;
start-delivery) echo '{{"code":"released"}}' ;;
status) [ -f {engine} ] || exit 44; if [ -e "$HOME/blocked-supervisor" ]; then printf '%s\n' {blocked}; elif [ -f {hired} ]; then printf '%s\n' {both}; else printf '%s\n' {alone}; fi ;;
hire) case "$*" in *--help*) ;; *) touch {hired} ;; esac ;;
clock-out) rm -f {hired} ;;
suspend) [ ! -e "$HOME/ignore-suspend" ] || exit 1; if [ -e "$HOME/wait-for-independent" ]; then while [ ! -e "$HOME/independent-up" ]; do sleep 0.02; done; fi; rm -f {engine} ;;
esac
"#,
            log = path("actions"),
            engine = path("engine.started"),
            saved = path("saved.conversation"),
            hired = path("cook.started"),
            on = sh_quote(&serde_json::json!({"operations":["resume-only","start-delivery"],"kitchens":[{"id":"mine","name":"mine","cwd":target.folder,"running":true}]}).to_string()),
            off = sh_quote(&serde_json::json!({"operations":["resume-only","start-delivery"],"kitchens":[{"id":"mine","name":"mine","running":false}]}).to_string()),
            both = sh_quote(&agents(&[&sous, &cook]).to_string()),
            alone = sh_quote(&agents(&[&sous]).to_string()),
            blocked = sh_quote(&agents(&[&serde_json::json!({"name":"sous","role":"sous","state":"blocked","ready":true,"alive":true,"blocked":{"since":1,"reason":"Answer the prompt"}})]).to_string()),
        );
            let bin = dir.path().join(".local/bin");
            std::fs::create_dir_all(&bin).unwrap();
            std::fs::write(dir.path().join("kitchen"), body).unwrap();
            std::os::unix::fs::symlink(dir.path().join("kitchen"), bin.join("kitchen")).unwrap();
            // Like every fake ssh here, it names sh as the login shell: only sh and bash read the Rig's
            // .profile, which puts its fake `uname` first. With the real one a start goes through this
            // Mac's launchctl, with the account's own HOME, and never sees the files below.
            let ssh = format!(
            "#!/bin/sh\nbody=$(cat)\ncase \"$body\" in *'Only machine facts'*) printf '%s' {facts} ;; *) printf '%s' \"$body\" | HOME={home} SHELL=/bin/sh /bin/sh -s ;; esac\n",
            facts = sh_quote(&facts(true, true)),
            home = sh_quote(&dir.path().display().to_string())
        );
            for (file, text) in [
                (bin.join("node"), "#!/bin/sh\ncat >/dev/null\n"),
                (bin.join("uname"), "#!/bin/sh\necho Linux\n"),
                (dir.path().join("ssh"), ssh.as_str()),
            ] {
                std::fs::write(&file, text).unwrap();
                std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
            }
            let b = Arc::new(bridge);
            let stop = Arc::new(crate::stop::Stop::load(dir.path()));
            let run = |action| act(Arc::clone(&b), Arc::clone(&stop), target.clone(), action);
            assert_eq!(run(Action::Start).unwrap().phase, "running");
            assert!(load(&b).unwrap()[0].created_engine);
            run(Action::Disconnect).unwrap();
            assert!(!dir.path().join("engine.started").exists());
            assert!(dir.path().join("saved.conversation").exists());
            if nothing_saved {
                std::fs::remove_file(dir.path().join("saved.conversation")).unwrap();
                std::fs::write(dir.path().join("empty-swarm"), "").unwrap();
            } else {
                // A Kitchen too old to bring it back safely: the next step is one that works.
                let kitchen = dir.path().join("kitchen");
                let able = std::fs::read_to_string(&kitchen).unwrap();
                let old = able.replace(r#""resume-only","#, "");
                assert_ne!(old, able);
                std::fs::write(&kitchen, old).unwrap();
                let said = run(Action::Start).unwrap_err().to_string();
                assert!(said.contains("File a ticket from Help"), "{said}");
                assert!(!said.contains("Update Yoke"), "{said}");
                assert!(dir.path().join("saved.conversation").exists());
                std::fs::write(&kitchen, able).unwrap();
            }
            assert_eq!(run(Action::Start).unwrap().phase, "running");
            assert!(load(&b).unwrap()[0].created_engine);
            let actions = std::fs::read_to_string(dir.path().join("actions")).unwrap();
            assert_eq!(
                actions
                    .lines()
                    .filter(|line| *line == "open --detach --no-wait")
                    .count(),
                if nothing_saved { 2 } else { 1 },
                "{actions}"
            );
            assert_eq!(
                actions
                    .lines()
                    .filter(|line| line.starts_with("resume-only "))
                    .count(),
                1,
                "{actions}"
            );
            assert_eq!(
                actions
                    .lines()
                    .any(|line| line == "start-delivery a1 --kitchen-id mine"),
                !nothing_saved,
                "{actions}"
            );
            assert!(!actions.contains("--resume"), "{actions}");
            run(Action::Disconnect).unwrap();
            assert!(!dir.path().join("engine.started").exists());
            assert!(dir.path().join("saved.conversation").exists());
            if nothing_saved {
                continue;
            }
            // Cancelled in either of Start's last steps, once someone else pressed Start agents or not.
            for step in ["hold-ticket", "hold-schedule"] {
                let at = |name: &str| dir.path().join(name);
                std::fs::write(at(step), "").unwrap();
                std::thread::scope(|scope| {
                    let start = scope.spawn(|| run(Action::Start));
                    wait_until("Start is finishing up", 30, || at("held").exists());
                    if independent {
                        crate::agents_start::start(&b, &stop, &load(&b).unwrap()[0].project);
                    }
                    run(Action::Cancel).unwrap();
                    std::fs::remove_file(at(step)).unwrap();
                    let told = start.join().unwrap().is_ok();
                    let now = (told, at("engine.started").exists());
                    assert_eq!(now, (independent, independent), "{step}");
                });
                std::fs::remove_file(at("held")).unwrap();
                let again = run(Action::Cancel).unwrap().detail;
                assert_eq!(again.contains("Press Disconnect worker"), independent);
                run(Action::Disconnect).unwrap();
                // Disconnect clocks nobody out of a swarm that is already down.
                let _ = std::fs::remove_file(at("cook.started"));
            }
            let saved = std::fs::read(dir.path().join("saved.conversation")).unwrap();
            std::fs::write(dir.path().join("resume-block"), "").unwrap();
            let project = independent.then(|| {
                let project = b
                    .store()
                    .add_project(
                        "Saved worker",
                        &target.folder,
                        KitchenRef {
                            host: target.host.clone(),
                            name: "mine".into(),
                        },
                    )
                    .unwrap();
                std::fs::write(dir.path().join("wait-for-independent"), "").unwrap();
                project
            });
            std::thread::scope(|scope| {
                let start = scope.spawn(|| run(Action::Start));
                let deadline = std::time::Instant::now() + Duration::from_secs(20);
                while !dir.path().join("resuming").exists() && std::time::Instant::now() < deadline
                {
                    std::thread::sleep(Duration::from_millis(10));
                }
                let entered = dir.path().join("resuming").exists();
                let other = project.as_ref().map(|p| {
                    let other = scope.spawn(|| crate::agents_start::press(&b, &stop, &p.id));
                    wait_until("both reconnect and Start agents joined", 20, || {
                        crate::agents_start::participants(&b, &p.kitchen) == 2
                    });
                    other
                });
                let cancelled = run(Action::Cancel);
                std::fs::remove_file(dir.path().join("resume-block")).unwrap();
                if let Some(other) = other {
                    let answer = other.join().unwrap();
                    let running = dir.path().join("engine.started").exists();
                    // Even the broken cleanup waits for the independent press to finish, so
                    // this exercises suspension after success rather than a lucky retry.
                    std::fs::write(dir.path().join("independent-up"), "").unwrap();
                    assert_eq!(
                        answer,
                        crate::agents_start::Started::Up {
                            attempt: Some("a1".into())
                        }
                    );
                    assert!(running, "Start agents really brought the supervisor back");
                }
                assert!(start.join().unwrap().is_err());
                assert!(entered);
                assert!(cancelled.is_ok());
            });
            if independent {
                assert!(
                    dir.path().join("engine.started").exists(),
                    "worker cancellation must not suspend the independent successful start"
                );
                assert_eq!(
                    std::fs::read(dir.path().join("saved.conversation")).unwrap(),
                    saved
                );
                continue;
            }
            assert!(!dir.path().join("engine.started").exists());
            std::fs::write(dir.path().join("blocked-supervisor"), "").unwrap();
            assert!(run(Action::Start).is_err());
            assert!(
                !dir.path().join("engine.started").exists(),
                "a failed resumed supervisor is suspended again"
            );
            std::fs::write(dir.path().join("ignore-suspend"), "").unwrap();
            assert!(run(Action::Start).is_err());
            assert!(
                dir.path().join("engine.started").exists(),
                "the simulated cleanup failure leaves it running"
            );
            assert!(
                run(Action::Start).is_err(),
                "a retry must not hire into that blocked supervisor"
            );
            let actions = std::fs::read_to_string(dir.path().join("actions")).unwrap();
            assert_eq!(
                actions
                    .lines()
                    .filter(|line| line.starts_with("hire ") && !line.contains("--help"))
                    .count(),
                4,
                "{actions}"
            );
            assert_eq!(
                std::fs::read(dir.path().join("saved.conversation")).unwrap(),
                saved
            );
        }
    }
    /// SSH drops right after `kitchen open` runs, before Yoke learns the new engine's id. After
    /// reconnecting, undo suspends exactly that engine and retry resumes it; engines that
    /// existed before, or appeared later in the same folder, are never touched.
    #[test]
    fn a_lost_open_confirmation_is_undone_or_retried_from_the_workers_receipt() {
        use std::os::unix::fs::PermissionsExt;
        for mode in ["undo", "retry"] {
            let crate::bridge::tests::Rig { dir, bridge } = crate::bridge::tests::Rig::new();
            let folder = dir.path().join("project");
            std::fs::create_dir(&folder).unwrap();
            let target = Target {
                host: "box".into(),
                folder: folder.display().to_string(),
                name: "New worker".into(),
                signin_code: None,
            };
            let path = |name: &str| sh_quote(&dir.path().join(name).display().to_string());
            let k = |id: &str, running: bool, cwd: &str| {
                serde_json::json!({"id":id,"name":id,"cwd":cwd,"running":running}).to_string()
            };
            let f = target.folder.as_str();
            let status = serde_json::json!({"kitchen_id":"new","agents":[{"name":"sous","role":"sous","state":"idle","backend":"claude","ready":true,"alive":true},{"name":target.cook(),"role":"eng","state":"idle","backend":"codex"}]}).to_string();
            let empty = serde_json::json!({"kitchen_id":"new","agents":[{"name":"sous","role":"sous","state":"idle","backend":"claude","ready":true,"alive":true}]}).to_string();
            let body = format!(
                r#"#!/bin/sh
id=''
if [ "$1" = --kitchen-id ]; then id="$2"; shift 2; fi
printf '%s %s\n' "$1" "$id" >> {log}
case "$1" in
ls) printf '{{"operations":["resume-only","start-delivery"],"kitchens":[%s' {other}
   if [ -f {late} ]; then printf ',%s' {late_k}; fi
   if [ -f {engine} ]; then printf ',%s' {new_on}; elif [ -f {registered} ]; then printf ',%s' {new_off}; fi
   printf ']}}\n' ;;
open) touch {registered} {engine} ;;
resume-only) touch {engine}; echo '{{"code":"resumed","attempt":"a1"}}' ;;
start-delivery) echo '{{"code":"released"}}' ;;
status) [ -f {engine} ] || exit 44; if [ -f {cook} ]; then printf '%s\n' {status}; else printf '%s\n' {empty}; fi ;;
hire) touch {cook} ;;
clock-out) rm -f {cook} ;;
suspend) [ "$id" = new ] && rm -f {engine} ;;
esac
"#,
                log = path("actions"),
                late = path("late.started"),
                engine = path("engine.started"),
                registered = path("engine.registered"),
                cook = path("cook.started"),
                other = sh_quote(&k("other", true, "/untouched")),
                late_k = sh_quote(&k("late", true, f)),
                new_on = sh_quote(&k("new", true, f)),
                new_off = sh_quote(&k("new", false, f)),
                status = sh_quote(&status),
                empty = sh_quote(&empty),
            );
            std::fs::write(dir.path().join("kitchen"), body).unwrap();
            let bin = dir.path().join(".local/bin");
            std::fs::create_dir_all(&bin).unwrap();
            std::os::unix::fs::symlink(dir.path().join("kitchen"), bin.join("kitchen")).unwrap();
            std::fs::write(bin.join("node"), "#!/bin/sh\ncat >/dev/null\n").unwrap();
            std::fs::set_permissions(bin.join("node"), std::fs::Permissions::from_mode(0o755))
                .unwrap();
            // While `drop` exists, the open runs on the worker but its reply never arrives and the
            // Mac stays unreachable until `down` is removed.
            let ssh = format!(
                "#!/bin/sh\n[ ! -f {down} ] || exit 255\nbody=$(cat)\ncase \"$body\" in *'Only machine facts'*) printf '%s' {facts} ;; *'kitchen open'*) if [ -f {drop} ]; then printf '%s' \"$body\" | HOME={home} SHELL=/bin/sh /bin/sh -s >/dev/null 2>&1; touch {down}; exit 255; fi; printf '%s' \"$body\" | HOME={home} SHELL=/bin/sh /bin/sh -s ;; *) printf '%s' \"$body\" | HOME={home} SHELL=/bin/sh /bin/sh -s ;; esac\n",
                down = path("down"),
                drop = path("drop"),
                facts = sh_quote(&facts(true, true)),
                home = sh_quote(&dir.path().display().to_string())
            );
            std::fs::write(dir.path().join("ssh"), ssh).unwrap();
            std::fs::set_permissions(
                dir.path().join("ssh"),
                std::fs::Permissions::from_mode(0o755),
            )
            .unwrap();
            std::fs::write(dir.path().join("drop"), "").unwrap();
            let b = Arc::new(bridge);
            let stop = Arc::new(crate::stop::Stop::load(dir.path()));
            let run = |action| act(Arc::clone(&b), Arc::clone(&stop), target.clone(), action);
            assert!(run(Action::Start).is_err());
            assert!(dir.path().join("engine.started").exists());
            assert!(cleanup_detail(&b, &target).is_some());
            std::fs::remove_file(dir.path().join("drop")).unwrap();
            std::fs::remove_file(dir.path().join("down")).unwrap();
            if mode == "undo" {
                std::fs::write(dir.path().join("late.started"), "").unwrap();
                run(Action::Disconnect).unwrap();
                assert!(!dir.path().join("engine.started").exists());
                assert!(cleanup_detail(&b, &target).is_none());
            } else {
                assert_eq!(run(Action::Start).unwrap().phase, "running");
                assert!(load(&b).unwrap()[0].created_engine);
                assert_eq!(load(&b).unwrap()[0].kitchen, "new");
            }
            let actions = std::fs::read_to_string(dir.path().join("actions")).unwrap();
            assert!(actions.lines().any(|l| l == "suspend new"), "{actions}");
            assert!(
                !actions
                    .lines()
                    .any(|l| l.ends_with(" other") || l.ends_with(" late")),
                "{actions}"
            );
        }
    }
    #[test]
    fn a_start_cancelled_while_waiting_settles_a_receiptless_open_from_the_folders_engines() {
        use std::os::unix::fs::PermissionsExt;
        // `makes`: whether the open made an engine; without one, nothing is suspended and the
        // folder is left for cleanup to check.
        for makes in [true, false] {
            let crate::bridge::tests::Rig { dir, bridge } = crate::bridge::tests::Rig::new();
            let folder = dir.path().join("project");
            std::fs::create_dir(&folder).unwrap();
            let target = Target {
                host: "box".into(),
                folder: folder.display().to_string(),
                name: "Receiptless worker".into(),
                signin_code: None,
            };
            let path = |name: &str| sh_quote(&dir.path().join(name).display().to_string());
            let k = |id: &str, running: bool, cwd: &str| {
                serde_json::json!({"id":id,"name":id,"cwd":cwd,"running":running}).to_string()
            };
            // The open makes engine `new`, which `ls` lists but never as running, so Start waits
            // for it; `status` always fails, so the start receipt names no engine.
            let body = format!(
                r#"#!/bin/sh
id=''
if [ "$1" = --kitchen-id ]; then id="$2"; shift 2; fi
printf '%s %s\n' "$1" "$id" >> {log}
case "$1" in
ls) printf '{{"kitchens":[%s' {other}
   if [ -f {engine} ]; then printf ',%s' {new_off}; fi
   printf ']}}\n' ;;
open) {open} ;;
status) exit 44 ;;
suspend) [ "$id" = new ] && rm -f {engine} ;;
esac
"#,
                open = if makes {
                    format!("touch {}", path("engine.started"))
                } else {
                    ":".into()
                },
                log = path("actions"),
                engine = path("engine.started"),
                other = sh_quote(&k("other", true, "/untouched")),
                new_off = sh_quote(&k("new", false, &target.folder)),
            );
            std::fs::write(dir.path().join("kitchen"), body).unwrap();
            let bin = dir.path().join(".local/bin");
            std::fs::create_dir_all(&bin).unwrap();
            std::os::unix::fs::symlink(dir.path().join("kitchen"), bin.join("kitchen")).unwrap();
            std::fs::write(bin.join("node"), "#!/bin/sh\ncat >/dev/null\n").unwrap();
            std::fs::set_permissions(bin.join("node"), std::fs::Permissions::from_mode(0o755))
                .unwrap();
            let ssh = format!(
                "#!/bin/sh\nbody=$(cat)\ncase \"$body\" in *'Only machine facts'*) printf '%s' {facts} ;; *) printf '%s' \"$body\" | HOME={home} SHELL=/bin/sh /bin/sh -s ;; esac\n",
                facts = sh_quote(&facts(true, true)),
                home = sh_quote(&dir.path().display().to_string())
            );
            std::fs::write(dir.path().join("ssh"), ssh).unwrap();
            std::fs::set_permissions(
                dir.path().join("ssh"),
                std::fs::Permissions::from_mode(0o755),
            )
            .unwrap();
            let b = Arc::new(bridge);
            let stop = Arc::new(crate::stop::Stop::load(dir.path()));
            let start = {
                let (b, stop, target) = (Arc::clone(&b), Arc::clone(&stop), target.clone());
                std::thread::spawn(move || act(b, stop, target, Action::Start))
            };
            // Cancel once Start is listing engines after its open, inside the wait.
            let actions = dir.path().join("actions");
            let waiting = || {
                std::fs::read_to_string(&actions).is_ok_and(|a| {
                    a.split_once("open ").is_some_and(|(_, after)| {
                        after.lines().filter(|l| l.starts_with("ls ")).count() >= 2
                    })
                })
            };
            let deadline = std::time::Instant::now() + Duration::from_secs(60);
            while !waiting() {
                assert!(
                    std::time::Instant::now() < deadline,
                    "Start never reached its wait"
                );
                std::thread::sleep(Duration::from_millis(20));
            }
            act(
                Arc::clone(&b),
                Arc::clone(&stop),
                target.clone(),
                Action::Cancel,
            )
            .unwrap();
            assert!(start.join().unwrap().is_err());
            let actions = std::fs::read_to_string(&actions).unwrap();
            if makes {
                assert!(actions.lines().any(|l| l == "suspend new"), "{actions}");
                assert!(!dir.path().join("engine.started").exists());
            } else {
                assert!(
                    !actions.lines().any(|l| l.starts_with("suspend ")),
                    "{actions}"
                );
                assert!(cleanup_detail(&b, &target).is_some());
            }
            assert!(!actions.lines().any(|l| l.ends_with(" other")), "{actions}");
        }
    }
    #[test]
    fn private_node_probe_uses_the_worker_copy_ahead_of_an_existing_node() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join(".local/bin");
        let private = dir.path().join(".local/share/yoke-worker/node/bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::create_dir_all(&private).unwrap();
        let write = |path: &std::path::Path, text: &str| {
            std::fs::write(path, text).unwrap();
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
        };
        let old = "#!/bin/sh\ntouch \"$HOME/old-node-used\"\nexit 1\n";
        write(&bin.join("node"), old);
        write(
            &private.join("node"),
            "#!/bin/sh\ntouch \"$HOME/private-node-used\"\nexit 0\n",
        );
        for tool in ["codex", "rustc", "kitchen", "tmux"] {
            write(&bin.join(tool), "#!/bin/sh\nexit 0\n");
        }
        write(
            &bin.join("claude"),
            "#!/bin/sh\nprintf '%s\\n' '{\"loggedIn\":true}'\n",
        );
        let mut t = target();
        t.folder = dir.path().display().to_string();
        let out = std::process::Command::new("/bin/sh")
            .args(["-c", &script(&t, PROBE)])
            .env_clear()
            .env("HOME", dir.path())
            .env("PATH", "/usr/bin:/bin")
            .output()
            .unwrap();
        assert!(out.status.success());
        assert!(String::from_utf8_lossy(&out.stdout).contains("\nnode=1\n"));
        assert!(dir.path().join("private-node-used").exists());
        assert!(!dir.path().join("old-node-used").exists());
        assert_eq!(std::fs::read_to_string(bin.join("node")).unwrap(), old);
    }
    /// A fake worker Mac whose `kitchen ls` lists one engine at the project folder (running per
    /// `states`, one entry per call, the last repeating; empty lists none) and whose own Claude
    /// is signed out while Codex is signed in.
    fn reuse_rig(
        states: &[bool],
    ) -> (
        tempfile::TempDir,
        Arc<KitchenBridge>,
        Arc<crate::stop::Stop>,
        Target,
        std::path::PathBuf,
    ) {
        use std::os::unix::fs::PermissionsExt;
        let crate::bridge::tests::Rig { dir, bridge } = crate::bridge::tests::Rig::new();
        let folder = dir.path().join("project");
        std::fs::create_dir(&folder).unwrap();
        let target = Target {
            host: "box".into(),
            folder: folder.display().to_string(),
            name: "Worker".into(),
            signin_code: None,
        };
        let cook = target.cook();
        let marker = dir.path().join("worker.started");
        let log = dir.path().join("worker.actions");
        let calls = dir.path().join("ls.calls");
        let status=serde_json::json!({"kitchen_id":"i1","agents":[{"name":"sous","role":"sous","state":"idle","ready":true,"alive":true},{"name":cook,"role":"eng","state":"idle","backend":"codex"}]}).to_string();
        let listing = |running: bool| {
            serde_json::json!({"kitchens":[{"id":"i1","name":"chef","cwd":target.folder,"running":running}]}).to_string()
        };
        let mut ls = String::from(
            "n=$(( $(wc -l < \"$calls\" 2>/dev/null || echo 0) ))\necho >> \"$calls\"\ncase $n in\n",
        );
        if states.is_empty() {
            ls.push_str("*) echo '{\"kitchens\":[]}' ;;\n");
        }
        for (i, running) in states.iter().enumerate() {
            let pattern = if i + 1 == states.len() {
                "*".to_string()
            } else {
                i.to_string()
            };
            ls.push_str(&format!(
                "{pattern}) printf '%s\\n' {} ;;\n",
                sh_quote(&listing(*running))
            ));
        }
        ls.push_str("esac\n");
        let body=format!("#!/bin/sh\ncalls={calls}\n[ \"$1\" != --kitchen-id ] || shift 2\nprintf '%s\\n' \"$1\" >> {log}\ncase \"$1\" in\nls) {ls} ;;\nstatus) if [ -f {marker} ]; then printf '%s\\n' {status}; else printf '%s\\n' '{{\"kitchen_id\":\"i1\",\"agents\":[{{\"name\":\"sous\",\"role\":\"sous\",\"state\":\"idle\",\"ready\":true,\"alive\":true}}]}}'; fi ;;\nhire) touch {marker} ;;\nclock-out) rm -f {marker} ;;\nesac\n",calls=sh_quote(&calls.display().to_string()),log=sh_quote(&log.display().to_string()),marker=sh_quote(&marker.display().to_string()),status=sh_quote(&status));
        std::fs::write(dir.path().join("kitchen"), body).unwrap();
        let bin = dir.path().join(".local/bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::os::unix::fs::symlink(dir.path().join("kitchen"), bin.join("kitchen")).unwrap();
        let facts = facts(true, true).replace("supervisor_signed_in=1", "supervisor_signed_in=0");
        let ssh=format!("#!/bin/sh\nbody=$(cat)\ncase \"$body\" in *'Only machine facts'*) printf '%s' {facts} ;; *) printf '%s' \"$body\" | HOME={home} SHELL=/bin/sh /bin/sh -s ;; esac\n",facts=sh_quote(&facts),home=sh_quote(&dir.path().display().to_string()));
        std::fs::write(dir.path().join("ssh"), ssh).unwrap();
        std::fs::set_permissions(
            dir.path().join("ssh"),
            std::fs::Permissions::from_mode(0o755),
        )
        .unwrap();
        let stop = Arc::new(crate::stop::Stop::load(dir.path()));
        (dir, Arc::new(bridge), stop, target, log)
    }
    /// Pressed twice while Start, its worker confirmed, still tells the Concierge or adds the idle
    /// check, Cancel ends a swarm this Start opened and leaves one that ran before.
    #[test]
    fn a_cancel_while_start_finishes_up_stops_the_worker_or_says_it_runs() {
        let cases = ["ticket", "schedule"].map(|step| [(step, false), (step, true)]);
        for (step, ran) in cases.into_iter().flatten() {
            let (dir, b, stop, target, _) = reuse_rig(&[true]);
            let at = |name: &str| dir.path().join(name);
            let edit = |name: &str, from: &str, to: &str| {
                let text = std::fs::read_to_string(at(name)).unwrap();
                std::fs::write(at(name), text.replacen(from, to, 1)).unwrap();
            };
            edit("ssh", "supervisor_signed_in=0", "supervisor_signed_in=1");
            std::fs::copy(at("ssh"), at(".local/bin/node")).unwrap();
            std::fs::write(at(".local/bin/node"), "#!/bin/sh\ncat >/dev/null\n").unwrap();
            edit("kitchen", "\nls) ", &format!("\nopen) touch ~/engine ;;\nsuspend) rm ~/engine ;;\n{step}) touch ~/held; while [ ! -e ~/go ]; do sleep 0.02; done ;;\nls) [ -e ~/engine ] || {{ echo '{{\"kitchens\":[]}}'; exit; }}; "));
            if ran {
                std::fs::write(at("engine"), "").unwrap();
            }
            let run = |action| act(Arc::clone(&b), Arc::clone(&stop), target.clone(), action);
            std::thread::scope(|scope| {
                let start = scope.spawn(|| run(Action::Start));
                wait_until("Start is finishing up", 30, || at("held").exists());
                let [first, second] = [(); 2].map(|()| run(Action::Cancel));
                std::fs::write(at("go"), "").unwrap();
                let started = start.join().unwrap().is_ok();
                let said = [first, second, run(Action::Cancel)];
                let told = said.map(|c| c.unwrap().detail.contains("Press Disconnect worker"));
                let now = (started, at("engine").exists(), told);
                assert_eq!(now, (ran, ran, [ran; 3]), "{step}, ran before: {ran}");
            });
            let _ = run(Action::Disconnect);
            assert_eq!(run(Action::Cancel).unwrap().phase, "blocked");
        }
    }
    /// `reuse_rig` with a swarm (running or not) in another folder than the one being set up, tools
    /// that work but aren't Yoke's latest, and an `install.sh` that only leaves its stamp.
    fn old_tools_rig(
        running: bool,
    ) -> (
        tempfile::TempDir,
        Arc<KitchenBridge>,
        Arc<crate::stop::Stop>,
        Target,
    ) {
        let (dir, bridge, stop, mut target, _) = reuse_rig(&[running]);
        let folder = dir.path().join("second");
        std::fs::create_dir(&folder).unwrap();
        target.folder = folder.display().to_string();
        let home = sh_quote(&dir.path().display().to_string());
        let old = sh_quote(&facts(true, true).replace("latest=1\n", ""));
        let ssh = format!("#!/bin/sh\nbody=$(cat)\ncase \"$body\" in\n*'Only machine facts'*) printf '%s' {old}; [ ! -f {home}/installed ] || echo latest=1 ;;\n*YOKE_ARTIFACT*) echo sent >> {home}/artifacts; exit 1 ;;\n*bd_version=*) touch {home}/installed ;;\n*) printf '%s' \"$body\" | HOME={home} SHELL=/bin/sh /bin/sh -s ;;\nesac\n");
        std::fs::write(dir.path().join("ssh"), ssh).unwrap();
        (dir, bridge, stop, target)
    }
    #[test]
    fn setting_up_a_second_folder_keeps_the_engine_the_first_ones_swarm_runs_on() {
        let (dir, bridge, stop, target) = old_tools_rig(true);
        let act = |action| {
            act(
                Arc::clone(&bridge),
                Arc::clone(&stop),
                target.clone(),
                action,
            )
        };
        assert_eq!(act(Action::Check).unwrap().phase, "missing");
        // Replacing the engine would send it first, and this Mac refuses it.
        assert_eq!(act(Action::Install).unwrap().phase, "ready");
        assert!(dir.path().join("installed").exists());
        assert!(!dir.path().join("artifacts").exists());
    }
    #[test]
    fn a_folder_yoke_already_connected_isnt_asked_to_install_again() {
        let (_dir, bridge, stop, target) = old_tools_rig(false);
        let check = || {
            act(
                Arc::clone(&bridge),
                Arc::clone(&stop),
                target.clone(),
                Action::Check,
            )
            .unwrap()
            .phase
        };
        assert_eq!(check(), "missing");
        let connection = |folder: &str| Connection {
            host: target.host.clone(),
            folder: folder.into(),
            project: "p".into(),
            cook: target.cook(),
            kitchen: "i1".into(),
            created_project: false,
            created_engine: false,
        };
        save(&bridge, &[connection("/another")]).unwrap();
        assert_eq!(check(), "missing");
        save(&bridge, &[connection(&target.folder)]).unwrap();
        assert_eq!(check(), "ready");
    }
    #[test]
    fn a_running_engine_is_reused_without_a_second_claude_signin() {
        let (_dir, bridge, stop, target, log) = reuse_rig(&[true]);
        let check = act(
            Arc::clone(&bridge),
            Arc::clone(&stop),
            target.clone(),
            Action::Check,
        )
        .unwrap();
        assert_eq!((check.phase, check.provider), ("ready", "codex"));
        let started = act(bridge, stop, target, Action::Start).unwrap();
        assert_eq!(started.phase, "running");
        let actions = std::fs::read_to_string(&log).unwrap();
        assert!(actions.lines().any(|l| l == "hire"), "{actions}");
        assert!(!actions.lines().any(|l| l == "open"), "{actions}");
    }
    /// Start hires with the kitchen the app lists swarms with, even when the worker's own copy,
    /// first on the scripts' PATH, is another one. That copy is only asked its version.
    #[test]
    fn start_hires_through_the_kitchen_the_app_lists_with() {
        use std::os::unix::fs::PermissionsExt;
        let (dir, bridge, stop, target, log) = reuse_rig(&[true]);
        let own = dir.path().join(".local/share/yoke-worker/bin");
        std::fs::create_dir_all(&own).unwrap();
        let wrong = format!(
            "#!/bin/sh
[ \"$1\" = --version ] || echo wrong-kitchen >> {}
",
            sh_quote(&log.display().to_string())
        );
        std::fs::write(own.join("kitchen"), wrong).unwrap();
        std::fs::set_permissions(own.join("kitchen"), std::fs::Permissions::from_mode(0o755))
            .unwrap();
        act(
            Arc::clone(&bridge),
            Arc::clone(&stop),
            target.clone(),
            Action::Check,
        )
        .unwrap();
        assert_eq!(
            act(bridge, stop, target, Action::Start).unwrap().phase,
            "running"
        );
        let actions = std::fs::read_to_string(&log).unwrap();
        assert!(actions.lines().any(|l| l == "hire"), "{actions}");
        assert!(!actions.contains("wrong-kitchen"), "{actions}");
    }
    /// Once setup has put Yoke's own kitchen shim in place, the app finds it first and Start hires
    /// through it, not the one on the login path; looking the tools up again keeps it.
    #[test]
    fn start_hires_through_yokes_own_kitchen_once_setup_installed_it() {
        use std::os::unix::fs::PermissionsExt;
        let (dir, bridge, stop, target, log) = reuse_rig(&[true]);
        let found = bridge.tools(&target.host).unwrap().kitchen.unwrap();
        let shim = dir.path().join(".local/share/yoke-worker/shim/kitchen");
        std::fs::create_dir_all(shim.parent().unwrap()).unwrap();
        // The binary the shim runs; without it the lookup goes back to the login path.
        let bin = dir.path().join(".local/share/yoke-worker/bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::os::unix::fs::symlink(&found, bin.join("kitchen")).unwrap();
        std::fs::write(
            &shim,
            format!(
                "#!/bin/sh\necho own >> {}\nexec {} \"$@\"\n",
                sh_quote(&log.display().to_string()),
                sh_quote(&found)
            ),
        )
        .unwrap();
        std::fs::set_permissions(&shim, std::fs::Permissions::from_mode(0o755)).unwrap();
        // What setup's `use_kitchen` does once the shim is in place.
        bridge.forget_tools(&target.host).unwrap();
        let own = shim.display().to_string();
        assert_eq!(
            bridge.tools(&target.host).unwrap().kitchen.as_deref(),
            Some(own.as_str())
        );
        // Another tool going stale drops the whole cache; the next lookup still finds Yoke's.
        bridge.forget_tools(&target.host).unwrap();
        assert_eq!(
            bridge.tools(&target.host).unwrap().kitchen.as_deref(),
            Some(own.as_str())
        );
        // A shim whose binary is gone isn't used: the login path's kitchen is found instead.
        std::fs::remove_file(bin.join("kitchen")).unwrap();
        bridge.forget_tools(&target.host).unwrap();
        assert_ne!(
            bridge.tools(&target.host).unwrap().kitchen.as_deref(),
            Some(own.as_str())
        );
        std::os::unix::fs::symlink(&found, bin.join("kitchen")).unwrap();
        bridge.forget_tools(&target.host).unwrap();
        act(
            Arc::clone(&bridge),
            Arc::clone(&stop),
            target.clone(),
            Action::Check,
        )
        .unwrap();
        assert_eq!(
            act(bridge, stop, target, Action::Start).unwrap().phase,
            "running"
        );
        let actions = std::fs::read_to_string(&log).unwrap();
        let lines: Vec<_> = actions.lines().collect();
        let hire = lines.iter().position(|l| *l == "hire").expect("hired");
        assert!(lines[..hire].contains(&"own"), "{actions}");
    }
    #[test]
    fn without_a_running_engine_the_supervisor_still_signs_in_to_claude() {
        for states in [&[][..], &[false][..]] {
            let (_dir, bridge, stop, target, log) = reuse_rig(states);
            let check = act(
                Arc::clone(&bridge),
                Arc::clone(&stop),
                target.clone(),
                Action::Check,
            )
            .unwrap();
            assert_eq!((check.phase, check.provider), ("signin", "claude"));
            let start = act(bridge, stop, target, Action::Start).unwrap();
            assert_eq!(start.phase, "signin");
            let actions = std::fs::read_to_string(&log).unwrap_or_default();
            assert!(
                !actions.lines().any(|l| l == "open" || l == "hire"),
                "{actions}"
            );
        }
    }
    #[test]
    fn an_unreadable_engine_list_still_asks_for_claude() {
        let (dir, bridge, stop, target, _log) = reuse_rig(&[true]);
        let kitchen = dir.path().join("kitchen");
        let body = std::fs::read_to_string(&kitchen).unwrap().replacen(
            "ls) ",
            "ls) exit 3 ;;\nnever) ",
            1,
        );
        std::fs::write(&kitchen, body).unwrap();
        let check = act(bridge, stop, target, Action::Check).unwrap();
        assert_eq!((check.phase, check.provider), ("signin", "claude"));
    }
    #[test]
    fn a_start_that_an_old_kitchen_refuses_names_the_step_and_why() {
        let (dir, bridge, stop, target, log) = reuse_rig(&[true]);
        let kitchen = dir.path().join("kitchen");
        let body = std::fs::read_to_string(&kitchen).unwrap().replacen(
            "ls) ",
            "ls) echo \"kitchen: error: argument command: invalid choice: 'ls'\" >&2; exit 2 ;;\nnever) ",
            1,
        );
        std::fs::write(&kitchen, body).unwrap();
        let ssh = dir.path().join("ssh");
        let signed_in = std::fs::read_to_string(&ssh)
            .unwrap()
            .replace("supervisor_signed_in=0", "supervisor_signed_in=1");
        std::fs::write(&ssh, signed_in).unwrap();
        let error = act(bridge, stop, target, Action::Start).unwrap_err();
        assert!(matches!(error, BridgeError::Refused(_)), "{error:?}");
        assert_eq!(
            error.to_string(),
            "Start stopped while listing the swarms on that Mac. That Mac's kitchen command is an old version Yoke can't use."
        );
        let actions = std::fs::read_to_string(&log).unwrap_or_default();
        assert!(
            !actions.lines().any(|l| l == "open" || l == "hire"),
            "{actions}"
        );
    }
    #[test]
    fn start_keeps_its_own_refusals_and_names_the_step_of_any_other_failure() {
        let worded = at_step(
            "opening the swarm supervisor",
            failed("Worker setup stopped."),
        );
        assert_eq!(worded.to_string(), "Worker setup stopped.");
        let timed_out = at_step(
            "opening the swarm supervisor",
            BridgeError::Timeout("raw output".into()),
        );
        assert_eq!(
            timed_out.to_string(),
            "Start stopped while opening the swarm supervisor. That Mac didn't answer in time."
        );
        let other = at_step(
            "adding the project to Yoke",
            BridgeError::Store("raw".into()),
        );
        assert_eq!(
            other.to_string(),
            "Start stopped while adding the project to Yoke."
        );
        assert!(!outdated_kitchen("kitchen status on box: agent not found"));
        assert!(!outdated_kitchen("worker said: invalid choice: 'ls'"));
        let recorded = at_step(
            "starting the Codex worker",
            BridgeError::Timeout("raw".into()),
        );
        assert_eq!(
            recorded.to_string(),
            "Start stopped while starting the Codex worker. That Mac didn't answer in time. Its connection is recorded; retry or disconnect it."
        );
        let unconfirmed = at_step(
            "starting the Codex worker",
            BridgeError::Unconfirmed("x".into()),
        );
        assert!(matches!(unconfirmed, BridgeError::Unconfirmed(_)));
    }
    #[test]
    fn a_supervisor_profile_that_cant_be_prepared_is_named_as_that_step() {
        let (dir, bridge, stop, target, log) = reuse_rig(&[]);
        let ssh = dir.path().join("ssh");
        let rig = std::fs::read_to_string(&ssh)
            .unwrap()
            .replace("supervisor_signed_in=0", "supervisor_signed_in=1")
            .replacen(
                "case \"$body\" in ",
                "case \"$body\" in *'Trust only the selected project'*) exit 255 ;; ",
                1,
            );
        std::fs::write(&ssh, rig).unwrap();
        let error = act(bridge, stop, target, Action::Start).unwrap_err();
        assert!(matches!(error, BridgeError::Refused(_)), "{error:?}");
        assert!(
            error
                .to_string()
                .starts_with("Start stopped while preparing the supervisor's profile."),
            "{error}"
        );
        let actions = std::fs::read_to_string(&log).unwrap_or_default();
        assert!(
            !actions.lines().any(|l| l == "open" || l == "hire"),
            "{actions}"
        );
    }
    #[test]
    fn a_saved_project_engine_from_another_folder_is_reused() {
        let (dir, bridge, stop, target, log) = reuse_rig(&[true]);
        let kitchen = dir.path().join("kitchen");
        let body = std::fs::read_to_string(&kitchen).unwrap().replace(
            &format!("\"cwd\":\"{}\"", target.folder),
            "\"cwd\":\"/elsewhere\"",
        );
        std::fs::write(&kitchen, body).unwrap();
        let unsaved = act(
            Arc::clone(&bridge),
            Arc::clone(&stop),
            target.clone(),
            Action::Check,
        )
        .unwrap();
        assert_eq!(unsaved.provider, "claude");
        bridge
            .store()
            .add_project(
                "Worker",
                &target.folder,
                KitchenRef {
                    host: "box".into(),
                    name: "chef".into(),
                },
            )
            .unwrap();
        let check = act(
            Arc::clone(&bridge),
            Arc::clone(&stop),
            target.clone(),
            Action::Check,
        )
        .unwrap();
        assert_eq!((check.phase, check.provider), ("ready", "codex"));
        assert_eq!(
            act(bridge, stop, target, Action::Start).unwrap().phase,
            "running"
        );
        let actions = std::fs::read_to_string(&log).unwrap();
        assert!(!actions.lines().any(|l| l == "open"), "{actions}");
    }
    #[test]
    fn a_new_worker_mac_cant_be_named_help_and_one_already_named_it_starts_again() {
        for name in ["help", "Help"] {
            let (_dir, bridge, stop, mut target, log) = reuse_rig(&[true]);
            target.name = name.into();
            let e = act(
                Arc::clone(&bridge),
                Arc::clone(&stop),
                target.clone(),
                Action::Start,
            )
            .unwrap_err();
            assert_eq!(
                e.to_string(),
                format!("{name} is used by Yoke's Help: choose another name.")
            );
            let actions = std::fs::read_to_string(&log).unwrap_or_default();
            assert!(!actions.lines().any(|l| l == "hire"), "{actions}");
            target.name = "helper".into();
            act(
                Arc::clone(&bridge),
                Arc::clone(&stop),
                target.clone(),
                Action::Start,
            )
            .unwrap();
            // As a Mac saved before the name was kept for Help.
            let mut saved = bridge.store().load_projects().unwrap().unwrap();
            saved[0].name = name.into();
            bridge.store().save_projects(&saved).unwrap();
            target.name = name.into();
            assert_eq!(
                act(bridge, stop, target, Action::Start).unwrap().phase,
                "running"
            );
        }
    }
    #[test]
    fn an_engine_that_stops_before_start_is_not_reopened_without_claude() {
        let (_dir, bridge, stop, target, log) = reuse_rig(&[true, false]);
        remember_engine(&bridge, &target, "i1").unwrap();
        let error = act(bridge, stop, target, Action::Start)
            .unwrap_err()
            .to_string();
        assert!(error.contains("sign in to Claude"), "{error}");
        let actions = std::fs::read_to_string(&log).unwrap_or_default();
        assert!(
            !actions.lines().any(|l| l == "open" || l == "hire"),
            "{actions}"
        );
    }
    #[test]
    fn cleanup_names_a_saved_project_engine_by_what_its_folder_is_known_to_be() {
        for known in [true, false] {
            let crate::bridge::tests::Rig { dir, bridge } = crate::bridge::tests::Rig::new();
            if !known {
                let kitchen = dir.path().join("kitchen");
                let body = std::fs::read_to_string(&kitchen).unwrap();
                assert!(body.contains(r#""cwd":"/work/chef","#));
                std::fs::write(&kitchen, body.replace(r#""cwd":"/work/chef","#, "")).unwrap();
            }
            let folder = dir.path().join("project");
            std::fs::create_dir(&folder).unwrap();
            let t = Target {
                host: "box".into(),
                folder: folder.display().to_string(),
                name: "Worker".into(),
                signin_code: None,
            };
            bridge
                .store()
                .add_project(
                    "Worker",
                    &t.folder,
                    KitchenRef {
                        host: "box".into(),
                        name: "chef".into(),
                    },
                )
                .unwrap();
            cleanup_note(&bridge, &t, None);
            let bridge = Arc::new(bridge);
            let error = act(
                Arc::clone(&bridge),
                Arc::new(crate::stop::Stop::load(dir.path())),
                t.clone(),
                Action::Disconnect,
            )
            .unwrap_err()
            .to_string();
            let expected = if known {
                "running from another folder"
            } else {
                "still running on that Mac"
            };
            assert!(error.contains(expected), "{error}");
            assert!(!error.contains("in that folder"), "{error}");
            assert!(cleanup_detail(&bridge, &t).is_some());
        }
    }
    #[test]
    fn cleanup_review_stale_history_must_not_hide_a_newer_running_engine() {
        let crate::bridge::tests::Rig { dir, bridge } = crate::bridge::tests::Rig::new();
        let t = Target {
            host: "box".into(),
            folder: "/work/chef".into(),
            name: "Worker".into(),
            signin_code: None,
        };
        remember_engine(&bridge, &t, "i0").unwrap();
        remember_engine(&bridge, &t, "i1").unwrap();
        let result = act(
            Arc::new(bridge),
            Arc::new(crate::stop::Stop::load(dir.path())),
            t,
            Action::Disconnect,
        );
        assert!(result
            .unwrap_err()
            .to_string()
            .contains("supervisor is still running"));
    }
    #[test]
    fn cleanup_without_an_engine_id_can_be_disconnected_only_after_the_folder_is_clear() {
        for live in [false, true] {
            let crate::bridge::tests::Rig { dir, bridge } = crate::bridge::tests::Rig::new();
            let folder = dir.path().join("project");
            std::fs::create_dir(&folder).unwrap();
            let t = Target {
                host: "box".into(),
                folder: folder.display().to_string(),
                name: "Worker".into(),
                signin_code: None,
            };
            if live {
                let kitchen = dir.path().join("kitchen");
                let body = std::fs::read_to_string(&kitchen)
                    .unwrap()
                    .replace("/work/chef", &t.folder);
                std::fs::write(kitchen, body).unwrap();
            }
            cleanup_note(&bridge, &t, None);
            let bridge = Arc::new(bridge);
            let result = act(
                Arc::clone(&bridge),
                Arc::new(crate::stop::Stop::load(dir.path())),
                t.clone(),
                Action::Disconnect,
            );
            if live {
                let error = result.unwrap_err().to_string();
                assert!(
                    error.contains("supervisor is running in that folder"),
                    "{error}"
                );
                assert!(cleanup_detail(&bridge, &t).is_some());
            } else {
                let check = result.unwrap();
                assert!(check.detail.contains("disconnected"));
                assert!(!check.cleanup_pending);
                assert!(cleanup_detail(&bridge, &t).is_none());
            }
        }
    }
    #[test]
    fn cleanup_review_failed_cleanup_is_visible_in_setup() {
        let rig = crate::bridge::tests::Rig::new();
        let t = target();
        cleanup_note(&rig.bridge, &t, Some("unconfirmed"));
        let ready = inspect(&fake(vec![out(facts(true, true))]), &t).unwrap();
        let check = connected(&rig.bridge, &t, ready);
        assert_eq!(check.phase, "blocked");
        assert!(check.detail.contains("supervisor"));
        assert!(check.cleanup_pending);
        CLEANUP_WARNINGS
            .get()
            .unwrap()
            .lock()
            .unwrap()
            .remove(&cleanup_memory_key(&rig.bridge, &t));
        assert!(cleanup_detail(&rig.bridge, &t).is_some());
        clear_cleanup(&rig.bridge, &t).unwrap();
        assert!(cleanup_detail(&rig.bridge, &t).is_none());
    }
    #[test]
    fn unreadable_cleanup_history_is_visible_and_never_silently_erased() {
        let rig = crate::bridge::tests::Rig::new();
        std::fs::create_dir_all(rig.bridge.store().dir()).unwrap();
        let path = rig.bridge.store().dir().join("worker-cleanup.json");
        let original = b"unreadable attention data kept for recovery";
        std::fs::write(&path, original).unwrap();
        assert!(cleanup_detail(&rig.bridge, &target())
            .unwrap()
            .contains("couldn't be read"));
        assert!(clear_cleanup(&rig.bridge, &target()).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), original);
    }
    fn set_aside(dir: &std::path::Path, name: &str) -> Vec<u8> {
        let kept: Vec<_> = std::fs::read_dir(dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| {
                let n = e.file_name().to_string_lossy().into_owned();
                n.starts_with(&format!("{name}.unreadable-"))
            })
            .collect();
        assert_eq!(kept.len(), 1, "one set-aside copy of {name}");
        std::fs::read(kept[0].path()).unwrap()
    }
    #[test]
    fn disconnecting_forgets_the_project_it_made_as_remove_would_unless_its_library_has_items() {
        use crate::project_forget::tests::{assert_forgotten, assert_kept, seed, seed_sketch};
        let rig = crate::bridge::tests::Rig::new();
        let b = &rig.bridge;
        let made = b
            .store()
            .add_project(
                "Made",
                "/Users/test/made",
                KitchenRef {
                    host: "worker.local".into(),
                    name: "k".into(),
                },
            )
            .unwrap();
        let mine = b
            .store()
            .add_project(
                "Mine",
                "/Users/test/mine",
                KitchenRef {
                    host: "local".into(),
                    name: "k".into(),
                },
            )
            .unwrap();
        let connection = |project: &str, created_project: bool| Connection {
            host: "worker.local".into(),
            folder: "/Users/test/made".into(),
            project: project.into(),
            cook: "c".into(),
            kitchen: "k".into(),
            created_project,
            created_engine: true,
        };
        seed(b, &made.id, false);
        seed(b, &mine.id, false);
        seed_sketch(b, &mine.id);
        // A project the person had before the connection is never forgotten with it.
        assert_eq!(
            forget_created(b, &connection(&mine.id, false)).unwrap(),
            None
        );
        assert_kept(b, &mine.id, false);
        assert_eq!(
            forget_created(b, &connection(&made.id, true)).unwrap(),
            None
        );
        assert!(b.store().get_project(&made.id).is_err());
        assert_forgotten(b, &made.id);
        assert_kept(b, &mine.id, false);
        // It is on the worker's Mac, which Deploy can't publish from, so no preview of it waits
        // to be taken down.
        assert!(b.store().pending_preview_cleanup().unwrap().is_empty());

        let held = b
            .store()
            .add_project(
                "Held",
                "/Users/test/held",
                KitchenRef {
                    host: "worker.local".into(),
                    name: "k".into(),
                },
            )
            .unwrap();
        seed(b, &held.id, true);
        seed_sketch(b, &held.id);
        let kept = forget_created(b, &connection(&held.id, true)).unwrap();
        assert_eq!(disconnected(kept), "Worker disconnected. Installed tools and project files were kept. Its project was kept too, because it has items in its Library and past sketches: remove it from the sidebar to delete them.");
        assert!(b.store().get_project(&held.id).is_ok());
        assert_kept(b, &held.id, true);
    }

    #[test]
    fn disconnecting_keeps_the_project_it_made_while_it_has_past_sketches() {
        use crate::project_forget::tests::{assert_kept, seed, seed_sketch};
        let rig = crate::bridge::tests::Rig::new();
        let b = &rig.bridge;
        let swarm = KitchenRef {
            host: "worker.local".into(),
            name: "k".into(),
        };
        let made = b
            .store()
            .add_mac("Made", "/Users/test/made", swarm)
            .unwrap();
        seed(b, &made.id, false);
        seed_sketch(b, &made.id);
        let connection = Connection {
            host: "worker.local".into(),
            folder: "/Users/test/made".into(),
            project: made.id.clone(),
            cook: "c".into(),
            kitchen: "k".into(),
            created_project: true,
            created_engine: true,
        };
        let kept = forget_created(b, &connection).unwrap();
        assert!(b.store().get_project(&made.id).is_ok());
        assert_kept(b, &made.id, false);
        assert_eq!(disconnected(kept), "Worker disconnected. Installed tools and project files were kept. Yoke still lists this Mac, because it has past sketches: choose Forget this Mac to delete them.");
        assert_eq!(
            disconnected(None),
            "Worker disconnected. Installed tools and project files were kept."
        );
    }

    #[test]
    fn repairing_history_keeps_the_bytes_owns_no_engine_and_keeps_every_cleanup_pending() {
        let rig = crate::bridge::tests::Rig::new();
        let dir = rig.bridge.store().dir();
        std::fs::create_dir_all(dir).unwrap();
        let other = Target {
            host: "other-worker.local".into(),
            folder: "/Users/test/other".into(),
            ..target()
        };
        save(
            &rig.bridge,
            &[Connection {
                host: other.host.clone(),
                folder: other.folder.clone(),
                project: "other".into(),
                cook: "c".into(),
                kitchen: "k".into(),
                created_project: true,
                created_engine: true,
            }],
        )
        .unwrap();
        std::fs::write(dir.join("worker-engines.json"), b"engines{").unwrap();
        std::fs::write(dir.join("worker-cleanup.json"), b"cleanup{").unwrap();
        let detail = repair_history(&rig.bridge, &target()).unwrap();
        assert!(
            detail.contains("swarm engines, pending cleanups"),
            "{detail}"
        );
        assert!(detail.contains("none is treated as Yoke's"), "{detail}");
        assert_eq!(set_aside(dir, "worker-engines.json"), b"engines{");
        assert_eq!(set_aside(dir, "worker-cleanup.json"), b"cleanup{");
        assert!(owned_engines(&rig.bridge).unwrap().is_empty());
        assert_eq!(
            load(&rig.bridge).unwrap().len(),
            1,
            "readable history is kept as it was"
        );
        for t in [&other, &target()] {
            assert!(cleanup_detail(&rig.bridge, t)
                .unwrap()
                .contains("may still be running"));
        }
    }
    #[test]
    fn repair_sets_aside_valid_json_of_the_wrong_shape_and_names_no_file_or_folder() {
        let rig = crate::bridge::tests::Rig::new();
        let dir = rig.bridge.store().dir();
        std::fs::create_dir_all(dir).unwrap();
        for name in [
            "worker-connections.json",
            "worker-engines.json",
            "worker-cleanup.json",
            "worker-attempts.json",
        ] {
            std::fs::write(dir.join(name), br#"{"not":"a list"}"#).unwrap();
        }
        let detail = repair_history(&rig.bridge, &target()).unwrap();
        for name in [
            "worker-connections.json",
            "worker-engines.json",
            "worker-cleanup.json",
            "worker-attempts.json",
        ] {
            assert_eq!(set_aside(dir, name), br#"{"not":"a list"}"#);
        }
        assert!(!detail.contains(".json"), "{detail}");
        assert!(!detail.contains(&dir.display().to_string()), "{detail}");
        assert!(cleanup_detail(&rig.bridge, &target()).is_some());
        assert!(attempts(&rig.bridge).unwrap().is_empty());
    }
    #[test]
    fn repairing_unreadable_connections_says_what_yoke_can_no_longer_confirm() {
        let rig = crate::bridge::tests::Rig::new();
        let dir = rig.bridge.store().dir();
        std::fs::create_dir_all(dir).unwrap();
        std::fs::write(dir.join("worker-connections.json"), b"[{oops").unwrap();
        let detail = repair_history(&rig.bridge, &target()).unwrap();
        assert!(
            detail.contains("which worker projects Yoke created"),
            "{detail}"
        );
        assert_eq!(set_aside(dir, "worker-connections.json"), b"[{oops");
        assert!(load(&rig.bridge).unwrap().is_empty());
        assert!(cleanup_detail(&rig.bridge, &target()).is_some());
    }
    #[test]
    fn repair_changes_nothing_when_history_cant_be_opened_or_is_fine() {
        use std::os::unix::fs::PermissionsExt;
        let rig = crate::bridge::tests::Rig::new();
        let dir = rig.bridge.store().dir();
        std::fs::create_dir_all(dir).unwrap();
        assert!(repair_history(&rig.bridge, &target())
            .unwrap()
            .contains("nothing needed repair"));
        assert!(!dir.join("worker-cleanup.json").exists());
        std::fs::write(dir.join("worker-engines.json"), b"engines{").unwrap();
        let locked = dir.join("worker-cleanup.json");
        std::fs::write(&locked, b"[]").unwrap();
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o000)).unwrap();
        let refused = repair_history(&rig.bridge, &target());
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert!(refused.is_err());
        assert_eq!(
            std::fs::read(dir.join("worker-engines.json")).unwrap(),
            b"engines{"
        );
        assert!(!std::fs::read_dir(dir).unwrap().any(|e| e
            .unwrap()
            .file_name()
            .to_string_lossy()
            .contains(".unreadable-")));
    }
    #[test]
    fn worker_scripts_keep_custom_tool_directories_from_the_bridge_login_path() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join("custom tools");
        std::fs::create_dir(&bin).unwrap();
        let tool = bin.join("worker-login-proof");
        std::fs::write(&tool, "#!/bin/sh\nprintf inherited-worker-path\n").unwrap();
        std::fs::set_permissions(&tool, std::fs::Permissions::from_mode(0o755)).unwrap();
        let out = std::process::Command::new("/bin/sh")
            .args(["-c", &script(&target(), "worker-login-proof")])
            .env_clear()
            .env("HOME", dir.path())
            .env("PATH", &bin)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        assert_eq!(
            String::from_utf8_lossy(&out.stdout),
            "inherited-worker-path"
        );
    }
    #[test]
    fn a_mac_with_older_tools_that_work_still_gets_the_latest_before_its_first_worker() {
        let old = || out(facts(true, true).replace("latest=1\n", ""));
        let check = inspect(&fake(vec![old()]), &target()).unwrap();
        assert_eq!(
            (check.phase, check.detail.as_str()),
            ("missing", LATEST_TOOLS)
        );
        assert!(check.tools.iter().all(|t| t.ready), "{:?}", check.tools);
        for swarms in [false, true] {
            let mut replies = vec![old()];
            if !swarms {
                replies.extend([
                    out("kitchen_path=/w/shim/kitchen\n".into()),
                    out(String::new()),
                ]);
            }
            replies.extend([out("Tools installed\n".into()), out(facts(true, true))]);
            let f = fake(replies);
            let mac = Mac {
                swarms_run: &|| swarms,
                ..Mac::default()
            };
            assert_eq!(prepare_with(&f, &target(), &mac).unwrap().phase, "ready");
            // Swarms at work keep the kitchen and tmux they run on.
            let sent: Vec<_> = f
                .artifacts
                .lock()
                .unwrap()
                .iter()
                .map(|a| a.0.clone())
                .collect();
            let want: &[&str] = if swarms { &[] } else { &["kitchen", "tmux"] };
            assert_eq!(sent, want);
            // A bd that wasn't there at the last lookup is found from now on.
            assert_eq!(*f.forgot.lock().unwrap(), 1);
        }
    }
    #[test]
    fn a_connected_worker_or_a_running_engine_isnt_asked_to_install_again() {
        let old = || facts(true, true).replace("latest=1\n", "");
        let phase = |text: String, mac: &Mac| {
            inspect_with(&fake(vec![out(text)]), &target(), mac)
                .unwrap()
                .phase
        };
        let connected = Mac {
            connected: true,
            ..Mac::default()
        };
        let engine = Mac {
            running_engine: &|_| true,
            ..Mac::default()
        };
        assert_eq!(phase(old(), &connected), "ready");
        assert_eq!(phase(old(), &engine), "ready");
        // Neither hides a tool that is missing.
        for mac in [&connected, &engine] {
            assert_eq!(phase(old().replace("bd=1", "bd=0"), mac), "missing");
        }
    }
    #[test]
    fn only_a_stamp_from_the_last_day_says_the_tools_are_the_latest() {
        let dir = tempfile::tempdir().unwrap();
        let stamp = fake_claude_worker(dir.path()).join("latest");
        let probe = || {
            let out = std::process::Command::new("/bin/sh")
                .args(["-c", &script(&target(), PROBE)])
                .env("HOME", dir.path())
                .output()
                .unwrap();
            String::from_utf8(out.stdout).unwrap().contains("latest=1")
        };
        assert!(probe());
        std::fs::File::open(&stamp)
            .unwrap()
            .set_modified(std::time::SystemTime::now() - Duration::from_secs(25 * 3600))
            .unwrap();
        assert!(!probe());
        // One from a clock that was ahead doesn't count until that time comes.
        std::fs::File::open(&stamp)
            .unwrap()
            .set_modified(std::time::SystemTime::now() + Duration::from_secs(3600))
            .unwrap();
        assert!(!probe());
        std::fs::remove_file(&stamp).unwrap();
        assert!(!probe());
    }
    /// A Mac for `install.sh` whose downloads are fakes: `curl` serves files from `served/`, and
    /// `npm` writes the tool it is asked for. Every tool the Mac already has answers "old".
    struct FakeMac(tempfile::TempDir);
    impl FakeMac {
        fn new(has: &[&str]) -> FakeMac {
            let mac = FakeMac(tempfile::tempdir().unwrap());
            let home = mac.0.path();
            mac.tool(
                "uname",
                "case \"$1\" in -s) echo Darwin ;; *) echo arm64 ;; esac",
            );
            // Like macOS's, it cuts a line at 79 columns unless told not to.
            mac.tool("ps", "case \"$1\" in *ww*) w=9999 ;; *) w=79 ;; esac; cut -c1-$w \"$HOME/running\" 2>/dev/null");
            mac.tool("sw_vers", "echo 15.2");
            std::fs::create_dir(home.join("sys-apps")).unwrap();
            mac.tool("df", "echo 'disk 99999999 0 41943040 1% /'");
            mac.tool(
                "curl",
                r#"for a; do case "$a" in https://*) url=$a ;; esac; to=$a; done
echo "$url" >> "$HOME/fetched"
cp "$HOME/served/${url##*/}" "$to""#,
            );
            mac.tool(
                "npm",
                r#"echo "$*" >> "$HOME/npm-ran"
while [ "$1" != --prefix ]; do shift; done
root=$2
[ -z "$(ls -A "$root/lib/node_modules"/@*/ 2>/dev/null | grep '^\.')" ] || exit 190
for a; do pkg=$a; done
case "$pkg" in @openai/codex@latest) t=codex ;; @anthropic-ai/claude-code@latest) t=claude ;; *) exit 9 ;; esac
mkdir -p "$root/bin"
printf '#!/bin/sh\necho new %s\n' "$t" > "$root/bin/$t"
chmod 755 "$root/bin/$t""#,
            );
            for tool in has {
                mac.tool(tool, &format!("echo old {tool}"));
            }
            std::fs::create_dir(home.join("served")).unwrap();
            let v = crate::setup::BD_VERSION;
            mac.serve_bd(&format!("echo \"bd version {v} (yoke)\""));
            mac
        }
        /// Puts a release of bd that runs `body` where the fake `curl` finds it.
        fn serve_bd(&self, body: &str) {
            let served = self.0.path().join("served");
            let v = crate::setup::BD_VERSION;
            std::fs::write(served.join("bd"), format!("#!/bin/sh\n{body}\n")).unwrap();
            let made = std::process::Command::new("/bin/sh")
                .args(["-c", &format!("a=beads_{v}_darwin_arm64.tar.gz; chmod 755 bd && tar -czf $a ./bd && shasum -a 256 $a > checksums.txt")])
                .current_dir(&served)
                .status()
                .unwrap();
            assert!(made.success());
        }
        fn tool(&self, name: &str, body: &str) {
            use std::os::unix::fs::PermissionsExt;
            let bin = self.0.path().join("own-bin");
            std::fs::create_dir_all(&bin).unwrap();
            std::fs::write(bin.join(name), format!("#!/bin/sh\n{body}\n")).unwrap();
            std::fs::set_permissions(bin.join(name), std::fs::Permissions::from_mode(0o755))
                .unwrap();
        }
        /// Puts a program that runs `body` at `at` in the home folder.
        fn put(&self, at: &str, body: &str) {
            use std::os::unix::fs::PermissionsExt;
            let file = self.0.path().join(at);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(&file, format!("#!/bin/sh\n{body}\n")).unwrap();
            std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        fn root(&self) -> std::path::PathBuf {
            self.0.path().join(ROOT)
        }
        fn read(&self, name: &str) -> String {
            std::fs::read_to_string(self.0.path().join(name)).unwrap_or_default()
        }
        /// Runs `body` as setup does, but with only this Mac's own tools beside Yoke's.
        fn run(&self, body: &str) -> (Option<i32>, String) {
            self.run_script(&script(&target(), body))
        }
        fn run_script(&self, script: &str) -> (Option<i32>, String) {
            let body = script.replace(
                "/opt/homebrew/bin:/usr/local/bin:",
                &format!("{}:", self.0.path().join("own-bin").display()),
            );
            let body = body.replace("apps=/Applications\n", "apps=\"$HOME/sys-apps\"\n");
            // The PATH `login_script` leaves: the login shell's, then the usual folders.
            let path = ["login-bin", ".local/bin", "own-bin", "bin"]
                .map(|dir| self.0.path().join(dir).display().to_string())
                .join(":");
            let out = std::process::Command::new("/usr/bin/perl")
                .args(["-e", DEADLINE, "/bin/sh", "-c", &body])
                .env_clear()
                .env("HOME", self.0.path())
                .env("PATH", format!("{path}:{}/bd/bin", self.root().display()))
                .output()
                .unwrap();
            (
                out.status.code(),
                String::from_utf8_lossy(&out.stdout).into_owned(),
            )
        }
        fn install(&self) -> Option<i32> {
            self.run(&format!(
                "bd_version={}\n{}",
                crate::setup::BD_VERSION,
                include_str!("worker/install.sh")
            ))
            .0
        }
        /// What `tool` says in the person's own terminal, whose PATH has these folders of theirs.
        fn terminal(&self, path: &[&str], tool: &str) -> String {
            let path = path
                .iter()
                .map(|dir| format!("{}/{dir}:", self.0.path().display()))
                .collect::<String>();
            let out = std::process::Command::new("/usr/bin/perl")
                .args(["-e", DEADLINE, "/bin/sh", "-c", tool])
                .env_clear()
                .env("HOME", self.0.path())
                .env("PATH", format!("{path}/usr/bin:/bin"))
                .output()
                .unwrap();
            String::from_utf8_lossy(&out.stdout).into_owned()
        }
        /// Moves a tool the Mac has into another of its folders.
        fn move_tool(&self, tool: &str, to: &str) {
            let to = self.0.path().join(to);
            std::fs::create_dir_all(&to).unwrap();
            std::fs::rename(self.0.path().join("own-bin").join(tool), to.join(tool)).unwrap();
        }
        fn scratch_left(&self) -> usize {
            std::fs::read_dir(self.root())
                .unwrap()
                .filter(|e| {
                    let name = e.as_ref().unwrap().file_name();
                    name.to_string_lossy().starts_with("download.")
                })
                .count()
        }
    }
    const ROOT: &str = ".local/share/yoke-worker";
    /// Runs a command in a process group of its own and kills all of it after 20 seconds: a shim that
    /// found itself on PATH would run forever.
    const DEADLINE: &str = "$p = fork; if (!$p) { setpgrp; exec @ARGV } $SIG{ALRM} = sub { kill 'KILL', -$p }; alarm 20; waitpid $p, 0; exit($? & 127 ? 99 : $? >> 8)";
    impl FakeMac {
        /// Serves a release of the app and places it as setup does.
        fn place_app(&self) -> (Option<i32>, String) {
            let served = self.0.path().join("served");
            let made = std::process::Command::new("/bin/sh")
                .args(["-c", "mkdir -p Yoke.app/Contents/MacOS && echo new > Yoke.app/Contents/MacOS/yoke && chmod 755 Yoke.app/Contents/MacOS/yoke && tar -czf yoke.tar.gz Yoke.app && shasum -a 256 yoke.tar.gz"])
                .current_dir(&served)
                .output()
                .unwrap();
            let sum = String::from_utf8(made.stdout).unwrap()[..64].to_string();
            self.place_app_summing(&sum)
        }
        fn place_app_summing(&self, sum: &str) -> (Option<i32>, String) {
            self.run(&format!(
                "app_url=https://example.test/yoke.tar.gz\napp_sha256={sum}\n{PLACE_APP}"
            ))
        }
        fn apps(&self) -> Vec<String> {
            let mut all: Vec<_> = ["sys-apps", "Applications"]
                .iter()
                .filter_map(|d| {
                    std::fs::read_dir(self.0.path().join(d))
                        .ok()
                        .map(|r| (d, r))
                })
                .flat_map(|(d, r)| {
                    r.map(move |e| format!("{d}/{}", e.unwrap().file_name().to_string_lossy()))
                })
                .collect();
            all.sort();
            all
        }
    }
    #[test]
    fn a_mac_without_the_yoke_app_gets_it_once_and_nothing_opens_it() {
        use std::os::unix::fs::PermissionsExt;
        let mac = FakeMac::new(&[]);
        mac.tool("open", "touch \"$HOME/opened\"");
        assert!(mac.run(PROBE).1.contains("\napp=0\n"));
        let at = mac.0.path().join("sys-apps/Yoke.app");
        let placed = format!("app_placed={}\n", at.display());
        assert_eq!(mac.place_app(), (Some(0), placed));
        assert_eq!(mac.apps(), ["sys-apps/Yoke.app"], "no download left");
        assert_eq!(mac.read("sys-apps/Yoke.app/Contents/MacOS/yoke"), "new\n");
        // Another account on that Mac can open it too.
        let mode = std::fs::metadata(&at).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o755);
        assert!(!mac.0.path().join("opened").exists());
        assert!(mac.run(PROBE).1.contains("\napp=1\n"));
        assert_eq!(mac.place_app(), (Some(0), String::new()));
        assert_eq!(
            mac.read("fetched").lines().count(),
            1,
            "not downloaded again"
        );
    }
    #[test]
    fn a_yoke_already_on_the_mac_is_never_touched() {
        for has in ["sys-apps", "Applications", "a link", "running elsewhere"] {
            let mac = FakeMac::new(&[]);
            let home = mac.0.path();
            match has {
                "a link" => {
                    std::os::unix::fs::symlink("/nowhere", home.join("sys-apps/Yoke.app")).unwrap()
                }
                "running elsewhere" => std::fs::write(
                    home.join("running"),
                    "/sbin/launchd\n/private/var/folders/tt/x/T/AppTranslocation/0A1B2C3D-0000-4000-8000-000000000000/d/Yoke.app/Contents/MacOS/yoke\n",
                )
                .unwrap(),
                dir => {
                    std::fs::create_dir_all(home.join(dir).join("Yoke.app")).unwrap();
                    std::fs::write(home.join(dir).join("Yoke.app/mine"), "mine").unwrap();
                }
            }
            let before = mac.apps();
            assert!(mac.run(PROBE).1.contains("\napp=1\n"), "{has}");
            assert_eq!(mac.place_app(), (Some(0), String::new()), "{has}");
            assert_eq!(mac.apps(), before, "{has}");
            assert_eq!(mac.read("fetched"), "", "{has}");
            if has.ends_with("pplications") || has == "sys-apps" {
                assert_eq!(mac.read(&format!("{has}/Yoke.app/mine")), "mine");
            }
        }
    }
    #[test]
    fn a_yoke_that_arrives_during_the_download_is_kept() {
        // The last look misses it: only the rename itself can refuse then.
        for seen in [true, false] {
            let mac = FakeMac::new(&[]);
            mac.place_app_summing("0");
            std::fs::remove_file(mac.0.path().join("fetched")).unwrap();
            let theirs = "mkdir -p \"$HOME/sys-apps/Yoke.app\"; echo mine > \"$HOME/sys-apps/Yoke.app/mine\"";
            if seen {
                mac.tool("tar", &format!("{theirs}; exec /usr/bin/tar \"$@\""));
            } else {
                mac.tool(
                    "ps",
                    &format!("[ ! -e \"$HOME/fetched\" ] || {{ {theirs}; }}"),
                );
            }
            assert_eq!(mac.place_app(), (Some(0), String::new()));
            assert_eq!(mac.apps(), ["sys-apps/Yoke.app"]);
            assert_eq!(mac.read("sys-apps/Yoke.app/mine"), "mine\n");
            let inside = std::fs::read_dir(mac.0.path().join("sys-apps/Yoke.app")).unwrap();
            assert_eq!(inside.count(), 1, "nothing was put inside theirs");
        }
    }
    #[test]
    fn an_app_that_isnt_the_checked_one_leaves_nothing_behind() {
        let mac = FakeMac::new(&[]);
        std::fs::write(mac.0.path().join("served/yoke.tar.gz"), "altered").unwrap();
        let (code, said) = mac.place_app_summing(&"0".repeat(64));
        assert_ne!(code, Some(0));
        assert_eq!(said, "");
        assert!(mac.apps().is_empty());
    }
    #[test]
    fn an_account_that_cant_add_to_applications_gets_the_app_in_its_own() {
        use std::os::unix::fs::PermissionsExt;
        let mac = FakeMac::new(&[]);
        let system = mac.0.path().join("sys-apps");
        std::fs::set_permissions(&system, std::fs::Permissions::from_mode(0o555)).unwrap();
        assert_eq!(mac.place_app().0, Some(0));
        assert_eq!(mac.apps(), ["Applications/Yoke.app"]);
        // An admin adds one to /Applications during the download.
        let mac = FakeMac::new(&[]);
        let system = mac.0.path().join("sys-apps");
        std::fs::set_permissions(&system, std::fs::Permissions::from_mode(0o555)).unwrap();
        mac.tool("tar", "chmod 755 \"$HOME/sys-apps\"; mkdir \"$HOME/sys-apps/Yoke.app\"; exec /usr/bin/tar \"$@\"");
        assert_eq!(mac.place_app(), (Some(0), String::new()));
        assert_eq!(mac.apps(), ["sys-apps/Yoke.app"]);
    }
    #[test]
    fn a_mac_the_app_cant_run_on_isnt_offered_it() {
        for (tool, body) in [
            (
                "uname",
                "case \"$1\" in -s) echo Darwin ;; *) echo x86_64 ;; esac",
            ),
            ("sw_vers", "echo 12.7.1"),
        ] {
            let mac = FakeMac::new(&[]);
            mac.tool(tool, body);
            assert!(!mac.run(PROBE).1.contains("\napp="), "{tool}");
            assert_eq!(mac.place_app().0, Some(25), "{tool}");
            assert!(mac.apps().is_empty());
        }
    }
    #[test]
    fn one_press_places_the_app_last_and_its_failure_keeps_no_agent_waiting() {
        let lacking = |text: String| out(text.replace("app=1", "app=0"));
        let f = fake(vec![
            lacking(facts(false, false)),
            out(String::new()),
            out("app_placed=/Applications/Yoke.app\n".into()),
            out(facts(true, false)),
        ]);
        let check = prepare(&f, &target()).unwrap();
        assert_eq!(check.phase, "signin");
        assert!(!check.detail.contains("Yoke app"), "{}", check.detail);
        assert_eq!(
            *f.placed.lock().unwrap(),
            [
                "put Yoke 9.9.9 in that Mac's Applications folder if it has none; to undo a copy setup put there, move it to the Trash",
                "Yoke 9.9.9 is at /Applications/Yoke.app; to undo, move it to the Trash there"
            ]
        );
        let scripts = f.scripts.lock().unwrap();
        assert!(scripts[1].contains("@openai/codex"));
        assert!(scripts[2].contains(&format!(
            "app_url={}\napp_sha256={}\n",
            sh_quote("https://example.test/yoke.tar.gz"),
            sh_quote("abc")
        )));
        let f = fake(vec![
            lacking(facts(false, false)),
            out(String::new()),
            Output {
                code: Some(1),
                stdout: String::new(),
                stderr: "raw".into(),
            },
            lacking(facts(true, false)),
        ]);
        let check = prepare(&f, &target()).unwrap();
        assert_eq!(check.phase, "signin");
        assert!(check.detail.starts_with("Tools are ready."));
        assert!(check.tools.iter().any(|t| t.id == APP && !t.ready));
        assert_eq!(
            f.placed.lock().unwrap()[1..],
            ["the Yoke app wasn't installed"]
        );
        // Someone put one there during the download: no undo names theirs.
        let f = fake(vec![
            lacking(facts(false, false)),
            out(String::new()),
            out(String::new()),
            out(facts(true, false)),
        ]);
        prepare(&f, &target()).unwrap();
        assert_eq!(
            f.placed.lock().unwrap()[1..],
            ["that Mac already had a Yoke app, which was kept"]
        );
        // The connection drops, perhaps once the app is there: its undo is on record already.
        let f = fake(vec![
            lacking(facts(false, false)),
            out(String::new()),
            Output {
                code: None,
                stdout: String::new(),
                stderr: String::new(),
            },
            out(facts(true, false)),
        ]);
        assert_eq!(prepare(&f, &target()).unwrap().phase, "signin");
        assert_eq!(*f.placed.lock().unwrap(), ["put Yoke 9.9.9 in that Mac's Applications folder if it has none; to undo a copy setup put there, move it to the Trash"]);
    }
    #[test]
    fn a_mac_without_the_app_says_so_and_only_setup_offers_it() {
        let app = |text: String| {
            let check = inspect(&fake(vec![out(text)]), &target()).unwrap();
            let row = check
                .tools
                .iter()
                .find(|t| t.id == "Yoke app")
                .map(|t| t.ready);
            (check.phase, row, check.detail.contains("Yoke app"))
        };
        let ready = || facts(true, true);
        let lacks = |text: String| text.replace("app=1", "app=0");
        assert_eq!(app(ready()), ("ready", Some(true), false));
        assert_eq!(app(lacks(ready())), ("ready", Some(false), false));
        assert_eq!(
            app(lacks(facts(false, false))),
            ("missing", Some(false), true)
        );
        // An Intel Mac, which has no release of the app.
        assert_eq!(
            app(facts(false, false).replace("app=1\n", "")),
            ("missing", None, false)
        );
    }
    const EVERY_TOOL: &[&str] = &["node", "rustc", "codex", "claude", "kitchen", "tmux", "bd"];
    impl Drop for FakeMac {
        fn drop(&mut self) {
            open_up(self.0.path());
        }
    }
    /// A fake Mac set up as a person sets one up, and the kitchen the app runs there.
    struct Added {
        mac: FakeMac,
        runs: Mutex<String>,
        /// The kitchen this Yoke names.
        ours: Vec<u8>,
    }
    impl Added {
        /// With an earlier setup's copy of Yoke's kitchen there: a plain file in a folder anyone
        /// can write to.
        fn with(there: Option<&[u8]>, ours: &[u8]) -> Added {
            use std::os::unix::fs::PermissionsExt;
            let mac = FakeMac::new(EVERY_TOOL);
            let mut runs = mac.0.path().join("own-bin/kitchen");
            if let Some(there) = there {
                runs = mac.root().join("shim/kitchen");
                mac.put(
                    &format!("{ROOT}/shim/kitchen"),
                    &format!("exec \"$HOME/{ROOT}/bin/kitchen\" \"$@\""),
                );
                let own = mac.root().join("bin/kitchen");
                std::fs::create_dir_all(own.parent().unwrap()).unwrap();
                std::fs::write(&own, there).unwrap();
                std::fs::set_permissions(&own, std::fs::Permissions::from_mode(0o700)).unwrap();
            }
            Added {
                mac,
                runs: Mutex::new(runs.display().to_string()),
                ours: ours.to_vec(),
            }
        }
        /// **Set up this Mac**, as if the last time was days ago.
        fn set_up(&self, swarms_run: bool) -> Check {
            let _ = std::fs::remove_file(self.mac.root().join("latest"));
            let mac = Mac {
                swarms_run: &|| swarms_run,
                ..Mac::default()
            };
            prepare_with(self, &self.target(), &mac).unwrap()
        }
        fn target(&self) -> Target {
            let mut target = target();
            target.folder = self.mac.0.path().display().to_string();
            target
        }
        /// Yoke's kitchen there.
        fn own(&self) -> Vec<u8> {
            std::fs::read(self.mac.root().join("bin/kitchen")).unwrap()
        }
        /// Whether `kitchen update` works from Yoke's copy, called by `path`.
        fn update(&self, path: &str) -> bool {
            self.mac.run(&format!("\"$root/{path}\" update 2>&1")).0 == Some(0)
        }
    }
    impl Remote for Added {
        fn run(&self, script: &str, _: Duration) -> Result<Output> {
            let runs = self.runs.lock().unwrap().clone();
            let (code, stdout) = self.mac.run_script(&with_kitchen(&runs, script));
            Ok(Output {
                code,
                stdout,
                stderr: String::new(),
            })
        }
        fn use_kitchen(&self, path: &str) -> Result<()> {
            *self.runs.lock().unwrap() = path.into();
            Ok(())
        }
        fn artifact(&self, name: &str, _: &str) -> Result<Vec<u8>> {
            Ok(if name == "kitchen" {
                self.ours.clone()
            } else {
                b"#!/bin/sh\necho tmux\n".to_vec()
            })
        }
    }
    /// What setup says beside the swarm engine.
    fn kept(check: &Check) -> Option<&'static str> {
        assert!(check
            .tools
            .iter()
            .all(|t| t.id == "Swarm engine" || t.kept.is_none()));
        check
            .tools
            .iter()
            .find(|t| t.id == "Swarm engine")
            .unwrap()
            .kept
    }
    const NEWER: Option<&str> = Some("newer than this Yoke's, so left as it is");
    const UNREAD: Option<&str> = Some("its version can't be read, so left as it is");
    #[test]
    fn setup_leaves_yokes_kitchen_there_alone_when_it_is_newer_or_doesnt_say_and_says_so() {
        let ours = kitchen_saying(&named_build(), "echo ours");
        for (version, says) in [
            ("0.1.0 (100)", NEWER),
            ("0.1.1 (1)", NEWER),
            ("0.10.0 (1)", NEWER),
            ("1.0.0 (1)", NEWER),
            ("0.1.0 (local)", UNREAD),
            ("next", UNREAD),
        ] {
            let there = kitchen_saying(version, "");
            for swarms_run in [false, true] {
                let mac = Added::with(Some(&there), &ours);
                // Again, from where the first time left it.
                for _ in 0..2 {
                    let check = mac.set_up(swarms_run);
                    assert_eq!((check.phase, kept(&check)), ("signin", says), "{version}");
                    assert_eq!(mac.own(), there, "{version}");
                }
            }
        }
    }
    #[test]
    fn a_kept_kitchen_that_cant_list_says_how_to_get_this_yokes_and_offers_no_install() {
        for version in ["0.1.0 (100)", "0.1.0 (local)"] {
            let there = kitchen_saying(version, "exit 2");
            let mac = Added::with(Some(&there), &kitchen_saying(&named_build(), ""));
            let check = mac.set_up(false);
            assert_eq!(
                (check.phase, check.detail.as_str()),
                ("blocked", KEPT_CANT_LIST),
                "{version}"
            );
            assert_eq!(mac.own(), there);
            // As it says to.
            let own = mac.mac.root().join("bin/kitchen");
            std::fs::rename(&own, own.with_extension("old")).unwrap();
            *mac.runs.lock().unwrap() = mac
                .mac
                .0
                .path()
                .join("own-bin/kitchen")
                .display()
                .to_string();
            let check = mac.set_up(false);
            assert_eq!((check.phase, kept(&check)), ("signin", None));
            assert_eq!(mac.own(), mac.ours);
        }
        // While the app runs the person's own, which can't list, Yoke's copy can take over.
        let there = kitchen_saying("0.1.0 (100)", "");
        let mac = Added::with(Some(&there), &kitchen_saying(&named_build(), ""));
        mac.mac
            .tool("kitchen", "[ \"$1\" != ls ] || exit 2; echo old");
        *mac.runs.lock().unwrap() = mac
            .mac
            .0
            .path()
            .join("own-bin/kitchen")
            .display()
            .to_string();
        let check = mac.set_up(false);
        assert_eq!((check.phase, kept(&check)), ("signin", NEWER));
    }
    #[test]
    fn setup_replaces_an_older_or_broken_kitchen_of_yokes() {
        let ours = kitchen_saying(&named_build(), "echo ours");
        for version in ["0.1.0 (9)", "0.1.0 (38)", "0.0.9 (100)"] {
            let older = kitchen_saying(version, "");
            let mac = Added::with(Some(&older), &ours);
            // Not while a swarm runs, unless it can't list them.
            assert_eq!(kept(&mac.set_up(true)), None);
            assert_eq!(mac.own(), older, "{version}");
            assert_eq!(mac.set_up(false).phase, "signin");
            assert_eq!(mac.own(), ours, "{version}");
            let mac = Added::with(Some(&kitchen_saying(version, "exit 2")), &ours);
            mac.set_up(true);
            assert_eq!(mac.own(), ours, "{version}");
        }
        // One that can't run at all says nothing about its version, and is no use to anybody.
        for broken in [&b"#!/bin/sh\nexit 1\n"[..], b"cut off", b""] {
            let mac = Added::with(Some(broken), &ours);
            assert_eq!(mac.set_up(false).phase, "signin");
            assert_eq!(mac.own(), ours);
        }
        // Nor is a link whose file is gone.
        let mac = Added::with(Some(b""), &ours);
        let own = mac.mac.root().join("bin/kitchen");
        std::fs::remove_file(&own).unwrap();
        std::os::unix::fs::symlink("../kitchen/gone/kitchen", &own).unwrap();
        mac.set_up(false);
        assert_eq!(mac.own(), ours);
    }
    /// `kitchen update` finds the file it runs from, links followed, and makes its lock beside it
    /// before it replaces that file and restarts every supervisor on the Mac.
    #[test]
    fn kitchen_update_from_yokes_copy_there_changes_nothing_and_restarts_nothing() {
        const UPDATE: &str = "[ \"$1\" = update ] || exit 0\nself=$(/usr/bin/perl -MCwd=realpath -e 'print realpath shift' \"$0\")\n: > \"$(dirname \"$self\")/.kitchen.update.lock\" || exit 1\nrm -f \"$self\"\necho newest > \"$self\"\necho restarted > \"$HOME/restarted\"";
        let ours = kitchen_saying(&named_build(), UPDATE);
        let open = Added::with(Some(&ours), &ours);
        assert!(open.update("shim/kitchen"));
        assert_eq!(open.mac.read("restarted"), "restarted\n");
        let older = kitchen_saying("0.1.0 (38)", UPDATE);
        let newer = kitchen_saying("0.1.0 (100)", UPDATE);
        for (there, swarms_run, after) in [
            (None, false, &ours),
            (Some(&ours), false, &ours),
            // The same file as before while swarms run on it, now where it can't be replaced.
            (Some(&ours), true, &ours),
            (Some(&older), false, &ours),
            (Some(&older), true, &older),
            (Some(&newer), true, &newer),
        ] {
            let mac = Added::with(there.map(Vec::as_slice), &ours);
            for _ in 0..2 {
                mac.set_up(swarms_run);
                assert!(!mac.update("bin/kitchen") && !mac.update("shim/kitchen"));
                assert_eq!(&mac.own(), after);
                assert_eq!(mac.mac.read("restarted"), "");
                // Someone opened the folder: the next setup closes it again.
                open_up(&mac.mac.root());
            }
        }
    }
    /// Setup has nothing to install on a Mac in use, and goes straight to Start.
    #[test]
    fn a_mac_that_needs_no_install_gets_yokes_kitchen_closed_in_by_install_and_by_start() {
        let ours = kitchen_saying(&named_build(), "");
        let engine = Mac {
            running_engine: &|_| true,
            ..Mac::default()
        };
        let connected = Mac {
            connected: true,
            ..Mac::default()
        };
        // A running engine needs no Claude sign-in for its supervisor.
        for (mac, phase) in [(&engine, "ready"), (&connected, "signin")] {
            for start in [false, true] {
                let there = Added::with(Some(&ours), &ours);
                let own = there.mac.root().join("bin/kitchen");
                // Checking alone changes nothing there.
                inspect_with(&there, &there.target(), mac).unwrap();
                assert!(!own.is_symlink());
                let check = if start {
                    check_to_start(&there, &there.target(), mac)
                } else {
                    prepare_with(&there, &there.target(), mac)
                };
                assert_eq!(check.unwrap().phase, phase);
                assert_eq!(there.mac.read("npm-ran"), "", "installed something");
                assert_eq!(there.own(), ours);
                let folder = std::fs::canonicalize(&own).unwrap();
                assert!(std::fs::write(folder.with_file_name(".kitchen.update.lock"), "").is_err());
            }
        }
    }
    #[test]
    fn the_latest_tools_go_beside_older_ones_which_stay_and_only_bd_stays_the_persons() {
        let mac = FakeMac::new(EVERY_TOOL);
        std::fs::create_dir_all(mac.root().join("download.keep")).unwrap();
        let theirs = mac.read("own-bin/codex");
        assert_eq!(mac.install(), Some(0));
        let says = |tool: &str| mac.run(&format!("{tool} --version")).1;
        assert_eq!(says("codex"), "new codex\n");
        assert_eq!(says("claude"), "new claude\n");
        // A newer bd can't open the databases an older one made, so the person's comes first.
        assert_eq!(says("bd"), "old bd\n");
        assert!(mac.root().join("bd/bin/bd").is_file());
        assert_eq!(mac.read("own-bin/codex"), theirs);
        assert!(!mac.0.path().join(".local/bin/codex").exists());
        // Only setup's own download folder is cleared.
        assert!(mac.root().join("download.keep").is_dir());
        assert_eq!(mac.scratch_left(), 1);
        assert!(mac.root().join("latest").is_file());
        // Again: the newest Codex and Claude Code are asked for each time, the same bd isn't.
        assert_eq!(mac.install(), Some(0));
        assert_eq!(mac.read("npm-ran").lines().count(), 4);
        assert_eq!(mac.read("fetched").lines().count(), 2);
    }
    #[test]
    fn a_mac_with_no_bd_gets_yokes_where_the_app_and_its_agents_find_it() {
        let has: Vec<_> = EVERY_TOOL.iter().copied().filter(|t| *t != "bd").collect();
        let mac = FakeMac::new(&has);
        assert_eq!(mac.install(), Some(0));
        let v = crate::setup::BD_VERSION;
        assert_eq!(
            mac.run("bd --version").1,
            format!("bd version {v} (yoke)\n")
        );
        // Nothing is put where it could come before a bd the person has or installs later.
        assert!(!mac.0.path().join(".local/bin/bd").exists());
    }
    #[test]
    fn a_bd_in_the_home_bin_folder_is_still_the_one_used() {
        let has: Vec<_> = EVERY_TOOL.iter().copied().filter(|t| *t != "bd").collect();
        let mac = FakeMac::new(&has);
        mac.tool("bd", "echo old bd");
        let bin = mac.0.path().join("bin");
        std::fs::create_dir(&bin).unwrap();
        std::fs::rename(mac.0.path().join("own-bin/bd"), bin.join("bd")).unwrap();
        assert_eq!(mac.install(), Some(0));
        assert_eq!(mac.run("bd --version").1, "old bd\n");
        assert!(!mac.0.path().join(".local/bin/bd").exists());
    }
    #[test]
    fn a_bd_only_the_login_shell_finds_is_still_the_one_used() {
        let has: Vec<_> = EVERY_TOOL.iter().copied().filter(|t| *t != "bd").collect();
        let mac = FakeMac::new(&has);
        mac.tool("bd", "echo old bd");
        let login = mac.0.path().join("login-bin");
        std::fs::create_dir(&login).unwrap();
        std::fs::rename(mac.0.path().join("own-bin/bd"), login.join("bd")).unwrap();
        assert_eq!(mac.install(), Some(0));
        assert_eq!(mac.run("bd --version").1, "old bd\n");
        assert!(!mac.0.path().join(".local/bin/bd").exists());
    }
    #[test]
    fn tools_only_the_login_shell_finds_get_no_shim_before_them() {
        let mac = FakeMac::new(EVERY_TOOL);
        for tool in ["codex", "claude", "kitchen", "tmux"] {
            mac.move_tool(tool, "login-bin");
        }
        for tool in ["kitchen", "tmux"] {
            mac.put(&format!("{ROOT}/bin/{tool}"), &format!("echo new {tool}"));
        }
        assert_eq!(mac.install(), Some(0));
        for tool in ["codex", "claude", "kitchen", "tmux"] {
            assert!(
                !mac.0.path().join(".local/bin").join(tool).exists(),
                "{tool}"
            );
            // Yoke's own scripts still run Yoke's copy.
            assert_eq!(mac.run(tool).1, format!("new {tool}\n"));
        }
        // Yoke's own folder on that PATH is no copy of theirs.
        let mac = FakeMac::new(&["node", "rustc", "codex", "kitchen", "tmux", "bd"]);
        std::fs::create_dir_all(mac.root().join("npm/bin")).unwrap();
        std::os::unix::fs::symlink(mac.root().join("npm/bin"), mac.0.path().join("login-bin"))
            .unwrap();
        assert_eq!(mac.install(), Some(0));
        assert_eq!(mac.terminal(&[".local/bin"], "claude"), "new claude\n");
    }
    #[test]
    fn the_bd_that_must_run_is_the_one_the_app_and_agents_use() {
        let mac = FakeMac::new(EVERY_TOOL);
        mac.move_tool("bd", "login-bin");
        mac.put(".local/bin/bd", "exit 1");
        assert_eq!(mac.install(), Some(0));
        let probe = mac.run(PROBE).1;
        assert!(probe.contains("bd=1\n"), "{probe}");
    }
    #[test]
    fn a_node_without_npm_and_an_npm_cut_off_partway_dont_stop_setup() {
        let mac = FakeMac::new(EVERY_TOOL);
        let npm = mac.0.path().join("own-bin/npm");
        let served = mac.0.path().join("served/x/bin");
        std::fs::create_dir_all(&served).unwrap();
        std::fs::rename(&npm, served.join("npm")).unwrap();
        std::fs::copy(mac.0.path().join("own-bin/node"), served.join("node")).unwrap();
        assert!(std::process::Command::new("/bin/sh")
            .args(["-c", "a=node-v26.15.0-darwin-arm64.tar.gz; tar -czf $a x && shasum -a 256 $a > SHASUMS256.txt"])
            .current_dir(mac.0.path().join("served"))
            .status()
            .unwrap()
            .success());
        assert_eq!(mac.install(), Some(0));
        // What npm leaves when it is stopped while it moves the old copy aside.
        for left in ["@openai/.codex-a1B2c3", "@anthropic-ai/.claude-code-a1B2c3"] {
            std::fs::create_dir_all(mac.root().join("npm/lib/node_modules").join(left)).unwrap();
        }
        assert_eq!(mac.install(), Some(0));
    }
    #[test]
    fn only_a_mac_with_no_kitchen_or_none_running_counts_as_running_no_swarm() {
        let swarm = |running: bool| {
            serde_json::from_value::<crate::bridge::KitchenInfo>(serde_json::json!({
                "id": "k1", "name": "k", "root": "/w", "running": running
            }))
            .unwrap()
        };
        assert!(!any_swarm_runs(Ok(vec![])));
        assert!(!any_swarm_runs(Ok(vec![swarm(false)])));
        assert!(any_swarm_runs(Ok(vec![swarm(false), swarm(true)])));
        assert!(!any_swarm_runs(Err(BridgeError::MissingTool(
            "kitchen".into()
        ))));
        assert!(any_swarm_runs(Err(BridgeError::Unreachable("down".into()))));
        assert!(any_swarm_runs(Err(BridgeError::Failed("ls".into()))));
    }
    #[test]
    fn a_failed_install_leaves_no_stamp_or_download_and_says_which_bd_is_broken() {
        // A bd that doesn't match its checksum is never installed.
        let mac = FakeMac::new(EVERY_TOOL);
        let sums = mac.0.path().join("served/checksums.txt");
        let bad = mac.read("served/checksums.txt");
        std::fs::write(&sums, format!("{}{}", "0".repeat(64), &bad[64..])).unwrap();
        assert!(!matches!(mac.install(), Some(0 | 24)));
        assert!(!mac.root().join("bd/bin/bd").exists());
        assert!(!mac.root().join("latest").exists());
        assert_eq!(mac.scratch_left(), 0);
        // The person's own bd is found first, so one that can't run is theirs to fix.
        let mac = FakeMac::new(EVERY_TOOL);
        mac.tool("bd", "exit 1");
        assert_eq!(mac.install(), Some(24));
        assert!(!mac.root().join("latest").exists());
        // Yoke's own that can't run isn't blamed on a bd the person doesn't have.
        let has: Vec<_> = EVERY_TOOL.iter().copied().filter(|t| *t != "bd").collect();
        let mac = FakeMac::new(&has);
        mac.serve_bd("exit 1");
        assert_eq!(mac.install(), Some(23));
        let f = fake(vec![
            out(facts(true, true).replace("bd=1", "bd=0")),
            Output {
                code: Some(24),
                stdout: String::new(),
                stderr: String::new(),
            },
        ]);
        let err = prepare(&f, &target()).unwrap_err().to_string();
        assert!(
            err.contains("The bd already on that Mac doesn't run"),
            "{err}"
        );
    }
    #[test]
    fn cleanup_removes_only_old_marked_scratch_and_keeps_links_and_personal_files() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join(".local/share/yoke-worker");
        std::fs::create_dir_all(&root).unwrap();
        let old = root.join("download.old");
        std::fs::create_dir(&old).unwrap();
        std::fs::write(old.join(".yoke-owned"), "Yoke worker download scratch\n").unwrap();
        std::fs::File::open(&old)
            .unwrap()
            .set_times(
                std::fs::FileTimes::new()
                    .set_modified(std::time::SystemTime::now() - Duration::from_secs(3 * 86400)),
            )
            .unwrap();
        let keep = root.join("download.personal");
        std::fs::create_dir(&keep).unwrap();
        std::fs::write(keep.join("notes"), "keep").unwrap();
        std::os::unix::fs::symlink(&keep, root.join("download.link")).unwrap();
        let before = std::time::SystemTime::now() - Duration::from_secs(3 * 86400);
        std::fs::File::open(&keep)
            .unwrap()
            .set_times(std::fs::FileTimes::new().set_modified(before))
            .unwrap();
        let fresh = root.join("download.fresh");
        std::fs::create_dir(&fresh).unwrap();
        std::fs::write(fresh.join(".yoke-owned"), "Yoke worker download scratch\n").unwrap();
        let wrong = root.join("download.wrong");
        std::fs::create_dir(&wrong).unwrap();
        std::fs::write(wrong.join(".yoke-owned"), "not Yoke").unwrap();
        std::fs::File::open(&wrong)
            .unwrap()
            .set_times(std::fs::FileTimes::new().set_modified(before))
            .unwrap();
        let t = Target {
            host: "fake".into(),
            folder: "/tmp/fake".into(),
            name: "Fake".into(),
            signin_code: None,
        };
        assert!(std::process::Command::new("/bin/sh")
            .arg("-c")
            .arg(script(&t, include_str!("worker/cleanup.sh")))
            .env("HOME", temp.path())
            .status()
            .unwrap()
            .success());
        assert!(!old.exists());
        assert!(fresh.is_dir());
        assert!(wrong.is_dir());
        assert_eq!(std::fs::read_to_string(keep.join("notes")).unwrap(), "keep");
        assert!(root.join("download.link").is_symlink());
    }
    #[test]
    fn each_way_a_mac_turns_ssh_away_gets_its_own_words() {
        use crate::bridge::*;
        let crate::bridge::tests::Rig { dir, bridge } = crate::bridge::tests::Rig::new();
        let stop = Arc::new(crate::stop::Stop::load(dir.path()));
        let said = |host: &str| folders(&bridge, Arc::clone(&stop), host, "").unwrap_err();
        let refused = |s: &str| BridgeError::Refused(s.into());
        assert_eq!(said("refused"), refused(WORKER_REMOTE_LOGIN_OFF));
        assert_eq!(said("down"), refused(WORKER_ASLEEP));
        assert_eq!(said("nowhere"), refused(WORKER_NOT_FOUND));
        assert_eq!(said("denied"), refused(WORKER_SIGNIN_SAME_NAME));
        assert_eq!(said("pat@denied"), refused(WORKER_SIGNIN_TYPED_NAME));
        // Anything else ssh says stays off the screen.
        assert_eq!(said("reset"), BridgeError::Unreachable("reset".into()));
    }

    #[test]
    fn a_resumed_noncheck_action_replaces_its_cancelled_token_before_fake_ssh() {
        let crate::bridge::tests::Rig { dir, bridge } = crate::bridge::tests::Rig::new();
        let mut t = target();
        t.host = "down".into();
        jobs()
            .lock()
            .unwrap()
            .insert(t.key(), (Arc::new(AtomicBool::new(true)), false));
        let error = act(
            Arc::new(bridge),
            Arc::new(crate::stop::Stop::load(dir.path())),
            t.clone(),
            Action::Install,
        )
        .unwrap_err();
        assert_eq!(
            error,
            BridgeError::Refused(crate::bridge::WORKER_ASLEEP.into()),
            "it must reach fake SSH, not reuse a cancelled token"
        );
        assert!(!jobs()
            .lock()
            .unwrap()
            .get(&t.key())
            .unwrap()
            .0
            .load(Ordering::SeqCst));
    }
}
