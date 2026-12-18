//! `yoked`, Yoke's server on a paired remote Mac, run by launchd in the person's session.
//! `yoked` serves; `yoked call` hands one sealed frame on stdin to the running one (the app's
//! path over SSH) and prints its answers.

use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::atomic::AtomicBool;
use std::sync::{mpsc, Arc, Mutex};
use yoke_lib::seal::RoomKey;
use yoke_lib::yoked::{self, call, handoff, kitchen, link, server::Server, Machine, Shared};

const USAGE: &str = "Usage: yoked [call | --version]";

fn main() -> ExitCode {
    // Every file and socket yoked makes is the person's alone.
    // SAFETY: umask only sets this process's file-creation mask.
    unsafe {
        libc::umask(0o077);
    }
    let Some(home) = std::env::var_os("HOME").map(PathBuf::from) else {
        eprintln!("yoked: HOME isn't set");
        return ExitCode::from(1);
    };
    let yoke = home.join(".yoke");
    let dir = yoked::contract::dir(&home);
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        None | Some("run") => serve(&yoke, &dir),
        Some("call") => {
            let code = call::client(&dir, &mut std::io::stdin(), &mut std::io::stdout());
            ExitCode::from(code as u8)
        }
        Some("--version") => {
            println!(
                "yoked {} (protocol {})",
                yoked::server::VERSION,
                yoked::server::PROTOCOL
            );
            ExitCode::SUCCESS
        }
        _ => {
            eprintln!("{USAGE}");
            ExitCode::from(2)
        }
    }
}

fn serve(yoke: &std::path::Path, dir: &std::path::Path) -> ExitCode {
    if let Err(e) = std::fs::create_dir_all(dir) {
        eprintln!("yoked: can't make {}: {e}", dir.display());
        return ExitCode::from(1);
    }
    let (key, token) = match handoff::take(dir, &handoff::Keychain) {
        handoff::Keys::Ready { key, token } => (key, token),
        // Unpaired: exit cleanly, so launchd has no failure to restart.
        handoff::Keys::None => {
            eprintln!("yoked: this Mac isn't paired");
            return ExitCode::SUCCESS;
        }
        handoff::Keys::Waiting(why) => {
            eprintln!("yoked: {why}");
            return ExitCode::from(1);
        }
    };
    let Some(key) = RoomKey::decode(&key) else {
        eprintln!("yoked: the room key in the Keychain isn't valid; pair this Mac again");
        return ExitCode::from(1);
    };
    let machine = match Machine::read(dir) {
        Ok(m) => m,
        Err(e) => {
            eprintln!("yoked: {e}");
            return ExitCode::from(1);
        }
    };
    let path = yoke_lib::bridge::local_tools_path().unwrap_or_else(|e| {
        eprintln!("yoked: finding kitchen and bd: {e}");
        std::env::var("PATH").unwrap_or_default()
    });
    let kitchen: Arc<dyn kitchen::Kitchen> = Arc::new(kitchen::Local { path });
    let server = match Server::open(yoke, kitchen.version()) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("yoked: can't open its files in {}: {e}", dir.display());
            return ExitCode::from(1);
        }
    };
    let shared = Arc::new(Shared {
        server: Mutex::new(server),
        kitchen,
        key,
        room: machine.room.clone(),
    });
    static QUIT: AtomicBool = AtomicBool::new(false);
    match call::listen(dir) {
        Ok(l) => {
            let s = shared.clone();
            // process-lifetime: yoked's own `yoked call` socket.
            std::thread::spawn(move || call::serve(l, s));
        }
        Err(e) => eprintln!("yoked: can't listen for yoked call: {e}"),
    }
    let s = shared.clone();
    // process-lifetime: yoked's folder watch.
    std::thread::spawn(move || yoked::watch_loop(&s, yoked::SCAN_EVERY, &QUIT));
    let (tx, status) = mpsc::channel();
    let s = shared.clone();
    // process-lifetime: yoked's kitchen status reads.
    std::thread::spawn(move || {
        yoked::status_loop(
            &s,
            &tx,
            yoked::STATUS_EVERY,
            yoked::STATUS_FULL_EVERY,
            &QUIT,
        )
    });
    let end = link::run(
        shared,
        &machine.socket_url(),
        &token,
        &link::Timing::default(),
        &status,
        &QUIT,
    );
    if end == link::End::Revoked {
        eprintln!("yoked: this Mac was unpaired; forgetting its keys");
        handoff::forget(&handoff::Keychain);
    }
    ExitCode::SUCCESS
}
