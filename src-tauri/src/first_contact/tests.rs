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
}

impl Fake {
    fn new(step: ReachStep) -> Fake {
        Fake {
            dir: tempfile::tempdir().unwrap(),
            step: Cell::new(step),
            offers: RefCell::new(KEY.into()),
            stopped: Cell::new(false),
            proxied: Cell::new(false),
            silent: Cell::new(false),
        }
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
    fn known(&self, name: &str) -> Result<bool> {
        Ok(self
            .hosts()
            .lines()
            .any(|l| l.split_whitespace().next() == Some(name)))
    }
    fn known_hosts(&self) -> PathBuf {
        self.dir.path().join("ssh/known_hosts")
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
