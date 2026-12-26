//! Headless smoke using the same bundle, deploy, status and takedown code as the app.
//! Pass a short-lived test account access token in YOKE_PREVIEW_TOKEN, never as an argument.
//! YOKE_PREVIEW_RELAY defaults to staging; only the staging and production relays are accepted.
use std::{path::Path, sync::Arc};
use yoke_lib::{relay::Token, site_deploy};

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() != 4 || !["deploy", "status", "take-down"].contains(&args[1].as_str()) {
        eprintln!("usage: preview-smoke deploy|status|take-down PROJECT SITE_FOLDER");
        std::process::exit(64);
    }
    let secret = std::env::var("YOKE_PREVIEW_TOKEN").unwrap_or_default();
    if secret.is_empty() {
        eprintln!("Set YOKE_PREVIEW_TOKEN to a staging test account access token.");
        std::process::exit(64);
    }
    let token: Token = Arc::new(move |_| Ok(secret.clone()));
    let base = std::env::var("YOKE_PREVIEW_RELAY")
        .unwrap_or_else(|_| "https://relay-staging.yoke.is".to_owned());
    if !["https://relay-staging.yoke.is", "https://yoke.is"].contains(&base.as_str()) {
        eprintln!("YOKE_PREVIEW_RELAY must be Yoke's staging or production relay.");
        std::process::exit(64);
    }
    if args[1] == "status" {
        match site_deploy::pack_at(&base, &token, &args[2]) {
            Some(pack) => println!("{}", serde_json::to_string(&pack).unwrap()),
            None => std::process::exit(1),
        }
        return;
    }
    let outcome = if args[1] == "deploy" {
        site_deploy::deploy_at(&base, &token, &args[2], Path::new(&args[3]), &|| false)
    } else {
        site_deploy::take_down_at(&base, &token, &args[2])
    };
    match outcome {
        site_deploy::Outcome::Deployed { url, skipped } => {
            println!("{}", serde_json::json!({"url": url, "skipped": skipped}));
        }
        site_deploy::Outcome::TakenDown => println!("taken down"),
        _ => {
            eprintln!("Relay refused the operation; no successful deploy claimed.");
            std::process::exit(1);
        }
    }
}
