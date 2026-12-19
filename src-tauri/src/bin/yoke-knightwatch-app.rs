//! Provision the posting-only GitHub App credential from bounded standard input. No agents run.
use std::io::Read;
use yoke_lib::knightwatch_post::{check_reader, configure, Config};
use zeroize::Zeroizing;

fn main() {
    if let Err(message) = run() {
        eprintln!("{message}");
        std::process::exit(1);
    }
}

fn run() -> Result<(), &'static str> {
    let mut config = Config {
        app_id: 0,
        slug: String::new(),
        repositories: Vec::new(),
    };
    let mut yoke = std::path::PathBuf::from("/Applications/Yoke.app/Contents/MacOS/yoke");
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--app-id" => config.app_id = args.next().and_then(|s| s.parse().ok()).ok_or("Supply the GitHub App ID.")?,
            "--slug" => config.slug = args.next().ok_or("Supply the GitHub App slug.")?,
            "--repo" => config.repositories.push(args.next().ok_or("Supply an owner/repository." )?),
            "--yoke-executable" => yoke = args.next().ok_or("Supply the installed Yoke executable.")?.into(),
            _ => return Err("Usage: yoke-knightwatch-app --app-id ID --slug SLUG --repo OWNER/REPO [--repo OWNER/REPO] [--yoke-executable PATH]"),
        }
    }
    check_reader(&yoke)?;
    let mut key = Zeroizing::new(String::with_capacity(16_385));
    std::io::stdin()
        .lock()
        .take(16_385)
        .read_to_string(&mut key)
        .map_err(|_| "The GitHub App private key could not be read from standard input.")?;
    if key.len() > 16_384 {
        return Err("The GitHub App private key is too large.");
    }
    configure(config, key, &yoke)?;
    println!("GitHub App posting configured in this Mac's Keychain.");
    Ok(())
}
