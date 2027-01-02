//! The search that shows nothing readable is left of a project that moved: a Mac full of its words,
//! moved into its images and signed out, then every file there read for them. And the list of every
//! data file Yoke writes, so that a new one can't be left out of it unseen.

use super::moving::{contents, OWN};
use super::shared::{a_mac, listed, parts, put, put_in_use, unnamed, with_roots, M1, S1};
use super::*;
use crate::private_image::move_in::{copy_in, direct_sources, take_out};
use std::collections::{BTreeMap, BTreeSet};

/// A made-up word, in everything the project has.
const MARK: &str = "zqxv";

/// What agents keep of their own sessions, which stays readable. A `*` is one name, or a part of one.
/// Files, never a folder: a new kind of file beside them must fail the search.
const SESSIONS: [&str; 12] = [
    // Claude Code's, in the folder Yoke made for an account.
    "data/accounts/*/projects/*/*.jsonl",
    "data/accounts/*/projects/*/*/*.json",
    "data/accounts/*/projects/*/*/tool-results/*.txt",
    "data/accounts/*/projects/*/*/tool-results/*.jpg",
    "data/accounts/*/projects/*/*/subagents/*.jsonl",
    "data/accounts/*/projects/*/*/subagents/*.json",
    "data/accounts/*/projects/*/*/subagents/model-calls/*.record",
    "data/accounts/*/file-history/*/*@v*",
    "data/accounts/*/history.jsonl",
    // Codex's, in its own.
    "yoke/codex/*/sessions/*/*/*/rollout-*.jsonl",
    "yoke/codex/*/archived_sessions/rollout-*.jsonl",
    "yoke/codex/*/history.jsonl",
];

fn matches(pattern: &str, path: &str) -> bool {
    let one = |pattern: &str, name: &str| {
        let mut parts = pattern.split('*');
        let Some(mut rest) = name.strip_prefix(parts.next().unwrap_or_default()) else {
            return false;
        };
        let mut parts: Vec<&str> = parts.collect();
        let Some(last) = parts.pop() else {
            return rest.is_empty();
        };
        for part in parts {
            match rest.split_once(part) {
                Some((_, after)) => rest = after,
                None => return false,
            }
        }
        rest.ends_with(last)
    };
    let (pattern, path): (Vec<_>, Vec<_>) =
        (pattern.split('/').collect(), path.split('/').collect());
    pattern.len() == path.len() && pattern.iter().zip(path).all(|(p, n)| one(p, n))
}

/// Every file on the Mac in `dir` that has the mark, in its words or its name.
fn marked(dir: &Path) -> BTreeSet<String> {
    let has = |bytes: &[u8]| bytes.windows(MARK.len()).any(|w| w == MARK.as_bytes());
    (contents(dir).into_iter())
        .map(|(path, bytes)| (path.to_str().unwrap().to_string(), bytes))
        .filter(|(path, bytes)| has(path.as_bytes()) || has(bytes))
        .map(|(path, _)| path)
        .collect()
}

/// The search: those that aren't agents' own session files.
fn left_readable(dir: &Path) -> Vec<String> {
    (marked(dir).into_iter())
        .filter(|path| !SESSIONS.iter().any(|s| matches(s, path)))
        .collect()
}

/// `path` with the ids the Mac of [`a_mac`] has.
fn real(path: &str) -> String {
    path.replace("{M1}", M1)
        .replace("{S1}", S1)
        .replace("{A}", &"a".repeat(64))
        .replace("{P1}", &crate::canvas::scene_sha("p-1"))
}

/// A person's own files in the project.
fn direct() -> Vec<String> {
    [
        "data/dm/p-1/bo.jsonl",
        "data/sketches/draft-{P1}.json",
        "data/sketches/history/{P1}/index.json",
    ]
    .map(real)
    .into()
}

/// A Mac whose files of project `p-1` all have the mark, and no other project's.
fn a_marked_mac(dir: &Path) {
    a_mac(dir);
    let whole = OWN.iter().map(|(from, _)| from.to_string());
    for path in whole.chain(unnamed()).chain(direct()) {
        // What says whose it or another file is keeps its own shape, below.
        let shaped = ["data/reply-reviews/", "yoke/standing/", "temp/yoke-events/"]
            .iter()
            .any(|f| path.starts_with(f))
            || path == "data/threads/p-1.jsonl";
        if !shaped && !path.ends_with(".msg") {
            put(dir, &path, format!("{MARK} of {path}"));
        }
    }
    for (path, bytes) in contents(dir) {
        let Ok(text) = String::from_utf8(bytes) else {
            continue;
        };
        let marked = ["one's", "p-1's", "See\\n"]
            .iter()
            .fold(text.clone(), |t, w| t.replace(w, MARK));
        if marked != text {
            put(dir, path.to_str().unwrap(), marked);
        }
    }
}

/// Moves the project of the Mac in `dir` into its images, deletes the originals, which the app doesn't
/// do yet, and signs out.
fn move_and_sign_out(dir: &Path, p: &Place, keys: &FakeKeys, disk: &FakeDisk) {
    let own = Place::direct(dir, "https://sign-in", "acct-1").unwrap();
    let theirs = with_roots(dir, |r| direct_sources(r, "p-1", None)).unwrap();
    let sources = listed(dir);
    drop(copy_in(&own, keys, disk, "p-1", &theirs).unwrap());
    drop(copy_in(p, keys, disk, "p-1", &sources).unwrap());
    put_in_use(p);
    take_out(p, disk, &sources).unwrap();
    let shared: BTreeSet<PathBuf> = parts().keys().map(|s| dir.join("mac").join(s)).collect();
    for s in sources.iter().chain(&theirs) {
        if shared.contains(&s.from) {
            continue;
        }
        if s.from.is_dir() {
            std::fs::remove_dir_all(&s.from).unwrap();
        } else if s.from.exists() {
            std::fs::remove_file(&s.from).unwrap();
        }
    }
    for place in [p, &own] {
        close(place, disk, false).unwrap();
    }
}

/// The Mac in a new folder, moved and signed out, with `more` put in it first.
fn moved_with(more: &[&str]) -> tempfile::TempDir {
    let (d, keys, disk, p) = stand_ins();
    a_marked_mac(d.path());
    for path in more {
        put(d.path(), path, format!("{MARK} of {path}"));
    }
    let tickets =
        format!(r#"[{{"number": 7, "token": "ab", "url": "u", "subject": "{MARK}", "at": 1}}]"#);
    put(d.path(), "data/support-tickets.json", tickets);
    with_roots(d.path(), |r| crate::support_api::forget_subjects(r.app)).unwrap();
    move_and_sign_out(d.path(), &p, &keys, &disk);
    d
}

#[test]
fn a_project_moved_and_signed_out_leaves_nothing_a_search_can_find() {
    let d = moved_with(&[]);
    assert_eq!(left_readable(d.path()), Vec::<String>::new());
    // The other project's are all there.
    let now = contents(d.path());
    for path in ["data/threads/p-2.jsonl", "data/sketches/draft-1.json"] {
        assert!(now.contains_key(Path::new(path)), "{path}");
    }
}

#[test]
fn a_file_nobody_listed_fails_the_search_wherever_it_is() {
    for new in [
        "data/task-notes/p-1.json",
        "data/threads/p-1.jsonl.old",
        "yoke/notes/p-1.md",
        "code/.yoke/notes.md",
        "temp/yoke-notes.txt",
        // Beside agents' own session files.
        "data/accounts/acct-1/projects/code/notes.md",
        "data/accounts/acct-1/projects/code/s-1/notes.txt",
        "data/accounts/acct-1/notes.jsonl",
        "yoke/codex/codex-1/sessions/2026/12/24/notes.jsonl",
    ] {
        assert_eq!(left_readable(moved_with(&[new]).path()), [new]);
    }
}

#[test]
fn agents_own_session_files_are_left_out_each_by_its_own_path() {
    let sessions = [
        "data/accounts/acct-1/projects/code/s-1.jsonl",
        "data/accounts/acct-1/projects/code/s-1/state.json",
        "data/accounts/acct-1/projects/code/s-1/tool-results/a.txt",
        "data/accounts/acct-1/projects/code/s-1/tool-results/a.jpg",
        "data/accounts/acct-1/projects/code/s-1/subagents/a.jsonl",
        "data/accounts/acct-1/projects/code/s-1/subagents/a.json",
        "data/accounts/acct-1/projects/code/s-1/subagents/model-calls/a.record",
        "data/accounts/acct-1/file-history/s-1/ab12@v1",
        "data/accounts/acct-1/history.jsonl",
        "yoke/codex/codex-1/sessions/2026/12/24/rollout-1.jsonl",
        "yoke/codex/codex-1/archived_sessions/rollout-1.jsonl",
        "yoke/codex/codex-1/history.jsonl",
    ];
    for (pattern, path) in SESSIONS.iter().zip(sessions) {
        let by: Vec<_> = SESSIONS.iter().filter(|s| matches(s, path)).collect();
        assert_eq!(by, [pattern]);
    }
    let d = moved_with(&sessions);
    assert_eq!(marked(d.path()), sessions.map(String::from).into());
    assert!(left_readable(d.path()).is_empty());
}

/// Whether a data file has words of a project: its people's, its agents' or its tasks'.
enum Holds {
    /// It does. Where the search's Mac has it: the search shows it is moved.
    Words(&'static [&'static str]),
    /// It doesn't. What it has.
    NoWords(&'static str),
}
use Holds::{NoWords, Words};

/// Every data file the app's code names, by the source file that does, or `-` for one that writes
/// files and names none the scan can see.
#[rustfmt::skip]
const FILES: &[(&str, &str, Holds)] = &[
    ("account_launch.rs", "cook-accounts.json kitchen.json state.json", NoWords("ids and names")),
    ("account_signin.rs", ".claude.json auth.json", NoWords("another program's file")),
    ("accountable.rs", "accountable.json accountable.jsonl", NoWords("who answers for each task, by its id")),
    ("accounts.rs", ".claude.json account-tokens.jsonl account-trust.jsonl accounts.json auth.json kitchen.json settings.json yoke-usage.json", NoWords("accounts, and other programs' files")),
    ("accounts/token_identity.rs", "kitchen.json", NoWords("another program's file")),
    ("adapters/claude.rs", "settings.json", NoWords("an agent's settings")),
    ("adapters/claude.rs", "system-prompt.txt", Words(&["yoke/yoked/agents/a-1/system-prompt.txt"])),
    ("agent_autonomy.rs", "agent-autonomy.json agent-autonomy.jsonl", NoWords("settings")),
    ("agent_models.rs", "agent-models.json", NoWords("settings")),
    ("agent_sessions.rs", "agent-sessions.json", NoWords("counts and times, by id")),
    ("agents.rs", "agents.json", NoWords("ids and names")),
    ("agents.rs", "prompt-screens.jsonl", Words(&["data/prompt-screens.jsonl"])),
    ("app_release.rs", "../tauri.conf.json", NoWords("the app's own settings, built in")),
    ("applog.rs", "yoke.1.log yoke.log", NoWords("what Yoke did, with names and errors")),
    ("arci_lists.rs", "arci-lists.json arci-lists.jsonl", NoWords("who hears of each task, by its id")),
    ("audit.rs", "config.json owners.json", NoWords("ids and names")),
    ("audit.rs", "{project}.jsonl", Words(&["data/audit/p-1.jsonl"])),
    ("auth.rs", "clerk.json", NoWords("settings")),
    ("autonomy_policy.rs", "-", Words(&["data/autonomy-policy/p-1.json", "data/autonomy-policy/p-1.jsonl"])),
    ("autoscale.rs", "../agent-names.txt autoscaler-actions.jsonl autoscaler.json", NoWords("agents added and removed, by name")),
    ("bd_mirror.rs", "{project}.json", Words(&["data/bd-mirror/p-1.json"])),
    ("beads.rs", "metadata.json {dir}/interactions.jsonl {id}.json", NoWords("the tracker's own, which moves apart from these, and times by task id")),
    ("block_starts.rs", "block-starts.json", NoWords("counts and times, by id")),
    ("blog_share.rs", "blog-drafts.jsonl blogs.json", NoWords("the blogs, and ids of drafts there")),
    ("bots.rs", "bots.json", NoWords("ids and names")),
    ("bridge.rs", "$d/presence.json .md issues.jsonl metadata.json", NoWords("the tracker's own, which moves apart from these, and whether the person is here")),
    ("build_cleanup.rs", "build-cleanups.jsonl", NoWords("folders of build output removed, and the disk's free space")),
    ("builder_index_report.rs", "builder-index.jsonl", NoWords("counts and times, by id")),
    ("calendar.rs", "-", Words(&["temp/yoke-events/{S1}.ics"])),
    ("canvas.rs", "canvas.excalidraw yoke-canvas-{}.png {dir}/brief.md {dir}/canvas.excalidraw {dir}/canvas.png {stem}.excalidraw {stem}.png {}.excalidraw", Words(&["code/.yoke/canvas/b-1/c.excalidraw", "temp/yoke-canvas-{S1}.png"])),
    ("capture.rs", "Drawing-{}.png Screenshot-{}.png", Words(&["temp/yoke-shots/Screenshot-{S1}.png"])),
    ("channels.rs", "{project}.json {project}.jsonl", Words(&["data/channels/p-1.json", "data/channels/p-1.jsonl"])),
    ("chat.rs", ".md yoke-preview/{id}.json {REFUSED}{id}.md {UNCONFIRMED}{id}.md {SHIPPED}{message}-{}.md", NoWords("names of notes Yoke puts in a chat")),
    ("chat.rs", "{thread}.jsonl", Words(&["data/threads/p-1.jsonl"])),
    ("chat/activity.rs", "{thread}.json", Words(&["data/threads/agent-audit/p-1.json"])),
    ("chat/agent.rs", "{id}.json", NoWords("whether each request went, by its id")),
    ("chat/agent.rs", "agent-answers-since.json", NoWords("one time")),
    ("chat/agent.rs", ".md agent-held-{}.md agent-replay-{id}.md agent-replay-{post_id}.md agent-thread-paused-{}.md host-post-{post_id}.md host-resend-{}.md {UNCERTAIN_NOTE}{id}.md", NoWords("names of notes Yoke puts in a chat")),
    ("chat/agent_control.rs", "{id}.json", NoWords("that a request was cancelled, by its id")),
    ("chat/deliver.rs", "-", NoWords("an empty file held while a message goes")),
    ("chat/front_desk.rs", ".handoff.json .route.json {id}.{extension}.json", NoWords("who got each message, by its id")),
    ("chat/front_desk.rs", ".md {AWAY}{desk}-{id}.md {}.md", NoWords("names of notes Yoke puts in a chat")),
    ("chat/reply_model.rs", "*-$session.jsonl", NoWords("other programs' files, which it only reads")),
    ("chat/saved_handoff.rs", "{slot}.md {}.md", NoWords("names of replies")),
    ("claude_pointer.rs", "AGENTS.md CLAUDE.md", NoWords("the project's own code")),
    ("codex_hooks.rs", "{}/.codex/hooks.json", NoWords("reminders the task tracker adds, the same in every project")),
    ("commit_sessions.rs", "agents/agents.json {project}.jsonl", NoWords("which agent's session made each commit, by id")),
    ("concierge_brief.rs", "concierge-briefs.json", NoWords("ids and names")),
    ("concierge_model.rs", "concierge-models.json", NoWords("settings")),
    ("control.rs", "control.json", NoWords("the phone's key, and ids")),
    ("control.rs", "phone-actions.jsonl", Words(&["data/phone-actions.jsonl"])),
    ("device/link/rooms.rs", ".json {room}.json", NoWords("rooms' keys, and ids and names")),
    ("dm.rs", ".jsonl changes.jsonl read.json {other}.jsonl {other}.{at}.jsonl", Words(&["data/dm/p-1/bo.jsonl"])),
    ("envrestore.rs", "-", NoWords("the project's own code")),
    ("epic_deploy.rs", "{project}.json", NoWords("which preview each epic goes to, by id")),
    ("first_contact.rs", "-", NoWords("ids and names")),
    ("first_contact/live.rs", "worker-first-contact.jsonl", NoWords("ids and names")),
    ("guest.rs", "agent-offers.jsonl projects.json", NoWords("ids and names")),
    ("guest.rs", "guest.json guest.unreadable.json {id}-{n}.json {id}.json", NoWords("a joined project's: what isn't sent is in direct_sources")),
    ("guest/asks.rs", "agent-asks.jsonl", NoWords("ids and names")),
    ("hands.rs", "hands.json", Words(&["data/hands.json"])),
    ("help_tickets.rs", "help-tickets.json", NoWords("links to tickets")),
    ("hired_on.rs", "hired-on.json", NoWords("ids and names")),
    ("ideas.rs", "{project}.jsonl", Words(&["data/ideas/p-1.jsonl"])),
    ("imessage_inbound.rs", "imessage-inbound-state.json imessage-inbound.json", NoWords("ids of messages")),
    ("instant/files.rs", "$root/taken/$1/$2.md $root/waiting/$1/$2.md {id}.{n}.md", NoWords("nothing yet: no part of the app writes these. List them here and in shared.rs when one does")),
    ("instant/notes.rs", "{project}.json", NoWords("nothing yet, the same")),
    ("instant/record.rs", ".json {id}.json {ulid}.json", NoWords("nothing yet, the same")),
    ("instant/said.rs", "../../front-line/v1.md", NoWords("in the app itself")),
    ("instant/scope.rs", "{project}.json", NoWords("nothing yet, the same")),
    ("instruction_updates.rs", ".json AGENTS.md CLAUDE.md instruction-updates.json", NoWords("Yoke's own words")),
    ("instructions.rs", "agent-instructions.md {role}.md", NoWords("an agent's instructions, kept with its swarm")),
    ("item_shares.rs", "item-shares.json", Words(&["data/item-shares.json"])),
    ("jobs.rs", "jobs.json jobs.jsonl", Words(&["data/jobs.json", "data/jobs.jsonl"])),
    ("kitchen_builds.rs", "kitchen-builds.json", NoWords("ids and versions")),
    ("kitchen_revive.rs", "kitchen-ids.json kitchens-seen.json", NoWords("ids and names")),
    ("knightwatch.rs", "knightwatch.json", NoWords("settings")),
    ("knightwatch_reviews.rs", "${{f%/verdict.json}}/accepted/aggregator.md", NoWords("another program's file")),
    ("knightwatch_runner.rs", "knightwatch-queue.json", NoWords("pull requests, by number")),
    ("knightwatch_setup.rs", ".claude.json", NoWords("another program's file")),
    ("lead_audit.rs", "lead-audits.json", Words(&["data/lead-audits.json"])),
    ("library.rs", ".png changes.jsonl items.json {item}.{}.txt", Words(&["data/library/p-1/items.json", "data/library/p-1/files/a.pdf"])),
    ("limit_move.rs", "limit-full-until.json limit-keep-paused.json limit-move-tickets.json limit-moves.jsonl", NoWords("agents moved between accounts, by name")),
    ("limit_move/remote.rs", "${KITCHEN_HOME:-$HOME/.kitchen}/kitchen.json", NoWords("another program's file")),
    ("local_web.rs", "-", NoWords("settings")),
    ("local_web/trust.rs", "local-web.browsers.json", NoWords("browsers")),
    ("log_link.rs", "log-links.json log-links.jsonl", NoWords("links to copied logs")),
    ("machines.rs", "machines.json machines.jsonl", NoWords("ids and names")),
    ("memory_store.rs", "memory-removals.jsonl", NoWords("folders moved to the Trash")),
    ("merge_queue.rs", "{project}.json", NoWords("who moved which pull request up, by its number")),
    ("message_timing.rs", "{}.jsonl", NoWords("counts and times, by id")),
    ("node_local.rs", "-", NoWords("how the node starts")),
    ("node_server.rs", ".json node-pairing.jsonl", NoWords("ids and names")),
    ("owners.rs", "deploys.jsonl", Words(&["data/deploys.jsonl"])),
    ("owners.rs", "memory-removals.jsonl node-pairing.jsonl owner-claims.jsonl owners.json", NoWords("ids and names")),
    ("pinned.rs", "-", NoWords("downloads")),
    ("preamble.rs", "../agent-names.txt ../preamble/agent-thread.md ../preamble/meeting-time.md ../preamble/secret-link.md ../preamble/v2.md agent-thread.md meeting-time.md secret-link.md", NoWords("in the app itself")),
    ("presence.rs", "presence-actions.jsonl presence.json {}.jsonl", NoWords("copies sent to the person's phone, by the message's id")),
    ("presence_media.rs", "-", NoWords("pictures on their way to the person's phone, deleted once sent")),
    ("products.rs", "{}.png", Words(&["data/thumbnails/p-1/100.png"])),
    ("progress_pictures.rs", "$d/$me.picture $t/out.jpg", Words(&["yoke/progress/one/ann.picture"])),
    ("project_chat.rs", "{project}.json", NoWords("ids of messages")),
    ("project_links.rs", "project-links.json project-links.jsonl", NoWords("ids and names, and who may share")),
    ("project_tasks.rs", "-", NoWords("the tracker's own, which moves apart from these")),
    ("prompt_route.rs", "prompt-routes.json", Words(&["data/prompt-routes.json"])),
    ("question_count.rs", ".md", NoWords("names of replies")),
    ("readings.rs", "readings.jsonl", Words(&["data/readings.jsonl"])),
    ("remote_limits.rs", "${KITCHEN_HOME:-$HOME/.kitchen}/kitchen.json", NoWords("another program's file")),
    ("remote_signin.rs", "${KITCHEN_HOME:-$HOME/.kitchen}/kitchen.json {dir}/.claude.json", NoWords("other programs' files")),
    ("repair_context.rs", "problem.md repair_rules.md rules.md", NoWords("what is wrong with Yoke's setup, by its own checks")),
    ("repair_tools.rs", "archive.jsonl attempt.json kitchen.db project.json state.json", NoWords("another program's files, which it only looks for")),
    ("replacements.rs", "replacements.json", NoWords("words the person gave for every project")),
    ("reply_review.rs", "review-tickets.json", NoWords("ids and names")),
    ("reply_review.rs", ".md", NoWords("names of replies")),
    ("reply_review.rs", "{hash}.json {}.json", Words(&["data/reply-reviews/{A}.json"])),
    ("request_cap.rs", "request-counts.json", NoWords("counts and times, by id")),
    ("risk.rs", "autonomy-instructions.json risk-levels.json", NoWords("what the person set for every project")),
    ("room.rs", "config.json room-removals.jsonl", NoWords("ids and names")),
    ("room.rs", "room-owner-actions.jsonl {project}.json", Words(&["data/rooms/p-1.json", "data/room-owner-actions.jsonl"])),
    ("room/owner_asks.rs", "room-owner-actions.jsonl", Words(&["data/room-owner-actions.jsonl"])),
    ("rooms.rs", "room-join-requests.jsonl room-links.jsonl", NoWords("ids and names")),
    ("rooms.rs", ".json {project}.json", Words(&["data/rooms/p-1.json", "data/item-rooms/p-1.json"])),
    ("roundtrip.rs", "ask-ap.md ask-dragon.md kitchen.log {id}.json {id}.md ~/.yoke/replies/{id}.md", NoWords("a test's own folder")),
    ("saved_last.rs", "{project}.json", Words(&["data/saved-memories/p-1.json"])),
    ("session_inbox.rs", "$d/agents.json", NoWords("ids and names")),
    ("session_inbox.rs", "$d/$1.json $d/$1/inbox/$2.json $d/$3.json $d/read/$3.json ~/.yoke/replies/{}.md", Words(&["yoke/sessions/p-1/ann/inbox/a.json", "yoke/replies/{M1}.1.md"])),
    ("session_members.rs", "session-members.json session-members.jsonl", NoWords("ids and names")),
    ("setup.rs", ".claude.json {BD_RELEASES}{BD_VERSION}/checksums.txt", NoWords("another program's file")),
    ("shipped_asks.rs", "shipped-asks.json", NoWords("times, by task id, and the commit each repository last shipped")),
    ("shortcuts.rs", "../../src/shortcuts.json", NoWords("in the app itself")),
    ("site_deploy.rs", "composer.json package.json", NoWords("the project's own code")),
    ("site_deploy.rs", "deploy-access.jsonl deploys.jsonl", Words(&["data/deploys.jsonl", "data/deploy-access.jsonl"])),
    ("sketch.rs", ".excalidraw .png Sketch-{id}.png Sketch-{}.png draft-{}.json", Words(&["data/sketches/Sketch-{S1}.png", "data/sketches/Sketch-{S1}.excalidraw", "data/sketches/draft-{P1}.json"])),
    ("sketch_history.rs", "changes.jsonl index.json removed.json {id}.excalidraw {id}.png {}.png", Words(&["data/sketches/history/{P1}/index.json"])),
    ("sparkle.rs", "../../src/memory/momentCatalog.json", NoWords("in the app itself")),
    ("sparkle.rs", "{project}.json", Words(&["data/memory/p-1.json", "data/memory-accounts/acct-1/memory/p-1.json"])),
    ("standing.rs", "$d/$hash.md", Words(&["yoke/standing/{A}.md"])),
    ("standing.rs", "$root/kitchen.json $root/kitchens/$k/project.json ${{s%/project.json}}/state.json", NoWords("another program's files, which it only reads")),
    ("starter_ci.rs", "package-lock.json package.json requirements.txt src-tauri/tauri.conf.json starter-ci.jsonl", NoWords("the project's own code, and its pull request")),
    ("stop.rs", "reopening.json stopped.json", NoWords("whether everything is stopped")),
    ("storage/chat.rs", "{id}-{offset:020}.jsonl {id}.json {id}.jsonl {id}.ticket-links.json", NoWords("how much was copied to the person's own storage, by id")),
    ("storage/chat.rs", "threads/p.jsonl", NoWords("a test's own folder")),
    ("storage/memories.rs", ".md {key}.md", Words(&["data/saved-memories/p-1/KEY.md"])),
    ("store.rs", "project-actions.json", Words(&["data/project-actions.json"])),
    ("store.rs", "allocation-announced.json allocation.json config.json guidelines.md projects.json seed.json shares-gone.json", NoWords("settings, and each project's name and folder")),
    ("streams.rs", "streams-ended.json streams.json", NoWords("links to streams, by id")),
    ("support_api.rs", "support-tickets.json", NoWords("links to tickets, once the app's start has taken out the subjects an earlier version kept")),
    ("task_informed.rs", "informed-notices.json", Words(&["data/informed-notices.json"])),
    ("tracker_upkeep.rs", "config_global.json", NoWords("another program's file")),
    ("transcripts.rs", "transcripts-{project}.json", Words(&["data/memory/transcripts-p-1.json", "data/memory-accounts/acct-1/memory/transcripts-p-1.json"])),
    ("unblock_replacement.rs", "unblock-replacements.json", NoWords("hashes")),
    ("unblocker.rs", "unblock-reviews.json", Words(&["data/unblock-reviews.json"])),
    ("updater.rs", "-", NoWords("downloads")),
    ("urgent.rs", "{project}.json", Words(&["data/urgent/p-1.json"])),
    ("usage.rs", "projects.json usage-sent.jsonl usage.json whats-new.json", NoWords("counts, with no words, and whether two files are there")),
    ("voice/model.rs", "tokens.txt", NoWords("downloads")),
    ("voice/speaker.rs", "voiceprint.json", NoWords("the person's voice")),
    ("voice/timeline.rs", "../../../src/voice/voiceLog.json src/voice/voiceLog.json voice.log", NoWords("times, with no words")),
    ("voices.rs", "voices.json", NoWords("settings")),
    ("waiting.rs", "waiting-messages.json {at:013}-{id}.md", Words(&["data/waiting-messages.json", "yoke/waiting/p-1/ann/1-a.md"])),
    ("whatsnew.rs", "projects.json whats-new.json", NoWords("settings")),
    ("worker.rs", "worker-actions.jsonl worker-attempts.json worker-cleanup.json worker-connections.json worker-engines.json", NoWords("ids and names")),
    ("worker_deploy.rs", "README.md package.json wrangler.json", NoWords("the project's own code")),
    ("worker_keys.rs", "worker-keys.jsonl", NoWords("names of a Worker's keys")),
    ("yoked/agents.rs", "agents.json", NoWords("ids and names")),
    ("yoked/agents.rs", "output.log", Words(&["yoke/yoked/agents/a-1/output.log"])),
    ("yoked/contract.rs", "machine.json yoked.log", NoWords("ids and names")),
    ("yoked/data.rs", "sent.json", NoWords("counts and times, by id")),
    ("yoked/done.rs", "-", NoWords("how each request ended, by its id")),
    ("yoked/kitchen.rs", "project.json", NoWords("another program's file, which it only looks for")),
    ("yoked/log.rs", "{}.jsonl", Words(&["yoke/yoked/log/2026-12-23.jsonl"])),
    ("yoked/mod.rs", "-", NoWords("an empty file held while the node runs")),
    ("yoked/pairing.rs", "server.json", NoWords("ids and names")),
    ("yoked/raise.rs", "projects.json", NoWords("each project's name and folder")),
    ("yoked/server.rs", "done.jsonl stopped.json", NoWords("how each request ended, by its id, and whether everything is stopped")),
    ("yoked/tree.rs", "-", NoWords("a test's own folder")),
    ("yoked/uplink.rs", "follow.json", NoWords("ids and names")),
    ("yoked/uplink.rs", "{project}.jsonl", Words(&["yoke/yoked/projects/room-1.jsonl"])),
    ("yoked/watch.rs", ".md", NoWords("names of replies, which its log has")),
    ("yoked/wip.rs", "public.json", NoWords("the project's own code, and its repository's address")),
    ("yoked/work.rs", "work.json", NoWords("ids and names")),
];

/// The lines of `source` that aren't comments or tests.
fn code(source: &str) -> impl Iterator<Item = &str> {
    // In a test item: whether its first line is still to come.
    let mut test = None;
    source.lines().filter(move |l| {
        match test {
            Some(true) if l.starts_with("#[") => {}
            Some(true) => test = (!l.ends_with([';', '}'])).then_some(false),
            Some(false) if ["}", "};", "];"].contains(l) => test = None,
            Some(false) => {}
            None if l.starts_with("#[cfg(") && l.contains("test") => test = Some(true),
            None => return !l.trim_start().starts_with("//"),
        }
        false
    })
}

/// The data files `source` names, or `-` when it writes files and names none.
fn data_files(source: &str) -> BTreeSet<String> {
    const KINDS: [&str; 10] = [
        ".json",
        ".jsonl",
        ".log",
        ".md",
        ".picture",
        ".excalidraw",
        ".png",
        ".jpg",
        ".txt",
        ".db",
    ];
    const WRITES: [&str; 7] = [
        "File::create(",
        "fs::write(",
        "write_json(",
        "write_private(",
        ".create(true)",
        ".create_new(true)",
        ".append(true)",
    ];
    let mut names = BTreeSet::new();
    let mut writes = false;
    for line in code(source) {
        writes |= WRITES.iter().any(|w| line.contains(w));
        for kind in KINDS {
            for (at, _) in line.match_indices(&format!("{kind}\"")) {
                let Some(from) = line[..at].rfind('"') else {
                    continue;
                };
                let name = &line[from + 1..at + kind.len()];
                if !name.contains(' ') {
                    names.insert(name.to_string());
                }
            }
        }
    }
    if names.is_empty() && writes {
        names.insert("-".into());
    }
    names
}

/// Each source file of the app, without the tests' own, by its path.
fn app_sources() -> BTreeMap<String, String> {
    fn walk(at: &Path, base: &Path, all: &mut BTreeMap<String, String>) {
        for e in std::fs::read_dir(at).unwrap() {
            let p = e.unwrap().path();
            let name = p.file_stem().unwrap().to_str().unwrap();
            // This module's files are what the lists here are for.
            let skipped = ["tests", "test_git", "bin", "private_image"].contains(&name);
            if skipped || name.ends_with("_tests") {
                continue;
            }
            if p.is_dir() {
                walk(&p, base, all);
            } else if p.extension().is_some_and(|e| e == "rs") {
                let path = p.strip_prefix(base).unwrap().to_str().unwrap().into();
                all.insert(path, std::fs::read_to_string(&p).unwrap());
            }
        }
    }
    let base = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut all = BTreeMap::new();
    walk(&base, &base, &mut all);
    all
}

/// The names in `sources` that [`FILES`] doesn't have, and those it has that are gone.
fn unlisted(sources: &BTreeMap<String, String>) -> [Vec<String>; 2] {
    let named = |file: &str, name: &str| format!("{file} {name}");
    let there: BTreeSet<String> = (sources.iter())
        .flat_map(|(f, s)| data_files(s).into_iter().map(move |n| named(f, &n)))
        .collect();
    let listed: BTreeSet<String> = (FILES.iter())
        .flat_map(|(f, names, _)| names.split(' ').map(move |n| named(f, n)))
        .collect();
    [
        there.difference(&listed).cloned().collect(),
        listed.difference(&there).cloned().collect(),
    ]
}

#[test]
fn every_data_file_the_app_names_is_listed_with_whether_it_has_a_projects_words() {
    let [new, gone] = unlisted(&app_sources());
    assert!(
        new.is_empty(),
        "Say in FILES whether each of these holds words of a project. One that does also goes in \
         private_image/move_in.rs or its shared.rs, or it stays readable once the project has \
         moved and its people have signed out: {new:#?}"
    );
    assert!(gone.is_empty(), "take these out of FILES: {gone:#?}");
    assert!((FILES.iter()).all(|(.., h)| !matches!(h, NoWords(""))));
}

#[test]
fn a_new_file_per_project_is_named_until_it_is_listed() {
    let mut sources = app_sources();
    let [before, _] = unlisted(&sources);
    let more = "fn save() { write_json(&dir.join(\"task-notes\").join(format!(\"{project}.json\")), &notes) }";
    sources.insert("task_notes.rs".into(), more.into());
    let ideas = sources.get_mut("ideas.rs").unwrap();
    ideas.push_str("\nconst DRAFTS: &str = \"idea-drafts.json\";\n");
    // One whose name is made elsewhere.
    sources.insert("task_words.rs".into(), "fs::write(path(p), words)".into());
    // A test's, or a comment's, is no file of the app's.
    let test = "// \"a.json\"\n#[cfg(test)]\nmod tests {\n    const F: &str = \"b.json\";\n}\n";
    sources.insert("task_tests.rs".into(), test.into());
    let [mut now, _] = unlisted(&sources);
    now.retain(|n| !before.contains(n));
    assert_eq!(
        now,
        [
            "ideas.rs idea-drafts.json",
            "task_notes.rs {project}.json",
            "task_words.rs -",
        ]
    );
}

#[test]
fn each_listed_file_with_a_projects_words_is_one_the_search_looks_for() {
    let d = tempfile::tempdir().unwrap();
    a_marked_mac(d.path());
    let marked = marked(d.path());
    for (file, name, holds) in FILES {
        if let Words(paths) = holds {
            assert!(!paths.is_empty(), "{file} {name}");
            for path in paths.iter().map(|p| real(p)) {
                assert!(marked.contains(&path), "{file} {name}: {path}");
            }
        }
    }
}
