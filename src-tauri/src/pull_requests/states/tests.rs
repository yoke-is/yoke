use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};

const OK: &str = "HTTP/2.0 200 OK\r\nX-Ratelimit-Remaining: 3786\r\n\r\n";

/// Nothing else comes, so the first read goes at once.
fn alone() -> States {
    States::gathering(|_| ())
}

fn asked(prs: &[(&str, u64)]) -> BTreeSet<Pr> {
    prs.iter().map(|(r, n)| (r.to_string(), *n)).collect()
}

fn at(secs: u64) -> SystemTime {
    UNIX_EPOCH + Duration::from_secs(secs)
}

/// GitHub answering every number the query names as open.
fn all_open(args: &[String]) -> Option<String> {
    let q = args.last().unwrap();
    let prs: Vec<String> = q
        .split("number:")
        .skip(1)
        .map(|s| s.split(')').next().unwrap())
        .map(|n| format!(r#""p{n}":{{"state":"OPEN","mergeCommit":null}}"#))
        .collect();
    Some(format!(r#"{OK}{{"data":{{"r0":{{{}}}}}}}"#, prs.join(",")))
}

#[test]
fn asks_for_every_pull_request_in_one_query() {
    let args = query(&asked(&[
        ("team/app", 7),
        ("team/app", 12),
        ("team/site", 7),
    ]));
    assert_eq!(
        args,
        [
            "api",
            "graphql",
            "--hostname",
            "github.com",
            "--include",
            "-f",
            "query=query{\
             r0:repository(owner:\"team\",name:\"app\"){\
             p7:pullRequest(number:7){state mergeCommit{oid}} \
             p12:pullRequest(number:12){state mergeCommit{oid}} }\
             r1:repository(owner:\"team\",name:\"site\"){\
             p7:pullRequest(number:7){state mergeCommit{oid}} }}",
        ]
    );
}

#[test]
fn a_missing_pull_request_or_repository_leaves_the_others_answers() {
    // As GitHub answered on 2026-12-23, with `gh` exiting 1.
    let out = format!(
        r#"{OK}{{"data":{{"r0":{{"p1":{{"state":"OPEN","mergeCommit":null}},"p2":{{"state":"MERGED","mergeCommit":{{"oid":"abc"}}}},"p3":{{"state":"CLOSED","mergeCommit":null}},"p4":null,"p5":{{"state":"NEW"}}}},"r1":null}},"errors":[{{"type":"NOT_FOUND","path":["r1"],"message":"Could not resolve to a Repository"}}]}}"#
    );
    let app = |n| ("team/app", n);
    let prs = asked(&[app(1), app(2), app(3), app(4), app(5), ("team/gone", 1)]);
    let Reply::Found(found) = reply(&out, &prs, at(0)) else {
        panic!("not a refusal");
    };
    let state = |repo: &str, n| found.get(&(repo.to_string(), n)).map(|f| f.state);
    assert_eq!(state("team/app", 1), Some("open"));
    assert_eq!(state("team/app", 2), Some("merged"));
    assert_eq!(state("team/app", 3), Some("closed"));
    assert_eq!(state("team/app", 4), None);
    assert_eq!(state("team/app", 5), None);
    assert_eq!(state("team/gone", 1), None);
    assert_eq!(found[&("team/app".into(), 2)].merge.as_deref(), Some("abc"));
    for bad in ["", "not json", "HTTP/2.0 502 Bad Gateway\r\n\r\n<html>"] {
        assert_eq!(
            reply(bad, &prs, at(0)),
            Reply::Found(Answers::new()),
            "{bad}"
        );
    }
}

#[test]
fn a_refusal_holds_until_the_time_its_own_headers_name() {
    let prs = asked(&[("team/app", 1)]);
    let refused = |head: &str, body: &str, until: u64| {
        let out = format!("HTTP/2.0 {head}\r\n\r\n{body}");
        assert_eq!(
            reply(&out, &prs, at(10_000)),
            Reply::Refused(at(until)),
            "{head}"
        );
    };
    let limit = r#"{"errors":[{"type":"RATE_LIMITED","message":"API rate limit exceeded"}]}"#;
    let limit_now = r#"{"errors":[{"type":"RATE_LIMIT","code":"graphql_rate_limit"}]}"#;
    refused("200 OK\r\nX-Ratelimit-Reset: 11800", limit, 11_800);
    refused("200 OK\r\nx-ratelimit-reset: 11800", limit_now, 11_800);
    refused(
        "403 Forbidden\r\nX-Ratelimit-Remaining: 0\r\nX-Ratelimit-Reset: 11800",
        "{}",
        11_800,
    );
    // The secondary limit names its own wait, and leaves the hourly quota's reset standing.
    refused(
        "403 Forbidden\r\nRetry-After: 120\r\nX-Ratelimit-Remaining: 900\r\nX-Ratelimit-Reset: 13000",
        "{}",
        10_120,
    );
    // It can also come as a 200 whose error has no type.
    refused(
        "200 OK\r\nRetry-After: 90\r\nX-Ratelimit-Remaining: 900",
        r#"{"errors":[{"message":"You have exceeded a secondary rate limit"}]}"#,
        10_090,
    );
    // No time given, one already past, or one no refusal lasts to.
    refused("429 Too Many Requests", "", 10_060);
    refused(
        "403 Forbidden\r\nX-Ratelimit-Remaining: 900\r\nX-Ratelimit-Reset: 13000",
        "{}",
        10_060,
    );
    refused("200 OK\r\nX-Ratelimit-Reset: 9000", limit, 10_060);
    refused("200 OK\r\nX-Ratelimit-Reset: 99999999", limit, 13_900);
    refused(
        "200 OK\r\nX-Ratelimit-Reset: 18446744073709551615",
        limit,
        10_060,
    );
}

#[test]
fn reads_made_together_share_one_call_and_each_gets_its_own_answer() {
    // However slowly the threads start, the first waits for all nine, or for no longer than this.
    let states = States::gathering(|asked| {
        for _ in 0..10_000 {
            if lock(asked).len() == 9 {
                break;
            }
            std::thread::sleep(Duration::from_millis(1));
        }
    });
    let calls = AtomicUsize::new(0);
    let gh = |args: &[String]| {
        calls.fetch_add(1, Ordering::SeqCst);
        let out = all_open(args)?;
        Some(out.replace(r#""p3":{"state":"OPEN""#, r#""p3":{"state":"CLOSED""#))
    };
    // one-shot: nine reads, joined below
    let got: Vec<_> = std::thread::scope(|s| {
        let reads: Vec<_> = (1..=9)
            .map(|n| {
                let (states, gh) = (&states, &gh);
                s.spawn(move || states.read("team/app", n, gh).map(|f| f.state))
            })
            .collect();
        reads.into_iter().map(|r| r.join().unwrap()).collect()
    });
    let mut each = [Some("open"); 9];
    each[2] = Some("closed");
    assert_eq!(got, each);
    assert_eq!(calls.load(Ordering::SeqCst), 1);
}

#[test]
fn a_later_read_asks_again() {
    // An approval must not rest on an old state.
    let states = alone();
    let first = states.read("team/app", 1, &all_open);
    assert_eq!(first.map(|f| f.state), Some("open"));
    let merged = |args: &[String]| Some(all_open(args)?.replace("OPEN", "MERGED"));
    let then = states.read("team/app", 1, &merged);
    assert_eq!(then.map(|f| f.state), Some("merged"));
}

#[test]
fn a_full_batch_starts_another() {
    let states = alone();
    let full = Arc::new(Batch::default());
    lock(&full.asked).extend((1..=MOST as u64).map(|n| ("team/app".to_string(), n)));
    lock(&states.reads).gathering = Some(Arc::clone(&full));
    let found = states.read("team/app", 500, &|args| {
        assert!(!args.last().unwrap().contains("number:1)"));
        all_open(args)
    });
    assert_eq!(found.map(|f| f.state), Some("open"));
    assert_eq!(lock(&full.asked).len(), MOST);
}

#[test]
fn a_refusal_stops_every_read_until_it_ends() {
    let states = alone();
    let reset = SystemTime::now() + Duration::from_secs(600);
    let secs = reset.duration_since(UNIX_EPOCH).unwrap().as_secs();
    let refusal = format!(
        "HTTP/2.0 200 OK\r\nX-Ratelimit-Reset: {secs}\r\n\r\n{}",
        r#"{"errors":[{"type":"RATE_LIMITED"}]}"#
    );
    assert_eq!(states.read("team/app", 1, &|_| Some(refusal.clone())), None);
    let never = |_: &[String]| -> Option<String> { panic!("asked while GitHub refuses") };
    assert_eq!(states.read("team/app", 1, &never), None);
    assert_eq!(states.read("team/site", 2, &never), None);

    let held = lock(&states.reads).quiet_until.unwrap();
    assert_eq!(held.duration_since(UNIX_EPOCH).unwrap().as_secs(), secs);
    assert!(lock(&states.reads).quiet(held - Duration::from_secs(1)));
    assert!(!lock(&states.reads).quiet(held));
    // The Mac's clock set back a day doesn't stretch it.
    assert!(!lock(&states.reads).quiet(held - Duration::from_secs(86_400)));
    lock(&states.reads).quiet_until = Some(SystemTime::now());
    assert!(states.read("team/app", 1, &all_open).is_some());
}

#[test]
fn a_failed_call_says_nothing_and_a_number_github_cant_hold_is_not_sent() {
    let states = alone();
    assert_eq!(states.read("team/app", 1, &|_| None), None);
    assert!(states.read("team/app", 1, &all_open).is_some());
    let never = |_: &[String]| -> Option<String> { panic!("it would fail the others' reads") };
    assert_eq!(states.read("team/app", 2_147_483_648, &never), None);
}
