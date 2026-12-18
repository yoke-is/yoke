//! `Remote` over SSH: each operation is one short `/bin/sh` script sent on ssh's stdin, so file
//! contents (the binary and the settings) travel in a heredoc and never in any process's
//! arguments.

use super::{Call, Remote};
use crate::quote::sh_quote;
use crate::yoked::contract;
use std::path::Path;
use std::time::Duration;

/// Runs `script` on `host`; gives back its exit code, stdout and stderr, or why it couldn't.
pub type Run = dyn Fn(&str, &str, Duration) -> Result<(i32, String, String), String> + Send + Sync;

/// Where the node lives on the other Mac, relative to its home.
pub struct Layout {
    /// The launchd agent's label, in `gui/<uid>`.
    pub label: String,
    /// The node's folder.
    pub folder: String,
    /// The node's binary.
    pub binary: String,
}

impl Layout {
    /// As `yoked` defines it.
    pub fn node() -> Layout {
        let rel = |p: std::path::PathBuf| p.to_string_lossy().into_owned();
        Layout {
            label: contract::LAUNCHD_LABEL.into(),
            folder: rel(contract::dir(Path::new(""))),
            binary: rel(contract::binary(Path::new(""))),
        }
    }
}

pub struct Ssh {
    run: Box<Run>,
    prelude: String,
}

const CALL: Duration = Duration::from_secs(30);
/// `_` isn't in the base64 alphabet, so no data line can end the heredoc early.
const END: &str = "YOKE_DATA_END";
/// The last line each script prints. A script cut off partway (a dropped connection inside a
/// heredoc) can still exit 0, so only this line says it ran to the end.
const DONE: &str = "YOKE_SCRIPT_DONE";
/// A script's own refusal, in words for the row, is its last stderr line after this.
const SAYS: &str = "yoke: ";
/// Before `yoked call`'s exit code, on the last line a call prints.
const CODE: &str = "YOKE_CALL_EXIT ";

impl Ssh {
    pub fn new(run: Box<Run>, layout: Layout) -> Self {
        let prelude = format!(
            "set -e\nd=\"$HOME\"/{f}\nbin=\"$HOME\"/{b}\nlabel={l}\n\
             plist=\"$HOME/Library/LaunchAgents/$label.plist\"\nold=\"$d-log\"\n",
            f = sh_quote(&layout.folder),
            b = sh_quote(&layout.binary),
            l = sh_quote(&layout.label)
        );
        Ssh { run, prelude }
    }

    /// Runs one script. Errors are in the app's own words: an ssh error never reaches the row.
    fn sh(&self, host: &str, what: &str, script: &str) -> Result<String, String> {
        let script = format!("{script}printf '\\n%s\\n' {DONE}\n");
        // A big copy gets time in proportion: 30 s plus 1 s per 100 kB.
        let timeout = CALL + Duration::from_millis(script.len() as u64 / 100);
        let unreachable = || format!("{host} didn't answer over SSH");
        let (code, out, err) = (self.run)(host, &script, timeout).map_err(|_| unreachable())?;
        let said = err
            .trim()
            .lines()
            .last()
            .and_then(|l| l.strip_prefix(SAYS))
            .map(str::to_string);
        match (code, said) {
            (0, _) => match out.trim_end().strip_suffix(DONE) {
                Some(out) => Ok(out.trim_end_matches('\n').to_string()),
                None => Err(unreachable()),
            },
            (255, _) => Err(unreachable()),
            (_, Some(said)) => Err(said),
            _ => Err(format!("{what} on {host} didn't work (exit {code})")),
        }
    }
}

/// Script lines that write `bytes` to `$tmp` with only this user able to read it.
fn put(bytes: &[u8]) -> String {
    use base64::Engine;
    let mut s = format!("(umask 077; /usr/bin/base64 --decode > \"$tmp\") <<'{END}'\n");
    let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
    for chunk in b64.as_bytes().chunks(76) {
        s.push_str(std::str::from_utf8(chunk).expect("base64 is ascii"));
        s.push('\n');
    }
    s.push_str(END);
    s.push('\n');
    s
}

/// Write `bytes` to `$d/<name>` through a temp file beside it, mode 0600.
fn write_file(prelude: &str, name: &str, bytes: &[u8]) -> String {
    format!(
        "{p}(umask 077; mkdir -p \"$d\")\ntmp=\"$d\"/.{n}.tmp\nrm -f \"$tmp\"\n{put}mv -f \"$tmp\" \"$d\"/{n}\n",
        p = prelude,
        n = sh_quote(name),
        put = put(bytes)
    )
}

const BOOTOUT: &str =
    "launchctl bootout \"gui/$(id -u)/$label\" >/dev/null 2>&1 || :\nrm -f \"$plist\"\n";

/// The log an unpair kept aside goes once it is a day old.
const OLD_LOG: &str =
    "if [ -d \"$old\" ] && [ -n \"$(find \"$old\" -maxdepth 0 -mtime +0)\" ]; then rm -rf \"$old\"; fi\n";

impl Remote for Ssh {
    fn install(&self, host: &str, binary: &[u8], sha256: &str) -> Result<(), String> {
        let script = format!(
            "{p}{OLD_LOG}(umask 077; mkdir -p \"$(dirname \"$bin\")\")\ntmp=\"$bin.new\"\nrm -f \"$tmp\"\n{put}\
             sum=$(shasum -a 256 \"$tmp\" 2>/dev/null) || {{ rm -f \"$tmp\"; echo '{SAYS}this Mac has no shasum to check the copy' >&2; exit 1; }}\n\
             if [ \"${{sum%% *}}\" != {sha} ]; then rm -f \"$tmp\"; echo \"{SAYS}the copy's SHA-256 didn't match\" >&2; exit 1; fi\n\
             chmod 755 \"$tmp\"\nmv -f \"$tmp\" \"$bin\"\n",
            p = self.prelude,
            put = put(binary),
            sha = sh_quote(sha256)
        );
        self.sh(host, "copying Yoke's node", &script).map(drop)
    }

    fn remove_binary(&self, host: &str) -> Result<(), String> {
        let script = format!("{}rm -f \"$bin\" \"$bin.new\"\n", self.prelude);
        self.sh(host, "removing Yoke's node", &script).map(drop)
    }

    fn write_settings(&self, host: &str, json: &str) -> Result<(), String> {
        self.sh(
            host,
            "writing the node's settings",
            &write_file(&self.prelude, contract::MACHINE_FILE, json.as_bytes()),
        )
        .map(drop)
    }

    fn remove_settings(&self, host: &str) -> Result<(), String> {
        let script = format!(
            "{p}rm -f \"$d\"/{n} \"$d\"/.{n}.tmp\n",
            p = self.prelude,
            n = sh_quote(contract::MACHINE_FILE)
        );
        self.sh(host, "removing the node's settings", &script)
            .map(drop)
    }

    fn load_agent(&self, host: &str, plist: &str) -> Result<(), String> {
        // The home goes into XML, so its & < > become entities first; the second sed then escapes
        // what a sed replacement treats as special (# & \\), the entities' & included.
        // The agent runs in the logged-in person's session, which exists only while someone is
        // logged in there. A `bootout` finishes after it returns, so `bootstrap` tries twice.
        let script = format!(
            "{p}launchctl print \"gui/$(id -u)\" >/dev/null 2>&1 || {{ echo '{SAYS}no one is logged in on this Mac' >&2; exit 1; }}\n\
             mkdir -p \"$HOME/Library/LaunchAgents\"\ntmp=\"$plist.tmp\"\nrm -f \"$tmp\"\n{put}\
             home=$(printf '%s' \"$HOME\" | sed -e 's/&/\\&amp;/g' -e 's/</\\&lt;/g' -e 's/>/\\&gt;/g' | sed 's/[#&\\\\]/\\\\&/g')\n\
             sed \"s#@HOME@#$home#g\" \"$tmp\" > \"$plist\"\nrm -f \"$tmp\"\n\
             launchctl bootout \"gui/$(id -u)/$label\" >/dev/null 2>&1 || :\n\
             launchctl bootstrap \"gui/$(id -u)\" \"$plist\" 2>/dev/null || {{ sleep 1; launchctl bootstrap \"gui/$(id -u)\" \"$plist\"; }}\n",
            p = self.prelude,
            put = put(plist.as_bytes())
        );
        self.sh(host, "starting Yoke's node", &script).map(drop)
    }

    fn unload_agent(&self, host: &str) -> Result<(), String> {
        let script = format!("{}{BOOTOUT}", self.prelude);
        self.sh(host, "stopping Yoke's node", &script).map(drop)
    }

    fn restart_agent(&self, host: &str) -> Result<(), String> {
        let script = format!(
            "{}launchctl kickstart -k \"gui/$(id -u)/$label\"\n",
            self.prelude
        );
        self.sh(host, "restarting Yoke's node", &script).map(drop)
    }

    fn why_waiting(&self, host: &str, file: &str) -> Result<Option<String>, String> {
        let script = format!(
            "{}cat \"$d\"/{} 2>/dev/null || :\n",
            self.prelude,
            sh_quote(file)
        );
        let out = self.sh(host, "reading why the node waits", &script)?;
        let reason: String = out.trim().chars().take(200).collect();
        Ok((!reason.is_empty()).then_some(reason))
    }

    fn call(&self, host: &str, input: &str) -> Result<Call, String> {
        // `yoked call`'s own exit code is the answer, so it is caught here and printed on the
        // last line, and the script itself goes on to its end.
        let script = format!(
            "{p}tmp=$(mktemp)\ntrap 'rm -f \"$tmp\"' EXIT\n{put}set +e\n\"$bin\" call < \"$tmp\"\ncode=$?\nset -e\nrm -f \"$tmp\"\n\
             printf '\\n{CODE}%s\\n' \"$code\"\n",
            p = self.prelude,
            put = put(input.as_bytes())
        );
        let out = self.sh(host, "asking Yoke's node", &script)?;
        let (answer, code) = out
            .rsplit_once(CODE)
            .ok_or_else(|| format!("{host} didn't answer over SSH"))?;
        match code.trim() {
            "0" => Ok(Call::Answered(answer.trim_end_matches('\n').to_string())),
            // 127: no binary there, so no node either.
            c if c == contract::CALL_NOT_RUNNING.to_string() || c == "127" => Ok(Call::NotRunning),
            "126" => Err(format!("Yoke's node on {host} is there but can't run")),
            c if c == contract::CALL_REFUSED.to_string() => Ok(Call::Refused),
            c => Err(format!("Yoke's node on {host} didn't answer (exit {c})")),
        }
    }

    fn remove_all(&self, host: &str) -> Result<(), String> {
        // The log is kept aside, beside the folder, for a look after an unpair; the next pair or
        // unpair on that Mac removes it once it is a day old.
        let script = format!(
            "{p}{BOOTOUT}{OLD_LOG}\
             if [ -d \"$d/log\" ]; then rm -rf \"$old\"; mv \"$d/log\" \"$old\"; touch \"$old\"; fi\n\
             rm -rf \"$d\"\n",
            p = self.prelude
        );
        self.sh(host, "removing Yoke's node", &script).map(drop)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    use std::os::unix::fs::PermissionsExt;
    use std::path::PathBuf;

    const LAYOUT: fn() -> Layout = Layout::node;

    /// An `Ssh` that runs each script with `/bin/sh` here, HOME set to `home` and a stand-in
    /// `launchctl` that logs its arguments to `home/launchctl.log`.
    fn local(home: &Path) -> (Ssh, PathBuf) {
        let bin = home.join("bin");
        fs::create_dir_all(&bin).unwrap();
        let log = home.join("launchctl.log");
        let stand_in = bin.join("launchctl");
        fs::write(
            &stand_in,
            format!(
                "#!/bin/sh\necho \"$*\" >> {}\n[ \"$1\" != bootout ] || exit 113\n[ \"$1\" != print ] || [ ! -e \"$HOME/logged-out\" ] || exit 113\n",
                sh_quote(log.to_str().unwrap())
            ),
        )
        .unwrap();
        fs::set_permissions(&stand_in, fs::Permissions::from_mode(0o755)).unwrap();
        let home = home.to_path_buf();
        let path = format!("{}:/usr/bin:/bin", bin.display());
        let ssh = Ssh::new(
            Box::new(move |_, script, _| {
                use std::io::Write as _;
                let mut child = std::process::Command::new("/bin/sh")
                    .env_clear()
                    .env("HOME", &home)
                    .env("PATH", &path)
                    .stdin(std::process::Stdio::piped())
                    .stdout(std::process::Stdio::piped())
                    .stderr(std::process::Stdio::piped())
                    .spawn()
                    .map_err(|e| e.to_string())?;
                child
                    .stdin
                    .take()
                    .unwrap()
                    .write_all(script.as_bytes())
                    .map_err(|e| e.to_string())?;
                let out = child.wait_with_output().map_err(|e| e.to_string())?;
                Ok((
                    out.status.code().unwrap_or(-1),
                    String::from_utf8_lossy(&out.stdout).into(),
                    String::from_utf8_lossy(&out.stderr).into(),
                ))
            }),
            LAYOUT(),
        );
        (ssh, log)
    }

    fn sha(b: &[u8]) -> String {
        super::super::sha256_hex(b)
    }

    #[test]
    fn install_copies_the_binary_and_refuses_one_whose_hash_differs() {
        let home = tempfile::tempdir().unwrap();
        let (ssh, _) = local(home.path());
        let binary: Vec<u8> = (0..300_000u32).map(|i| (i * 13 % 251) as u8).collect();
        ssh.install("imac", &binary, &sha(&binary)).unwrap();
        let at = home.path().join(".yoke/yoked/bin/yoked");
        assert_eq!(fs::read(&at).unwrap(), binary);
        assert_eq!(
            fs::metadata(&at).unwrap().permissions().mode() & 0o777,
            0o755
        );
        let e = ssh.install("imac", b"other", &sha(&binary)).unwrap_err();
        assert!(e.contains("SHA-256 didn't match"), "{e}");
        assert_eq!(fs::read(&at).unwrap(), binary, "the good copy stays");
        assert!(!home.path().join(".yoke/yoked/bin/yoked.new").exists());
        ssh.remove_binary("imac").unwrap();
        assert!(!at.exists());
    }

    #[test]
    fn the_settings_are_private_and_the_nodes_reason_for_waiting_is_read() {
        let home = tempfile::tempdir().unwrap();
        let (ssh, _) = local(home.path());
        let body = r#"{"owner":"a2V5"}"#;
        ssh.write_settings("imac", body).unwrap();
        let f = home.path().join(".yoke/yoked/machine.json");
        assert_eq!(
            fs::metadata(&f).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(ssh.why_waiting("imac", "start.err").unwrap(), None);
        fs::write(
            home.path().join(".yoke/yoked/start.err"),
            "Log in on imac\n",
        )
        .unwrap();
        assert_eq!(
            ssh.why_waiting("imac", "start.err").unwrap().as_deref(),
            Some("Log in on imac")
        );
    }

    #[test]
    fn settings_are_written_and_removed() {
        let home = tempfile::tempdir().unwrap();
        let (ssh, _) = local(home.path());
        ssh.write_settings("imac", r#"{"room":"r"}"#).unwrap();
        let f = home.path().join(".yoke/yoked/machine.json");
        assert_eq!(fs::read_to_string(&f).unwrap(), r#"{"room":"r"}"#);
        ssh.remove_settings("imac").unwrap();
        assert!(!f.exists());
    }

    #[test]
    fn the_agent_is_written_with_this_home_and_loaded_restarted_and_unloaded() {
        let home = tempfile::tempdir().unwrap();
        let (ssh, log) = local(home.path());
        let plist = "<plist><string>@HOME@/.yoke/yoked/bin/yoked</string></plist>\n";
        ssh.load_agent("imac", plist).unwrap();
        let at = home.path().join("Library/LaunchAgents/is.yoke.yoked.plist");
        let written = fs::read_to_string(&at).unwrap();
        assert!(written.contains(&format!(
            "<string>{}/.yoke/yoked/bin/yoked</string>",
            home.path().display()
        )));
        assert!(!written.contains("@HOME@"));
        ssh.restart_agent("imac").unwrap();
        ssh.unload_agent("imac").unwrap();
        assert!(!at.exists());
        let uid = String::from_utf8(
            std::process::Command::new("id")
                .arg("-u")
                .output()
                .unwrap()
                .stdout,
        )
        .unwrap();
        let uid = uid.trim();
        let calls = fs::read_to_string(log).unwrap();
        assert_eq!(
            calls.lines().collect::<Vec<_>>(),
            [
                format!("print gui/{uid}"),
                format!("bootout gui/{uid}/is.yoke.yoked"),
                format!("bootstrap gui/{uid} {}", at.display()),
                format!("kickstart -k gui/{uid}/is.yoke.yoked"),
                format!("bootout gui/{uid}/is.yoke.yoked"),
            ]
        );
    }

    #[test]
    fn a_home_with_sed_and_xml_characters_is_written_as_valid_xml_and_no_login_is_named() {
        let dir = tempfile::Builder::new()
            .prefix("a#b&c<d>")
            .tempdir()
            .unwrap();
        let (ssh, _) = local(dir.path());
        let plist = "<plist><string>@HOME@/bin/yoked</string></plist>\n";
        ssh.load_agent("imac", plist).unwrap();
        let written =
            fs::read_to_string(dir.path().join("Library/LaunchAgents/is.yoke.yoked.plist"))
                .unwrap();
        // In the plist the home is XML: `&` is written `&amp;`, or launchd can't read it.
        let home = dir
            .path()
            .display()
            .to_string()
            .replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;");
        assert!(
            written.contains(&format!("<string>{home}/bin/yoked</string>")),
            "{written}"
        );
        fs::write(dir.path().join("logged-out"), "").unwrap();
        assert_eq!(
            ssh.load_agent("imac", plist).unwrap_err(),
            "no one is logged in on this Mac"
        );
    }

    #[test]
    fn a_call_gives_the_nodes_answer_or_says_it_isnt_running_or_refused() {
        let home = tempfile::tempdir().unwrap();
        let (ssh, _) = local(home.path());
        // No binary there yet: no node runs.
        assert_eq!(ssh.call("imac", "hello").unwrap(), Call::NotRunning);
        let bin = home.path().join(".yoke/yoked/bin/yoked");
        fs::create_dir_all(bin.parent().unwrap()).unwrap();
        let stand_in = |code: i32| {
            fs::write(
                &bin,
                format!(
                    "#!/bin/sh\n[ \"$1\" = call ] || exit 9\nread line\necho \"answer to $line\"\nexit {code}\n"
                ),
            )
            .unwrap();
            fs::set_permissions(&bin, fs::Permissions::from_mode(0o755)).unwrap();
        };
        stand_in(0);
        assert_eq!(
            ssh.call("imac", "hello 'there'\n").unwrap(),
            Call::Answered("answer to hello 'there'".into())
        );
        stand_in(contract::CALL_NOT_RUNNING);
        assert_eq!(ssh.call("imac", "hello").unwrap(), Call::NotRunning);
        stand_in(contract::CALL_REFUSED);
        assert_eq!(ssh.call("imac", "hello").unwrap(), Call::Refused);
        fs::set_permissions(&bin, fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(
            ssh.call("imac", "hello").unwrap_err(),
            "Yoke's node on imac is there but can't run"
        );
        stand_in(9);
        assert_eq!(
            ssh.call("imac", "hello").unwrap_err(),
            "Yoke's node on imac didn't answer (exit 9)"
        );
    }

    #[test]
    fn remove_all_unloads_and_removes_the_folder_keeping_its_log_aside() {
        let home = tempfile::tempdir().unwrap();
        let (ssh, log) = local(home.path());
        let d = home.path().join(".yoke/yoked");
        fs::create_dir_all(d.join("log")).unwrap();
        fs::write(d.join("log/1.jsonl"), "{}\n").unwrap();
        fs::write(d.join("machine.json"), "{}").unwrap();
        ssh.remove_all("imac").unwrap();
        assert!(!d.exists());
        assert!(home.path().join(".yoke/yoked-log/1.jsonl").exists());
        assert!(fs::read_to_string(log).unwrap().starts_with("bootout "));
    }

    #[test]
    fn a_failed_script_says_what_it_was_doing_in_the_apps_words() {
        let ssh = Ssh::new(
            Box::new(|_, _, _| Ok((255, String::new(), "ssh: no route".into()))),
            LAYOUT(),
        );
        let other = Ssh::new(
            Box::new(|_, _, _| Ok((1, String::new(), "rm: denied".into()))),
            LAYOUT(),
        );
        assert_eq!(
            other.remove_binary("imac").unwrap_err(),
            "removing Yoke's node on imac didn't work (exit 1)"
        );
        assert_eq!(
            ssh.remove_binary("imac").unwrap_err(),
            "imac didn't answer over SSH"
        );
        // A script cut off partway can exit 0 without reaching its end.
        let cut = Ssh::new(
            Box::new(|_, _, _| Ok((0, "partial".into(), String::new()))),
            LAYOUT(),
        );
        assert_eq!(
            cut.remove_binary("imac").unwrap_err(),
            "imac didn't answer over SSH"
        );
        let gone = Ssh::new(Box::new(|_, _, _| Err("timed out".into())), LAYOUT());
        assert_eq!(
            gone.remove_binary("imac").unwrap_err(),
            "imac didn't answer over SSH"
        );
        // A tool's own exit code is no refusal of the script's: its words stay off the row.
        let tool = Ssh::new(
            Box::new(|_, _, _| {
                Ok((
                    3,
                    String::new(),
                    "Boot-out failed: 3: No such process".into(),
                ))
            }),
            LAYOUT(),
        );
        assert_eq!(
            tool.restart_agent("imac").unwrap_err(),
            "restarting Yoke's node on imac didn't work (exit 3)"
        );
    }
}
