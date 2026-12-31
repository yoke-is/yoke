use super::*;
use crate::bridge::tests::Rig;
use crate::store::LOCAL;
use serde_json::json;
use std::cell::{Cell, RefCell};

const REPO: &str = "acme/notes";
/// 2026-12-23 12:00 UTC, when GitHub names the default branch's newest commit.
const NOON: u64 = 1_798_027_200_000;
const MINUTE: u64 = 60_000;

/// GitHub's way to write a time `minutes` before noon.
fn before(minutes: u64) -> String {
    iso(NOON - minutes * MINUTE)
}

fn iso(ms: u64) -> String {
    let stamp = crate::said::stamp(ms);
    let (date, clock) = stamp.trim_end_matches(" UTC").split_once(' ').unwrap();
    format!("{date}T{clock}:{:02}Z", ms / 1000 % 60)
}

fn sha(n: u64) -> String {
    format!("{n:040x}")
}

/// A deployment by its commit, minutes before noon and newest status.
fn deployment(commit: u64, minutes: u64, status: &str) -> Value {
    json!({ "databaseId": commit, "commitOid": sha(commit), "createdAt": before(minutes),
        "latestStatus": { "state": status } })
}

fn release(tag: &str, commit: u64) -> Value {
    json!({ "tagName": tag, "isPrerelease": false, "publishedAt": before(500),
        "tagCommit": { "oid": sha(commit) } })
}

/// A pull request; a merged one merged as commit `number`, `minutes` before noon.
fn pull(number: u64, minutes: u64, merged: bool) -> Value {
    json!({
        "number": number, "title": format!("Change {number}"), "body": "", "isDraft": false,
        "createdAt": before(minutes + 60), "updatedAt": before(minutes),
        "mergedAt": merged.then(|| before(minutes)),
        "headRefName": "work", "headRefOid": sha(900_000 + number),
        "mergeCommit": merged.then(|| json!({ "oid": sha(number) })),
        "commits": { "pageInfo": { "hasNextPage": false, "endCursor": null },
            "nodes": [commit(number, minutes, "Do it")] },
    })
}

/// A commit of a pull request, written `minutes` before noon.
fn commit(n: u64, minutes: u64, message: &str) -> Value {
    json!({ "commit": { "oid": sha(n), "authoredDate": before(minutes), "message": message } })
}

/// A repository as GitHub answers for it. The default branch's newest commit is 9999.
struct GitHub {
    environments: Vec<(&'static str, Vec<Value>)>,
    marked: Vec<u64>,
    releases: Option<Value>,
    any_release: bool,
    /// Commits not in what shipped, with minutes before noon.
    left: Vec<(u64, u64)>,
    left_total: Option<u64>,
    open: Vec<Value>,
    merged: Vec<Value>,
    /// Whether each page starts with the last pull request of the one before.
    overlap: bool,
    /// Answers to give in place of these, by words in the request.
    instead: Vec<(&'static str, String)>,
    asked: RefCell<Vec<String>>,
}

impl GitHub {
    fn new() -> GitHub {
        GitHub {
            environments: vec![],
            marked: vec![],
            releases: None,
            any_release: false,
            left: vec![],
            left_total: None,
            open: vec![],
            merged: vec![],
            overlap: false,
            instead: vec![],
            asked: RefCell::default(),
        }
    }

    fn released(tag: &str) -> GitHub {
        GitHub {
            releases: Some(release(tag, 1)),
            any_release: true,
            ..GitHub::new()
        }
    }

    fn answer(&self, args: &[String]) -> Option<String> {
        let asked = args.join(" ");
        self.asked.borrow_mut().push(asked.clone());
        if let Some((_, said)) = self.instead.iter().find(|(k, _)| asked.contains(k)) {
            return Some(said.clone());
        }
        let var = |name: &str| {
            let at = format!("{name}=");
            args.iter().find_map(|a| a.strip_prefix(&at))
        };
        let of = |name: &str| {
            let found = self
                .environments
                .iter()
                .find(|(n, _)| n.eq_ignore_ascii_case(name));
            json!({ "nodes": found.map(|(_, d)| d.clone()).unwrap_or_default() })
        };
        let repo = |v: Value| Some(json!({ "data": { "repository": v } }).to_string());
        if asked.contains("defaultBranchRef") {
            let total: usize = self.environments.iter().map(|(_, d)| d.len()).sum();
            let names = self.environments.iter().map(|(n, _)| json!({ "name": n }));
            let body = repo(json!({
                "defaultBranchRef": { "name": "main", "target": { "oid": sha(9999) } },
                "any": { "totalCount": total, "nodes": [] },
                "production": of("production"),
                "environments": { "nodes": names.collect::<Vec<_>>() },
                "latestRelease": self.releases,
                "releases": { "nodes": if self.any_release { json!([{ "isDraft": false }]) } else { json!([]) } },
            }))?;
            return Some(format!(
                "HTTP/2.0 200 OK\r\nDate: Wed, 23 Dec 2026 12:00:00 GMT\r\n\r\n{body}"
            ));
        }
        if asked.contains("$e0") {
            let mut found = json!({});
            for i in 0.. {
                let Some(name) = var(&format!("e{i}")) else {
                    break;
                };
                found[format!("e{i}")] = of(name);
            }
            return repo(found);
        }
        if let Some((_, id)) = asked.split_once("/deployments/") {
            let id: u64 = id.split(' ').next()?.parse().ok()?;
            return Some(self.marked.contains(&id).to_string());
        }
        if asked.contains("/compare/") {
            assert!(
                asked.contains(&format!("compare/{}...{}?", sha(1), sha(9999))),
                "{asked}"
            );
            let page: usize = asked
                .split("&page=")
                .nth(1)?
                .split(' ')
                .next()?
                .parse()
                .ok()?;
            let commits = self.left.iter().skip((page - 1) * 100).take(100);
            return Some(json!({
                "total": self.left_total.unwrap_or(self.left.len() as u64),
                "commits": commits.map(|(c, m)| json!({ "sha": sha(*c), "at": before(*m) })).collect::<Vec<_>>(),
            }).to_string());
        }
        let list = if asked.contains("states:OPEN") {
            &self.open
        } else if asked.contains("states:MERGED") {
            assert_eq!(var("base").is_some(), asked.contains("baseRefName"));
            &self.merged
        } else {
            return None;
        };
        let from: usize = var("after").map_or(0, |a| a.parse().unwrap());
        let nodes: Vec<_> = list.iter().skip(from).take(50).cloned().collect();
        let to = from + nodes.len();
        repo(json!({ "pullRequests": {
            "pageInfo": { "hasNextPage": to < list.len(), "endCursor": to.saturating_sub(usize::from(self.overlap)).to_string() },
            "nodes": nodes,
        } }))
    }

    fn try_board(&self, kept: &Mutex<Kept>) -> Result<ShipBoard, BridgeError> {
        board(REPO, vec![], NOON, &|args| self.answer(args), kept)
    }

    fn board(&self) -> ShipBoard {
        self.try_board(&Mutex::default()).unwrap()
    }

    fn pages(&self, of: &str) -> usize {
        self.asked
            .borrow()
            .iter()
            .filter(|a| a.contains(of))
            .count()
    }
}

fn picked(b: &ShipBoard) -> Vec<(&str, bool)> {
    (b.choices.iter())
        .map(|c| (c.name.as_deref().unwrap_or("Releases"), c.recommended))
        .collect()
}

fn column(b: &ShipBoard, number: u64) -> (Column, bool) {
    let p = b.prs.iter().find(|p| p.number == number).unwrap();
    (p.column, p.unknown == [Check::Delivered])
}

fn follows(b: &ShipBoard) -> Option<&str> {
    let target = b.shipped.target.as_ref()?;
    Some(target.name.as_deref().unwrap_or("Releases"))
}

#[test]
fn the_shared_answer_reads_and_writes_the_same() {
    let raw = include_str!("../../../../test-fixtures/ship-board.json");
    let whole: Value = serde_json::from_str(raw).unwrap();
    let read: ShipBoard = serde_json::from_str(raw).unwrap();
    assert_eq!(serde_json::to_value(&read).unwrap(), whole);
    assert_eq!(read.prs.len(), 4);
}

#[test]
fn a_release_delivers_what_it_holds_and_nothing_merged_since() {
    let gh = GitHub {
        left: vec![(12, 90)],
        open: vec![pull(13, 5, false)],
        merged: vec![pull(12, 80, true), pull(11, 200, true)],
        ..GitHub::released("v1.8.0")
    };
    let b = gh.board();
    assert_eq!(b.repo.as_deref(), Some(REPO));
    assert_eq!(b.shipped.state, State::Known);
    assert_eq!(b.shipped.tag.as_deref(), Some("v1.8.0"));
    assert_eq!(b.shipped.sha, Some(sha(1)));
    assert_eq!(b.shipped.at, Some(NOON - 500 * MINUTE));
    assert_eq!(b.shipped.compared, Some(Compared::All));
    assert_eq!(b.shipped.chosen, Some(false));
    assert_eq!(picked(&b), [("Releases", true)]);
    assert_eq!(column(&b, 13), (Column::Open, false));
    assert_eq!(column(&b, 12), (Column::Merged, false));
    assert_eq!(column(&b, 11), (Column::Delivered, false));
    // Newest change first.
    let order: Vec<_> = b.prs.iter().map(|p| p.number).collect();
    assert_eq!(order, [13, 12, 11]);
    assert_eq!(b.prs[1].url, "https://github.com/acme/notes/pull/12");
    assert_eq!(b.prs[1].changed_at, NOON - 80 * MINUTE);
    assert_eq!(b.prs[0].changed_at, NOON - 65 * MINUTE);
    assert_eq!((b.merged_limit, b.stage), (None, None));
}

#[test]
fn a_merged_pr_with_no_merge_commit_is_unknown() {
    let mut lost = pull(11, 200, true);
    lost["mergeCommit"] = Value::Null;
    let gh = GitHub {
        merged: vec![lost, pull(10, 300, true)],
        ..GitHub::released("v1")
    };
    let b = gh.board();
    assert_eq!(column(&b, 11), (Column::Merged, true));
    assert_eq!(column(&b, 10), (Column::Delivered, false));
}

#[test]
fn one_merged_as_or_after_the_branch_was_read_waits_for_the_next_read() {
    // GitHub dates its answer once it is ready, so the branch can have been read as long before as
    // a call may take: 30 seconds.
    let at = |number: u64, seconds: u64| {
        let mut p = pull(number, 0, true);
        p["mergedAt"] = json!(iso(NOON - seconds * 1000));
        p
    };
    let gh = GitHub {
        left: vec![(15, 0)],
        merged: vec![at(15, 0), at(14, 0), at(13, 20), at(12, 30), at(11, 31)],
        ..GitHub::released("v1")
    };
    let b = gh.board();
    // The comparison holds this one, so it hasn't shipped.
    assert_eq!(column(&b, 15), (Column::Merged, false));
    for number in [14, 13, 12] {
        assert_eq!(column(&b, number), (Column::Merged, true), "{number}");
    }
    assert_eq!(column(&b, 11), (Column::Delivered, false));
}

#[test]
fn a_production_deployment_is_what_shipped_past_ones_that_failed() {
    let deploys = vec![
        deployment(4, 10, "FAILURE"),
        deployment(3, 20, "IN_PROGRESS"),
        deployment(1, 30, "SUCCESS"),
        deployment(2, 40, "SUCCESS"),
    ];
    let staging: Vec<_> = (50..80).map(|n| deployment(n, 1, "SUCCESS")).collect();
    let gh = GitHub {
        environments: vec![("staging", staging), ("Production", deploys)],
        merged: vec![pull(11, 200, true)],
        ..GitHub::new()
    };
    let b = gh.board();
    assert_eq!(b.shipped.state, State::Known);
    assert_eq!(follows(&b), Some("Production"));
    assert_eq!(
        (b.shipped.sha.clone(), b.shipped.tag.clone()),
        (Some(sha(1)), None)
    );
    assert_eq!(b.shipped.at, Some(NOON - 30 * MINUTE));
    assert_eq!(column(&b, 11), (Column::Delivered, false));
}

#[test]
fn production_deployments_that_all_failed_deliver_nothing() {
    let gh = GitHub {
        environments: vec![("production", vec![deployment(1, 30, "INACTIVE")])],
        merged: vec![pull(11, 200, true)],
        ..GitHub::new()
    };
    let b = gh.board();
    assert_eq!(
        (b.shipped.state, follows(&b)),
        (State::Failed, Some("production"))
    );
    assert_eq!((b.shipped.sha.clone(), b.shipped.compared), (None, None));
    assert_eq!(column(&b, 11), (Column::Merged, true));
    assert_eq!(b.choices[0].at, None);
}

#[test]
fn a_production_deployment_beside_a_release_asks_and_delivers_nothing() {
    for status in ["SUCCESS", "FAILURE"] {
        let gh = GitHub {
            environments: vec![("production", vec![deployment(1, 30, status)])],
            merged: vec![pull(11, 200, true)],
            ..GitHub::released("v1")
        };
        let b = gh.board();
        assert_eq!(
            (b.shipped.state, follows(&b)),
            (State::Ask, None),
            "{status}"
        );
        assert_eq!(column(&b, 11), (Column::Merged, true));
        assert_eq!(gh.pages("/compare/"), 0);
    }
    // A prerelease isn't a release that shipped.
    let mut pre = release("v2-beta", 7);
    pre["isPrerelease"] = json!(true);
    let gh = GitHub {
        environments: vec![("production", vec![deployment(1, 30, "SUCCESS")])],
        releases: Some(pre),
        any_release: true,
        ..GitHub::new()
    };
    assert_eq!(gh.board().shipped.state, State::Known);
}

#[test]
fn releases_that_cant_be_read_beside_a_production_deployment_are_unread() {
    let mut gh = GitHub {
        environments: vec![("production", vec![deployment(1, 30, "SUCCESS")])],
        merged: vec![pull(11, 200, true)],
        ..GitHub::new()
    };
    let whole = gh.answer(&["defaultBranchRef".into()]).unwrap();
    let part = whole.replace(
        r#"{"data""#,
        r#"{"errors":[{"path":["repository","latestRelease"]}],"data""#,
    );
    assert_ne!(whole, part);
    gh.instead = vec![("defaultBranchRef", part)];
    let b = gh.board();
    assert_eq!((b.shipped.state, follows(&b)), (State::Unread, None));
    assert_eq!(column(&b, 11), (Column::Merged, true));
    assert_eq!(b.choices, []);
}

#[test]
fn staging_deployments_beside_releases_ask() {
    let staging = || vec![("web-staging", vec![deployment(5, 30, "SUCCESS")])];
    let gh = GitHub {
        environments: staging(),
        merged: vec![pull(11, 200, true)],
        ..GitHub::released("v1")
    };
    let b = gh.board();
    assert_eq!(b.shipped.state, State::Ask);
    assert_eq!(column(&b, 11), (Column::Merged, true));
    // None is marked as production, so Releases come first.
    assert_eq!(picked(&b), [("Releases", true), ("web-staging", false)]);
    assert_eq!(b.choices[1].at, Some(NOON - 30 * MINUTE));
    let gh = GitHub {
        environments: staging(),
        ..GitHub::new()
    };
    assert_eq!(picked(&gh.board()), [("web-staging", false)]);
}

#[test]
fn the_one_environment_marked_as_production_is_recommended() {
    let two = |marked: Vec<u64>| GitHub {
        environments: vec![
            ("web", vec![deployment(5, 30, "SUCCESS")]),
            ("live", vec![deployment(6, 30, "SUCCESS")]),
        ],
        marked,
        ..GitHub::released("v1")
    };
    let b = two(vec![6]).board();
    assert_eq!(b.shipped.state, State::Ask);
    assert_eq!(
        picked(&b),
        [("live", true), ("Releases", false), ("web", false)]
    );
    let b = two(vec![5, 6]).board();
    assert_eq!(
        picked(&b),
        [("Releases", true), ("web", false), ("live", false)]
    );
    // A mark that can't be read recommends nothing.
    let mut gh = two(vec![6]);
    gh.instead = vec![("/deployments/5", r#"{"message":"Not Found"}"#.into())];
    assert!(gh.board().choices.iter().all(|c| !c.recommended));
}

#[test]
fn a_mark_is_asked_once_for_each_deployment() {
    let gh = GitHub {
        environments: vec![("web", vec![deployment(5, 30, "SUCCESS")])],
        ..GitHub::new()
    };
    let kept = Mutex::default();
    gh.try_board(&kept).unwrap();
    gh.try_board(&kept).unwrap();
    assert_eq!(gh.pages("/deployments/5"), 1);
}

#[test]
fn an_empty_production_environment_leaves_the_release() {
    let gh = GitHub {
        environments: vec![("production", vec![])],
        ..GitHub::released("v1")
    };
    let b = gh.board();
    assert_eq!(
        (b.shipped.state, follows(&b)),
        (State::Known, Some("Releases"))
    );
}

#[test]
fn a_release_yoke_cant_follow_fails() {
    let odd = GitHub::released("release/1.0");
    let only_pre = GitHub {
        any_release: true,
        ..GitHub::new()
    };
    for gh in [odd, only_pre] {
        let b = gh.board();
        assert_eq!(
            (b.shipped.state, follows(&b)),
            (State::Failed, Some("Releases"))
        );
        assert_eq!(b.shipped.tag, None);
    }
}

#[test]
fn nothing_to_pick_from_says_so() {
    let gh = GitHub {
        merged: vec![pull(11, 200, true)],
        ..GitHub::new()
    };
    let b = gh.board();
    assert_eq!((b.shipped.state, b.choices.len()), (State::Nothing, 0));
    assert_eq!(column(&b, 11), (Column::Merged, true));
}

#[test]
fn a_comparison_cut_short_knows_only_what_it_read() {
    let gh = GitHub {
        left: (0..1000).map(|i| (100_000 + i, 90)).collect(),
        left_total: Some(1001),
        merged: vec![pull(100_005, 80, true), pull(11, 200, true)],
        ..GitHub::released("v1")
    };
    let b = gh.board();
    assert_eq!(b.shipped.compared, Some(Compared::Cut));
    assert_eq!(column(&b, 100_005), (Column::Merged, false));
    assert_eq!(column(&b, 11), (Column::Merged, true));
    assert_eq!(gh.pages("/compare/"), 10);
}

#[test]
fn a_comparison_of_several_pages_is_read_whole() {
    let gh = GitHub {
        left: (0..250).map(|i| (100_000 + i, 90)).collect(),
        merged: vec![pull(100_240, 80, true), pull(11, 200, true)],
        ..GitHub::released("v1")
    };
    let b = gh.board();
    assert_eq!(b.shipped.compared, Some(Compared::All));
    assert_eq!(column(&b, 100_240), (Column::Merged, false));
    assert_eq!(column(&b, 11), (Column::Delivered, false));
    assert_eq!(gh.pages("/compare/"), 3);
}

#[test]
fn a_comparison_that_fails_leaves_every_merged_pr_unknown() {
    let gh = GitHub {
        merged: vec![pull(11, 200, true)],
        instead: vec![("/compare/", r#"{"message":"Not Found"}"#.into())],
        ..GitHub::released("v1")
    };
    let b = gh.board();
    assert_eq!(
        (b.shipped.state, b.shipped.compared),
        (State::Known, Some(Compared::Unread))
    );
    assert_eq!(column(&b, 11), (Column::Merged, true));
}

/// Merged pull requests numbered down from `count`, each a minute older than the one before.
fn many(count: u64) -> Vec<Value> {
    (0..count).map(|i| pull(count - i, i + 1, true)).collect()
}

#[test]
fn reading_stops_once_no_unshipped_pr_is_left_and_100_are_delivered() {
    let gh = GitHub {
        merged: many(400),
        ..GitHub::released("v1")
    };
    let b = gh.board();
    assert_eq!(gh.pages("states:MERGED"), 2);
    assert_eq!((b.prs.len(), b.merged_limit), (100, None));

    // Commits with no pull request haven't shipped, the oldest 170 minutes ago.
    let gh = GitHub {
        merged: many(400),
        left: vec![(100_001, 170), (100_002, 3)],
        ..GitHub::released("v1")
    };
    let b = gh.board();
    assert_eq!(gh.pages("states:MERGED"), 4);
    // The newest 100 delivered ones are kept.
    assert_eq!((b.prs.len(), b.merged_limit), (100, None));
    assert_eq!(b.prs.last().unwrap().number, 301);
}

#[test]
fn a_recent_comment_on_old_prs_doesnt_hide_a_newer_delivered_one() {
    // 100 merged long ago were just commented on, so they come before PR 500.
    let mut merged = many(100);
    for (i, p) in merged.iter_mut().enumerate() {
        p["mergedAt"] = json!(before(5000 + i as u64));
    }
    merged.push(pull(500, 200, true));
    merged.extend((501..700).map(|n| pull(n, 6000 + n, true)));
    let gh = GitHub {
        merged,
        ..GitHub::released("v1")
    };
    let b = gh.board();
    assert_eq!(b.prs[0].number, 500);
    assert_eq!((b.prs.len(), b.merged_limit), (100, None));
    assert_eq!(gh.pages("states:MERGED"), 3);
}

#[test]
fn the_limits_are_said_when_they_cut_the_read_off() {
    // Not one of 600 has shipped.
    let gh = GitHub {
        merged: many(600),
        left: (1..=600).map(|n| (n, 700)).collect(),
        ..GitHub::released("v1")
    };
    let b = gh.board();
    assert_eq!((b.prs.len(), b.merged_limit), (500, Some(500)));
    // Nothing is known to have shipped.
    let gh = GitHub {
        merged: many(600),
        ..GitHub::new()
    };
    let b = gh.board();
    assert_eq!((b.prs.len(), b.merged_limit), (100, Some(100)));
    // Exactly as many as the limit isn't cut off.
    let gh = GitHub {
        merged: many(100),
        ..GitHub::new()
    };
    assert_eq!(gh.board().merged_limit, None);
}

#[test]
fn a_pr_in_two_pages_never_takes_the_read_past_its_limit() {
    // Nothing is known to have shipped: 2 pages of 50, one pull request in both.
    let unknown = |count| GitHub {
        merged: many(count),
        overlap: true,
        ..GitHub::new()
    };
    for count in [600, 149] {
        let gh = unknown(count);
        let b = gh.board();
        assert_eq!((b.prs.len(), b.merged_limit), (99, Some(100)), "{count}");
        assert_eq!(gh.pages("states:MERGED"), 2);
    }
    // The last page ends at the limit, so nothing was cut off.
    let b = unknown(99).board();
    assert_eq!((b.prs.len(), b.merged_limit), (99, None));
    // Not one has shipped: 10 pages, nine pull requests in two of them.
    let gh = GitHub {
        left: (1..=600).map(|n| (n, 700)).collect(),
        releases: Some(release("v1", 1)),
        any_release: true,
        ..unknown(600)
    };
    let b = gh.board();
    assert_eq!((b.prs.len(), b.merged_limit), (491, Some(500)));
    assert_eq!(gh.pages("states:MERGED"), 10);
}

#[test]
fn every_open_pr_is_read_and_one_that_merges_meanwhile_shows_once() {
    let mut open: Vec<_> = (1..=120).map(|n| pull(n, 10, false)).collect();
    open[0]["isDraft"] = json!(true);
    let gh = GitHub {
        open,
        merged: vec![pull(7, 0, true)],
        ..GitHub::released("v1")
    };
    let b = gh.board();
    assert_eq!(b.prs.len(), 120);
    assert_eq!(column(&b, 7), (Column::Merged, true));
    assert_eq!(column(&b, 1), (Column::Open, false));
    assert!(b.prs.iter().all(|p| p.draft == (p.number == 1)));
}

#[test]
fn a_pr_says_each_task_word_once_with_where_it_was_first_found() {
    let mut p = pull(5, 10, false);
    p["commits"]["nodes"] = json!([
        commit(50, 12, "Remember the tab\n\ntask-a1b2, (notes-a1b2.3)"),
        commit(51, 11, "Again task-a1b2"),
    ]);
    p["headRefName"] = json!("sam/notes-c3d4");
    p["body"] = json!("For notes-c3d4 and notes-e5f6.");
    let gh = GitHub {
        open: vec![p, pull(4, 20, false)],
        ..GitHub::new()
    };
    let b = gh.board();
    let word = |id: &str, from| TaskWord {
        id: id.into(),
        from,
    };
    assert_eq!(
        b.prs[0].tasks,
        [
            word("task-a1b2", Place::Commit),
            word("notes-a1b2.3", Place::Commit),
            word("notes-c3d4", Place::Branch),
            word("notes-e5f6", Place::Description),
        ]
    );
    assert_eq!(b.prs[1].tasks, []);
    assert!(b.prs[0].commits_all_read);
}

#[test]
fn task_words_are_whole_words() {
    let found = |text| task_words(text).join(" ");
    assert_eq!(found("yoke-0e3ie.4.3, yoke-ab."), "yoke-0e3ie.4.3 yoke-ab");
    assert_eq!(found("é yoke-ab→yoke-cd"), "yoke-ab yoke-cd");
    assert_eq!(found("Co-Authored-By: a"), "Co-Authored-By");
    for none in [
        "docs/yoke-ab",
        "yoke-ab.rs",
        "yoke-ab.4x",
        "yoke-ab.4-c",
        "-yoke-ab",
        "yoke-a_b",
        "yoke-",
        "yoke",
        "x.yoke-ab",
    ] {
        assert_eq!(found(none), "", "{none}");
    }
}

#[test]
fn a_long_prs_later_commits_are_read_once_for_each_head() {
    let mut long = pull(5, 10, false);
    long["commits"]["pageInfo"] = json!({ "hasNextPage": true, "endCursor": "c100" });
    let rest = |head: u64| {
        json!({ "data": { "repository": { "pullRequest": {
            "headRefOid": sha(head),
            "commits": { "pageInfo": { "hasNextPage": false, "endCursor": null },
                "nodes": [commit(59, 10, "notes-late")] },
        } } } })
        .to_string()
    };
    let mut gh = GitHub {
        open: vec![long],
        ..GitHub::new()
    };
    let kept = Mutex::default();
    // It fails, or was pushed to since: what was read says it isn't all.
    for said in ["{}".to_string(), rest(1)] {
        gh.instead = vec![("pullRequest(number", said)];
        let b = gh.try_board(&kept).unwrap();
        assert!(!b.prs[0].commits_all_read);
        assert_eq!(b.prs[0].tasks, []);
    }
    gh.instead = vec![("pullRequest(number", rest(900_005))];
    for _ in 0..2 {
        let b = gh.try_board(&kept).unwrap();
        assert!(b.prs[0].commits_all_read);
        assert_eq!(b.prs[0].tasks[0].id, "notes-late");
    }
    assert_eq!(gh.pages("pullRequest(number"), 3);
    assert_eq!(gh.pages("number=5"), 3);
    // A new head is read again, and the old one forgotten.
    gh.open[0]["headRefOid"] = json!(sha(77));
    gh.instead = vec![("pullRequest(number", rest(77))];
    gh.try_board(&kept).unwrap();
    assert_eq!(gh.pages("pullRequest(number"), 4);
    assert_eq!(lock(&kept).later.len(), 1);
}

#[test]
fn a_failed_read_of_the_pull_requests_is_an_error() {
    for part in ["states:OPEN", "states:MERGED", "defaultBranchRef"] {
        let gh = GitHub {
            instead: vec![(part, r#"{"errors":[{"type":"RATE_LIMITED"}]}"#.into())],
            ..GitHub::released("v1")
        };
        let said = gh.try_board(&Mutex::default()).unwrap_err().to_string();
        assert!(
            said.contains("Couldn't read pull requests from GitHub."),
            "{said}"
        );
    }
}

/// A project folder called `notes` holding these clones; one named "" is the folder itself.
fn folder(clones: &[(&str, &str)]) -> (tempfile::TempDir, Rig, String) {
    let dir = tempfile::tempdir().unwrap();
    let folder = dir.path().join("notes");
    std::fs::create_dir(&folder).unwrap();
    for (name, repo) in clones {
        let clone = folder.join(name);
        let origin = format!("https://github.com/{repo}.git");
        for args in [
            vec!["init", "-q", clone.to_str().unwrap()],
            vec![
                "-C",
                clone.to_str().unwrap(),
                "remote",
                "add",
                "origin",
                &origin,
            ],
        ] {
            let git = std::process::Command::new("/usr/bin/git")
                .args(args)
                .status();
            assert!(git.unwrap().success());
        }
    }
    let rig = Rig::new();
    let project = rig.project(LOCAL, "k", folder.to_str().unwrap());
    (dir, rig, project.id)
}

fn board_in(clones: &[(&str, &str)]) -> (Option<String>, Vec<String>) {
    let (_dir, rig, id) = folder(clones);
    let (repo, mut others) = repos(&rig.bridge, &id).unwrap();
    others.sort();
    if repo.is_none() {
        // The whole command answers without asking GitHub.
        let b = read(&rig.bridge, &id, NOON, &|| true).unwrap();
        assert_eq!((b.shipped.state, b.repo), (State::NoRepo, None));
        assert_eq!((b.prs.len(), b.choices.len(), b.read_at), (0, 0, NOON));
        assert_eq!(b.other_repos.len(), others.len());
    }
    (repo, others)
}

#[test]
fn the_board_follows_one_repository_and_names_the_others() {
    let some = |s: &str| Some(s.to_string());
    let list = |l: &[&str]| l.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    assert_eq!(
        board_in(&[("a", "acme/notes"), ("b", "acme/site"), ("c", "Acme/Notes")]),
        (some("acme/notes"), list(&["acme/site"]))
    );
    assert_eq!(
        board_in(&[("", "acme/app"), ("a", "acme/notes")]),
        (some("acme/app"), list(&["acme/notes"]))
    );
    assert_eq!(
        board_in(&[("a", "acme/app"), ("b", "acme/site")]),
        (None, list(&["acme/app", "acme/site"]))
    );
    assert_eq!(board_in(&[]), (None, vec![]));
}

#[test]
fn nothing_is_read_while_everything_is_stopped() {
    let rig = Rig::new();
    // A project that isn't there: looking for it would say so.
    let said = read(&rig.bridge, "gone", NOON, &|| false).unwrap_err();
    assert!(said.to_string().contains("Everything is stopped"), "{said}");
    let calls = Cell::new(0);
    let said = read(&rig.bridge, "gone", NOON, &|| {
        calls.set(calls.get() + 1);
        true
    });
    assert!(!said.unwrap_err().to_string().contains("stopped"));
    assert_eq!(calls.get(), 1);
}

#[test]
fn reads_that_overlap_keep_each_others_saved_answers() {
    let (_one, rig, id) = folder(&[("", "acme/overlap-one")]);
    let (_two, other_rig, other_id) = folder(&[("", "acme/overlap-two")]);
    let deployed = || GitHub {
        environments: vec![("web", vec![deployment(5, 30, "SUCCESS")])],
        ..GitHub::new()
    };
    let (gh, other_gh) = (deployed(), deployed());
    let other = || {
        let run = |args: &[String]| other_gh.answer(args);
        read_with(&other_rig.bridge, &other_id, NOON, &|| true, &run).unwrap();
    };
    let nested = Cell::new(false);
    let run = |args: &[String]| {
        // The other read starts and ends while this one waits for GitHub.
        if args.join(" ").contains("states:OPEN") && !nested.replace(true) {
            other();
        }
        gh.answer(args)
    };
    read_with(&rig.bridge, &id, NOON, &|| true, &run).unwrap();
    assert!(nested.get());
    read_with(&rig.bridge, &id, NOON, &|| true, &run).unwrap();
    other();
    assert_eq!(gh.pages("/deployments/5"), 1);
    assert_eq!(other_gh.pages("/deployments/5"), 1);
}

#[test]
fn a_stop_during_a_read_asks_github_nothing_more() {
    let (_dir, rig, id) = folder(&[("", REPO)]);
    let gh = GitHub::released("v1");
    let asked = || gh.asked.borrow().len();
    let run = |args: &[String]| gh.answer(args);
    read_with(&rig.bridge, &id, NOON, &|| true, &run).unwrap();
    assert!(asked() > 2);
    gh.asked.borrow_mut().clear();
    let said = read_with(&rig.bridge, &id, NOON, &|| asked() < 2, &run).unwrap_err();
    assert!(said.to_string().contains("Everything is stopped"), "{said}");
    assert_eq!(asked(), 2);
}

fn commits_of(gh: &GitHub, updated: Option<u64>) -> (Vec<PullCommits>, bool) {
    let merged = NOON - 1000 * MINUTE;
    commits_with(REPO, merged, updated, &|a| gh.answer(a), &Mutex::default()).unwrap()
}

#[test]
fn a_commit_is_read_with_its_time_subject_and_each_session_it_links_to_once() {
    let mut p = pull(5, 10, false);
    p["commits"]["nodes"] = json!([
        commit(
            50,
            12,
            "Remember the tab\n\nSee https://claude.ai/code/session_01Quoted\n\nClaude-Session: https://claude.ai/code/session_01A\nClaude-Session: https://claude.ai/code/session_01B\nClaude-Session: https://claude.ai/code/session_01A\nClaude-Session: soon"
        ),
        { "commit": { "oid": sha(51), "authoredDate": null, "message": "" } },
    ]);
    let gh = GitHub {
        open: vec![p],
        ..GitHub::new()
    };
    let (pulls, all) = commits_of(&gh, None);
    assert!(all);
    assert_eq!(pulls.len(), 1);
    assert_eq!(pulls[0].number, 5);
    let first = &pulls[0].commits[0];
    assert_eq!(first.sha, sha(50));
    assert_eq!(first.at, Some(1_798_027_200 - 12 * 60));
    assert_eq!(first.subject, "Remember the tab");
    assert_eq!(first.links, ["session_01A", "session_01B"]);
    assert_eq!(pulls[0].commits[1].at, None);
    assert!(gh.asked.borrow()[0].contains("commit{oid authoredDate message}"));
}

#[test]
fn commits_come_from_open_pull_requests_and_those_merged_or_updated_lately() {
    let gh = GitHub {
        open: (0..120).map(|n| pull(1000 + n, 10 + n, false)).collect(),
        // The last was merged too long ago, though something was said on it since.
        merged: (0..60)
            .map(|n| {
                let mut p = pull(1 + n, 20 + n, true);
                if n == 59 {
                    p["mergedAt"] = json!(before(5000));
                }
                p
            })
            .collect(),
        ..GitHub::new()
    };
    let (pulls, all) = commits_of(&gh, None);
    assert!(all);
    assert_eq!(pulls.len(), 120 + 59);
    assert_eq!((gh.pages("states:OPEN"), gh.pages("states:MERGED")), (3, 2));
    // Later looks stop past the last one.
    let (pulls, _) = commits_of(&gh, Some(NOON - 30 * MINUTE));
    assert_eq!(pulls.len(), 21 + 11);
    assert_eq!((gh.pages("states:OPEN"), gh.pages("states:MERGED")), (4, 3));
}

#[test]
fn every_pull_request_merged_in_the_time_asked_for_is_read_however_many() {
    let gh = GitHub {
        merged: (0..620).map(|n| pull(1 + n, 1 + n, true)).collect(),
        ..GitHub::new()
    };
    let (pulls, all) = commits_of(&gh, None);
    assert!(all);
    assert_eq!(pulls.len(), 620);
}

#[test]
fn a_pull_request_whose_later_commits_werent_read_is_left_out_and_said() {
    let mut long = pull(5, 10, false);
    long["commits"]["pageInfo"] = json!({ "hasNextPage": true, "endCursor": "c100" });
    let gh = GitHub {
        open: vec![long, pull(4, 20, false)],
        instead: vec![("pullRequest(number", "{}".into())],
        ..GitHub::new()
    };
    let (pulls, all) = commits_of(&gh, None);
    assert!(!all);
    assert_eq!(pulls.iter().map(|p| p.number).collect::<Vec<_>>(), [4]);
}
