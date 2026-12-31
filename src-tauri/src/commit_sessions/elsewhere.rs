//! The same look for commits on one of the person's other Macs. The conversations stay there: this
//! Mac sends its own `yoked` over the SSH connection Yoke already has, with the commits to find,
//! `yoked commit-sessions` looks there ([`serve`]), and one answer comes back, the lines
//! themselves. What was sent is in a folder only that Mac's user can read, and goes when the look
//! ends. An answer that is cut off, or isn't about the commits asked for, is no answer.

use super::{find, node_agents, same, Ask, Found, Homes, How, Kind, Line};
use crate::bridge::KitchenBridge;
use crate::quote::sh_quote;
use serde_json::Value;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::RecvTimeoutError;
use std::time::Duration;

/// Sending `yoked` and reading a busy Mac's conversations takes minutes.
const LONGEST: Duration = Duration::from_secs(30 * 60);
/// How often a look says it still runs. Once nobody hears it, it ends.
const ALIVE: Duration = Duration::from_secs(1);
/// The longest id or name an answer may hold.
const LONGEST_NAME: usize = 200;
/// The exit code for a copy that isn't what was sent.
const CUT_OFF: i32 = 44;

/// Looks on `mac` with the program `yoked`. None when `go` said to stop.
pub(super) fn look(
    b: &KitchenBridge,
    yoked: &Path,
    mac: &str,
    asks: &[Ask],
    go: &(dyn Fn() -> bool + Sync),
) -> Result<Option<Found>, String> {
    let program = std::fs::read(yoked)
        .map_err(|e| format!("the program that looks on {mac} couldn't be read: {e}"))?;
    let asked = serde_json::to_vec(asks).map_err(|e| e.to_string())?;
    let out = b
        .run_script_until(mac, &script(&program, &asked), LONGEST, &|| !go())
        .map_err(|e| format!("{mac} couldn't be looked on: {e}"))?;
    let Some(out) = out else {
        return Ok(None);
    };
    match out.code {
        Some(0) => answer(&out.stdout, asks)
            .map(Some)
            .ok_or_else(|| format!("what {mac} answered makes no sense")),
        Some(CUT_OFF) => Err(format!(
            "the program that looks on {mac} didn't arrive whole"
        )),
        Some(126 | 127) => Err(format!("{mac} can't run the program that looks there")),
        code => Err(format!("the look on {mac} failed ({code:?})")),
    }
}

/// The braces make the shell read all of the script first, so what follows it on stdin is left for
/// `base64`: the program and then the commits.
fn script(program: &[u8], asked: &[u8]) -> String {
    use base64::Engine;
    use sha2::Digest;
    let mut sent = program.to_vec();
    sent.extend(asked);
    let sum: String = (sha2::Sha256::digest(&sent).iter())
        .map(|b| format!("{b:02x}"))
        .collect();
    let mut out = format!(
        "{{\numask 077\n\
         d=$(/usr/bin/mktemp -d \"${{TMPDIR:-/tmp}}/yoke-commits.XXXXXXXX\") || exit 1\n\
         trap '/bin/rm -rf \"$d\"' EXIT\ntrap 'exit 1' HUP INT TERM PIPE\n\
         /usr/bin/base64 --decode > \"$d/sent\" || exit {CUT_OFF}\n\
         sum=$(/usr/bin/shasum -a 256 < \"$d/sent\") || exit {CUT_OFF}\n\
         [ \"${{sum%% *}}\" = {sum} ] || exit {CUT_OFF}\n\
         head -c {size} \"$d/sent\" > \"$d/yoked\" && tail -c +{next} \"$d/sent\" > \"$d/asked\" || exit 1\n\
         /bin/rm -f \"$d/sent\"\nchmod 700 \"$d/yoked\" || exit 1\n\
         nice -n 10 \"$d/yoked\" {COMMAND} < \"$d/asked\"\nexit $?\n}}\n",
        sum = sh_quote(&sum),
        size = program.len(),
        next = program.len() + 1,
    );
    let text = base64::engine::general_purpose::STANDARD.encode(&sent);
    out.reserve(text.len() + text.len() / 76 + 2);
    let mut rest = text.as_str();
    while !rest.is_empty() {
        let (line, after) = rest.split_at(rest.len().min(76));
        out.push_str(line);
        out.push('\n');
        rest = after;
    }
    out
}

/// What [`serve`] answered, when it is whole and about `asks`.
pub(super) fn answer(said: &str, asks: &[Ask]) -> Option<Found> {
    let found: Found = serde_json::from_str(said.trim_end().lines().last()?).ok()?;
    let whole = found.lines.len() == asks.len()
        && (found.lines.iter().zip(asks)).all(|(line, ask)| fits(line, ask));
    whole.then_some(found)
}

/// Whether `line` can be what a look for this commit found.
fn fits(line: &Line, (pr, c): &Ask) -> bool {
    let named =
        |s: &str| !s.is_empty() && s.len() <= LONGEST_NAME && !s.chars().any(char::is_control);
    let mut links: Vec<&String> = line.found.iter().chain(&line.missing).collect();
    let mut asked: Vec<&String> = c.links.iter().collect();
    links.sort();
    asked.sort();
    let how = if c.links.is_empty() {
        How::Time
    } else {
        How::Link
    };
    let most = if c.links.is_empty() {
        1
    } else {
        line.found.len()
    };
    let once = |i: usize| {
        !line.sessions[..i]
            .iter()
            .any(|s| same(s, &line.sessions[i]))
    };
    line.v == 1
        && line.commit == c.sha
        && line.pr == *pr
        && Some(line.at) == c.at
        && line.mac.is_none()
        && line.from.is_none()
        && links == asked
        && line.sessions.len() <= most
        && (how == How::Time || line.sessions.is_empty() == line.found.is_empty())
        && (line.sessions.iter().enumerate()).all(|(i, s)| {
            s.how == how && named(&s.session) && s.agent.as_deref().is_none_or(named) && once(i)
        })
}

/// `yoked`'s argument for a look.
pub const COMMAND: &str = "commit-sessions";

/// Looks on this Mac for the commits on `asked`, for the Mac that sent them, and gives the exit
/// code. While it reads it writes empty lines, and it ends when nobody takes them any more: the
/// other Mac was told to stop, or is gone.
pub fn serve(home: &Path, asked: &mut dyn Read, said: &mut (dyn Write + Send)) -> i32 {
    let mut text = Vec::new();
    let asks: Vec<Ask> = match asked
        .read_to_end(&mut text)
        .map(|_| serde_json::from_slice(&text))
    {
        Ok(Ok(asks)) => asks,
        _ => return 2,
    };
    let (homes, agents) = match (homes(home), node_agents(&crate::yoked::contract::dir(home))) {
        (Ok(homes), Ok(agents)) => (homes, agents),
        _ => return 3,
    };
    let heard = AtomicBool::new(true);
    let (done, ended) = std::sync::mpsc::channel::<()>();
    // one-shot: says the look still runs, and ends with it
    let found = std::thread::scope(|s| {
        s.spawn(|| {
            let ended = ended;
            while ended.recv_timeout(ALIVE) == Err(RecvTimeoutError::Timeout) {
                if said.write_all(b"\n").and_then(|()| said.flush()).is_err() {
                    heard.store(false, Ordering::Relaxed);
                    return;
                }
            }
        });
        let found = find(&homes, &asks, &agents, &|| heard.load(Ordering::Relaxed));
        drop(done);
        found
    });
    let Some(text) = found.and_then(|f| serde_json::to_string(&f).ok()) else {
        return 4;
    };
    match writeln!(said, "{text}").and_then(|()| said.flush()) {
        Ok(()) => 0,
        Err(_) => 4,
    }
}

/// Where this Mac's CLIs keep their conversations: their own folders, each account Yoke knows here,
/// and each login the Kitchen here can launch.
fn homes(home: &Path) -> std::io::Result<Homes> {
    let store = crate::store::Store::new(crate::store::Store::app_dir());
    let mut homes = crate::every_agent_sessions_home(&store)?;
    let kitchen = std::env::var_os("KITCHEN_HOME").map_or(home.join(".kitchen"), PathBuf::from);
    let config: Value = crate::store::read_json(&kitchen.join("kitchen.json"))?.unwrap_or_default();
    for login in config["accounts"]
        .as_object()
        .into_iter()
        .flatten()
        .map(|(_, a)| a)
    {
        homes.extend(login_homes(login));
    }
    homes.sort_by(|a, b| a.1.cmp(&b.1));
    homes.dedup_by(|a, b| a.1 == b.1);
    Ok(homes)
}

/// The folders one login of `kitchen.json` names, itself or in its launcher.
fn login_homes(login: &Value) -> Homes {
    let mut out = vec![];
    for (kind, field, set) in [
        (Kind::Claude, "config_dir", "CLAUDE_CONFIG_DIR="),
        (Kind::Codex, "codex_home", "CODEX_HOME="),
    ] {
        let launcher = login["launcher"].as_array().into_iter().flatten();
        let named = launcher.filter_map(|a| a.as_str()?.strip_prefix(set));
        out.extend(
            (login[field].as_str().into_iter().chain(named))
                .filter(|dir| dir.starts_with('/'))
                .map(|dir| (kind, PathBuf::from(dir))),
        );
    }
    out
}
