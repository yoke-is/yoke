//! Worker bootstrap over the existing bridge. Never copies a login or removes user files.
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
use std::time::Duration;

#[derive(Clone, Debug, Deserialize)]
pub struct Target {
    pub host: String,
    pub folder: String,
    pub name: String,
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
}
#[derive(Clone, Debug, Serialize)]
pub struct Check {
    phase: &'static str,
    tools: Vec<Tool>,
    free_gb: f64,
    detail: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    url: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    project: Option<String>,
}
#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Action {
    Check,
    Install,
    Login,
    Status,
    Start,
    Cancel,
    Disconnect,
    Cleanup,
}

trait Remote {
    fn run(&self, script: &str, timeout: Duration) -> Result<Output>;
}
fn script(target: &Target, body: &str) -> String {
    format!("{{\numask 077\nroot=\"$HOME/.local/share/yoke-worker\"\nfolder={}\nexport PATH=\"$root/node/bin:$root/cargo/bin:$root/npm/bin:$HOME/.local/bin:$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin\"\n[ ! -d \"$root/rustup\" ] || export CARGO_HOME=\"$root/cargo\" RUSTUP_HOME=\"$root/rustup\"\n{}\n}}\n", sh_quote(&target.folder), body)
}
fn inspect(remote: &impl Remote, target: &Target) -> Result<Check> {
    target.validate()?;
    let out = remote.run(
        &script(target, include_str!("worker/probe.sh")),
        Duration::from_secs(30),
    )?;
    if !out.success() || out.stdout.len() > 65536 {
        return Err(failed("Couldn't read the worker Mac."));
    }
    let fields: HashMap<_, _> = out
        .stdout
        .lines()
        .filter_map(|l| l.split_once('='))
        .collect();
    let yes = |key| fields.get(key) == Some(&"1");
    let free_gb = fields
        .get("free_kb")
        .and_then(|s| s.parse::<u64>().ok())
        .ok_or_else(|| failed("Couldn't read free disk space."))? as f64
        / 1048576.0;
    let tools: Vec<_> = [
        ("Codex", "codex"),
        ("Rust", "rustc"),
        ("Node.js", "node"),
        ("Swarm engine", "kitchen"),
        ("Session host", "tmux"),
    ]
    .into_iter()
    .map(|(id, key)| Tool {
        id,
        ready: yes(key),
    })
    .collect();
    let (phase, detail) = if fields.get("os") != Some(&"Darwin")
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
    } else if !yes("kitchen") || !yes("tmux") {
        (
            "blocked",
            "This Mac needs a running swarm engine and session host before it can accept workers.",
        )
    } else if free_gb < 6.0 {
        ("blocked","At least 6 GB is needed. Setup removes only its own temporary downloads; your files were kept.")
    } else if tools.iter().any(|t| !t.ready) {
        ("missing", "Yoke can install the missing tools on this Mac.")
    } else if !yes("signed_in") {
        (
            "signin",
            "Tools are ready. Sign in once to run Codex agents.",
        )
    } else {
        ("ready", "Signed in. Ready to start worker agents.")
    };
    let code = fields
        .get("code")
        .filter(|s| {
            s.len() <= 10
                && s.bytes()
                    .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == b'-')
        })
        .map(|s| s.to_string());
    let url = code
        .as_ref()
        .map(|_| "https://auth.openai.com/codex/device");
    Ok(Check {
        phase,
        tools,
        free_gb,
        detail: detail.into(),
        code,
        url,
        project: None,
    })
}
fn prepare(remote: &impl Remote, target: &Target) -> Result<Check> {
    let before = inspect(remote, target)?;
    if before.phase != "missing" {
        return Ok(before);
    }
    let out = remote.run(
        &script(target, include_str!("worker/install.sh")),
        Duration::from_secs(900),
    )?;
    if !out.success() {
        return Err(failed(
            "Tool installation didn't finish. Existing tools and project files were kept.",
        ));
    }
    inspect(remote, target)
}
fn failed(message: &str) -> BridgeError {
    BridgeError::Failed(message.into())
}
type Jobs = Mutex<HashMap<String, Arc<AtomicBool>>>;
static CONNECTION_LOCK: Mutex<()> = Mutex::new(());
static INSTALLING: Mutex<Vec<String>> = Mutex::new(Vec::new());
struct InstallGuard(String);
impl Drop for InstallGuard {
    fn drop(&mut self) {
        INSTALLING.lock().unwrap().retain(|h| h != &self.0);
    }
}
static JOBS: OnceLock<Jobs> = OnceLock::new();
static LOGINS: OnceLock<Mutex<std::collections::HashSet<String>>> = OnceLock::new();
fn jobs() -> &'static Jobs {
    JOBS.get_or_init(|| Mutex::new(HashMap::new()))
}
struct BridgeRemote<'a> {
    bridge: &'a KitchenBridge,
    host: &'a str,
    stop: Arc<crate::stop::Stop>,
    cancel: Arc<AtomicBool>,
}
impl Remote for BridgeRemote<'_> {
    fn run(&self, script: &str, timeout: Duration) -> Result<Output> {
        self.bridge.worker_script(self.host, script, timeout, &|| {
            self.stop.is_stopped() || self.cancel.load(Ordering::SeqCst)
        })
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

fn engine_for(b: &KitchenBridge, target: &Target) -> Result<crate::bridge::KitchenInfo> {
    let list = b.list_kitchens(&target.host)?;
    let projects = b.store().load_projects()?.unwrap_or_default();
    let saved = projects
        .iter()
        .find(|p| p.kitchen.host == target.host && p.folder == target.folder);
    let running: Vec<_> = list.into_iter().filter(|k| k.running).collect();
    if let Some(found) = running.iter().find(|k| {
        saved.is_some_and(|p| p.kitchen.name == k.id || p.kitchen.name == k.name)
            || k.cwd.as_deref() == Some(target.folder.as_str())
    }) {
        return Ok(found.clone());
    }
    if running.len() == 1 {
        return Ok(running[0].clone());
    }
    Err(failed(
        "Choose a folder with a running swarm engine on that Mac.",
    ))
}
fn connected(b: &KitchenBridge, target: &Target, mut check: Check) -> Check {
    if check.phase != "blocked" && engine_for(b, target).is_err() {
        check.phase = "blocked";
        check.detail =
            "This folder needs an existing running swarm engine on the worker Mac.".into();
    }
    if let Ok(all) = load(b) {
        check.project = all
            .iter()
            .find(|c| c.host == target.host && c.folder == target.folder)
            .map(|c| c.project.clone());
    }
    check
}

fn log_action(b: &KitchenBridge, target: &Target, action: Action) -> Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let label = match action {
        Action::Install => "install tools",
        Action::Login => "device sign-in",
        Action::Start => "start worker",
        Action::Disconnect => "disconnect worker",
        Action::Cleanup => "clean owned downloads",
        Action::Cancel => "cancel setup",
        _ => return Ok(()),
    };
    std::fs::create_dir_all(b.store().dir())?;
    let mut file = std::fs::OpenOptions::new()
        .append(true)
        .create(true)
        .mode(0o600)
        .open(b.store().dir().join("worker-actions.jsonl"))?;
    let event = serde_json::json!({"at":std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis(),"requested":label,"host":target.host,"folder":target.folder});
    let mut bytes =
        serde_json::to_vec(&event).map_err(|_| failed("Couldn't record worker setup."))?;
    bytes.push(b'\n');
    file.write_all(&bytes)?;
    Ok(())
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
        if let Some(flag) = jobs().lock().unwrap().get(&key) {
            flag.store(true, Ordering::SeqCst);
        }
        return Ok(Check {
            phase: "blocked",
            tools: vec![],
            free_gb: 0.0,
            detail: "Setup cancelled. Installed tools and your project files were kept.".into(),
            code: None,
            url: None,
            project: None,
        });
    }
    if stop.is_stopped() {
        return Err(failed(
            "Yoke is stopped. Resume before setting up a worker.",
        ));
    }
    let (cancel, fresh) = {
        let mut all = jobs().lock().unwrap();
        let fresh =
            !all.contains_key(&key) || all.get(&key).is_some_and(|f| f.load(Ordering::SeqCst));
        if fresh {
            all.insert(key.clone(), Arc::new(AtomicBool::new(false)));
        }
        (Arc::clone(all.get(&key).unwrap()), fresh)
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
            inspect(&remote, &target)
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
            let check = connected(&b, &target, inspect(&remote, &target)?);
            if check.phase == "blocked" {
                return Ok(check);
            }
            prepare(&remote, &target)
        }
        Action::Check | Action::Status => Ok(connected(&b, &target, inspect(&remote, &target)?)),
        Action::Login => {
            let check = inspect(&remote, &target)?;
            if check.phase != "signin" {
                return Ok(check);
            }
            if !LOGINS
                .get_or_init(|| Mutex::new(Default::default()))
                .lock()
                .unwrap()
                .insert(target.host.clone())
            {
                return Ok(check);
            }
            let bridge = Arc::clone(&b);
            let host = target.host.clone();
            let body = script(&target, include_str!("worker/login.sh"));
            // one-shot: one cancellable device-auth attempt; never restarted on Resume.
            std::thread::spawn(move || {
                let _ = bridge.worker_script(&host, &body, Duration::from_secs(600), &|| {
                    stop.is_stopped() || cancel.load(Ordering::SeqCst)
                });
                LOGINS.get().unwrap().lock().unwrap().remove(&host);
            });
            Ok(check)
        }
        Action::Start => {
            let _connection = CONNECTION_LOCK.lock().unwrap();
            let mut check = inspect(&remote, &target)?;
            if check.phase != "ready" {
                return Ok(check);
            }
            let engine = engine_for(&b, &target)?;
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
                let text = b.kitchen_call(&target.host, &engine.id, &["status"])?;
                let status: serde_json::Value = serde_json::from_str(&text)
                    .map_err(|_| failed("Couldn't read existing workers."))?;
                if status
                    .get("agents")
                    .and_then(|a| a.as_array())
                    .is_some_and(|a| {
                        a.iter().any(|a| {
                            a.get("name").and_then(|n| n.as_str()) == Some(target.cook().as_str())
                        })
                    })
                {
                    return Err(failed(
                        "That worker name is already in use. Existing agents were kept.",
                    ));
                }
            }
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
                    b.store().add_project(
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
                });
                if let Err(error) = save(&b, &all) {
                    if created {
                        let _ = b.store().remove_project(&p.id);
                    }
                    return Err(error);
                }
                p
            };
            let cook = target.cook();
            let start=format!("cd {} || exit 1\nkitchen --kitchen-id {} hire --backend codex --cwd {} {} </dev/null",sh_quote(&target.folder),sh_quote(&engine.id),sh_quote(&target.folder),sh_quote(&cook));
            if !b.status(&project)?.agents.iter().any(|a| a.name == cook) {
                let out = remote.run(&script(&target, &start), Duration::from_secs(90))?;
                if !out.success() {
                    return Err(failed("Worker couldn't start. Its connection is recorded; retry or disconnect it."));
                }
            }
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
            check.phase = "running";
            check.detail="Worker agent is running on your other Mac. Disconnect stops only this worker; installed tools stay.".into();
            check.project = Some(project.id);
            Ok(check)
        }
        Action::Disconnect => {
            let _connection = CONNECTION_LOCK.lock().unwrap();
            let mut all = load(&b)?;
            let i = all
                .iter()
                .position(|c| c.host == target.host && c.folder == target.folder)
                .ok_or_else(|| failed("No worker connection is recorded for this folder."))?;
            let c = &all[i];
            let body = format!(
                "kitchen --kitchen-id {} clock-out {} </dev/null",
                sh_quote(&c.kitchen),
                sh_quote(&c.cook)
            );
            let status: serde_json::Value =
                serde_json::from_str(&b.kitchen_call(&c.host, &c.kitchen, &["status"])?).map_err(
                    |_| failed("Couldn't confirm worker state. Its connection was kept."),
                )?;
            let agents = status
                .get("agents")
                .and_then(|a| a.as_array())
                .ok_or_else(|| failed("Couldn't confirm worker state. Its connection was kept."))?;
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
            if c.created_project
                && b.store()
                    .load_projects()?
                    .unwrap_or_default()
                    .iter()
                    .any(|p| p.id == c.project)
            {
                b.store().remove_project(&c.project)?;
            }
            all.remove(i);
            save(&b, &all)?;
            Ok(Check {
                phase: "blocked",
                tools: vec![],
                free_gb: 0.0,
                detail: "Worker disconnected. Installed tools and project files were kept.".into(),
                code: None,
                url: None,
                project: None,
            })
        }
        Action::Cancel => unreachable!(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;
    struct Fake {
        replies: Mutex<VecDeque<Output>>,
        scripts: Mutex<Vec<String>>,
    }
    impl Remote for Fake {
        fn run(&self, body: &str, _: Duration) -> Result<Output> {
            self.scripts.lock().unwrap().push(body.into());
            Ok(self
                .replies
                .lock()
                .unwrap()
                .pop_front()
                .expect("unexpected remote call"))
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
        format!("os=Darwin\narch=arm64\nfree_kb=41943040\nfolder=1\nkitchen=1\ntmux=1\ncodex={}\nrustc={}\nnode={}\nsigned_in={}\n",u8::from(ready),u8::from(ready),u8::from(ready),u8::from(signed))
    }
    fn fake(replies: Vec<Output>) -> Fake {
        Fake {
            replies: Mutex::new(replies.into()),
            scripts: Mutex::new(vec![]),
        }
    }
    fn target() -> Target {
        Target {
            host: "fake-worker.local".into(),
            folder: "/Users/test/project 'quoted'".into(),
            name: "Worker".into(),
        }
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
    fn low_disk_and_missing_engine_never_run_an_installer() {
        for facts in [
            facts(false, false).replace("41943040", "1024"),
            facts(false, false).replace("kitchen=1", "kitchen=0"),
        ] {
            let f = fake(vec![out(facts)]);
            assert_eq!(prepare(&f, &target()).unwrap().phase, "blocked");
            assert_eq!(f.scripts.lock().unwrap().len(), 1);
        }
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
        assert_eq!(c.url, Some("https://auth.openai.com/codex/device"));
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
    fn generated_scripts_are_valid_shell_without_executing_them() {
        use std::io::Write;
        use std::process::{Command, Stdio};
        for body in [
            include_str!("worker/probe.sh"),
            include_str!("worker/install.sh"),
            include_str!("worker/login.sh"),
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
        };
        let cook = target.cook();
        let marker = dir.path().join("worker.started");
        let log = dir.path().join("worker.actions");
        let status=serde_json::json!({"kitchen_id":"i1","agents":[{"name":cook,"role":"eng","state":"idle","backend":"codex"}]}).to_string();
        let kitchens=serde_json::json!({"kitchens":[{"id":"i1","name":"chef","cwd":target.folder,"running":true}]}).to_string();
        let body=format!("#!/bin/sh\n[ \"$1\" != --kitchen-id ] || shift 2\nprintf '%s\\n' \"$1\" >> {log}\ncase \"$1\" in\nls) printf '%s\\n' {kitchens} ;;\nstatus) if [ -f {marker} ]; then printf '%s\\n' {status}; else printf '%s\\n' '{{\"kitchen_id\":\"i1\",\"agents\":[]}}'; fi ;;\nhire) touch {marker} ;;\nclock-out) rm -f {marker} ;;\nesac\n",log=sh_quote(&log.display().to_string()),marker=sh_quote(&marker.display().to_string()),status=sh_quote(&status),kitchens=sh_quote(&kitchens));
        std::fs::write(dir.path().join("kitchen"), body).unwrap();
        let bin = dir.path().join(".local/bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::os::unix::fs::symlink(dir.path().join("kitchen"), bin.join("kitchen")).unwrap();
        let ssh=format!("#!/bin/sh\nbody=$(cat)\ncase \"$body\" in *'Only machine facts'*) printf '%s' {facts} ;; *) printf '%s' \"$body\" | HOME={home} /bin/sh -s ;; esac\n",facts=sh_quote(&facts(true,true)),home=sh_quote(&dir.path().display().to_string()));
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
        let status_text = std::fs::read_to_string(dir.path().join("kitchen")).unwrap();
        let held = status_text.replace(
            "\"state\":\"idle\"",
            "\"state\":\"idle\",\"blocked\":{\"reason\":\"login\"}",
        );
        std::fs::write(dir.path().join("kitchen"), held).unwrap();
        let held_result = act(
            Arc::clone(&bridge),
            Arc::clone(&stop),
            target.clone(),
            Action::Start,
        );
        assert!(
            held_result.is_err(),
            "an idle-but-blocked worker cannot be reported running"
        );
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
        assert_eq!(
            std::fs::read_to_string(&log)
                .unwrap()
                .lines()
                .filter(|l| *l == "hire")
                .count(),
            1
        );
        act(Arc::clone(&bridge), stop, target, Action::Disconnect).unwrap();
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
    #[test]
    fn installer_skips_working_tools_and_cleans_only_its_own_failed_download() {
        use std::os::unix::fs::PermissionsExt;
        for fail in [false, true] {
            let temp = tempfile::tempdir().unwrap();
            let bin = temp.path().join("fake-bin");
            std::fs::create_dir(&bin).unwrap();
            let trace = temp.path().join("download-attempt");
            let write = |name: &str, body: String| {
                let p = bin.join(name);
                std::fs::write(&p, body).unwrap();
                std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o755)).unwrap();
            };
            write(
                "uname",
                "#!/bin/sh\ncase \"$1\" in -s) echo Darwin ;; *) echo arm64 ;; esac\n".into(),
            );
            write(
                "df",
                "#!/bin/sh\necho 'disk 99999999 0 41943040 1% /'\n".into(),
            );
            for tool in ["node", "rustc", "codex"] {
                write(
                    tool,
                    format!(
                        "#!/bin/sh\nexit {}\n",
                        if fail && tool == "node" { 1 } else { 0 }
                    ),
                );
            }
            write(
                "curl",
                format!(
                    "#!/bin/sh\ntouch {}\nexit 42\n",
                    sh_quote(&trace.display().to_string())
                ),
            );
            let root = temp.path().join(".local/share/yoke-worker");
            std::fs::create_dir_all(root.join("download.keep")).unwrap();
            let project = temp.path().join("project.txt");
            std::fs::write(&project, "person's work").unwrap();
            let target = Target {
                host: "fake".into(),
                folder: temp.path().display().to_string(),
                name: "Fake".into(),
            };
            let result = std::process::Command::new("/bin/sh")
                .arg("-c")
                .arg(script(&target, include_str!("worker/install.sh")).replacen(
                    "export PATH=\"",
                    &format!("export PATH=\"{}:", bin.display()),
                    1,
                ))
                .env_clear()
                .env("HOME", temp.path())
                .env("PATH", format!("{}:/usr/bin:/bin", bin.display()))
                .output()
                .unwrap();
            assert_eq!(
                result.status.success(),
                !fail,
                "{}",
                String::from_utf8_lossy(&result.stderr)
            );
            assert_eq!(trace.exists(), fail);
            assert_eq!(std::fs::read_to_string(project).unwrap(), "person's work");
            assert!(root.join("download.keep").is_dir());
            assert_eq!(
                std::fs::read_dir(root)
                    .unwrap()
                    .filter_map(|e| e.ok())
                    .filter(|e| e.file_name().to_string_lossy().starts_with("download."))
                    .count(),
                1
            );
        }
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
    fn a_resumed_noncheck_action_replaces_its_cancelled_token_before_fake_ssh() {
        let crate::bridge::tests::Rig { dir, bridge } = crate::bridge::tests::Rig::new();
        let mut t = target();
        t.host = "down".into();
        jobs()
            .lock()
            .unwrap()
            .insert(t.key(), Arc::new(AtomicBool::new(true)));
        let error = act(
            Arc::new(bridge),
            Arc::new(crate::stop::Stop::load(dir.path())),
            t.clone(),
            Action::Install,
        )
        .unwrap_err();
        assert!(
            matches!(error, BridgeError::Unreachable(_)),
            "it must reach fake SSH, not reuse a cancelled token: {error}"
        );
        assert!(!jobs()
            .lock()
            .unwrap()
            .get(&t.key())
            .unwrap()
            .load(Ordering::SeqCst));
    }
}
