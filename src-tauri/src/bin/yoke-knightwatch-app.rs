//! Provision the posting-only GitHub App credential from an op run environment. No agents run.
use yoke_lib::knightwatch_post::{check_reader, configure, Config};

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
    let mut verify = false;
    let mut yoke = std::path::PathBuf::from("/Applications/Yoke.app/Contents/MacOS/yoke");
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--app-id" => config.app_id = args.next().and_then(|s| s.parse().ok()).ok_or("Supply the GitHub App ID.")?,
            "--slug" => config.slug = args.next().ok_or("Supply the GitHub App slug.")?,
            "--repo" => config.repositories.push(args.next().ok_or("Supply an owner/repository." )?),
            "--verify" => verify = true,
            "--yoke-executable" => yoke = args.next().ok_or("Supply the installed Yoke executable.")?.into(),
            _ => return Err("Usage: yoke-knightwatch-app --app-id ID --slug SLUG --repo OWNER/REPO [--repo OWNER/REPO] [--verify] [--yoke-executable PATH]"),
        }
    }
    check_reader(&yoke)?;
    let key = std::env::var("YOKE_KNIGHTWATCH_PRIVATE_KEY")
        .map_err(|_| "Supply the private key through op run, not an argument.")?;
    configure(config, key, verify, &yoke)?;
    println!("GitHub App posting configured in this Mac's Keychain.");
    Ok(())
}
