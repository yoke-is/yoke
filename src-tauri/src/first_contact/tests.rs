use super::*;
use std::cell::{Cell, RefCell};

const KEY: &str = "AAAAC3NzaC1lZDI1NTE5AAAAIGtestkeyabc";
const OTHER: &str = "AAAAC3NzaC1lZDI1NTE5AAAAIGotherkeyxyz";

/// A Mac on the network whose answers the test scripts, and this Mac's files in a temp folder.
struct Fake {
    dir: tempfile::TempDir,
    step: Cell<ReachStep>,
    offers: RefCell<String>,
    stopped: Cell<bool>,
    proxied: Cell<bool>,
    /// keyscan reaches nothing.
    silent: Cell<bool>,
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
        Fake {
            user_files: RefCell::new(user_files),
            dir,
            step: Cell::new(step),
            offers: RefCell::new(KEY.into()),
            stopped: Cell::new(false),
            proxied: Cell::new(false),
            silent: Cell::new(false),
        }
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
            address: "Mini.local".into(),
            alias: None,
        })
    }
    fn target(&self, address: &str) -> Result<Target> {
        Ok(Target {
            host: address.to_lowercase(),
            port: 22,
            alias: None,
            proxied: self.proxied.get(),
            user_files: self.user_files.borrow().clone(),
            global_files: vec![self.dir.path().join("etc/ssh_known_hosts")],
        })
    }
    fn scan(&self, host: &str, _port: u16) -> Result<Vec<String>> {
        if self.silent.get() {
            return Ok(vec![]);
        }
        // An RSA key first, as keyscan may answer in any order.
        Ok(vec![
            format!("{host} ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABrsa"),
            format!("{host} ssh-ed25519 {}", self.offers.borrow()),
        ])
    }
    fn fingerprint(&self, line: &str) -> Result<String> {
        let key = line.split_whitespace().nth(2).unwrap();
        Ok(format!("SHA256:{}", &key[key.len() - 3..]))
    }
    fn known(&self, name: &str, files: &[PathBuf]) -> Result<bool> {
        Ok(files.iter().any(|f| {
            std::fs::read_to_string(f)
                .unwrap_or_default()
                .lines()
                .any(|l| l.split_whitespace().next() == Some(name))
        }))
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
fn nothing_runs_while_everything_is_stopped() {
    let f = Fake::new(ReachStep::HostKey);
    f.stopped.set(true);
    for e in [
        look(&f, "Mini.local").unwrap_err(),
        trust(&f, "Mini.local", "SHA256:abc").unwrap_err(),
    ] {
        assert!(
            matches!(e, BridgeError::Refused(ref m) if m.contains("stopped")),
            "{e:?}"
        );
    }
    assert_eq!(f.hosts(), "");
}

#[test]
fn a_key_with_characters_outside_base64_is_refused() {
    assert!(!valid_key("ssh-ed25519", "AAA'B"));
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
        address: "ana@Mini.local".into(),
        alias: None,
    };
    let at = |port, alias: Option<&str>| Target {
        host: "Mini.local".into(),
        port,
        alias: alias.map(str::to_string),
        proxied: false,
        user_files: vec![],
        global_files: vec![],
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
