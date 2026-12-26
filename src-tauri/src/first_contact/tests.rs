use super::*;
use std::cell::{Cell, RefCell};

const P384: &str = "AAAAE2VjZHNhLXNoYTItbmlzdHAzODQAAAAIbmlzdHAzODQAAABhBG4";
const KEY: &str = "AAAAC3NzaC1lZDI1NTE5AAAAIGtestkeyabc";
const OTHER: &str = "AAAAC3NzaC1lZDI1NTE5AAAAIGotherkeyxyz";
const PUBLIC: &str = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAImine ana@laptop";

fn host_key(kind: &str, key: &str) -> HostKey {
    HostKey {
        kind: kind.into(),
        key: key.into(),
    }
}

/// A Mac on the network whose answers the test scripts, and this Mac's files in a temp folder.
struct Fake {
    dir: tempfile::TempDir,
    step: Cell<ReachStep>,
    offers: RefCell<String>,
    password: &'static str,
    authorized: RefCell<Vec<String>>,
    stopped: Cell<bool>,
    made_key: Cell<bool>,
    /// ssh here logs in with a key other than the one Yoke adds there.
    uses_other_key: Cell<bool>,
    /// The password login drops after its script ran.
    breaks_off: Cell<bool>,
    /// How many scripts ran there over the key login.
    batches: Cell<u32>,
    /// Stop is pressed while the password login runs.
    stops_midway: Cell<bool>,
    proxied: Cell<bool>,
    port: Cell<u16>,
    /// The alias Yoke reached the Mac by, and the one the ssh config sets.
    reach_alias: RefCell<Option<String>>,
    config_alias: RefCell<Option<String>>,
    /// keyscan reaches nothing.
    silent: Cell<bool>,
    /// ssh says the Mac's key is revoked.
    revoked: Cell<bool>,
    /// The keys in the ssh config's list of revoked keys.
    revoked_list: RefCell<Option<Vec<&'static str>>>,
    /// ssh here takes one list of revoked keys at a time.
    old_ssh: Cell<bool>,
    known_hosts_command: Cell<bool>,
    /// Files the config names for the Mac's other names.
    revoking_too: RefCell<Vec<PathBuf>>,
    /// What the config sets for a name asked about by itself, and each name asked about so.
    config: RefCell<Vec<(&'static str, Target)>>,
    asked: RefCell<Vec<String>>,
    /// The config gives every name a longer host name.
    lengthens: Cell<bool>,
    /// A key the Mac offers wasn't read.
    partly_read: Cell<bool>,
    /// The person's known_hosts files, as their ssh config names them.
    user_files: RefCell<Vec<PathBuf>>,
}

impl Fake {
    fn new(step: ReachStep) -> Fake {
        let dir = tempfile::tempdir().unwrap();
        let user_files = vec![
            dir.path().join("ssh/known_hosts"),
            dir.path().join("ssh/known_hosts2"),
        ];
        // ssh only gets as far as asking for a login once the host key is saved.
        if step == ReachStep::Login {
            std::fs::create_dir_all(dir.path().join("ssh")).unwrap();
            std::fs::write(&user_files[0], format!("mini.local ssh-ed25519 {KEY}\n")).unwrap();
        }
        Fake {
            user_files: RefCell::new(user_files),
            dir,
            step: Cell::new(step),
            offers: RefCell::new(KEY.into()),
            password: "hunter2",
            authorized: RefCell::default(),
            stopped: Cell::new(false),
            made_key: Cell::new(false),
            uses_other_key: Cell::new(false),
            breaks_off: Cell::new(false),
            batches: Cell::new(0),
            stops_midway: Cell::new(false),
            proxied: Cell::new(false),
            port: Cell::new(22),
            reach_alias: RefCell::default(),
            config_alias: RefCell::default(),
            silent: Cell::new(false),
            revoked: Cell::new(false),
            revoked_list: RefCell::default(),
            old_ssh: Cell::new(false),
            known_hosts_command: Cell::new(false),
            revoking_too: RefCell::default(),
            config: RefCell::default(),
            asked: RefCell::default(),
            lengthens: Cell::new(false),
            partly_read: Cell::new(false),
        }
    }
    fn path(&self, file: &str) -> PathBuf {
        self.dir.path().join(file)
    }
    fn known_hosts(&self) -> PathBuf {
        self.dir.path().join("ssh/known_hosts")
    }
    fn write(&self, file: &str, text: &str) {
        let path = self.dir.path().join(file);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }
    fn hosts(&self) -> String {
        std::fs::read_to_string(self.known_hosts()).unwrap_or_default()
    }
    fn log_text(&self) -> String {
        std::fs::read_to_string(self.log()).unwrap_or_default()
    }
}

impl Link for Fake {
    fn reach(&self, _host: &str) -> Result<WorkerReach> {
        Ok(WorkerReach {
            step: self.step.get(),
            revoked: self.revoked.get(),
            address: "Mini.local".into(),
            alias: self.reach_alias.borrow().clone(),
        })
    }
    fn target(&self, _host: &str, reach: &WorkerReach) -> Result<Target> {
        Ok(Target {
            user: None,
            host: reach.address.to_lowercase(),
            port: self.port.get(),
            alias: self.config_alias.borrow().clone(),
            proxied: self.proxied.get(),
            known_hosts_command: self.known_hosts_command.get(),
            user_files: self.user_files.borrow().clone(),
            global_files: vec![self.dir.path().join("etc/ssh_known_hosts")],
            revoking_too: self.revoking_too.borrow().clone(),
            revoked_lists: (self.revoked_list.borrow().iter())
                .map(|_| "/revoked".into())
                .collect(),
            given: vec![],
        })
    }
    fn config_for(&self, name: &str) -> Result<Target> {
        self.asked.borrow_mut().push(name.into());
        assert!(self.asked.borrow().len() < 100, "still asking");
        if self.lengthens.get() {
            return Ok(Target {
                host: format!("x{name}.lan"),
                ..Target::default()
            });
        }
        let config = self.config.borrow();
        let set = config.iter().find(|(n, _)| *n == name);
        Ok(set.map(|(_, t)| t.clone()).unwrap_or_default())
    }
    fn scan(&self, _host: &str, _port: u16) -> Result<(Vec<HostKey>, bool)> {
        if self.silent.get() {
            return Ok((vec![], false));
        }
        // A type Yoke never saves, then RSA, as keyscan may answer in any order.
        let keys = [
            ("ecdsa-sha2-nistp384", P384),
            ("ssh-rsa", "AAAAB3NzaC1yc2EAAAADAQABAAABrsa"),
            ("ssh-ed25519", &self.offers.borrow()),
        ];
        let keys = keys.map(|(kind, key)| host_key(kind, key)).to_vec();
        Ok((keys, !self.partly_read.get()))
    }
    fn fingerprint(&self, key: &HostKey) -> Result<String> {
        Ok(format!("SHA256:{}", &key.key[key.key.len() - 3..]))
    }
    fn known(&self, name: &str, files: &[PathBuf]) -> Result<Vec<HostKey>> {
        let mut found = vec![];
        for file in files {
            for line in std::fs::read_to_string(file).unwrap_or_default().lines() {
                // As `ssh-keygen -F` does, a marked line (`@revoked name …`) is found by its name.
                let mut words = line.split_whitespace().skip_while(|w| w.starts_with('@'));
                let names = words.next().unwrap_or_default();
                if names.split(',').any(|n| n == name) {
                    let mut word = || words.next().unwrap_or_default();
                    found.push(host_key(word(), word()));
                }
            }
        }
        Ok(found)
    }
    fn listed_revoked(&self, _list: &Path, key: &HostKey) -> Result<bool> {
        Ok((self.revoked_list.borrow().iter().flatten()).any(|k| *k == key.key))
    }
    fn takes_lists(&self, _lists: &[PathBuf]) -> Result<bool> {
        Ok(!self.old_ssh.get())
    }
    fn public_key(&self) -> Result<(String, bool)> {
        Ok((PUBLIC.into(), self.made_key.get()))
    }
    fn with_password(
        &self,
        _reach: &WorkerReach,
        _target: &Target,
        password: &str,
        script: &str,
    ) -> Result<String> {
        if self.revoked.get() {
            return Err(refused(PASSWORD_REVOKED));
        }
        if password != self.password {
            return Err(refused(&format!("{WRONG_PASSWORD}.")));
        }
        let line = script.split('\'').nth(1).unwrap().to_string();
        if self.authorized.borrow().contains(&line) {
            self.step.set(ReachStep::Ready);
            return Ok(String::new());
        }
        self.authorized.borrow_mut().push(line);
        if !self.uses_other_key.get() {
            self.step.set(ReachStep::Ready);
        }
        if self.stops_midway.get() {
            self.stopped.set(true);
        }
        if self.breaks_off.get() {
            return Err(refused("The connection to that Mac dropped."));
        }
        Ok(format!("{ADDED}\n"))
    }
    fn batch(&self, _host: &str, script: &str) -> Result<String> {
        self.batches.set(self.batches.get() + 1);
        if self.step.get() != ReachStep::Ready {
            return Err(refused("no key login"));
        }
        // The key line is the quoted argument after the script's grep.
        let line = script
            .split("xF '")
            .nth(1)
            .unwrap()
            .split('\'')
            .next()
            .unwrap()
            .to_string();
        if script.starts_with("grep -qxF") {
            let there = self.authorized.borrow().contains(&line);
            return Ok(if there {
                format!("{ADDED}\n")
            } else {
                String::new()
            });
        }
        self.authorized.borrow_mut().retain(|l| *l != line);
        self.step.set(ReachStep::Login);
        Ok(String::new())
    }
    fn log(&self) -> PathBuf {
        self.dir.path().join("worker-first-contact.jsonl")
    }
    fn stopped(&self) -> bool {
        self.stopped.get()
    }
}

#[test]
fn a_new_mac_shows_the_key_it_offers_and_saves_nothing_until_trusted() {
    let f = Fake::new(ReachStep::HostKey);
    let c = look(&f, "Mini.local").unwrap();
    assert_eq!(
        (c.step, c.fingerprint.as_deref(), c.key_type.as_deref()),
        ("trust", Some("SHA256:abc"), Some("ssh-ed25519"))
    );
    assert_eq!(f.hosts(), "", "looking saves no key");
}

#[test]
fn trusting_saves_exactly_the_key_shown_and_undo_removes_only_that_line() {
    let f = Fake::new(ReachStep::HostKey);
    std::fs::create_dir_all(f.known_hosts().parent().unwrap()).unwrap();
    std::fs::write(f.known_hosts(), "github.com ssh-ed25519 AAAAgithub").unwrap();
    let c = trust(&f, "Mini.local", "SHA256:abc").unwrap();
    assert_eq!(
        f.hosts(),
        format!("github.com ssh-ed25519 AAAAgithub\nmini.local ssh-ed25519 {KEY}\n")
    );
    assert_eq!(c.undo, vec!["trust"]);
    assert!(
        f.log_text().contains("\"action\":\"trust\""),
        "{}",
        f.log_text()
    );
    let c = undo(&f, "Mini.local", "trust").unwrap();
    assert_eq!(f.hosts(), "github.com ssh-ed25519 AAAAgithub\n");
    assert!(c.undo.is_empty());
    assert!(f.log_text().contains("\"action\":\"undo trust\""));
}

#[test]
fn a_key_that_changed_since_it_was_shown_is_not_saved() {
    let f = Fake::new(ReachStep::HostKey);
    *f.offers.borrow_mut() = OTHER.into();
    let e = trust(&f, "Mini.local", "SHA256:abc").unwrap_err();
    assert!(
        matches!(e, BridgeError::Refused(ref m) if m.contains("different key")),
        "{e:?}"
    );
    assert_eq!(f.hosts(), "");
}

#[test]
fn a_mac_whose_saved_key_differs_is_never_rekeyed() {
    let f = Fake::new(ReachStep::HostKey);
    std::fs::create_dir_all(f.known_hosts().parent().unwrap()).unwrap();
    std::fs::write(f.known_hosts(), format!("mini.local ssh-ed25519 {OTHER}\n")).unwrap();
    assert_eq!(look(&f, "Mini.local").unwrap().step, "changed");
    let c = trust(&f, "Mini.local", "SHA256:abc").unwrap();
    assert_eq!(c.step, "changed");
    assert_eq!(
        f.hosts(),
        format!("mini.local ssh-ed25519 {OTHER}\n"),
        "the saved key stays as it was"
    );
}

#[test]
fn authorizing_adds_this_macs_key_tagged_for_yoke_and_never_logs_the_password() {
    let f = Fake::new(ReachStep::Login);
    assert_eq!(look(&f, "Mini.local").unwrap().step, "login");
    let c = authorize(&f, "Mini.local", "hunter2").unwrap();
    assert_eq!(c.step, "ready");
    assert_eq!(
        *f.authorized.borrow(),
        vec!["ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAImine yoke-worker-setup".to_string()]
    );
    assert_eq!(c.undo, vec!["authorize"]);
    assert!(!f.log_text().contains("hunter2"));
    let c = undo(&f, "Mini.local", "authorize").unwrap();
    assert!(f.authorized.borrow().is_empty());
    assert_eq!((c.step, c.undo.len()), ("login", 0));
}

#[test]
fn a_wrong_password_adds_nothing_and_records_nothing() {
    let f = Fake::new(ReachStep::Login);
    assert!(authorize(&f, "Mini.local", "wrong").is_err());
    assert!(f.authorized.borrow().is_empty());
    assert_eq!(f.log_text(), "");
}

#[test]
fn a_key_made_for_setup_is_logged() {
    let f = Fake::new(ReachStep::Login);
    f.made_key.set(true);
    authorize(&f, "Mini.local", "hunter2").unwrap();
    assert!(f.log_text().contains("\"action\":\"make key\""));
}

#[test]
fn nothing_runs_while_everything_is_stopped() {
    let f = Fake::new(ReachStep::HostKey);
    f.stopped.set(true);
    for e in [
        look(&f, "Mini.local").unwrap_err(),
        trust(&f, "Mini.local", "SHA256:abc").unwrap_err(),
        authorize(&f, "Mini.local", "hunter2").unwrap_err(),
    ] {
        assert!(
            matches!(e, BridgeError::Refused(ref m) if m.contains("stopped")),
            "{e:?}"
        );
    }
    assert_eq!(f.hosts(), "");
}

#[test]
fn a_key_that_could_break_the_remote_quoting_is_refused() {
    assert!(tagged("ssh-ed25519 AAAA'; rm -rf ~ #").is_err());
    assert!(!valid_key("ssh-ed25519", "AAA'B"));
}

#[test]
fn a_key_already_there_is_never_claimed_so_undo_cant_remove_it() {
    let f = Fake::new(ReachStep::Login);
    let line = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAImine yoke-worker-setup".to_string();
    f.authorized.borrow_mut().push(line.clone());
    let c = authorize(&f, "Mini.local", "hunter2").unwrap();
    assert_eq!((c.step, c.undo.len()), ("ready", 0));
    assert!(undo(&f, "Mini.local", "authorize").is_err());
    assert_eq!(*f.authorized.borrow(), vec![line]);
}

#[test]
fn a_key_added_that_ssh_doesnt_use_says_so_instead_of_asking_again() {
    let f = Fake::new(ReachStep::Login);
    f.uses_other_key.set(true);
    let e = authorize(&f, "Mini.local", "hunter2").unwrap_err();
    assert!(
        matches!(e, BridgeError::Refused(ref m) if m.contains("still asks for a password")),
        "{e:?}"
    );
    assert!(
        f.log_text().contains("\"action\":\"authorize\""),
        "what was added stays undoable"
    );
}

#[test]
fn an_edited_record_is_never_run_there() {
    let f = Fake::new(ReachStep::Login);
    record(
        &f,
        "Mini.local",
        "authorize",
        "ssh-ed25519 AAAA'; rm -rf ~ #",
        std::path::Path::new(AUTHORIZED_KEYS),
        None,
    )
    .unwrap();
    assert!(undo(&f, "Mini.local", "authorize").is_err());
}

#[test]
fn the_shown_key_is_the_ed25519_one_whatever_order_keyscan_answers_in() {
    let f = Fake::new(ReachStep::HostKey);
    assert_eq!(
        look(&f, "Mini.local").unwrap().key_type.as_deref(),
        Some("ssh-ed25519")
    );
}

#[test]
fn a_mac_on_another_port_is_saved_under_the_name_ssh_checks() {
    let reach = WorkerReach {
        step: ReachStep::HostKey,
        revoked: false,
        address: "ana@Mini.local".into(),
        alias: None,
    };
    let at = |port, alias: Option<&str>| Target {
        user: None,
        host: "Mini.local".into(),
        port,
        alias: alias.map(str::to_string),
        proxied: false,
        ..Target::default()
    };
    assert_eq!(known_name(&reach, &at(22, None)), "mini.local");
    assert_eq!(known_name(&reach, &at(2222, None)), "[mini.local]:2222");
    assert_eq!(known_name(&reach, &at(2222, Some("studio"))), "studio");
}

#[test]
fn a_line_goes_on_its_own_line_after_a_file_without_a_final_newline() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("known_hosts");
    std::fs::write(&file, "a ssh-ed25519 AAAA").unwrap();
    append_line(&file, "b ssh-ed25519 BBBB").unwrap();
    assert_eq!(
        std::fs::read_to_string(&file).unwrap(),
        "a ssh-ed25519 AAAA\nb ssh-ed25519 BBBB\n"
    );
    let link = dir.path().join("link");
    std::os::unix::fs::symlink(&file, &link).unwrap();
    remove_line(&link, "a ssh-ed25519 AAAA").unwrap();
    assert!(
        std::fs::symlink_metadata(&link)
            .unwrap()
            .file_type()
            .is_symlink(),
        "the link stays a link"
    );
    assert_eq!(
        std::fs::read_to_string(&file).unwrap(),
        "b ssh-ed25519 BBBB\n"
    );
}

#[test]
fn a_changed_key_is_reported_even_when_keyscan_reaches_nothing() {
    let f = Fake::new(ReachStep::HostKey);
    std::fs::create_dir_all(f.known_hosts().parent().unwrap()).unwrap();
    std::fs::write(f.known_hosts(), format!("mini.local ssh-ed25519 {OTHER}\n")).unwrap();
    f.silent.set(true);
    assert_eq!(look(&f, "Mini.local").unwrap().step, "changed");
}

#[test]
fn a_mac_behind_a_proxy_is_never_offered_for_trust() {
    let f = Fake::new(ReachStep::HostKey);
    f.proxied.set(true);
    let c = look(&f, "Mini.local").unwrap();
    assert_eq!((c.step, c.fingerprint), ("proxied", None));
    let e = trust(&f, "Mini.local", "SHA256:abc").unwrap_err();
    assert!(
        matches!(e, BridgeError::Refused(ref m) if m.contains("through another machine")),
        "{e:?}"
    );
    assert_eq!(f.hosts(), "");
}

#[test]
fn a_trust_that_cant_be_logged_is_taken_back() {
    let f = Fake::new(ReachStep::HostKey);
    std::fs::create_dir_all(f.log()).unwrap();
    assert!(trust(&f, "Mini.local", "SHA256:abc").is_err());
    assert_eq!(f.hosts(), "");
}

#[test]
fn forgetting_removes_only_the_line_yoke_added() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("known_hosts");
    std::fs::write(&file, "a k1\nb k2\na k1\n").unwrap();
    remove_line(&file, "a k1").unwrap();
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "a k1\nb k2\n");
}

#[test]
fn a_saved_key_in_any_file_ssh_reads_is_a_changed_key_not_a_new_mac() {
    for file in ["ssh/known_hosts2", "etc/ssh_known_hosts"] {
        let f = Fake::new(ReachStep::HostKey);
        f.write(file, &format!("mini.local ssh-ed25519 {OTHER}\n"));
        assert_eq!(look(&f, "Mini.local").unwrap().step, "changed", "{file}");
        assert_eq!(
            trust(&f, "Mini.local", "SHA256:abc").unwrap().step,
            "changed"
        );
        assert_eq!(
            f.hosts(),
            "",
            "{file}: nothing is added beside the saved key"
        );
    }
}

#[test]
fn a_trusted_key_goes_to_the_file_ssh_config_names_and_undo_takes_it_from_there() {
    let f = Fake::new(ReachStep::HostKey);
    let mine = f.dir.path().join("elsewhere/hosts");
    *f.user_files.borrow_mut() = vec![mine.clone()];
    trust(&f, "Mini.local", "SHA256:abc").unwrap();
    assert_eq!(
        std::fs::read_to_string(&mine).unwrap(),
        format!("mini.local ssh-ed25519 {KEY}\n")
    );
    assert_eq!(f.hosts(), "", "~/.ssh/known_hosts isn't one ssh reads here");
    // The config may change after the trust; undo uses the file the trust wrote.
    *f.user_files.borrow_mut() = vec![f.known_hosts()];
    undo(&f, "Mini.local", "trust").unwrap();
    assert_eq!(std::fs::read_to_string(&mine).unwrap(), "");
}

#[test]
fn a_config_that_saves_no_host_keys_is_refused() {
    let f = Fake::new(ReachStep::HostKey);
    f.user_files.borrow_mut().clear();
    let e = trust(&f, "Mini.local", "SHA256:abc").unwrap_err();
    assert!(
        matches!(e, BridgeError::Refused(ref m) if m.contains("UserKnownHostsFile")),
        "{e:?}"
    );
}

#[test]
fn undo_of_a_line_already_gone_changes_nothing_and_says_so() {
    let f = Fake::new(ReachStep::HostKey);
    trust(&f, "Mini.local", "SHA256:abc").unwrap();
    f.write("ssh/known_hosts", "");
    assert!(
        look(&f, "Mini.local").unwrap().undo.is_empty(),
        "nothing is offered"
    );
    let e = undo(&f, "Mini.local", "trust").unwrap_err();
    assert!(
        matches!(e, BridgeError::Refused(ref m) if m.contains("no longer")),
        "{e:?}"
    );
    assert!(!f.log_text().contains("undo trust"), "no undo is logged");
}

/// Runs a remote script as the worker's shell would, with `home` as its home folder.
fn run_there(home: &std::path::Path, script: &str) -> String {
    let out = std::process::Command::new("/bin/sh")
        .arg("-c")
        .arg(script)
        .env("HOME", home)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout).unwrap()
}

#[test]
fn the_scripts_there_add_on_a_line_of_its_own_and_remove_only_that_line() {
    let home = tempfile::tempdir().unwrap();
    let file = home.path().join(".ssh/authorized_keys");
    let line = "ssh-ed25519 AAAAmine yoke-worker-setup";
    assert_eq!(
        run_there(home.path(), &authorize_script(line)),
        format!("{ADDED}\n")
    );
    assert_eq!(std::fs::read_to_string(&file).unwrap(), format!("{line}\n"));
    std::fs::write(&file, "ssh-rsa AAAAtheirs ana@old").unwrap();
    assert_eq!(
        run_there(home.path(), &authorize_script(line)),
        format!("{ADDED}\n")
    );
    assert_eq!(
        std::fs::read_to_string(&file).unwrap(),
        format!("ssh-rsa AAAAtheirs ana@old\n{line}\n")
    );
    assert_eq!(
        run_there(home.path(), &authorize_script(line)),
        "",
        "a line already there isn't claimed"
    );
    std::fs::write(&file, format!("{line} extra\n")).unwrap();
    assert_eq!(
        run_there(home.path(), &authorize_script(line)),
        format!("{ADDED}\n"),
        "a longer line holding it isn't it"
    );
    std::fs::write(&file, "").unwrap();
    assert_eq!(
        run_there(home.path(), &authorize_script(line)),
        format!("{ADDED}\n")
    );
    assert_eq!(
        std::fs::read_to_string(&file).unwrap(),
        format!("{line}\n"),
        "an empty file gets no blank line"
    );
    std::fs::write(&file, format!("ssh-rsa AAAAtheirs ana@old\n{line}\n")).unwrap();
    run_there(home.path(), &unauthorize_script(line));
    assert_eq!(
        std::fs::read_to_string(&file).unwrap(),
        "ssh-rsa AAAAtheirs ana@old\n"
    );
}

#[test]
fn a_key_added_before_the_login_dropped_is_still_recorded_and_undoable() {
    let f = Fake::new(ReachStep::Login);
    f.breaks_off.set(true);
    let c = authorize(&f, "Mini.local", "hunter2").unwrap();
    assert_eq!(
        (c.step, c.undo.as_slice()),
        ("ready", ["authorize"].as_slice())
    );
    undo(&f, "Mini.local", "authorize").unwrap();
    assert!(f.authorized.borrow().is_empty());
}

#[test]
fn nothing_changes_there_when_the_log_cant_be_written() {
    let f = Fake::new(ReachStep::Login);
    std::fs::create_dir_all(f.log()).unwrap();
    assert!(authorize(&f, "Mini.local", "hunter2").is_err());
    assert!(f.authorized.borrow().is_empty());
}

#[test]
fn removing_the_key_there_keeps_a_symlinked_list_and_never_empties_one_it_cant_read() {
    use std::os::unix::fs::PermissionsExt;
    let home = tempfile::tempdir().unwrap();
    let ssh = home.path().join(".ssh");
    std::fs::create_dir_all(&ssh).unwrap();
    let real = home.path().join("dotfiles-keys");
    let line = "ssh-ed25519 AAAAmine yoke-worker-setup";
    std::fs::write(&real, format!("ssh-rsa AAAAtheirs ana@old\n{line}\n")).unwrap();
    std::fs::set_permissions(&real, std::fs::Permissions::from_mode(0o644)).unwrap();
    std::os::unix::fs::symlink(&real, ssh.join("authorized_keys")).unwrap();
    run_there(home.path(), &unauthorize_script(line));
    assert!(std::fs::symlink_metadata(ssh.join("authorized_keys"))
        .unwrap()
        .file_type()
        .is_symlink());
    assert_eq!(
        std::fs::read_to_string(&real).unwrap(),
        "ssh-rsa AAAAtheirs ana@old\n"
    );
    assert_eq!(
        std::fs::metadata(&real).unwrap().permissions().mode() & 0o777,
        0o644
    );
    // Unreadable: the script fails and the list is untouched (root can read anything).
    // SAFETY: geteuid has no preconditions.
    if unsafe { libc::geteuid() } == 0 {
        return;
    }
    std::fs::write(&real, format!("ssh-rsa AAAAtheirs ana@old\n{line}\n")).unwrap();
    std::fs::set_permissions(&real, std::fs::Permissions::from_mode(0o200)).unwrap();
    let out = std::process::Command::new("/bin/sh")
        .arg("-c")
        .arg(unauthorize_script(line))
        .env("HOME", home.path())
        .output()
        .unwrap();
    std::fs::set_permissions(&real, std::fs::Permissions::from_mode(0o600)).unwrap();
    assert!(!out.status.success());
    assert_eq!(
        std::fs::read_to_string(&real).unwrap(),
        format!("ssh-rsa AAAAtheirs ana@old\n{line}\n")
    );
}

#[test]
fn a_wrong_password_is_not_followed_by_another_connection() {
    let f = Fake::new(ReachStep::Login);
    let e = authorize(&f, "Mini.local", "wrong").unwrap_err();
    assert!(
        matches!(e, BridgeError::Refused(ref m) if m.starts_with(WRONG_PASSWORD)),
        "{e:?}"
    );
    assert_eq!(f.batches.get(), 0);
}

#[test]
fn after_stop_a_dropped_login_isnt_followed_by_another_connection() {
    let f = Fake::new(ReachStep::Login);
    f.breaks_off.set(true);
    f.stops_midway.set(true);
    assert!(authorize(&f, "Mini.local", "hunter2").is_err());
    assert_eq!(f.batches.get(), 0);
}

#[test]
fn removing_the_key_there_follows_relative_and_chained_links() {
    let home = tempfile::tempdir().unwrap();
    let ssh = home.path().join(".ssh");
    let dots = home.path().join("dots");
    std::fs::create_dir_all(&ssh).unwrap();
    std::fs::create_dir_all(&dots).unwrap();
    let line = "ssh-ed25519 AAAAmine yoke-worker-setup";
    std::fs::write(
        dots.join("keys"),
        format!("{line}\nssh-rsa AAAAtheirs ana@old\n"),
    )
    .unwrap();
    std::os::unix::fs::symlink("keys", dots.join("link")).unwrap();
    std::os::unix::fs::symlink("../dots/link", ssh.join("authorized_keys")).unwrap();
    run_there(home.path(), &unauthorize_script(line));
    assert_eq!(
        std::fs::read_to_string(dots.join("keys")).unwrap(),
        "ssh-rsa AAAAtheirs ana@old\n"
    );
    assert!(std::fs::symlink_metadata(dots.join("link"))
        .unwrap()
        .file_type()
        .is_symlink());
    // A cycle is no file, so the script's first check ends it before the link walk.
    let cyc = tempfile::tempdir().unwrap();
    let s2 = cyc.path().join(".ssh");
    std::fs::create_dir_all(&s2).unwrap();
    std::os::unix::fs::symlink("b", s2.join("a")).unwrap();
    std::os::unix::fs::symlink("a", s2.join("b")).unwrap();
    std::os::unix::fs::symlink("a", s2.join("authorized_keys")).unwrap();
    let out = std::process::Command::new("/bin/sh")
        .arg("-c")
        .arg(unauthorize_script(line))
        .env("HOME", cyc.path())
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "a dangling cycle is no file, so there is nothing to remove"
    );
}

#[test]
fn a_mac_that_takes_no_password_is_not_probed_either() {
    struct NoPasswords(Fake);
    impl Link for NoPasswords {
        fn reach(&self, h: &str) -> Result<WorkerReach> {
            self.0.reach(h)
        }
        fn target(&self, h: &str, r: &WorkerReach) -> Result<Target> {
            self.0.target(h, r)
        }
        fn config_for(&self, name: &str) -> Result<Target> {
            self.0.config_for(name)
        }
        fn scan(&self, h: &str, p: u16) -> Result<(Vec<HostKey>, bool)> {
            self.0.scan(h, p)
        }
        fn fingerprint(&self, k: &HostKey) -> Result<String> {
            self.0.fingerprint(k)
        }
        fn known(&self, n: &str, files: &[PathBuf]) -> Result<Vec<HostKey>> {
            self.0.known(n, files)
        }
        fn listed_revoked(&self, list: &Path, k: &HostKey) -> Result<bool> {
            self.0.listed_revoked(list, k)
        }
        fn takes_lists(&self, lists: &[PathBuf]) -> Result<bool> {
            self.0.takes_lists(lists)
        }
        fn public_key(&self) -> Result<(String, bool)> {
            self.0.public_key()
        }
        fn with_password(&self, _: &WorkerReach, _: &Target, _: &str, _: &str) -> Result<String> {
            Err(refused(&format!("{NO_PASSWORDS}.")))
        }
        fn batch(&self, h: &str, s: &str) -> Result<String> {
            self.0.batch(h, s)
        }
        fn log(&self) -> PathBuf {
            self.0.log()
        }
        fn stopped(&self) -> bool {
            self.0.stopped()
        }
    }
    let f = NoPasswords(Fake::new(ReachStep::Login));
    let e = authorize(&f, "Mini.local", "hunter2").unwrap_err();
    assert!(
        matches!(e, BridgeError::Refused(ref m) if m.starts_with(NO_PASSWORDS)),
        "{e:?}"
    );
    assert_eq!(f.0.batches.get(), 0);
}

#[test]
fn undo_goes_newest_first_so_the_key_there_can_still_be_removed() {
    let f = Fake::new(ReachStep::HostKey);
    trust(&f, "Mini.local", "SHA256:abc").unwrap();
    f.step.set(ReachStep::Login);
    let c = authorize(&f, "Mini.local", "hunter2").unwrap();
    assert_eq!(c.undo, vec!["authorize"]);
    assert!(undo(&f, "Mini.local", "trust").is_err());
    assert_ne!(
        f.hosts(),
        "",
        "the trusted key stays while the key there is Yoke's"
    );
    let c = undo(&f, "Mini.local", "authorize").unwrap();
    assert_eq!(c.undo, vec!["trust"]);
    undo(&f, "Mini.local", "trust").unwrap();
    assert_eq!(f.hosts(), "");
}

#[test]
fn after_a_key_install_the_trust_is_undone_from_the_file_ssh_config_named() {
    let f = Fake::new(ReachStep::HostKey);
    let mine = f.dir.path().join("elsewhere/hosts");
    *f.user_files.borrow_mut() = vec![mine.clone()];
    trust(&f, "Mini.local", "SHA256:abc").unwrap();
    f.step.set(ReachStep::Login);
    authorize(&f, "Mini.local", "hunter2").unwrap();
    assert!(
        f.log_text().contains("authorized_keys"),
        "the install names its file"
    );
    undo(&f, "Mini.local", "authorize").unwrap();
    // The trust is still offered, though its line isn't in ~/.ssh/known_hosts.
    assert_eq!(look(&f, "Mini.local").unwrap().undo, vec!["trust"]);
    undo(&f, "Mini.local", "trust").unwrap();
    assert_eq!(std::fs::read_to_string(&mine).unwrap(), "");
}

#[test]
fn forget_waits_for_a_key_added_under_another_spelling_of_the_address() {
    let f = Fake::new(ReachStep::HostKey);
    trust(&f, "Mini.local", "SHA256:abc").unwrap();
    f.step.set(ReachStep::Login);
    authorize(&f, "jane@MINI.LOCAL", "hunter2").unwrap();
    assert!(
        look(&f, "Mini.local").unwrap().undo.is_empty(),
        "Forget isn't offered while the key there stands"
    );
    let e = undo(&f, "Mini.local", "trust").unwrap_err();
    assert!(
        matches!(e, BridgeError::Refused(ref m) if m.starts_with("Remove this Mac's key there first")),
        "{e:?}"
    );
    assert_ne!(f.hosts(), "", "the trusted key stays");
    assert_eq!(look(&f, "jane@MINI.LOCAL").unwrap().undo, vec!["authorize"]);
    undo(&f, "jane@MINI.LOCAL", "authorize").unwrap();
    assert_eq!(look(&f, "Mini.local").unwrap().undo, vec!["trust"]);
}

#[test]
fn undo_says_nothing_to_undo_unless_a_step_stands() {
    let f = Fake::new(ReachStep::HostKey);
    for what in ["trust", "authorize"] {
        let e = undo(&f, "Mini.local", what).unwrap_err();
        assert!(
            matches!(e, BridgeError::Refused(ref m) if m == "Nothing to undo for that Mac."),
            "{e:?}"
        );
    }
    trust(&f, "Mini.local", "SHA256:abc").unwrap();
    let e = undo(&f, "Mini.local", "authorize").unwrap_err();
    assert!(
        matches!(e, BridgeError::Refused(ref m) if m == "Nothing to undo for that Mac."),
        "{e:?}"
    );
    f.step.set(ReachStep::Login);
    assert_eq!(
        look(&f, "Mini.local").unwrap().undo,
        vec!["trust"],
        "trust alone still offers Forget"
    );
    authorize(&f, "Mini.local", "hunter2").unwrap();
    let e = undo(&f, "Mini.local", "trust").unwrap_err();
    assert!(
        matches!(e, BridgeError::Refused(ref m) if m.starts_with("Remove this Mac's key there first")),
        "{e:?}"
    );
}

#[test]
fn the_password_is_not_used_through_another_machine_or_without_the_persons_own_saved_key() {
    let f = Fake::new(ReachStep::Login);
    f.proxied.set(true);
    let e = authorize(&f, "Mini.local", "hunter2").unwrap_err();
    assert!(
        matches!(e, BridgeError::Refused(ref m) if m.contains("through another machine") && m.contains("I'll set up the key myself")),
        "{e:?}"
    );
    let g = Fake::new(ReachStep::Login);
    std::fs::remove_file(g.known_hosts()).unwrap();
    g.write(
        "etc/ssh_known_hosts",
        &format!("mini.local ssh-ed25519 {KEY}\n"),
    );
    let e = authorize(&g, "Mini.local", "hunter2").unwrap_err();
    assert!(
        matches!(e, BridgeError::Refused(ref m) if m.contains("shared list") && m.contains("I'll set up the key myself")),
        "{e:?}"
    );
    for m in [&f, &g] {
        assert!(m.authorized.borrow().is_empty(), "no login was tried");
        assert_eq!(m.log_text(), "", "nothing was made or recorded");
    }
}

#[test]
fn a_key_saved_under_the_bare_name_lets_the_password_reach_another_port_as_ssh_does() {
    let f = Fake::new(ReachStep::Login);
    f.port.set(2222);
    assert_eq!(
        f.hosts(),
        format!("mini.local ssh-ed25519 {KEY}\n"),
        "no line names the port"
    );
    let c = authorize(&f, "Mini.local", "hunter2").unwrap();
    assert_eq!(c.step, "ready");
}

#[test]
fn a_key_saved_under_the_bare_name_does_not_count_when_an_alias_applies() {
    let by_yoke = Fake::new(ReachStep::Login);
    *by_yoke.reach_alias.borrow_mut() = Some("studio".into());
    let by_config = Fake::new(ReachStep::Login);
    *by_config.config_alias.borrow_mut() = Some("studio".into());
    for f in [&by_yoke, &by_config] {
        f.port.set(2222);
        let e = authorize(f, "Mini.local", "hunter2").unwrap_err();
        assert!(
            matches!(e, BridgeError::Refused(ref m) if m.contains("isn't there")),
            "{e:?}"
        );
        assert!(f.authorized.borrow().is_empty(), "no login was tried");
        assert_eq!(f.log_text(), "");
    }
}

#[test]
fn a_mac_the_password_wont_be_used_for_is_shown_without_asking_for_one() {
    let proxied = Fake::new(ReachStep::Login);
    proxied.proxied.set(true);
    let shared = Fake::new(ReachStep::Login);
    std::fs::remove_file(shared.known_hosts()).unwrap();
    shared.write(
        "etc/ssh_known_hosts",
        &format!("mini.local ssh-ed25519 {KEY}\n"),
    );
    let c = look(&proxied, "Mini.local").unwrap();
    assert_eq!(
        (c.step, c.no_password),
        ("own_key", Some(NoPassword::Proxied))
    );
    let c = look(&shared, "Mini.local").unwrap();
    assert_eq!(
        (c.step, c.no_password.clone()),
        ("own_key", Some(NoPassword::NotOwnKey))
    );
    assert_eq!(
        serde_json::to_value(&c).unwrap()["no_password"],
        "not_own_key",
        "the window reads the reason by this name"
    );
    // The person's own key: the password step, with no reason.
    let own = Fake::new(ReachStep::Login);
    let c = look(&own, "Mini.local").unwrap();
    assert_eq!((c.step, c.no_password), ("login", None));
    for f in [&proxied, &shared, &own] {
        assert!(f.authorized.borrow().is_empty());
        assert_eq!(f.log_text(), "");
    }
}

#[test]
fn a_key_trusted_only_under_another_name_shows_as_that_mac_and_trust_adds_the_new_name() {
    let f = Fake::new(ReachStep::HostKey);
    f.write(
        "ssh/known_hosts",
        &format!("100.64.0.7 ssh-ed25519 {KEY}\n"),
    );
    let c = look(&f, "Mini.local").unwrap();
    assert_eq!(
        (
            c.step,
            c.fingerprint.as_deref(),
            c.key_type.as_deref(),
            c.known_key,
            c.known_as.as_deref()
        ),
        (
            "trust",
            Some("SHA256:abc"),
            Some("ssh-ed25519"),
            true,
            Some("100.64.0.7")
        )
    );
    // Nothing is saved until the person presses Trust, which adds the one line for the new name.
    assert_eq!(f.hosts(), format!("100.64.0.7 ssh-ed25519 {KEY}\n"));
    trust(&f, "Mini.local", "SHA256:abc").unwrap();
    assert_eq!(
        f.hosts(),
        format!("100.64.0.7 ssh-ed25519 {KEY}\nmini.local ssh-ed25519 {KEY}\n")
    );
    let c = undo(&f, "Mini.local", "trust").unwrap();
    assert_eq!(
        (f.hosts(), c.undo),
        (
            format!("100.64.0.7 ssh-ed25519 {KEY}\n"),
            Vec::<&str>::new()
        )
    );
}

#[test]
fn a_different_key_under_another_name_changes_nothing() {
    let f = Fake::new(ReachStep::HostKey);
    f.write(
        "ssh/known_hosts",
        &format!("100.64.0.7 ssh-ed25519 {OTHER}\n"),
    );
    let c = look(&f, "Mini.local").unwrap();
    assert_eq!(
        (c.step, c.fingerprint.as_deref(), c.known_key, c.known_as),
        ("trust", Some("SHA256:abc"), false, None)
    );
}

#[test]
fn a_key_trusted_under_a_hashed_name_matches_without_naming_it() {
    let f = Fake::new(ReachStep::HostKey);
    f.write(
        "ssh/known_hosts",
        &format!("|1|c2FsdA==|aGFzaA== ssh-ed25519 {KEY}\n"),
    );
    let c = look(&f, "Mini.local").unwrap();
    assert_eq!((c.step, c.known_key, c.known_as), ("trust", true, None));
}

#[test]
fn a_key_in_the_macs_own_list_counts_and_names_its_first_host() {
    let f = Fake::new(ReachStep::HostKey);
    f.write(
        "etc/ssh_known_hosts",
        &format!("# managed\n\nmini-office,10.0.0.9 ssh-ed25519 {KEY} comment\n"),
    );
    let c = look(&f, "Mini.local").unwrap();
    assert_eq!(
        (c.known_key, c.known_as.as_deref()),
        (true, Some("mini-office"))
    );
}

#[test]
fn a_revoked_or_certificate_authority_line_never_makes_a_key_trusted() {
    let f = Fake::new(ReachStep::HostKey);
    f.write(
        "ssh/known_hosts",
        &format!("100.64.0.7 ssh-ed25519 {KEY}\n@revoked old-mini ssh-ed25519 {KEY}\n"),
    );
    let c = look(&f, "Mini.local").unwrap();
    assert_eq!(
        (c.step, c.known_key, c.known_as, c.fingerprint),
        ("revoked", false, None, None)
    );
    f.write(
        "ssh/known_hosts",
        &format!("@cert-authority *.local ssh-ed25519 {KEY}\n"),
    );
    let c = look(&f, "Mini.local").unwrap();
    assert_eq!((c.known_key, c.known_as), (false, None));
}

#[test]
fn when_only_another_key_type_is_trusted_that_key_is_shown_and_saved() {
    let f = Fake::new(ReachStep::HostKey);
    let rsa = "AAAAB3NzaC1yc2EAAAADAQABAAABrsa";
    f.write("ssh/known_hosts", &format!("100.64.0.7 ssh-rsa {rsa}\n"));
    let c = look(&f, "Mini.local").unwrap();
    assert_eq!(
        (
            c.fingerprint.as_deref(),
            c.key_type.as_deref(),
            c.known_as.as_deref()
        ),
        (Some("SHA256:rsa"), Some("ssh-rsa"), Some("100.64.0.7"))
    );
    trust(&f, "Mini.local", "SHA256:rsa").unwrap();
    assert!(
        f.hosts().ends_with(&format!("mini.local ssh-rsa {rsa}\n")),
        "{}",
        f.hosts()
    );
}

#[test]
fn a_command_that_could_revoke_the_key_keeps_it_from_showing_as_trusted() {
    let f = Fake::new(ReachStep::HostKey);
    f.write(
        "ssh/known_hosts",
        &format!("100.64.0.7 ssh-ed25519 {KEY}\n"),
    );
    assert!(look(&f, "Mini.local").unwrap().known_key);
    f.known_hosts_command.set(true);
    let c = look(&f, "Mini.local").unwrap();
    assert_eq!((c.step, c.known_key, c.known_as), ("trust", false, None));
}

#[test]
fn an_unreadable_known_hosts_file_could_hold_a_revocation_so_the_key_counts_as_unknown() {
    let f = Fake::new(ReachStep::HostKey);
    f.write(
        "ssh/known_hosts",
        &format!("100.64.0.7 ssh-ed25519 {KEY}\n"),
    );
    // A file ssh reads that this Mac can't: a folder in its place.
    std::fs::create_dir_all(f.dir.path().join("ssh/known_hosts2")).unwrap();
    let c = look(&f, "Mini.local").unwrap();
    assert_eq!((c.step, c.known_key, c.known_as), ("trust", false, None));
}

#[test]
fn a_revocation_beside_bytes_that_arent_utf8_still_counts() {
    let f = Fake::new(ReachStep::HostKey);
    f.write(
        "ssh/known_hosts",
        &format!("100.64.0.7 ssh-ed25519 {KEY}\n"),
    );
    let mut revoked = b"# caf\xe9\n".to_vec();
    revoked.extend(format!("@revoked old-mini ssh-ed25519 {KEY}\n").as_bytes());
    std::fs::write(f.dir.path().join("ssh/known_hosts2"), revoked).unwrap();
    let c = look(&f, "Mini.local").unwrap();
    assert_eq!((c.step, c.known_key), ("revoked", false));
}

#[test]
fn a_plain_name_found_after_a_hashed_one_is_the_one_named() {
    let f = Fake::new(ReachStep::HostKey);
    f.write(
        "ssh/known_hosts",
        &format!("|1|c2FsdA==|aGFzaA== ssh-ed25519 {KEY}\n100.64.0.7 ssh-ed25519 {KEY}\n"),
    );
    let c = look(&f, "Mini.local").unwrap();
    assert_eq!(
        (c.known_key, c.known_as.as_deref()),
        (true, Some("100.64.0.7"))
    );
}

#[test]
fn a_line_of_only_negated_names_trusts_no_host() {
    let f = Fake::new(ReachStep::HostKey);
    f.write(
        "ssh/known_hosts",
        &format!("!100.64.0.7,!old-mini ssh-ed25519 {KEY}\n"),
    );
    let c = look(&f, "Mini.local").unwrap();
    assert_eq!((c.known_key, c.known_as), (false, None));
    f.write(
        "ssh/known_hosts",
        &format!("!old-mini,100.64.0.7 ssh-ed25519 {KEY}\n"),
    );
    let c = look(&f, "Mini.local").unwrap();
    assert_eq!(
        (c.known_key, c.known_as.as_deref()),
        (true, Some("100.64.0.7"))
    );
}

#[test]
fn a_host_name_is_named_before_a_pattern_and_a_pattern_before_a_hashed_entry() {
    let f = Fake::new(ReachStep::HostKey);
    f.write(
        "ssh/known_hosts",
        &format!("|1|c2FsdA==|aGFzaA== ssh-ed25519 {KEY}\n*.lan ssh-ed25519 {KEY}\n"),
    );
    let c = look(&f, "Mini.local").unwrap();
    assert_eq!((c.known_key, c.known_as.as_deref()), (true, Some("*.lan")));
    f.write(
        "ssh/known_hosts",
        &format!("*.lan,192.168.1.? ssh-ed25519 {KEY}\nmini-office ssh-ed25519 {KEY}\n"),
    );
    let c = look(&f, "Mini.local").unwrap();
    assert_eq!(c.known_as.as_deref(), Some("mini-office"));
}

#[test]
fn a_mac_that_offers_a_key_revoked_here_is_shown_as_revoked_and_none_of_its_keys_is_saved() {
    let f = Fake::new(ReachStep::HostKey);
    let rsa = "AAAAB3NzaC1yc2EAAAADAQABAAABrsa";
    let hosts = format!("100.64.0.7 ssh-rsa {rsa}\n@revoked old-mini ssh-ed25519 {KEY}\n");
    f.write("ssh/known_hosts", &hosts);
    let c = look(&f, "Mini.local").unwrap();
    assert_eq!(
        (c.step, c.fingerprint, c.known_key, c.known_as),
        ("revoked", None, false, None)
    );
    // A window drawn before the key was revoked can't save either of the Mac's keys.
    for fingerprint in ["SHA256:abc", "SHA256:rsa"] {
        let c = trust(&f, "Mini.local", fingerprint).unwrap();
        assert_eq!(c.step, "revoked");
    }
    assert_eq!(f.hosts(), hosts);
    assert!(f.log_text().is_empty());
}

#[test]
fn a_key_revoked_under_the_macs_own_name_is_told_as_revoked_not_changed() {
    let f = Fake::new(ReachStep::HostKey);
    f.write(
        "ssh/known_hosts",
        &format!("@revoked mini.local ssh-ed25519 {KEY}\n"),
    );
    let c = look(&f, "Mini.local").unwrap();
    assert_eq!((c.step, c.fingerprint), ("revoked", None));
}

#[test]
fn a_revocation_in_a_later_file_counts_though_an_earlier_one_cant_be_read() {
    let f = Fake::new(ReachStep::HostKey);
    f.write("ssh/known_hosts", "");
    // A folder where a file is expected can't be read as one.
    std::fs::create_dir_all(f.dir.path().join("ssh/known_hosts2")).unwrap();
    f.write(
        "etc/ssh_known_hosts",
        &format!("@revoked old-mini ssh-ed25519 {KEY}\n"),
    );
    let c = look(&f, "Mini.local").unwrap();
    assert_eq!(c.step, "revoked");
    assert_eq!(
        trust(&f, "Mini.local", "SHA256:abc").unwrap().step,
        "revoked"
    );
    assert_eq!(f.hosts(), "");
}

#[test]
fn a_mac_whose_key_is_revoked_under_another_name_gets_no_password() {
    for shared in [false, true] {
        let f = Fake::new(ReachStep::Login);
        let revoked = format!("@revoked 100.64.0.7 ssh-ed25519 {KEY}\n");
        if shared {
            f.write("etc/ssh_known_hosts", &revoked);
        } else {
            f.write("ssh/known_hosts", &format!("{}{revoked}", f.hosts()));
        }
        let c = look(&f, "Mini.local").unwrap();
        assert_eq!((c.step, c.no_password), ("revoked", None), "{shared}");
        // A window drawn before the key was revoked can still press Connect.
        let e = authorize(&f, "Mini.local", "hunter2").unwrap_err();
        assert!(
            matches!(e, BridgeError::Refused(ref m) if m.contains("revoked")),
            "{e:?}"
        );
        assert!(f.authorized.borrow().is_empty());
        assert_eq!(f.log_text(), "");
    }
}

#[test]
fn a_mac_only_the_shared_list_vouches_for_is_told_as_revoked_before_anything_else() {
    let f = Fake::new(ReachStep::Login);
    std::fs::remove_file(f.known_hosts()).unwrap();
    f.write(
        "etc/ssh_known_hosts",
        &format!("mini.local ssh-ed25519 {KEY}\n@revoked old-mini ssh-ed25519 {KEY}\n"),
    );
    let c = look(&f, "Mini.local").unwrap();
    assert_eq!((c.step, c.no_password), ("revoked", None));
}

#[test]
fn a_revocation_counts_whatever_name_it_gives_the_keys_type() {
    let f = Fake::new(ReachStep::HostKey);
    let rsa = "AAAAB3NzaC1yc2EAAAADAQABAAABrsa";
    // ssh honours a revoked RSA key saved under the name of a signature made with it.
    f.write(
        "ssh/known_hosts",
        &format!("100.64.0.7 ssh-rsa {rsa}\n@revoked old-mini rsa-sha2-512 {rsa}\n"),
    );
    assert_eq!(look(&f, "Mini.local").unwrap().step, "revoked");
}

#[test]
fn the_other_names_of_a_mac_are_those_its_ssh_config_may_know_it_by() {
    let names = |host: &str, address: &str, alias: Option<&str>| {
        let reach = WorkerReach {
            step: ReachStep::Login,
            revoked: false,
            address: address.into(),
            alias: alias.map(str::to_string),
        };
        crate::bridge::other_names(host, &reach)
    };
    assert_eq!(
        names("pat@mini", "pat@100.64.0.7", Some("studio")),
        ["pat@mini", "pat@studio"]
    );
    assert_eq!(names("mini", "mini.local", None), ["mini"]);
}

#[test]
fn a_revoked_line_gives_its_names_however_its_key_is_spelled() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("known_hosts");
    let key = HostKey {
        kind: "ecdsa-sha2-nistp384".into(),
        key: P384.into(),
    };
    let (start, end) = P384.split_at(40);
    std::fs::write(
        &file,
        format!(
            "@revoked old-mini {} {start}-{end}\n#mini {} {P384}\n",
            key.kind, key.kind
        ),
    )
    .unwrap();
    assert_eq!(names_of(&[file], &[key]), ["old-mini"]);
}

#[test]
fn a_revoked_key_of_a_type_yoke_never_saves_counts_beside_a_good_one() {
    let revoked = format!("@revoked old-mini ecdsa-sha2-nistp384 {P384}\n");
    let f = Fake::new(ReachStep::Login);
    assert_eq!(look(&f, "Mini.local").unwrap().step, "login");
    f.write("etc/ssh_known_hosts", &revoked);
    assert_eq!(look(&f, "Mini.local").unwrap().step, "revoked");
    let e = authorize(&f, "Mini.local", "hunter2").unwrap_err();
    assert!(
        matches!(e, BridgeError::Refused(ref m) if m == PASSWORD_REVOKED),
        "{e:?}"
    );
    assert!(f.authorized.borrow().is_empty());

    let f = Fake::new(ReachStep::HostKey);
    f.write("etc/ssh_known_hosts", &revoked);
    assert_eq!(look(&f, "Mini.local").unwrap().step, "revoked");
}

#[test]
fn a_revocation_kept_for_another_of_the_macs_names_counts() {
    let f = Fake::new(ReachStep::Login);
    let other = f.dir.path().join("other_hosts");
    *f.revoking_too.borrow_mut() = vec![other.clone()];
    let entry = |marker: &str| format!("{marker}old-mini ssh-ed25519 {KEY}\n");
    // Only a revocation there counts: a key trusted there vouches for nothing here.
    f.write("other_hosts", &entry(""));
    assert_eq!(look(&f, "Mini.local").unwrap().step, "login");
    f.write("other_hosts", &entry("@revoked "));
    assert_eq!(look(&f, "Mini.local").unwrap().step, "revoked");
    let e = authorize(&f, "Mini.local", "hunter2").unwrap_err();
    assert!(
        matches!(e, BridgeError::Refused(ref m) if m == PASSWORD_REVOKED),
        "{e:?}"
    );
    std::fs::remove_file(&other).unwrap();
    std::fs::write(&other, "").unwrap();
    no_reading(&other);
    let c = look(&f, "Mini.local").unwrap();
    assert_eq!(c.no_password, Some(NoPassword::CantCheck(other)));
    assert!(authorize(&f, "Mini.local", "hunter2").is_err());
    assert!(f.authorized.borrow().is_empty());
}

#[test]
fn a_revocation_yoke_or_ssh_cant_see_stops_the_password_step() {
    for (set, why, says) in [
        (
            (|f| f.old_ssh.set(true)) as fn(&Fake),
            "lists_apart",
            PASSWORD_LISTS,
        ),
        (
            |f| f.known_hosts_command.set(true),
            "known_hosts_command",
            PASSWORD_COMMAND,
        ),
    ] {
        let f = Fake::new(ReachStep::Login);
        assert_eq!(look(&f, "Mini.local").unwrap().step, "login");
        set(&f);
        let c = look(&f, "Mini.local").unwrap();
        assert_eq!(c.step, "own_key", "{why}");
        assert_eq!(
            serde_json::to_value(&c).unwrap()["no_password"],
            why,
            "the window reads the reason by this name"
        );
        f.made_key.set(true);
        let e = authorize(&f, "Mini.local", "hunter2").unwrap_err();
        assert!(
            matches!(e, BridgeError::Refused(ref m) if m == says),
            "{e:?}"
        );
        assert!(f.authorized.borrow().is_empty());
        assert_eq!(f.log_text(), "", "no key was made for it");
    }
}

#[test]
fn known_hosts_lines_are_read_as_ssh_reads_them() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("known_hosts");
    let ed = "AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
    // The names, and the type the line gives: ssh parts fields at spaces and tabs alone, and goes
    // by the type in the key itself.
    for (names, kind) in [
        ("old-mini", "ssh-ed25519"),
        ("old-mini", "ssh-dss"),
        ("old\u{a0}mini", "ssh-ed25519"),
        ("old\u{c}mini", "ssh-ed25519"),
    ] {
        std::fs::write(
            &file,
            format!(" @revoked\t{names}  {kind}\t{ed}\u{c} note\n"),
        )
        .unwrap();
        let files = [file.clone()];
        assert_eq!(
            revocations(&files).unwrap(),
            [("ssh-ed25519".to_string(), ed.to_string())],
            "{names:?} {kind}"
        );
        assert_eq!(
            saved(&files, "mini.local", &host_key("ssh-ed25519", ed)),
            Saved::Revoked,
            "{names:?} {kind}"
        );
    }
    // Bytes inside the key that ssh passes over, and a NUL, where it stops reading.
    let (start, end) = ed.split_at(20);
    for (odd, tail) in [(&b"\xa0"[..], &b""[..]), (b"\x0b", b""), (b"", b"\0zz")] {
        let line = [
            b"@revoked old-mini ssh-ed25519 ",
            start.as_bytes(),
            odd,
            end.as_bytes(),
            tail,
        ];
        std::fs::write(&file, line.concat()).unwrap();
        let files = [file.clone()];
        let read = revocations(&files).unwrap();
        assert_eq!(read, [("ssh-ed25519".to_string(), ed.to_string())]);
        assert_eq!(
            saved(&files, "mini.local", &host_key("ssh-ed25519", ed)),
            Saved::Revoked,
            "{odd:?} {tail:?}"
        );
    }
    let p384 = "AAAAE2VjZHNhLXNoYTItbmlzdHAzODQAAAAIbmlzdHAzODQ=";
    assert_eq!(kind_in(p384).as_deref(), Some("ecdsa-sha2-nistp384"));
    assert_eq!(kind_in("AAAA"), None);
    assert_eq!(kind_in("not a key"), None);
}

#[test]
fn a_pattern_that_leaves_this_mac_out_is_no_reason_to_trust_it() {
    let known = |names: &str| {
        let f = Fake::new(ReachStep::HostKey);
        f.write("ssh/known_hosts", &format!("{names} ssh-ed25519 {KEY}\n"));
        let c = look(&f, "Mini.local").unwrap();
        assert_eq!(c.step, "trust", "{names}");
        (c.known_key, c.known_as)
    };
    for out in ["*.local,!mini.local", "!MINI.*,*.lo?al", "!*.local,*"] {
        assert_eq!(known(out), (false, None), "{out}");
    }
    // Leaving out another Mac says nothing about this one, and a host named outright still holds it.
    assert_eq!(known("*.lan,!old.lan"), (true, Some("*.lan".to_string())));
    assert_eq!(
        known("studio,*.local,!mini.local"),
        (true, Some("studio".to_string()))
    );
}

#[test]
fn a_key_ssh_refuses_as_revoked_is_told_so_when_yoke_cant_read_the_macs_keys() {
    for proxied in [false, true] {
        let f = Fake::new(ReachStep::HostKey);
        f.write(
            "ssh/known_hosts",
            &format!("@revoked mini.local ssh-ed25519 {KEY}\n"),
        );
        f.proxied.set(proxied);
        f.silent.set(true);
        f.revoked.set(true);
        let c = look(&f, "Mini.local").unwrap();
        assert_eq!((c.step, c.fingerprint), ("revoked", None), "{proxied}");
        let c = trust(&f, "Mini.local", "SHA256:abc").unwrap();
        assert_eq!(c.step, "revoked", "{proxied}");
    }
}

#[test]
fn a_key_in_the_ssh_configs_list_of_revoked_keys_is_never_offered_for_trust() {
    let f = Fake::new(ReachStep::HostKey);
    let known = format!("100.64.0.7 ssh-ed25519 {KEY}\n");
    f.write("ssh/known_hosts", &known);
    *f.revoked_list.borrow_mut() = Some(vec![OTHER]);
    assert_eq!(look(&f, "Mini.local").unwrap().step, "trust");
    *f.revoked_list.borrow_mut() = Some(vec![OTHER, KEY]);
    let c = look(&f, "Mini.local").unwrap();
    assert_eq!((c.step, c.known_key, c.known_as), ("revoked", false, None));
    // A window drawn before the key went on the list can still press Trust.
    let c = trust(&f, "Mini.local", "SHA256:abc").unwrap();
    assert_eq!(c.step, "revoked");
    assert_eq!(f.hosts(), known);
}

#[test]
fn a_mac_not_all_of_whose_keys_were_read_gets_no_password_and_no_trust() {
    for silent in [false, true] {
        let f = Fake::new(ReachStep::Login);
        f.silent.set(silent);
        f.partly_read.set(true);
        let c = look(&f, "Mini.local").unwrap();
        assert_eq!(c.step, "own_key", "{silent}");
        assert_eq!(
            serde_json::to_value(&c).unwrap()["no_password"],
            "keys_unread",
            "the window reads the reason by this name"
        );
        f.made_key.set(true);
        let e = authorize(&f, "Mini.local", "hunter2").unwrap_err();
        assert!(
            matches!(e, BridgeError::Refused(ref m) if m == PASSWORD_KEYS_UNREAD),
            "{e:?}"
        );
        assert!(f.authorized.borrow().is_empty());
        assert_eq!(f.log_text(), "", "no key was made for it");
    }
    let f = Fake::new(ReachStep::HostKey);
    f.partly_read.set(true);
    for e in [
        look(&f, "Mini.local").unwrap_err(),
        trust(&f, "Mini.local", "SHA256:abc").unwrap_err(),
    ] {
        assert!(
            matches!(e, BridgeError::Refused(ref m) if m == TRUST_KEYS_UNREAD),
            "{e:?}"
        );
    }
    assert_eq!(f.hosts(), "");
    // A revoked key among those that were read is still told as that.
    f.write(
        "etc/ssh_known_hosts",
        &format!("@revoked old-mini ssh-ed25519 {KEY}\n"),
    );
    assert_eq!(look(&f, "Mini.local").unwrap().step, "revoked");
}

#[test]
fn a_login_ssh_refuses_as_revoked_is_not_followed_by_another_connection() {
    let f = Fake::new(ReachStep::Login);
    f.revoked.set(true);
    let e = authorize(&f, "Mini.local", "hunter2").unwrap_err();
    assert!(
        matches!(e, BridgeError::Refused(ref m) if m == PASSWORD_REVOKED),
        "{e:?}"
    );
    assert_eq!((f.batches.get(), f.log_text().as_str()), (0, ""));
}

fn no_reading(file: &Path) {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(file, std::fs::Permissions::from_mode(0o000)).unwrap();
}

/// What the ssh config sets for one name: a file of host keys of its own.
fn own_file(f: &Fake, file: &str) -> Target {
    Target {
        user_files: vec![f.path(file)],
        ..Target::default()
    }
}

#[test]
fn a_revocation_the_config_sets_for_any_name_the_key_is_saved_under_counts() {
    for (names, asked) in [
        ("old-mini", "old-mini"),
        ("[old-mini]:2222", "old-mini"),
        ("*.lan,100.64.0.7,Old-Mini", "Old-Mini"),
        ("old-mini.tail1234.ts.net", "old-mini.tail1234.ts.net"),
        ("old-mini.tail1234.ts.net", "old-mini"),
    ] {
        for step in [ReachStep::Login, ReachStep::HostKey] {
            let f = Fake::new(step);
            let line = format!("{names} ssh-ed25519 {KEY}\n");
            f.write("etc/ssh_known_hosts", &line);
            f.write("ssh/for-old", &format!("@revoked x ssh-ed25519 {KEY}\n"));
            let before = look(&f, "Mini.local").unwrap().step;
            assert_eq!(
                before,
                if step == ReachStep::Login {
                    "login"
                } else {
                    "trust"
                }
            );
            let set = own_file(&f, "ssh/for-old");
            f.config.borrow_mut().push((asked, set));
            assert_eq!(look(&f, "Mini.local").unwrap().step, "revoked", "{names}");
            if step == ReachStep::Login {
                let e = authorize(&f, "Mini.local", "hunter2").unwrap_err();
                assert!(
                    matches!(e, BridgeError::Refused(ref m) if m == PASSWORD_REVOKED),
                    "{e:?}"
                );
                assert!(f.authorized.borrow().is_empty());
            } else {
                let c = trust(&f, "Mini.local", "SHA256:abc").unwrap();
                assert_eq!((c.step, f.hosts().as_str()), ("revoked", ""));
            }
        }
    }
}

#[test]
fn a_name_found_in_a_file_another_name_brought_in_is_asked_about_too() {
    let f = Fake::new(ReachStep::Login);
    f.write("etc/ssh_known_hosts", &format!("first ssh-ed25519 {KEY}\n"));
    f.write("ssh/for-first", &format!("second ssh-ed25519 {KEY}\n"));
    f.write("ssh/for-second", &format!("@revoked x ssh-ed25519 {KEY}\n"));
    let sets = [
        ("first", own_file(&f, "ssh/for-first")),
        ("second", own_file(&f, "ssh/for-second")),
    ];
    f.config.borrow_mut().extend(sets);
    assert_eq!(look(&f, "Mini.local").unwrap().step, "revoked");
}

#[test]
fn the_config_is_asked_about_each_name_it_could_know_the_mac_by_once() {
    let f = Fake::new(ReachStep::Login);
    *f.reach_alias.borrow_mut() = Some("studio.local".into());
    *f.config_alias.borrow_mut() = Some("desk".into());
    // One saved for the Mac that the scan didn't show, and one of another Mac.
    f.write(
        "ssh/known_hosts",
        &format!("studio.local ssh-ed25519 {OTHER}\nshown-later ssh-ed25519 {OTHER}\nnot-this-mac ssh-ed25519 AAAAnot\n"),
    );
    f.write(
        "etc/ssh_known_hosts",
        &format!("a.lan,a.lan,!b.lan,*.c.lan,|1|x|y,100.64.0.7,fe80::1,-oX=y,$(id) ssh-ed25519 {KEY}\n@revoked gone ecdsa-sha2-nistp521 {OTHER}\n"),
    );
    look(&f, "ana@Mini.local").unwrap();
    let mut asked = f.asked.take();
    asked.sort();
    assert_eq!(
        asked,
        [
            "ana@100.64.0.7",
            "ana@Mini",
            "ana@a",
            "ana@a.lan",
            "ana@desk",
            "ana@fe80::1",
            "ana@gone",
            "ana@mini.local",
            "ana@shown-later",
            "ana@studio",
            "ana@mini",
        ]
        .map(String::from)
        .into_iter()
        .collect::<std::collections::BTreeSet<_>>()
        .into_iter()
        .collect::<Vec<_>>()
    );
}

/// An RSA key's data with `zeros` more zero bytes before its long number than ssh writes.
fn rsa_key(zeros: usize) -> String {
    use base64::Engine;
    let mut number = vec![0; zeros];
    number.extend([0, 0x9f, 0x15, 0xef, 0x65]);
    let mut data = vec![];
    for part in [&b"ssh-rsa"[..], &[1, 0, 1], &number] {
        data.extend((part.len() as u32).to_be_bytes());
        data.extend(part);
    }
    base64::engine::general_purpose::STANDARD.encode(data)
}

#[test]
fn a_revoked_rsa_key_counts_however_its_numbers_are_written() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("known_hosts");
    let offered = host_key("ssh-rsa", &rsa_key(0));
    std::fs::write(&file, format!("@revoked x ssh-rsa {}\n", rsa_key(1))).unwrap();
    assert_ne!(rsa_key(0), rsa_key(1));
    let files = [file.clone()];
    assert_eq!(saved(&files, "mini.local", &offered), Saved::Revoked);
    let other = rsa_key(0).replace("Fe9l", "Fe9m");
    assert_ne!(other, rsa_key(0));
    std::fs::write(&file, format!("@revoked x ssh-rsa {other}\n")).unwrap();
    assert_eq!(saved(&files, "mini.local", &offered), Saved::Unknown);
}

#[test]
fn an_alias_with_a_space_hides_no_revocation_and_takes_no_trust() {
    let f = Fake::new(ReachStep::HostKey);
    *f.config_alias.borrow_mut() = Some("my mini".into());
    assert_eq!(look(&f, "Mini.local").unwrap().step, "trust");
    let e = trust(&f, "Mini.local", "SHA256:abc").unwrap_err();
    assert!(
        matches!(e, BridgeError::Refused(ref m) if m.contains("HostKeyAlias with a space")),
        "{e:?}"
    );
    assert_eq!(f.hosts(), "");
    f.write(
        "etc/ssh_known_hosts",
        &format!("@revoked x ssh-ed25519 {KEY}\n"),
    );
    assert_eq!(look(&f, "Mini.local").unwrap().step, "revoked");
}

#[test]
fn a_known_hosts_path_under_a_file_is_absent_and_a_folder_is_named_as_one() {
    let f = Fake::new(ReachStep::Login);
    f.write("plain", "");
    f.user_files.borrow_mut().push(f.path("plain/known_hosts"));
    assert_eq!(look(&f, "Mini.local").unwrap().step, "login");
    let key = host_key("ssh-ed25519", KEY);
    assert_eq!(
        saved(&[f.path("plain/known_hosts")], "x", &key),
        Saved::Unknown
    );
    let folder = f.path("ssh/folder");
    std::fs::create_dir(&folder).unwrap();
    f.user_files.borrow_mut().push(folder.clone());
    let c = look(&f, "Mini.local").unwrap();
    assert_eq!(
        serde_json::to_value(&c).unwrap()["no_password"],
        serde_json::json!({ "folder": folder }),
        "the window reads the folder by this name"
    );
    let e = authorize(&f, "Mini.local", "hunter2").unwrap_err();
    assert!(
        matches!(e, BridgeError::Refused(ref m) if m.contains("it's a folder") && m.contains("ssh/folder")),
        "{e:?}"
    );
    assert!(refused_password(&e), "nothing ran there");
}

#[test]
fn a_known_hosts_file_that_cant_be_read_stops_the_password_and_says_so() {
    for file in ["ssh/known_hosts2", "etc/ssh_known_hosts"] {
        let f = Fake::new(ReachStep::Login);
        let path = f.path(file);
        f.write(file, "");
        no_reading(&path);
        let c = look(&f, "Mini.local").unwrap();
        assert_eq!(c.step, "own_key", "{file}");
        assert_eq!(
            serde_json::to_value(&c).unwrap()["no_password"],
            serde_json::json!({ "cant_check": path }),
            "the window reads the file by this name"
        );
        let e = authorize(&f, "Mini.local", "hunter2").unwrap_err();
        assert!(
            matches!(e, BridgeError::Refused(ref m) if *m == cant_check(&path)),
            "{file}: {e:?}"
        );
        assert!(f.authorized.borrow().is_empty());
    }
}

/// A key's data: its type, then its other parts, each with its length first.
fn key_data(parts: &[&[u8]]) -> String {
    use base64::Engine;
    let sized = |p: &&[u8]| [&(p.len() as u32).to_be_bytes()[..], p].concat();
    let data: Vec<u8> = parts.iter().flat_map(sized).collect();
    base64::engine::general_purpose::STANDARD.encode(data)
}

#[test]
fn a_revoked_certificate_counts_for_the_key_inside_it() {
    let dir = tempfile::tempdir().unwrap();
    let keygen = |args: &[&str]| {
        let done = std::process::Command::new("/usr/bin/ssh-keygen")
            .args(["-q"])
            .args(args)
            .current_dir(dir.path())
            .status()
            .unwrap();
        assert!(done.success(), "{args:?}");
    };
    let read = |file: &str| {
        let text = std::fs::read_to_string(dir.path().join(file)).unwrap();
        let mut words = text.split(' ').map(|w| w.trim().to_string());
        host_key(&words.next().unwrap(), &words.next().unwrap())
    };
    let mut pairs = vec![];
    for (file, kind, bits) in [
        ("ed", "ed25519", "256"),
        ("ec", "ecdsa", "384"),
        ("rsa", "rsa", "2048"),
        ("other", "ed25519", "256"),
    ] {
        keygen(&["-t", kind, "-b", bits, "-N", "", "-C", "", "-f", file]);
        keygen(&["-s", "ed", "-h", "-I", "x", &format!("{file}.pub")]);
        pairs.push((
            read(&format!("{file}.pub")),
            read(&format!("{file}-cert.pub")),
        ));
    }
    // A security key's has two parts, and its type ends in `@openssh.com` without a certificate too.
    pairs.push((
        host_key(
            "sk-ssh-ed25519@openssh.com",
            &key_data(&[b"sk-ssh-ed25519@openssh.com", &[7; 32], b"ssh:"]),
        ),
        host_key(
            "sk-ssh-ed25519-cert-v01@openssh.com",
            &key_data(&[
                b"sk-ssh-ed25519-cert-v01@openssh.com",
                &[1; 32],
                &[7; 32],
                b"ssh:",
                b"serial and the rest",
            ]),
        ),
    ));
    let file = dir.path().join("known_hosts");
    let says = |line: String, key: &HostKey| {
        std::fs::write(&file, line).unwrap();
        saved(std::slice::from_ref(&file), "mini.local", key)
    };
    for (i, (key, _)) in pairs.iter().enumerate() {
        for (j, (_, certificate)) in pairs.iter().enumerate() {
            let want = if i == j {
                Saved::Revoked
            } else {
                Saved::Unknown
            };
            let line = format!("@revoked old-mini {}\n", certificate.text());
            assert_eq!(says(line, key), want, "{} {}", key.kind, certificate.kind);
            let names = names_of(std::slice::from_ref(&file), std::slice::from_ref(key));
            assert_eq!(names.len(), usize::from(i == j), "{names:?}");
        }
        // Only a revocation reaches inside a certificate: none makes its key a trusted one.
        for kind in [&pairs[i].1.kind, &key.kind] {
            let line = format!("mini.local {kind} {}\n", pairs[i].1.key);
            assert_eq!(says(line, key), Saved::Unknown, "{kind}");
        }
    }
}

#[test]
fn a_revocation_counts_for_the_alias_or_host_the_config_gives_another_of_the_macs_names() {
    let named = |host: &str, alias: Option<&str>| Target {
        host: host.into(),
        alias: alias.map(str::to_string),
        ..Target::default()
    };
    for (given, asked) in [
        (named("first", Some("vault")), "vault"),
        (named("Vault.lan", None), "Vault.lan"),
        (named("Vault.lan", None), "Vault"),
    ] {
        let f = Fake::new(ReachStep::Login);
        f.write("etc/ssh_known_hosts", &format!("first ssh-ed25519 {KEY}\n"));
        f.write("ssh/for-it", &format!("@revoked x ssh-ed25519 {KEY}\n"));
        f.config.borrow_mut().push(("first", given));
        assert_eq!(look(&f, "Mini.local").unwrap().step, "login");
        let set = own_file(&f, "ssh/for-it");
        f.config.borrow_mut().push((asked, set));
        assert_eq!(look(&f, "Mini.local").unwrap().step, "revoked", "{asked}");
    }
}

#[test]
fn a_name_the_config_gives_is_followed_once_a_line_holds_the_key_under_it() {
    let f = Fake::new(ReachStep::Login);
    f.write("etc/ssh_known_hosts", &format!("first ssh-ed25519 {KEY}\n"));
    f.write("ssh/for-given", &format!("given ssh-ed25519 {KEY}\n"));
    f.write("ssh/for-vault", &format!("@revoked x ssh-ed25519 {KEY}\n"));
    let first = Target {
        alias: Some("given".into()),
        ..Target::default()
    };
    let given = Target {
        alias: Some("vault".into()),
        ..own_file(&f, "ssh/for-given")
    };
    let vault = own_file(&f, "ssh/for-vault");
    f.config
        .borrow_mut()
        .extend([("first", first), ("given", given), ("vault", vault)]);
    assert_eq!(look(&f, "Mini.local").unwrap().step, "revoked");
}

#[test]
fn a_config_that_lengthens_every_name_is_not_followed_for_ever() {
    // As `Host *` with `HostName x%h.lan` does.
    let f = Fake::new(ReachStep::Login);
    f.lengthens.set(true);
    assert_eq!(look(&f, "Mini.local").unwrap().step, "login");
    let asked = f.asked.take();
    assert!(asked.contains(&"xmini.local.lan".to_string()), "{asked:?}");
    assert!(asked.len() < 12, "{asked:?}");
}
