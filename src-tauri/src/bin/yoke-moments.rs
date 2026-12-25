//! Organization catalog maintenance. The key comes only from stdin, never an argument or log.
use std::io::Read;
use yoke_lib::sparkle_catalog::{self as catalog, Action};

fn main() {
    if let Err(error) = run() {
        eprintln!("{error}");
        std::process::exit(1);
    }
}
fn run() -> Result<(), String> {
    let mut args = std::env::args().skip(1);
    let action =
        match args.next().as_deref() {
            Some("preview") => Some(Action::Preview),
            Some("apply") => None,
            Some("undo") => Some(Action::Undo),
            Some("resume") => Some(Action::Resume),
            _ => return Err(
                "usage: yoke-moments preview|apply|undo|resume HISTORY_FOLDER ACTOR; key on stdin"
                    .into(),
            ),
        };
    let root = std::path::PathBuf::from(args.next().ok_or("Supply a history folder.")?);
    let actor = args.next().ok_or("Supply the person requesting setup.")?;
    if args.next().is_some() {
        return Err("Unexpected argument.".into());
    }
    let mut key = String::new();
    std::io::stdin()
        .take(4097)
        .read_to_string(&mut key)
        .map_err(|_| "Couldn't read the key.")?;
    let key = key.trim();
    if key.is_empty() || key.len() > 4096 {
        return Err("Supply one Sparkle key on stdin.".into());
    }
    let stopped = yoke_lib::store::Store::app_dir().join(yoke_lib::stop::FILE);
    let (setup, _) = catalog::prepare(key.into(), &root, &actor, action, &|| running(&stopped))
        .map_err(|e| e.message)?;
    println!(
        "{}",
        serde_json::to_string_pretty(&setup).map_err(|_| "Couldn't format the setup report.")?
    );
    Ok(())
}

fn running(stopped: &std::path::Path) -> bool {
    !stopped.try_exists().unwrap_or(true)
}

#[cfg(test)]
mod tests {
    #[test]
    fn follows_the_installed_apps_persisted_stop_between_requests() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(yoke_lib::stop::FILE);
        assert!(super::running(&path));
        std::fs::write(&path, "{}").unwrap();
        assert!(!super::running(&path));
        std::fs::remove_file(&path).unwrap();
        assert!(super::running(&path));
        assert!(!super::running(&dir.path().join("invalid\0path")));
    }
}
