//! Does an encrypted copy of a project's files survive a power cut? This copies made-up files into
//! encrypted disk images over and over until the power goes, then checks what is left.
//!
//! For a person, on a spare Mac with nothing on it to lose. It mounts disk images, and the test is to
//! cut that Mac's power. A MacBook has a battery: hold its power button until it goes dark, which
//! isn't quite the same, so a desktop Mac pulled from the wall is the better test.
//!
//! On your own Mac, build it and copy it over (both need the same kind of chip):
//!
//!     cargo build --release --features dev-tools --example power-loss
//!     scp -o StrictHostKeyChecking=yes target/release/examples/power-loss spare:
//!
//! Start it from your own Mac, so the record of each step is kept there, and cut the spare Mac's power
//! while it runs, at a different moment each time:
//!
//!     ssh -o StrictHostKeyChecking=yes spare ./power-loss run --spare-mac power-loss-test | tee steps-1.log
//!
//! ssh doesn't notice at once: press Control-C. When the spare Mac is back:
//!
//!     ssh -o StrictHostKeyChecking=yes spare ./power-loss check --spare-mac power-loss-test < steps-1.log
//!
//! It ends with `PASS` or `FAIL`. Do both again, with a new log each time and the same folder, at least
//! ten times. After a FAIL keep the folder and the log, and stop. When done, delete the folder.
//!
//! `ci` runs all of it on CI's Mac, with a kill at each step in place of the power cut. A kill can't
//! show what the disk's own cache loses: only a power cut does.

#[cfg(target_os = "macos")]
fn main() {
    if let Err(e) = mac::main() {
        println!("FAIL: {e}");
        std::process::exit(1);
    }
}

#[cfg(not(target_os = "macos"))]
fn main() {
    eprintln!("power-loss: only for a Mac");
    std::process::exit(64);
}

#[cfg(target_os = "macos")]
mod mac {
    use std::io::{BufRead, BufReader, Read, Write};
    use std::path::Path;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};
    use yoke_lib::private_image::power_loss::{check, real_allowed, run, FileKeys};
    use yoke_lib::private_image::Hdiutil;

    /// The chat's size: big enough that a cut often lands in the middle of a copy.
    const MEGABYTES: usize = 100;

    pub fn main() -> Result<(), String> {
        let args: Vec<String> = std::env::args().skip(1).collect();
        let args: Vec<&str> = args.iter().map(String::as_str).collect();
        let (what, dir, megabytes) = match args[..] {
            [what @ ("run" | "check"), "--spare-mac", dir] => (what, dir, MEGABYTES),
            ["run", "--spare-mac", dir, n] => {
                ("run", dir, n.parse().map_err(|_| "how many megabytes?")?)
            }
            ["ci", dir] => ("ci", dir, 0),
            _ => {
                eprintln!("usage: power-loss run|check --spare-mac FOLDER, on a spare Mac only");
                std::process::exit(64);
            }
        };
        std::fs::create_dir_all(dir).map_err(|e| format!("couldn't make {dir}: {e}"))?;
        let dir = Path::new(dir).canonicalize().map_err(|e| e.to_string())?;
        match what {
            "run" => run(&dir, megabytes, &FileKeys::new(&dir)?, &Hdiutil, &say),
            "check" => {
                let mut log = String::new();
                (std::io::stdin().read_to_string(&mut log)).map_err(|e| e.to_string())?;
                println!("{}", check(&dir, &log, &FileKeys::new(&dir)?, &Hdiutil)?);
                Ok(())
            }
            _ => ci(&dir),
        }
    }

    fn say(line: &str) -> Result<(), String> {
        let mut out = std::io::stdout();
        (writeln!(out, "{line}").and_then(|()| out.flush())).map_err(|e| e.to_string())
    }

    /// Kills a run at each step of each copy in turn, and checks after each.
    fn ci(dir: &Path) -> Result<(), String> {
        if !real_allowed(|k| std::env::var(k).ok()) {
            return Err("mounts disk images: runs only in ci.yml's macOS job".into());
        }
        let mut log = String::new();
        for copy in ["First", "Second"] {
            for step in ["Opened", "Cleared", "Copied", "Closed", "Reopened"] {
                let end = format!("{copy} {step}");
                kill_at(dir, &end, &mut log)?;
                let found = check(dir, &log, &FileKeys::new(dir)?, &Hdiutil)
                    .map_err(|e| format!("killed after {end}: {e}"))?;
                println!("killed after {end}: {found}");
            }
        }
        println!("PASS: killed at 10 steps");
        Ok(())
    }

    /// Runs until it says `end`, and kills it there. What it said goes in `log`.
    fn kill_at(dir: &Path, end: &str, log: &mut String) -> Result<(), String> {
        let failed = |e: std::io::Error| format!("couldn't run it: {e}");
        let mut child = Command::new(std::env::current_exe().map_err(failed)?)
            .args(["run", "--spare-mac"])
            .arg(dir)
            .arg("8")
            .stdout(Stdio::piped())
            .spawn()
            .map_err(failed)?;
        let mut lines = BufReader::new(child.stdout.take().expect("piped"));
        let mut reached = false;
        loop {
            let mut line = String::new();
            if lines.read_line(&mut line).map_err(failed)? == 0 {
                break;
            }
            if !reached && line.trim_end().ends_with(end) {
                reached = true;
                child.kill().map_err(failed)?;
            }
            log.push_str(&line);
        }
        child.wait().map_err(failed)?;
        if !reached {
            return Err(format!("it ended before {end}: {log}"));
        }
        // An hdiutil it had started goes on without it, as nothing does after a power cut.
        let start = Instant::now();
        while start.elapsed() < Duration::from_secs(60) {
            let left = Command::new("/usr/bin/pgrep")
                .args(["-f", "hdiutil .*round-"])
                .stdout(Stdio::null())
                .status()
                .map_err(failed)?;
            if !left.success() {
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(200));
        }
        Err("an hdiutil was still running a minute after the kill".into())
    }
}
