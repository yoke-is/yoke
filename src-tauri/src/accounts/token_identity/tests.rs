use super::*;
use crate::account_launch::{launcher_of, set_kitchen_account};
use serde_json::json;
use std::cell::Cell;
use std::collections::HashMap;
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

    /// Change what `accounts.json` holds, as another Yoke would.
    fn change_saved(&self, to: impl FnOnce(&mut Accounts)) {
        let mut a = load(&self.s).unwrap();
        to(&mut a);
        write_json(&self.s.dir().join(FILE), &a).unwrap();
    }

    /// Put `text` in `kitchen.json`, and give what it held.
    fn swap_file(&self, text: &[u8]) -> Vec<u8> {
        let path = self.root.join("kitchen.json");
        let held = std::fs::read(&path).unwrap();
        std::fs::write(path, text).unwrap();
        held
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

    /// Have kitchen's folder refuse every save, or take them again.
    fn lock_kitchen(&self, locked: bool) {
        use std::os::unix::fs::PermissionsExt;
        let mode = if locked { 0o500 } else { 0o700 };
        std::fs::set_permissions(&self.root, std::fs::Permissions::from_mode(mode)).unwrap();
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
    r.change_saved(|a| a.sign_ins.get_mut("work").unwrap().renewing = Some("next".into()));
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

    // Kitchen's file can't be used, so nothing is saved in the Keychain.
    let r = Rig::new();
    let old = r.identity();
    let held = r.swap_file(b"{ typo");
    let said = r.renew_with(who, || panic!("saved")).unwrap_err();
    assert!(said.to_string().contains("Check that it is valid JSON"));
    r.swap_file(&held);
    identify_tokens(&r.s, &r.root);
    assert_eq!(r.identity(), old);
}

#[test]
fn a_start_gives_only_yokes_own_token_entries_an_identity() {
    let r = Rig::new();
    let work = find(&r.s, "work").unwrap();
    // As an older Yoke leaves them: no record, and entries with no identity.
    r.change_saved(|a| a.sign_ins.clear());
    let mut was = r.file();
    was["accounts"]["work"] = json!({"launcher": launcher_of(&r.s, &work), "extra": 1});
    was["accounts"]["mine"] = json!({"launcher": ["/me/run"], "identity": "me"});
    was["cooks"] = json!({"codex": {}});
    write_json(&r.root.join("kitchen.json"), &was).unwrap();

    identify_tokens(&r.s, &r.root);
    let first = r.identity();
    was["accounts"]["work"]["identity"] = json!(first);
    assert_eq!(r.file(), was);
    // Yoke's id and a number, and nothing that says who or signs in.
    let number = first.strip_prefix("yoke:work:").unwrap();
    assert!(number.len() == 26 && number.bytes().all(|b| b.is_ascii_alphanumeric()));
    identify_tokens(&r.s, &r.root);
    assert_eq!(r.identity(), first);
    // Its folder still names who made the never-renewed token.
    assert_eq!(r.renew(json!({"emailAddress": "sam@zqxv.com"})), first);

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
    r.change_saved(|a| {
        let acc = a.accounts.iter_mut().find(|x| x.id == "work").unwrap();
        (acc.keychain, acc.dir) = (false, folder.to_str().unwrap().into());
        a.sign_ins.clear();
    });
    r.hire();
    identify_tokens(&r.s, &r.root);
    let entry = || r.file()["accounts"]["work"].clone();
    assert!(entry().get("identity").is_none());

    let who = json!({"emailAddress": "sam@zqxv.com"});
    r.renew_with(who.clone(), || Ok(())).unwrap();
    assert!(entry().get("identity").is_none());
    use_token_in(&r.s, "work", &r.root).unwrap();
    let on = r.identity();
    assert!(!on.contains("being"));
    assert_eq!(r.renew(who.clone()), on);
    rename(&r.s, "work", "New name").unwrap();
    r.hire();
    assert_eq!(r.identity(), on);
    stop_token_in(&r.s, "work", &r.root, |_| {}, |_| {}).unwrap();
    assert!(entry().get("identity").is_none());

    // Even while its token is being renewed.
    let _ = r.renew_with(who, || remove_in(&r.s, "work", &r.root, |_| {}));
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

#[test]
fn an_entry_left_on_a_token_is_marked_though_its_account_is_back_on_its_folder() {
    let r = Rig::new();
    let old = r.identity();
    r.change_saved(|a| a.accounts.last_mut().unwrap().keeps_folder = true);
    let held = r.swap_file(b"{ typo");
    stop_token_in(&r.s, "work", &r.root, |_| {}, |_| {}).unwrap();
    // No token is saved while the file can't say what its entry runs on.
    let kim = json!({"emailAddress": "kim@zqxv.com"});
    let _ = r.renew_with(kim.clone(), || panic!("saved"));
    r.swap_file(&held);
    assert_eq!(r.identity(), old);
    assert_ne!(r.renew(kim), old);
}

#[test]
fn a_renewal_isnt_forgotten_when_an_older_yoke_made_it_or_drops_the_record_of_one_cut_off() {
    for older in [true, false] {
        let r = Rig::new();
        if older {
            log_token(&r.s, "work", "Work", "renew token");
        } else {
            let cut_off = || r.renew_with(json!({}), || panic!("killed"));
            let _ = catch_unwind(AssertUnwindSafe(cut_off));
        }
        r.change_saved(|a| a.sign_ins.clear());
        identify_tokens(&r.s, &r.root);
        let now = r.identity();
        assert_ne!(r.renew(json!({"emailAddress": "sam@zqxv.com"})), now);
    }
}

/// Random steps, some cut off, checked against whose token the stand-in Keychain really holds.
#[test]
fn no_order_of_steps_gives_two_logins_tokens_one_identity() {
    for seed in 1..=60_u64 {
        let (r, held, mut x) = (Rig::new(), Cell::new(Some(0)), seed);
        // Every other account has a folder to go back to.
        r.change_saved(|a| a.accounts.last_mut().unwrap().keeps_folder = seed % 2 == 0);
        let mut pick = |n: u64| {
            x = x.wrapping_mul(0x5851_F42D_4C95_7F2D).wrapping_add(1);
            (x >> 33) % n
        };
        let (mut typo, mut whose) = (None, HashMap::new());
        for step in 2..16 {
            let (what, end, n) = (pick(12), pick(6), pick(3));
            // Claude doesn't name the third login, so it is never known to be the same.
            let login = if n == 2 { step } else { n };
            let who = json!({"emailAddress": &["sam@zqxv.com", "kim@zqxv.com"].get(n as usize)});
            let save = || {
                if end > 1 {
                    r.filed.set(step as i64);
                    held.set(Some(login));
                }
                assert!(end != 1 && end != 3, "killed");
                (end > 3).then_some(()).ok_or(io::ErrorKind::Other.into())
            };
            match what {
                0..=5 => {
                    let done = catch_unwind(AssertUnwindSafe(|| r.renew_with(who, save)));
                    if end == 5 && done.is_ok_and(|saved| saved.is_ok()) {
                        use_token_in(&r.s, "work", &r.root).unwrap();
                    }
                }
                6 if typo.is_none() => r.hire(),
                7 => {
                    let gone = |_: &str| held.set(None);
                    let _ = stop_token_in(&r.s, "work", &r.root, |_| {}, gone);
                }
                8 | 9 => {
                    let was = r.swap_file(typo.as_deref().unwrap_or(b"{ typo"));
                    typo = typo.xor(Some(was));
                }
                // An older Yoke saves the accounts, and then this one starts.
                10 => r.change_saved(|a| a.sign_ins.clear()),
                _ => identify_tokens(&r.s, &r.root),
            }
            if let (None, Some(login)) = (&typo, held.get()) {
                let id = r.file()["accounts"]["work"]["identity"].to_string();
                let settled = id != "null" && !id.contains("being");
                let same = *whose.entry(id).or_insert(login) == login;
                assert!(same || !settled, "walk {seed}, step {step}");
            }
        }
    }
}

#[test]
fn a_renewal_that_cant_be_recorded_stops_before_the_keychain() {
    use std::os::unix::fs::symlink;
    let stops = |why: &str, r: &Rig, old: &str| {
        let who = json!({"emailAddress": "kim@zqxv.com"});
        let end = r.renew_with(who, || panic!("saved though {why}"));
        assert!(end.is_err(), "{why}");
        assert_eq!(r.identity(), old, "{why}");
    };

    let r = Rig::new();
    let old = r.identity();
    r.lock_kitchen(true);
    stops("kitchen.json can't be written", &r, &old);
    r.lock_kitchen(false);

    let log = r.s.dir().join(TOKEN_LOG);
    let _ = std::fs::remove_file(&log);
    std::fs::create_dir(&log).unwrap();
    stops("the log can't be written", &r, &old);

    // It takes every line, and can't be forced to disk.
    std::fs::remove_dir(&log).unwrap();
    symlink("/dev/null", &log).unwrap();
    std::fs::write(&log, "a line").unwrap();
    stops("the log can't be forced to disk", &r, &old);

    std::fs::remove_file(&log).unwrap();
    assert_ne!(r.renew(json!({"emailAddress": "kim@zqxv.com"})), old);
}

#[test]
fn only_a_launcher_on_this_accounts_own_token_gets_its_identity() {
    use crate::account_launch::SERVICE;
    let r = Rig::new();
    for launcher in [
        json!(["/me/run", "work"]),
        json!(["/me/run", SERVICE, "other", "work"]),
        json!(["/me/run", "work", SERVICE]),
        json!(["/me/run", SERVICE, "work-2"]),
    ] {
        let mut v = r.file();
        v["accounts"]["work"] = json!({"launcher": launcher, "identity": "me"});
        write_json(&r.root.join("kitchen.json"), &v).unwrap();
        identify_tokens(&r.s, &r.root);
        assert_eq!(r.file(), v);
    }
}

#[test]
fn a_hire_on_an_account_removed_meanwhile_saves_nothing_about_its_login() {
    let r = Rig::new();
    let acc = find(&r.s, "work").unwrap();
    r.change_saved(|a| {
        a.accounts.retain(|x| x.id != "work");
        a.sign_ins.clear();
    });
    set_kitchen_account(&r.s, &r.root, &acc, &launcher_of(&r.s, &acc)).unwrap();
    let left = std::fs::read_to_string(r.s.dir().join(FILE)).unwrap();
    assert!(!left.contains("sign_ins") && !left.contains("sam@zqxv.com"));
}

#[test]
fn a_folder_that_took_a_token_later_doesnt_say_whose_the_token_is() {
    let r = Rig::new();
    r.change_saved(|a| {
        a.accounts.last_mut().unwrap().keeps_folder = true;
        a.sign_ins.clear();
    });
    identify_tokens(&r.s, &r.root);
    let first = r.identity();
    assert_ne!(r.renew(json!({"emailAddress": "sam@zqxv.com"})), first);
}

#[test]
fn each_write_leaves_accounts_json_to_its_owner_only_even_under_a_wide_umask() {
    // The umask is the whole process's, so this test runs again in one of its own.
    const NAME: &str = "accounts::token_identity::tests::each_write_leaves_accounts_json_to_its_owner_only_even_under_a_wide_umask";
    if std::env::var_os("YOKE_TEST_WIDE_UMASK").is_none() {
        let out = std::process::Command::new("/bin/sh")
            .args(["-c", "umask 000; exec \"$0\" --exact \"$1\" --nocapture"])
            .arg(std::env::current_exe().unwrap())
            .arg(NAME)
            .env("YOKE_TEST_WIDE_UMASK", "1")
            .output()
            .unwrap();
        let said = String::from_utf8_lossy(&out.stdout);
        let why = String::from_utf8_lossy(&out.stderr);
        assert!(
            out.status.success() && said.contains("1 passed"),
            "{said}{why}"
        );
        return;
    }
    use std::os::unix::fs::PermissionsExt;
    let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
    let r = Rig::new();
    let path = r.s.dir().join(FILE);
    assert_eq!(mode(&path), 0o600, "a new file");
    let sam = || json!({"emailAddress": "sam@zqxv.com"});
    let writes: [(&str, &dyn Fn()); 3] = [
        ("rename", &|| {
            rename(&r.s, "work", "New name").map(drop).unwrap()
        }),
        ("renewal", &|| drop(r.renew(sam()))),
        ("identity", &|| identify_tokens(&r.s, &r.root)),
    ];
    for (what, write) in writes {
        // As an older Yoke wrote it, which also kept no record of the sign-in.
        let mut v: Value = read_json(&path).unwrap().unwrap();
        v.as_object_mut().unwrap().remove("sign_ins");
        std::fs::remove_file(&path).unwrap();
        crate::store::write_json(&path, &v).unwrap();
        assert_eq!(mode(&path), 0o666);
        write();
        assert_eq!(mode(&path), 0o600, "{what}");
    }
}
