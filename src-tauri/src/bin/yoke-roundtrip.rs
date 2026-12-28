//! Round-trip check for the kitchen bridge: ticket each project's chief of staff
//! and print the reply file it writes back.
//!
//! Usage: yoke-roundtrip [--project NAME]... [--timeout SECS] [--text TEXT]
//!        yoke-roundtrip --isolated [--keep]
//! With no --project, every configured project is tried. Uses the same
//! Application Support config as the app.
//!
//! yoke-roundtrip --isolated [--keep] runs the same scripts with no live swarm: a throwaway home
//! and a stand-in kitchen carry a ticket and its reply, an agent request and its answer, and a
//! request to a connected session and its answer. It never touches ~/.yoke or a real agent.

use std::time::{Duration, Instant};
use yoke_lib::bridge::KitchenBridge;
use yoke_lib::store::Store;

fn main() {
    let mut names: Vec<String> = Vec::new();
    let mut timeout = Duration::from_secs(600);
    let mut text = String::from(
        "Yoke round-trip test. Please reply with one short sentence confirming you received this, \
         and say which kitchen you are. No beads needed for this test.",
    );
    let mut isolated = false;
    let mut text_set = false;
    let mut timeout_set = false;
    let mut keep = false;
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        match a.as_str() {
            "--isolated" => isolated = true,
            "--keep" => keep = true,
            "--project" => names.push(args.next().expect("--project NAME")),
            "--timeout" => {
                timeout_set = true;
                timeout = Duration::from_secs(
                    args.next()
                        .expect("--timeout SECS")
                        .parse()
                        .expect("seconds"),
                )
            }
            "--text" => {
                text = args.next().expect("--text TEXT");
                text_set = true;
            }
            other => {
                eprintln!("unknown argument {other}");
                std::process::exit(2);
            }
        }
    }

    if isolated {
        if !names.is_empty() || timeout_set || text_set {
            fail(&"--isolated takes only --keep: it messages no project");
        }
        // No other thread has started yet, so this process may point its own HOME elsewhere.
        let result = yoke_lib::roundtrip::isolated(keep, true, &mut |s| println!("{s}"));
        if let Err(e) = result {
            fail(&e);
        }
        println!("isolated round trip: all three exchanges passed");
        return;
    }

    let bridge = KitchenBridge::open(Store::new(Store::app_dir()));
    let projects = bridge.ensure_seeded().unwrap_or_else(|e| fail(&e));
    let chosen: Vec<_> = projects
        .into_iter()
        .filter(|p| names.is_empty() || names.iter().any(|n| n == &p.name))
        .collect();
    if chosen.is_empty() {
        fail(&"no matching projects");
    }

    let mut sent = Vec::new();
    for p in &chosen {
        let k = bridge.kitchen_of(p).unwrap_or_else(|e| fail(&e));
        match bridge.send_to_sous(p, &text) {
            Ok(s) => {
                println!(
                    "[{}] sent message {} to sous of kitchen '{}' on {} (ticket: {})",
                    p.name, s.message_id, k.name, k.host, s.ticket
                );
                sent.push((p.clone(), s.message_id));
            }
            Err(e) => println!("[{}] SEND FAILED: {e}", p.name),
        }
    }

    let start = Instant::now();
    let mut pending = sent;
    let mut failed = chosen.len() - pending.len();
    while !pending.is_empty() && start.elapsed() < timeout {
        std::thread::sleep(Duration::from_secs(5));
        pending.retain(|(p, id)| match bridge.poll_replies(p, id) {
            Ok(replies) => {
                let files: Vec<String> = replies.iter().map(|r| r.file.clone()).collect();
                for r in &replies {
                    let label = if r.is_final {
                        "REPLY".to_string()
                    } else {
                        format!("progress {}", r.seq.unwrap_or(0))
                    };
                    println!(
                        "[{}] {label} after {}s ({}):\n{}\n",
                        p.name,
                        start.elapsed().as_secs(),
                        r.file,
                        r.text
                    );
                }
                if let Err(e) = bridge.ack_replies(p, id, &files) {
                    println!("[{}] could not move shown replies: {e}", p.name);
                }
                !replies.iter().any(|r| r.is_final)
            }
            Err(e) => {
                println!("[{}] poll error (will retry): {e}", p.name);
                true
            }
        });
    }
    for (p, id) in &pending {
        println!(
            "[{}] NO REPLY to {id} within {}s",
            p.name,
            timeout.as_secs()
        );
        failed += 1;
    }
    std::process::exit(if failed == 0 { 0 } else { 1 });
}

fn fail(e: &dyn std::fmt::Display) -> ! {
    eprintln!("yoke-roundtrip: {e}");
    std::process::exit(1)
}
