use super::*;
use crate::account_launch::{launcher_of, set_kitchen_account};
use serde_json::json;
use std::cell::Cell;
use std::panic::{catch_unwind, AssertUnwindSafe};

/// Yoke's folder, kitchen's folder, and account `work` with a token, hired on in `kitchen.json`.
struct Rig {
    d: tempfile::TempDir,
    s: Store,
    root: PathBuf,
    /// When the stand-in Keychain last took a token.
    filed: Cell<i64>,
}

impl Rig {
    fn new() -> Rig {
        let d = tempfile::tempdir().unwrap();
        let s = Store::new(d.path().join("yoke"));
        let root = d.path().join("kroot");
        let filed = Cell::new(1);
        let r = Rig { d, s, root, filed };
        let dir = r.signed_in("work", json!({"emailAddress": "sam@zqxv.com"}));
        let email = Some("sam@zqxv.com".into());
        let dir = dir.to_str().unwrap();
        add_signed_in(&r.s, "work", "claude", "Work", dir, email, true).unwrap();
        r.hire();
        r
    }

    /// A folder Claude recorded a sign-in in.
    fn signed_in(&self, name: &str, who: Value) -> PathBuf {
        let dir = self.d.path().join(name);
        write_json(&dir.join(".claude.json"), &json!({ "oauthAccount": who })).unwrap();
        dir
    }

    /// Write the entry as hiring an agent does.
    fn hire(&self) {
        let acc = find(&self.s, "work").unwrap();
        set_kitchen_account(&self.s, &self.root, &acc, &launcher_of(&self.s, &acc)).unwrap();
    }

    fn file(&self) -> Value {
        let path = self.root.join("kitchen.json");
        read_json(&path).unwrap().unwrap()
    }

    fn identity(&self) -> String {
        let v = &self.file()["accounts"]["work"]["identity"];
        v.as_str().unwrap().to_string()
    }

    fn renew_with(&self, who: Value, save: impl FnOnce() -> io::Result<()>) -> io::Result<()> {
        let dir = self.signed_in("renewal", who);
        let filed = || Some(Some(self.filed.get()));
        file_token(&self.s, &self.root, "work", &dir, save, filed)
    }

    /// Renew as `who`, and give the identity that leaves.
    fn renew(&self, who: Value) -> String {
        self.renew_with(who, || {
            self.filed.set(self.filed.get() + 1);
            Ok(())
        })
        .unwrap();
        self.identity()
    }

    /// Whether kitchen's folder now refuses a save, which it never does to root.
    fn lock_kitchen(&self, locked: bool) -> bool {
        use std::os::unix::fs::PermissionsExt;
        let mode = if locked { 0o500 } else { 0o700 };
        std::fs::set_permissions(&self.root, std::fs::Permissions::from_mode(mode)).unwrap();
        std::fs::write(self.root.join("probe"), "").is_err()
    }
}

#[test]
fn a_token_renewed_as_the_same_login_keeps_its_identity_and_any_other_gets_a_new_one() {
    let r = Rig::new();
    let old = r.identity();
    let same =
        json!({"emailAddress": "Sam@zqxv.com", "accountUuid": "a1", "organizationUuid": "o1"});
    assert_eq!(r.renew(same.clone()), old);
    assert_eq!(r.renew(json!({"emailAddress": "sam@zqxv.com"})), old);
    // Another organization's plan, another person, and nobody named: each is a new one, and the
    // first login coming back after one Yoke couldn't name isn't taken for that one.
    let mut seen = vec![old];
    for who in [
        json!({"emailAddress": "sam@zqxv.com", "accountUuid": "a1", "organizationUuid": "o2"}),
        json!({"emailAddress": "kim@zqxv.com"}),
        json!({}),
        json!({}),
        same.clone(),
    ] {
        let now = r.renew(who.clone());
        assert!(!seen.contains(&now) && !now.contains("being"), "{who}");
        seen.push(now);
    }
    assert_eq!(&r.renew(same), seen.last().unwrap());
}

#[test]
fn a_renewal_killed_at_any_point_never_leaves_the_old_identity_on_a_new_token() {
    let same = || json!({"emailAddress": "sam@zqxv.com"});
    for saved in [false, true] {
        let r = Rig::new();
        let old = r.identity();
        // Killed just before or just after the Keychain takes the token.
        let killed = catch_unwind(AssertUnwindSafe(|| {
            r.renew_with(same(), || {
                r.filed.set(if saved { 2 } else { 1 });
                assert_ne!(r.identity(), old);
                panic!("killed")
            })
        }));
        assert!(killed.is_err());
        let cut_off = r.identity();
        assert!(cut_off.ends_with(":being renewed"));
        // Neither a start of Yoke nor a hire takes it for the old one, or for settled.
        identify_tokens(&r.s, &r.root);
        assert_eq!(r.identity(), cut_off);
        r.hire();
        assert_eq!(r.identity(), cut_off);
        // Nor does another one cut off pass for this one; a finished one settles it.
        let _ = catch_unwind(AssertUnwindSafe(|| {
            r.renew_with(same(), || panic!("killed"))
        }));
        assert!(![&old, &cut_off].contains(&&r.identity()));
        assert_eq!(r.renew(same()), old);
    }

    // Killed between recording that a renewal starts and telling kitchen.
    let r = Rig::new();
    let old = r.identity();
    let mut a = load(&r.s).unwrap();
    a.sign_ins.get_mut("work").unwrap().renewing = Some("next".into());
    write_json(&r.s.dir().join(FILE), &a).unwrap();
    identify_tokens(&r.s, &r.root);
    assert_eq!(r.identity(), "yoke:work:next:being renewed");

    // Killed between recording whose the new token is and telling kitchen.
    for (who, kept) in [(same(), true), (json!({}), false)] {
        assert_eq!(r.renew(same()), old);
        r.renew_with(who, || {
            r.lock_kitchen(true);
            Ok(())
        })
        .unwrap();
        r.lock_kitchen(false);
        assert!(r.identity().ends_with(":being renewed"));
        identify_tokens(&r.s, &r.root);
        assert!(!r.identity().contains("being"));
        assert_eq!(r.identity() == old, kept);
    }
}

#[test]
fn a_token_that_wasnt_saved_gets_its_old_identity_back_only_when_the_old_token_is_surely_there() {
    let refuse = || Err(io::Error::other("Keychain refused"));
    let r = Rig::new();
    let old = r.identity();
    let who = json!({"emailAddress": "kim@zqxv.com"});
    assert!(r.renew_with(who.clone(), refuse).is_err());
    assert_eq!(r.identity(), old);
    // The Keychain took it and then said no.
    let took = || {
        r.filed.set(2);
        refuse()
    };
    assert!(r.renew_with(who.clone(), took).is_err());
    assert!(r.identity().ends_with(":being renewed"));

    // It can't say when it last took one.
    let r = Rig::new();
    let dir = r.signed_in("renewal", who.clone());
    for filed in [None, Some(None)] {
        assert!(file_token(&r.s, &r.root, "work", &dir, refuse, || filed).is_err());
        assert!(r.identity().ends_with(":being renewed"));
    }

    // Kitchen's file can't be written, so nothing is saved in the Keychain.
    let r = Rig::new();
    let old = r.identity();
    if !r.lock_kitchen(true) {
        eprintln!("skipped: root can write a read-only folder");
        return;
    }
    let mut asked = false;
    let done = r.renew_with(who, || {
        asked = true;
        Ok(())
    });
    r.lock_kitchen(false);
    assert!(done.is_err() && !asked);
    identify_tokens(&r.s, &r.root);
    assert_eq!(r.identity(), old);
}

#[test]
fn a_start_gives_only_yokes_own_token_entries_an_identity() {
    let r = Rig::new();
    let folder = r.signed_in("home", json!({"emailAddress": "sam@zqxv.com"}));
    let work = find(&r.s, "work").unwrap();
    let mut a = load(&r.s).unwrap();
    // As an older Yoke leaves them: no record, and entries with no identity.
    a.sign_ins.clear();
    a.accounts.push(Account {
        id: "home".into(),
        dir: folder.to_str().unwrap().into(),
        keychain: false,
        ..work.clone()
    });
    write_json(&r.s.dir().join(FILE), &a).unwrap();
    let mut was = r.file();
    was["accounts"]["work"] = json!({"launcher": launcher_of(&r.s, &work), "extra": 1});
    was["accounts"]["home"] = json!({"launcher": ["/usr/bin/env", "home"]});
    was["accounts"]["mine"] = json!({"launcher": ["/me/run"], "identity": "me"});
    was["cooks"] = json!({"codex": {}});
    write_json(&r.root.join("kitchen.json"), &was).unwrap();

    identify_tokens(&r.s, &r.root);
    let first = r.identity();
    let mut now = r.file();
    now["accounts"]["work"]
        .as_object_mut()
        .unwrap()
        .remove("identity");
    assert_eq!(now, was);
    // Yoke's id and a number, and nothing that says who or signs in.
    let number = first.strip_prefix("yoke:work:").unwrap();
    assert!(number.len() == 26 && number.bytes().all(|b| b.is_ascii_alphanumeric()));
    identify_tokens(&r.s, &r.root);
    assert_eq!(r.identity(), first);
    // Its folder still names who made the never-renewed token.
    assert_eq!(r.renew(json!({"emailAddress": "sam@zqxv.com"})), first);

    // An older Yoke renewed it since, and dropped the record: that number never comes back.
    let mut a = load(&r.s).unwrap();
    a.sign_ins.clear();
    write_json(&r.s.dir().join(FILE), &a).unwrap();
    log_token(&r.s, "work", "Work", "renew token");
    identify_tokens(&r.s, &r.root);
    let second = r.identity();
    assert_ne!(second, first);
    assert_ne!(r.renew(json!({"emailAddress": "sam@zqxv.com"})), second);

    // A person's own entry in place of Yoke's stays theirs.
    let mut v = r.file();
    v["accounts"]["work"] = json!({"launcher": ["/me/run"]});
    write_json(&r.root.join("kitchen.json"), &v).unwrap();
    identify_tokens(&r.s, &r.root);
    assert_eq!(r.file(), v);
}

#[test]
fn moving_between_folder_and_token_adds_and_drops_the_identity_and_removing_forgets_who() {
    let r = Rig::new();
    let folder = r.signed_in("home", json!({"emailAddress": "sam@zqxv.com"}));
    let mut a = load(&r.s).unwrap();
    let acc = a.accounts.iter_mut().find(|x| x.id == "work").unwrap();
    (acc.keychain, acc.dir) = (false, folder.to_str().unwrap().into());
    a.sign_ins.clear();
    write_json(&r.s.dir().join(FILE), &a).unwrap();
    r.hire();
    let entry = || r.file()["accounts"]["work"].clone();
    assert!(entry().get("identity").is_none());

    let who = json!({"emailAddress": "sam@zqxv.com"});
    r.renew_with(who.clone(), || Ok(())).unwrap();
    assert!(entry().get("identity").is_none());
    use_token_in(&r.s, "work", &r.root).unwrap();
    let on = r.identity();
    assert!(!on.contains("being"));
    assert_eq!(r.renew(who), on);
    rename(&r.s, "work", "New name").unwrap();
    r.hire();
    assert_eq!(r.identity(), on);
    stop_token_in(&r.s, "work", &r.root, |_| {}, |_| {}).unwrap();
    assert!(entry().get("identity").is_none());

    remove_in(&r.s, "work", &r.root, |_| {}).unwrap();
    let left = std::fs::read_to_string(r.s.dir().join(FILE)).unwrap();
    assert!(!left.contains("sam@zqxv.com"), "{left}");
}

#[test]
fn an_agent_hired_while_a_token_is_renewed_never_puts_the_old_identity_back() {
    let r = Rig::new();
    let (s, root, acc) = (&r.s, &r.root, find(&r.s, "work").unwrap());
    let old = r.identity();
    // A launcher this long keeps the hire's save going while the renewal, begun a little later
    // each time, marks the account.
    let mut launcher = launcher_of(s, &acc);
    launcher.push("x".repeat(4 << 20));
    for n in 0..8 {
        r.hire();
        // one-shot: one hire, over before the token is saved
        std::thread::scope(|t| {
            let hire = t.spawn(|| set_kitchen_account(s, root, &acc, &launcher).unwrap());
            std::thread::sleep(std::time::Duration::from_micros(500 * n));
            let who = json!({"emailAddress": "sam@zqxv.com"});
            r.renew_with(who, || {
                hire.join().unwrap();
                assert_ne!(r.identity(), old, "hire {n}");
                Ok(())
            })
            .unwrap();
        });
        assert_eq!(r.identity(), old);
    }
}

#[test]
fn a_damaged_accounts_file_is_named_without_quoting_what_is_in_it() {
    let r = Rig::new();
    let path = r.s.dir().join(FILE);
    let mut v: Value = read_json(&path).unwrap().unwrap();
    v["sign_ins"]["work"]["who"] = json!("sam@zqxv.com");
    write_json(&path, &v).unwrap();
    // The sign-in panel and Yoke's log show this error as it is.
    let said = r.renew_with(json!({}), || panic!("saved")).unwrap_err();
    assert_eq!(said.to_string(), "accounts.json can't be read");
}
