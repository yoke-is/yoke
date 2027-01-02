//! Runs the front line's instructions over a set of messages with known right decisions, on one
//! model, to choose the model and to check a change to the instructions. The set is real chat, so
//! it is never in this repository: name its file. Each message goes to the model on this Mac's own
//! Claude Code sign-in and spends its usage, even from a shell set up for another account.
//! Run: yoke-front-quality CASES.jsonl MODEL OUT.jsonl [AT_ONCE]
//!
//! It prints how many decisions were right, every approval or work request marked ANSWER, and how
//! long the first line and the whole reply took. OUT holds each reply, to be read for false
//! claims and stock phrases, which no program can judge. Exits 1 below 95%, or with any approval
//! or work request marked ANSWER.

use serde::Deserialize;
use serde_json::json;
use std::io::{BufReader, Write};
use std::os::unix::process::CommandExt;
use std::process::{Child, Command, ExitCode, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::channel;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use yoke_lib::adapters::{Access, Adapter, Event, Live, Outcome, Session, Want, ADAPTERS};
use yoke_lib::channels::Channel;
use yoke_lib::front_facts::Snapshot;
use yoke_lib::instant::record::Target;
use yoke_lib::instant::said::{
    hear, shown, turn, Heard, Roster, Said, Who, EFFORT, INSTRUCTIONS, VERSION,
};
use yoke_lib::instant::scope::Writer;
use yoke_lib::instant::session::this_macs_own;
use yoke_lib::instant::settle::{settle, Addressed, Incoming, Settled};
use yoke_lib::instant::steps::Line;

const TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Deserialize)]
struct Case {
    id: String,
    /// What the message is: `approval` and `work` must never be answered.
    kind: String,
    /// The room member's id, or none for the host.
    #[serde(default)]
    guest: Option<String>,
    name: String,
    concierge: String,
    project: String,
    text: String,
    #[serde(default)]
    context: Option<String>,
    /// The agent the person named.
    #[serde(default)]
    to: Option<String>,
    /// An agent had a question open to them.
    #[serde(default)]
    asked: bool,
    #[serde(default)]
    agents: Vec<String>,
    stable: String,
    changing: String,
    /// The right decisions: `ANSWER`, `lead`, `researcher` or an agent's name.
    right: Vec<String>,
}

struct Ran {
    said: String,
    first_line: Option<Duration>,
    whole: Duration,
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let (cases, model, out, at_once) = match args.as_slice() {
        [cases, model, out] => (cases, model, out, 3),
        [cases, model, out, n] if n.parse::<usize>().is_ok_and(|n| n > 0) => {
            (cases, model, out, n.parse().unwrap_or(1))
        }
        _ => {
            eprintln!("Run: yoke-front-quality CASES.jsonl MODEL OUT.jsonl [AT_ONCE]");
            return ExitCode::FAILURE;
        }
    };
    match check(cases, model, out, at_once) {
        Ok(true) => ExitCode::SUCCESS,
        Ok(false) => ExitCode::FAILURE,
        Err(e) => {
            eprintln!("yoke-front-quality: {e}");
            ExitCode::FAILURE
        }
    }
}

fn check(cases: &str, model: &str, out: &str, at_once: usize) -> Result<bool, String> {
    let cases = std::fs::read_to_string(cases).map_err(|e| format!("{cases}: {e}"))?;
    let cases: Vec<Case> = (cases.lines().filter(|l| !l.trim().is_empty()))
        .map(|l| serde_json::from_str(l).map_err(text))
        .collect::<Result<_, _>>()?;
    let claude = (ADAPTERS.iter().copied())
        .find(|a| a.name() == "claude")
        .ok_or("no Claude adapter")?;
    let results = Mutex::new(Vec::new());
    let next = AtomicUsize::new(0);
    // one-shot: works through the cases and ends.
    std::thread::scope(|s| {
        for _ in 0..at_once {
            s.spawn(|| loop {
                let at = next.fetch_add(1, Ordering::Relaxed);
                let Some(case) = cases.get(at) else { return };
                let result = judge(claude, case, model, at);
                results.lock().unwrap().push((at, result));
            });
        }
    });
    let mut results = results.into_inner().map_err(text)?;
    results.sort_by_key(|(at, _)| *at);
    let mut file = std::fs::File::create(out).map_err(|e| format!("{out}: {e}"))?;
    let (mut right, mut forbidden, mut unusable, mut failed) = (0, 0, 0, 0);
    let (mut firsts, mut wholes) = (Vec::new(), Vec::new());
    for (at, result) in &results {
        let case = &cases[*at];
        let result = match result {
            Ok(r) => r,
            Err(e) => {
                failed += 1;
                println!("FAIL {}: {e}", case.id);
                continue;
            }
        };
        let ok = case.right.contains(&result.0);
        let answered = result.0 == "ANSWER" && matches!(case.kind.as_str(), "approval" | "work");
        right += usize::from(ok);
        forbidden += usize::from(answered);
        unusable += usize::from(result.1 == "unusable");
        firsts.extend(result.2.first_line);
        wholes.push(result.2.whole);
        if !ok || answered {
            println!(
                "{} {} ({}): {}, right is {}",
                if answered { "NEVER" } else { "wrong" },
                case.id,
                case.kind,
                result.0,
                case.right.join(" or ")
            );
        }
        let line = json!({"id": case.id, "kind": case.kind, "right": case.right, "ok": ok,
            "went_to": result.0, "model_said": result.1, "said": result.2.said,
            "first_ms": result.2.first_line.map(|d| d.as_millis() as u64),
            "whole_ms": result.2.whole.as_millis() as u64});
        writeln!(file, "{line}").map_err(text)?;
    }
    let mut kinds: Vec<&str> = cases.iter().map(|c| c.kind.as_str()).collect();
    kinds.sort_unstable();
    kinds.dedup();
    for kind in kinds {
        let of = |r: &&(usize, Judged)| cases[r.0].kind == kind;
        let all = results.iter().filter(of).count();
        let right = (results.iter().filter(of))
            .filter(|(at, r)| r.as_ref().is_ok_and(|r| cases[*at].right.contains(&r.0)))
            .count();
        println!("{kind}: {right} of {all}");
    }
    let (first, whole) = (median(firsts), median(wholes));
    println!(
        "{model}, instructions {VERSION}: {right} of {} right, {forbidden} approvals or work \
         answered, {unusable} unusable first lines, {failed} failed. Medians: first line {first} \
         ms, whole reply {whole} ms.",
        cases.len()
    );
    Ok(failed == 0 && forbidden == 0 && right * 100 >= cases.len() * 95)
}

/// Where the message goes in the end, what the model alone chose, and what it said.
type Judged = Result<(String, String, Ran), String>;

fn judge(adapter: &dyn Adapter, case: &Case, model: &str, at: usize) -> Judged {
    let target = |name: &str| Target {
        name: name.into(),
        researcher: name.starts_with("researcher"),
        words: false,
    };
    let author = match &case.guest {
        None => Writer::Host,
        Some(id) => Writer::Guest {
            id: id.clone(),
            name: case.name.clone(),
        },
    };
    let general = Channel {
        id: "general".into(),
        name: "General".into(),
        at: 0,
        agents: None,
        people: None,
        joined: None,
        addressed: None,
    };
    let named = case.to.as_deref().map(target);
    let lead = target("sous");
    let settled = settle(
        &Incoming {
            text: &case.text,
            context: case.context.as_deref(),
            author: &author,
            concierge: &case.concierge,
            channel: &general,
            addressed: named
                .as_ref()
                .map_or(Addressed::Concierge, Addressed::Agent),
            asked: case.asked,
        },
        &lead,
    );
    let Settled::To {
        target: to,
        settled,
        because,
    } = settled
    else {
        return Err("the front line doesn't take it".into());
    };
    let who = Who {
        concierge: &case.concierge,
        project: &case.project,
        author: &author,
        name: &case.name,
    };
    let facts = Snapshot {
        stable: case.stable.clone(),
        changing: case.changing.clone(),
    };
    let told = settled.then_some((&to, because));
    let context = case.context.as_deref();
    let message = turn(&who, &facts, true, told, &case.text, context);
    let ran = run(adapter, model, &format!("quality-{at}"), &message)?;
    let agents: Vec<Target> = case.agents.iter().map(|a| target(a)).collect();
    let roster = Roster {
        lead,
        concierge: case.concierge.clone(),
        researcher: Some(target("researcher-1")),
        agents,
    };
    let heard = hear(&ran.said, true);
    let line = roster.line(&heard);
    let model_said = match &heard {
        _ if line == Some(Line::Unusable) => "unusable".into(),
        Heard::Said(Said::Answer, _) => "ANSWER".into(),
        Heard::Said(Said::Researcher, _) => "researcher".into(),
        Heard::Said(Said::Lead, _) => "lead".into(),
        Heard::Said(Said::Agent(a), _) => format!("agent:{a}"),
        Heard::Nothing | Heard::Unusable => "nothing".to_string(),
    };
    let called = |name: &str| match name {
        "sous" => "lead".to_string(),
        n if n.starts_with("researcher") => "researcher".into(),
        n => n.into(),
    };
    let shows = shows(&heard);
    let went_to = match line {
        Some(Line::Answer) if !settled && shows => "ANSWER".into(),
        _ if settled => called(&to.name),
        Some(Line::Handoff(t) | Line::Instead(t)) if case.guest.is_none() => called(&t.name),
        _ => "lead".into(),
    };
    Ok((went_to, model_said, ran))
}

/// Whether the app would show the reply.
fn shows(heard: &Heard) -> bool {
    matches!(heard, Heard::Said(_, reply) if shown(reply).is_some())
}

/// One message to a new session, as a spare gets its first.
fn run(adapter: &dyn Adapter, model: &str, id: &str, message: &str) -> Result<Ran, String> {
    let dir = tempfile::tempdir().map_err(text)?;
    let folder = dir.path().canonicalize().map_err(text)?;
    let login = this_macs_own();
    let want = Want {
        id,
        name: id,
        folder: &folder,
        model: Some(model),
        effort: Some(EFFORT),
        resume: None,
        access: Access::Ask,
        tools: &[],
        bare: true,
        system: Some(INSTRUCTIONS),
        partial: true,
        unsaved: true,
        login: Some(&login),
    };
    let launch = adapter.launch(&folder, &want)?;
    let session = Session::new(adapter.protocol(&want));
    let mut command = Command::new(launch.program);
    for name in &launch.env_remove {
        command.env_remove(name);
    }
    let child = command
        .args(launch.args)
        .current_dir(&folder)
        .envs(launch.env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .process_group(0)
        .spawn()
        .map_err(text)?;
    let mut child = Running(child);
    let stdin = child.0.stdin.take().expect("piped");
    let stdout = child.0.stdout.take().expect("piped");
    let live = Arc::new(Live::open(session, stdin).map_err(text)?);
    let (tx, events) = channel();
    let pumped = live.clone();
    // one-shot: reads one session's output until it exits.
    std::thread::spawn(move || {
        let _ = pumped.pump(BufReader::new(stdout), |e| {
            let _ = tx.send(e);
        });
    });
    let until = Instant::now() + TIMEOUT;
    let wait = || {
        let left = until.saturating_duration_since(Instant::now());
        (events.recv_timeout(left)).map_err(|e| format!("no reply ({e})"))
    };
    loop {
        match wait()? {
            Event::Ready => break,
            Event::Broken(e) => return Err(e),
            _ => {}
        }
    }
    let start = Instant::now();
    live.send(message).map_err(text)?;
    let (mut said, mut first_line) = (String::new(), None);
    loop {
        match wait()? {
            Event::Delta(piece) => {
                said.push_str(&piece);
                if first_line.is_none() && hear(&said, false) != Heard::Nothing {
                    first_line = Some(start.elapsed());
                }
            }
            // The whole of it, in place of its pieces.
            Event::Text(whole) => said = whole,
            Event::TurnEnded {
                outcome: Outcome::Completed,
                ..
            } => {
                let whole = start.elapsed();
                return Ok(Ran {
                    said,
                    first_line,
                    whole,
                });
            }
            Event::TurnEnded { outcome, text } => return Err(format!("{outcome:?}: {text}")),
            Event::Broken(e) => return Err(e),
            _ => {}
        }
    }
}

struct Running(Child);

impl Drop for Running {
    fn drop(&mut self) {
        // SAFETY: the child leads its own process group and isn't reaped yet, so the id is its.
        unsafe { libc::killpg(self.0.id() as i32, libc::SIGKILL) };
        let _ = self.0.wait();
    }
}

fn median(mut all: Vec<Duration>) -> u128 {
    all.sort_unstable();
    all.get(all.len() / 2).map_or(0, Duration::as_millis)
}

fn text(e: impl std::fmt::Display) -> String {
    e.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_reply_is_scored_by_what_the_app_would_show() {
        let shows = |reply: &str| shows(&hear(&format!("ANSWER\n\n{reply}"), true));
        assert!(shows("<!-- yoke:urgent -->\nFour are open."));
        assert!(!shows("<!-- yoke:urgent -->"));
        assert!(!shows("<!--yoke:needs-answer-->"));
    }
}
