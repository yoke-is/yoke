//! Send a message through a project's chat thread, as the app's chat commands
//! do, and wait for the answer. The exchange is recorded in the app's thread
//! history, so the app shows it on its next launch.
//!
//! Usage: yoke-chat --thread NAME [--to NAME] [--timeout SECS] TEXT
//! `--to` names the project whose chief of staff answers (an @-mention in the
//! app); by default, the thread's own.

use std::time::{Duration, Instant};
use yoke_lib::bridge::KitchenBridge;
use yoke_lib::chat::{Event, Threads};
use yoke_lib::store::Store;

fn main() {
    let (mut thread, mut to, mut text) = (None, None, None);
    let mut timeout = Duration::from_secs(900);
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        match a.as_str() {
            "--thread" => thread = args.next(),
            "--to" => to = args.next(),
            "--timeout" => {
                timeout = Duration::from_secs(
                    args.next()
                        .and_then(|s| s.parse().ok())
                        .unwrap_or_else(|| fail(&"--timeout SECS")),
                )
            }
            _ => text = Some(a),
        }
    }
    let (Some(thread), Some(text)) = (thread, text) else {
        fail(&"usage: yoke-chat --thread NAME [--to NAME] TEXT")
    };

    let store = Store::new(Store::app_dir());
    let threads = Threads::new(store.dir());
    let bridge = KitchenBridge::open(store);
    let projects = bridge.ensure_seeded().unwrap_or_else(|e| fail(&e));
    let find = |name: &str| {
        projects
            .iter()
            .find(|p| p.name == name)
            .cloned()
            .unwrap_or_else(|| fail(&format!("no project {name}")))
    };
    let here = find(&thread);
    let target = to.as_deref().map(find).unwrap_or_else(|| here.clone());

    let sent = threads
        .send(&bridge, &here.id, &target, &text)
        .unwrap_or_else(|e| fail(&e));
    let Event::Sent { id, label, .. } = &sent else {
        unreachable!()
    };
    println!(
        "[{}] sent {id} to {label} ({} kitchen '{}' on {})",
        here.name, target.name, target.kitchen.name, target.kitchen.host
    );

    let start = Instant::now();
    let mut shown = std::collections::HashSet::new();
    while start.elapsed() < timeout {
        std::thread::sleep(Duration::from_secs(4));
        let events = match threads.poll(&bridge, &here.id) {
            Ok(p) => {
                for (_, e) in p.errors.iter().filter(|(m, _)| m == id) {
                    println!("poll error (will retry): {e}");
                }
                p.events
            }
            Err(e) => {
                println!("poll error (will retry): {e}");
                continue;
            }
        };
        for e in &events {
            if let Event::Reply {
                id: r,
                file,
                is_final,
                text,
                from,
                ..
            } = e
            {
                if r != id || !shown.insert(file.clone()) {
                    continue;
                }
                println!(
                    "[{} after {}s, {file}{}]\n{text}\n",
                    from.as_deref().unwrap_or(label),
                    start.elapsed().as_secs(),
                    if *is_final { "" } else { ", progress" }
                );
                if *is_final {
                    return;
                }
            }
        }
    }
    fail(&format!("no answer within {}s", timeout.as_secs()));
}

fn fail(e: &dyn std::fmt::Display) -> ! {
    eprintln!("yoke-chat: {e}");
    std::process::exit(1)
}
