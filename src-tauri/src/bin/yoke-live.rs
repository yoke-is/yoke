//! Drive the agent live view's backend from a shell, as the app does.
//!
//! Usage:
//!   yoke-live peek PROJECT COOK [--json]   the cook's screen (`kitchen peek --full`)
//!   yoke-live brief PROJECT                active tickets and last reports, as JSON
//!   yoke-live type PROJECT COOK TEXT       Take control: type TEXT and press Enter
//!   yoke-live accounts                     Settings > Accounts as JSON (for dev/accounts.local.json)

use yoke_lib::bridge::KitchenBridge;
use yoke_lib::store::Store;
use yoke_lib::{accounts, agents};

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let bridge = KitchenBridge::open(Store::new(Store::app_dir()));
    if args == ["accounts"] {
        let v = accounts::list(bridge.store(), &bridge.cook_usage()).unwrap_or_else(|e| fail(&e));
        return println!("{}", serde_json::to_string_pretty(&v).unwrap());
    }
    let projects = bridge.ensure_seeded().unwrap_or_else(|e| fail(&e));
    let project = |name: &str| {
        projects
            .iter()
            .find(|p| p.name == name)
            .cloned()
            .unwrap_or_else(|| fail(&format!("no project {name}")))
    };
    match args
        .iter()
        .map(String::as_str)
        .collect::<Vec<_>>()
        .as_slice()
    {
        ["peek", p, cook, rest @ ..] => {
            let s = agents::peek(&bridge, &project(p), cook, true).unwrap_or_else(|e| fail(&e));
            if rest.contains(&"--json") {
                println!("{}", serde_json::to_string(&s).unwrap());
            } else {
                println!("state: {} ({} lines)", s.state, s.lines.len());
                for l in &s.lines {
                    println!("{l}");
                }
            }
        }
        ["brief", p] => {
            let b = agents::brief(&bridge, &project(p)).unwrap_or_else(|e| fail(&e));
            println!("{}", serde_json::to_string_pretty(&b).unwrap());
        }
        ["type", p, cook, text] => {
            let t = agents::type_line(&bridge, &project(p), cook, text, agents::Typing::Seen)
                .unwrap_or_else(|e| fail(&e));
            if t.sent {
                println!("typed into {cook} and pressed Enter: {text}");
            } else {
                fail(&format!(
                    "typed into {cook} but Enter failed: {}",
                    t.detail.unwrap_or_default()
                ));
            }
        }
        _ => fail(
            &"usage: yoke-live peek PROJECT COOK [--json] | brief PROJECT | type PROJECT COOK TEXT",
        ),
    }
}

fn fail(e: &dyn std::fmt::Display) -> ! {
    eprintln!("yoke-live: {e}");
    std::process::exit(1)
}
