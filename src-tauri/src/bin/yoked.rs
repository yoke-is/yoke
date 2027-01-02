//! `yoked`, the seed of a Yoke node, run by launchd in the person's session. `yoked run` (or no
//! argument) serves; `yoked call` carries stdin's messages to the running one (the path over
//! SSH) and prints what it answers; a released node takes no agent's start or message from it. `yoked install --from BIN` installs BIN as this Mac's node
//! as the app does, and `yoked uninstall` removes it, for runs of a real node without the app.

use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use yoke_lib::commit_sessions::elsewhere;
use yoke_lib::store::Store;
use yoke_lib::yoked::{self, call, contract, kitchen, server::Server, Machine, Shared};

const USAGE: &str =
    "Usage: yoked [run | call | install --from BIN | uninstall | commit-sessions | --version]";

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
    let dir = contract::dir(&home);
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        None | Some("run") => serve(&home, &dir),
        Some("call") => {
            let code = call::client(&dir, &mut std::io::stdin(), &mut std::io::stdout());
            ExitCode::from(code as u8)
        }
        // Another Mac's Yoke sent this program here for one look (commit_sessions/elsewhere.rs).
        Some(elsewhere::COMMAND) if args.len() == 1 => {
            ExitCode::from(
                elsewhere::serve(&home, &mut std::io::stdin(), &mut std::io::stdout()) as u8,
            )
        }
        Some("install") => match args.get(1..) {
            Some([flag, bin]) if flag == "--from" => {
                said(yoke_lib::node_local::install_from(&home, Path::new(bin)))
            }
            _ => {
                eprintln!("{USAGE}");
                ExitCode::from(2)
            }
        },
        Some("uninstall") if args.len() == 1 => said(yoke_lib::node_local::uninstall(&home)),
        Some("--version") => {
            println!(
                "yoked {} (protocol {} to {})",
                yoked::server::VERSION,
                contract::PROTOCOL_MIN,
                contract::PROTOCOL_MAX
            );
            ExitCode::SUCCESS
        }
        _ => {
            eprintln!("{USAGE}");
            ExitCode::from(2)
        }
    }
}

/// Print what an install or uninstall did, or why it didn't.
fn said(r: Result<String, String>) -> ExitCode {
    match r {
        Ok(s) => {
            println!("{s}");
            ExitCode::SUCCESS
        }
        Err(e) => {
            eprintln!("yoked: {e}");
            ExitCode::from(1)
        }
    }
}

/// Agents this Mac can run at once, by automatic staffing's rule; when its cores and memory
/// can't be read, as many as one project may have.
fn mac_capacity() -> usize {
    let read = std::process::Command::new("/usr/sbin/sysctl")
        .args(["-n", "hw.logicalcpu", "hw.memsize"])
        .output()
        .ok()
        .and_then(|o| yoke_lib::capacity::capacity(&String::from_utf8_lossy(&o.stdout)));
    read.map_or_else(
        || {
            let n = yoked::budget::PER_PROJECT;
            eprintln!("yoked: couldn't read this Mac's cores and memory; Concierges start at most {n} agents in all");
            n
        },
        |n| n as usize,
    )
}

fn serve(home: &Path, dir: &Path) -> ExitCode {
    // No machine.json: this Mac's own node, which no other Mac paired.
    let machine = match Machine::read(dir) {
        Ok(m) => m.unwrap_or_default(),
        Err(e) => {
            eprintln!("yoked: {e}");
            return ExitCode::from(1);
        }
    };
    let path = yoke_lib::bridge::local_tools_path().unwrap_or_else(|e| {
        eprintln!("yoked: finding kitchen and bd: {e}");
        std::env::var("PATH").unwrap_or_default()
    });
    let kitchen: Arc<dyn kitchen::Kitchen> = Arc::new(kitchen::Local {
        path: path.clone(),
        home: home.to_path_buf(),
        settings: Store::new(Store::app_dir()),
    });
    let agents_path = yoked::agents_path(
        &yoked::agents_shell(std::env::var("SHELL").ok()),
        &std::env::var("PATH").unwrap_or_default(),
        &path,
    );
    let server = match Server::open(&home.join(".yoke"), kitchen.version()) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("yoked: can't open its files in {}: {e}", dir.display());
            return ExitCode::from(1);
        }
    };
    let front = match yoked::front::Front::open(dir) {
        Ok(f) => f,
        Err(e) => {
            eprintln!("yoked: can't open its files in {}: {e}", dir.display());
            return ExitCode::from(1);
        }
    };
    let shared = Arc::new(Shared {
        server: Mutex::new(server),
        kitchen,
        path: agents_path,
        grace: Duration::from_secs(machine.stop_grace_secs.unwrap_or(contract::STOP_GRACE_SECS)),
        confirm: Arc::new(yoked::confirm::Owner),
        may_start: yoked::caller::allowed,
        new_key: yoked::key::NodeKey::replace,
        budget: Mutex::new(yoked::budget::Budget::new(mac_capacity())),
        talks: Mutex::default(),
        front: Mutex::new(front),
        accounts: Store::new(Store::app_dir()),
    });
    static QUIT: AtomicBool = AtomicBool::new(false);
    // Held until the process ends: a second yoked leaves the socket and files to the first.
    let _lock = match yoked::lock(dir) {
        Ok(Some(f)) => f,
        Ok(None) => {
            eprintln!("yoked: another yoked is already running");
            return ExitCode::SUCCESS;
        }
        Err(e) => {
            eprintln!("yoked: can't take its lock: {e}");
            return ExitCode::from(1);
        }
    };
    // Under the lock, so two nodes starting at once don't each make a key. Never a Keychain
    // prompt: while the Keychain is locked the node waits for it.
    yoke_lib::keychain::never_ask();
    let s = shared.clone();
    // process-lifetime: reads the node's key, waiting while the Keychain is locked.
    std::thread::spawn(move || yoked::key_loop(&s, yoked::KEY_RETRY, &QUIT));
    let s = shared.clone();
    // process-lifetime: the node's one outbound connection to the project server.
    std::thread::spawn(move || yoked::uplink::uplink_loop(&s, &QUIT));
    let s = shared.clone();
    // process-lifetime: ends the agents of tasks stopped or lost, whether or not that connection is up.
    std::thread::spawn(move || yoked::work::work_loop(&s, &QUIT));
    let s = shared.clone();
    // process-lifetime: the node's data connection, for agent output, apart from the control one.
    std::thread::spawn(move || yoked::data::data_loop(&s, &QUIT));
    let listener = match call::listen(dir) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("yoked: can't listen on its socket: {e}");
            return ExitCode::from(1);
        }
    };
    let s = shared.clone();
    // one-shot: ends the front-line sessions an earlier node left.
    std::thread::spawn(move || yoked::front::clear(&s));
    let s = shared.clone();
    // process-lifetime: yoked's folder watch.
    std::thread::spawn(move || yoked::watch_loop(&s, yoked::SCAN_EVERY, &QUIT));
    let s = shared.clone();
    // process-lifetime: yoked's kitchen status reads.
    std::thread::spawn(move || yoked::status_loop(&s, yoked::STATUS_EVERY, &QUIT));
    call::serve(listener, shared, call::Timing::default());
    ExitCode::SUCCESS
}
