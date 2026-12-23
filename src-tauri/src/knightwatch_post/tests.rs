use super::*;
use std::cell::RefCell;

fn config() -> Config {
    Config {
        app_id: 42,
        slug: "review-app".into(),
        repositories: vec!["acme/widgets".into()],
    }
}
fn job() -> crate::knightwatch::Job {
    crate::knightwatch::Job {
        repo: "acme/widgets".into(),
        pr: 7,
        head: "a".repeat(40),
        base: "b".repeat(40),
        post: false,
    }
}
type Call = (String, String, String, Option<Value>);
#[derive(Default)]
struct Fake {
    calls: RefCell<Vec<Call>>,
    wrong_repo: bool,
    wrong_app: bool,
    stale: bool,
    stale_base: bool,
    duplicate: bool,
    human: bool,
    changed: bool,
}
impl Fake {
    fn posts(&self) -> usize {
        self.calls
            .borrow()
            .iter()
            .filter(|(m, p, _, _)| m == "POST" && p.ends_with("/comments"))
            .count()
    }
}
impl Api for Fake {
    fn call(&self, method: &str, path: &str, auth: &str, body: Option<Value>) -> Result<Value> {
        self.calls
            .borrow_mut()
            .push((method.into(), path.into(), auth.into(), body));
        Ok(if path == "app" {
            json!({"id": if self.wrong_app {43} else {42}, "slug": "review-app"})
        } else if path.ends_with("/installation") {
            json!({"id": 99, "app_id": 42})
        } else if path.ends_with("/access_tokens") {
            json!({"token": "INSTALLATION", "permissions": {"pull_requests": "write"}, "repositories": [{"full_name": if self.wrong_repo {"acme/other"} else {"acme/widgets"}}]})
        } else if path.ends_with("/pulls/7") {
            json!({"state": "open", "head": {"sha": if self.stale {"c".repeat(40)} else {job().head}}, "base": {"sha": if self.stale_base {"d".repeat(40)} else {job().base}}})
        } else if method == "GET" && path.contains("/comments?") {
            if self.duplicate || self.human {
                json!([{"user": {"login": if self.human {"person"} else {"review-app[bot]"}, "type": if self.human {"User"} else {"Bot"}}, "id": 12, "body": if self.changed {format!("<!-- yoke-knightwatch:{}:{} -->\nold review", job().head, job().base)} else {comment_body(&job(), "review")}}])
            } else {
                json!([])
            }
        } else {
            json!({"user": {"login": "review-app[bot]", "type": "Bot"}})
        })
    }
}
#[test]
fn only_a_repository_scoped_installation_token_posts() {
    let api = Fake::default();
    post(
        &api,
        &config(),
        &job(),
        "APP_JWT",
        "review",
        &AtomicBool::new(false),
    )
    .unwrap();
    assert_eq!(api.posts(), 1);
    let calls = api.calls.borrow();
    let (_, _, auth, body) = calls
        .iter()
        .find(|(_, p, _, _)| p.ends_with("/access_tokens"))
        .unwrap();
    assert_eq!(auth, "APP_JWT");
    assert_eq!(
        body.as_ref().unwrap(),
        &json!({"repositories": ["widgets"], "permissions": {"pull_requests": "write"}})
    );
    let (_, _, auth, body) = calls.last().unwrap();
    assert_eq!(auth, "INSTALLATION");
    assert!(body.as_ref().unwrap()["body"]
        .as_str()
        .unwrap()
        .contains(&job().head));
    assert!(!body.as_ref().unwrap().to_string().contains("APP_JWT"));
}
#[test]
fn wrong_scope_or_app_never_posts() {
    for wrong_repo in [false, true] {
        let api = Fake {
            wrong_repo,
            wrong_app: !wrong_repo,
            ..Fake::default()
        };
        assert!(post(
            &api,
            &config(),
            &job(),
            "APP_JWT",
            "review",
            &AtomicBool::new(false)
        )
        .is_err());
        assert_eq!(api.posts(), 0);
    }
}
#[test]
fn moved_head_or_base_and_stop_never_post() {
    for stale in [false, true] {
        let api = Fake {
            stale,
            stale_base: !stale,
            ..Fake::default()
        };
        assert!(post(
            &api,
            &config(),
            &job(),
            "APP_JWT",
            "review",
            &AtomicBool::new(false)
        )
        .is_err());
        assert_eq!(api.posts(), 0);
    }
    let api = Fake::default();
    assert!(post(
        &api,
        &config(),
        &job(),
        "APP_JWT",
        "review",
        &AtomicBool::new(true)
    )
    .is_err());
    assert!(api.calls.borrow().is_empty());
}
#[test]
fn only_the_app_can_deduplicate_a_comment() {
    for human in [false, true] {
        let api = Fake {
            human,
            duplicate: !human,
            ..Fake::default()
        };
        post(
            &api,
            &config(),
            &job(),
            "APP_JWT",
            "review",
            &AtomicBool::new(false),
        )
        .unwrap();
        assert_eq!(api.posts(), usize::from(human));
    }
}
struct Temp(PathBuf);
impl Temp {
    fn new() -> Self {
        let p = std::env::temp_dir().join(format!("yoke-app-post-{}", crate::store::new_id()));
        fs::create_dir_all(&p).unwrap();
        Self(p)
    }
}
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
fn artifact(snapshot: &Snapshot, head: &str, incomplete: bool) {
    let dir = snapshot.dir.join("new-review");
    fs::create_dir_all(dir.join("accepted")).unwrap();
    fs::write(dir.join("verdict.json"), json!({"pr": format!("https://github.com/{}/pull/{}", job().repo, job().pr), "pending": [], "head_sha": head, "verdict": "APPROVED", "reasons": if incomplete {json!([{"code": "review_incomplete"}])} else {json!([])}}).to_string()).unwrap();
    fs::write(dir.join("comment.md"), "A completed review.").unwrap();
}
#[test]
fn only_a_new_complete_exact_head_artifact_can_supply_the_body() {
    let t = Temp::new();
    let s = Snapshot::new(&t.0, &job()).unwrap();
    assert!(s.body(&job()).is_err());
    artifact(&s, &job().head, false);
    assert_eq!(
        s.body(&job()).unwrap(),
        "Verdict: **APPROVED**\n\nA completed review."
    );
    let later = Snapshot::new(&t.0, &job()).unwrap();
    assert!(later.body(&job()).is_err());
    artifact(&s, &"c".repeat(40), false);
    assert!(s.body(&job()).is_err());
    artifact(&s, &job().head, true);
    assert!(s.body(&job()).is_err());
}
#[test]
fn symlinks_and_path_injection_cannot_supply_the_body() {
    let t = Temp::new();
    let s = Snapshot::new(&t.0, &job()).unwrap();
    artifact(&s, &job().head, false);
    let file = s.dir.join("new-review/comment.md");
    fs::remove_file(&file).unwrap();
    std::os::unix::fs::symlink("/etc/passwd", file).unwrap();
    assert!(s.body(&job()).is_err());
    let mut j = job();
    j.repo = "acme/../../elsewhere".into();
    assert!(Snapshot::new(&t.0, &j).is_err());
}
#[test]
fn jwt_is_short_lived_and_invalid_key_errors_never_echo_the_key() {
    // A fresh disposable test key, not a production credential or a checked-in private key.
    let key = std::process::Command::new("openssl")
        .args(["genrsa", "2048"])
        .stderr(std::process::Stdio::null())
        .output()
        .unwrap();
    assert!(key.status.success());
    let key = String::from_utf8(key.stdout).unwrap();
    let signed = jwt(&config(), &key, 2000).unwrap();
    let parts: Vec<_> = signed.split('.').collect();
    assert_eq!(parts.len(), 3);
    let claims: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(parts[1]).unwrap()).unwrap();
    assert_eq!(claims, json!({"iat": 1940, "exp": 2540, "iss": "42"}));
    assert!(!jwt(&config(), "PRIVATE_KEY_DO_NOT_ECHO", 2000)
        .unwrap_err()
        .contains("PRIVATE_KEY_DO_NOT_ECHO"));
}

#[test]
fn replacing_an_ancestor_with_a_symlink_cannot_redirect_artifact_reads() {
    let t = Temp::new();
    let s = Snapshot::new(&t.0, &job()).unwrap();
    artifact(&s, &job().head, false);
    let parent = s.dir.parent().unwrap();
    let moved = t.0.join("moved");
    fs::rename(parent, &moved).unwrap();
    std::os::unix::fs::symlink(&moved, parent).unwrap();
    assert!(s.body(&job()).is_err());
}
#[test]
fn hardlinked_or_oversized_review_text_cannot_be_posted() {
    let t = Temp::new();
    let s = Snapshot::new(&t.0, &job()).unwrap();
    artifact(&s, &job().head, false);
    let file = s.dir.join("new-review/comment.md");
    fs::hard_link(&file, t.0.join("another-link")).unwrap();
    assert!(s.body(&job()).is_err());
    fs::remove_file(t.0.join("another-link")).unwrap();
    fs::write(file, "x".repeat(MAX_FILE as usize + 1)).unwrap();
    assert!(s.body(&job()).is_err());
}
#[test]
fn generated_jwt_signature_verifies_and_tampering_fails() {
    use std::io::Write;
    let key = std::process::Command::new("openssl")
        .args(["genrsa", "2048"])
        .stderr(std::process::Stdio::null())
        .output()
        .unwrap();
    assert!(key.status.success());
    let private = String::from_utf8(key.stdout).unwrap();
    let signed = jwt(&config(), &private, 2000).unwrap();
    let mut public = std::process::Command::new("openssl")
        .args(["rsa", "-RSAPublicKey_out", "-outform", "DER"])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap();
    public
        .stdin
        .take()
        .unwrap()
        .write_all(private.as_bytes())
        .unwrap();
    let public = public.wait_with_output().unwrap();
    assert!(public.status.success());
    let (message, signature) = signed.rsplit_once('.').unwrap();
    let signature = URL_SAFE_NO_PAD.decode(signature).unwrap();
    let verifier = ring::signature::UnparsedPublicKey::new(
        &ring::signature::RSA_PKCS1_2048_8192_SHA256,
        &public.stdout,
    );
    verifier.verify(message.as_bytes(), &signature).unwrap();
    assert!(verifier.verify(b"tampered", &signature).is_err());
}

#[test]
fn a_fresh_review_updates_only_the_apps_own_existing_comment() {
    let api = Fake {
        duplicate: true,
        changed: true,
        ..Fake::default()
    };
    post(
        &api,
        &config(),
        &job(),
        "APP_JWT",
        "new review",
        &AtomicBool::new(false),
    )
    .unwrap();
    assert_eq!(api.posts(), 0);
    let calls = api.calls.borrow();
    let (method, path, auth, body) = calls.last().unwrap();
    assert_eq!(method, "PATCH");
    assert_eq!(path, "repos/acme/widgets/issues/comments/12");
    assert_eq!(auth, "INSTALLATION");
    assert!(body.as_ref().unwrap()["body"]
        .as_str()
        .unwrap()
        .contains("new review"));
}

#[test]
fn unexpected_extra_token_permissions_are_refused() {
    struct Excess(Fake, &'static str);
    impl Api for Excess {
        fn call(&self, method: &str, path: &str, auth: &str, body: Option<Value>) -> Result<Value> {
            let mut response = self.0.call(method, path, auth, body)?;
            if path.ends_with("/access_tokens") {
                response["permissions"][self.1] = json!(if self.1 == "contents" {
                    "read"
                } else {
                    "write"
                });
            }
            Ok(response)
        }
    }
    for permission in ["administration", "contents"] {
        let api = Excess(Fake::default(), permission);
        assert!(post(
            &api,
            &config(),
            &job(),
            "APP_JWT",
            "review",
            &AtomicBool::new(false)
        )
        .is_err());
        assert_eq!(api.0.posts(), 0);
    }
}
#[test]
fn stop_during_authentication_prevents_the_comment_write() {
    struct Stop<'a> {
        api: Fake,
        cancel: &'a AtomicBool,
    }
    impl Api for Stop<'_> {
        fn call(&self, method: &str, path: &str, auth: &str, body: Option<Value>) -> Result<Value> {
            let response = self.api.call(method, path, auth, body)?;
            if path.contains("/comments?") {
                self.cancel.store(true, Ordering::SeqCst);
            }
            Ok(response)
        }
    }
    let cancel = AtomicBool::new(false);
    let api = Stop {
        api: Fake::default(),
        cancel: &cancel,
    };
    assert!(post(&api, &config(), &job(), "APP_JWT", "review", &cancel).is_err());
    assert_eq!(api.api.posts(), 0);
}

#[test]
fn malformed_reason_metadata_cannot_be_presented_as_a_completed_review() {
    let t = Temp::new();
    let s = Snapshot::new(&t.0, &job()).unwrap();
    artifact(&s, &job().head, false);
    fs::write(s.dir.join("new-review/verdict.json"), json!({"pr": format!("https://github.com/{}/pull/{}", job().repo, job().pr), "pending": [], "head_sha": job().head, "verdict": "APPROVED", "reasons": "review_incomplete"}).to_string()).unwrap();
    assert!(s.body(&job()).is_err());
}
#[test]
fn the_pinned_clis_negative_verdict_is_still_a_publishable_review() {
    let t = Temp::new();
    let s = Snapshot::new(&t.0, &job()).unwrap();
    artifact(&s, &job().head, false);
    fs::write(s.dir.join("new-review/verdict.json"), json!({"pr": format!("https://github.com/{}/pull/{}", job().repo, job().pr), "pending": [], "head_sha": job().head, "verdict": "NOT APPROVED", "reasons": [{"code": "blocking_probes"}]}).to_string()).unwrap();
    assert!(s.body(&job()).is_ok());
}

#[test]
fn only_the_canonical_public_comment_is_published() {
    let t = Temp::new();
    let s = Snapshot::new(&t.0, &job()).unwrap();
    artifact(&s, &job().head, false);
    fs::write(
        s.dir.join("new-review/accepted/aggregator.md"),
        "INTERNAL RAW OUTPUT",
    )
    .unwrap();
    let body = s.body(&job()).unwrap();
    assert!(body.contains("A completed review."));
    assert!(!body.contains("INTERNAL RAW OUTPUT"));
}
