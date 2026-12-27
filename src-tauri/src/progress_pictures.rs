//! Each agent's newest progress picture: a small picture of what it is building now, which the
//! host's "Latest pictures" panel shows and reads again every few seconds, so a person can see a
//! wrong turn early without reading a report.
//!
//! An agent saves one with the script Yoke writes to its Mac (`SAVE_SH`, beside the next-task
//! script). It keeps one file per agent, `~/.yoke/progress/SWARM/AGENT.picture`, replaced whole:
//! the agent's words on the first line, then the picture as base64 JPEG. Only the host's Yoke reads
//! them, over ssh from another Mac. An admitted Owner of a shared project asks the host's app for
//! those of the project's agents, sealed as a Library ask is (`library_room::Ask::Pictures`), and
//! nobody else gets them.

use crate::agents::check_cook;
use crate::bridge::{parse_files, BridgeError, KitchenBridge, Result};
use crate::quote::sh_join;
use crate::store::Project;
use base64::Engine;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

/// What a ticket tells an agent to do. It goes inside a double-quoted shell string in
/// `preamble::pull_next`, so it holds no `"`, `$`, backtick or backslash.
pub const STEP: &str = "If this changes something a person can see (a page, a screen, a design, a chart), keep a picture of your latest result in Yoke so they can catch a wrong turn early: save a screenshot when it first shows, then after each visible change and at least every few minutes of progress, and run sh ~/.yoke/keep-busy/progress-picture.sh IMAGE_FILE WORDS (one quoted line on what it shows). People invited to the project as Admins see it too: show the product, never code, logs, secrets, anyone's private data or work asked for in a private channel.";

/// `progress-picture.sh IMAGE WORDS...`, run by an agent in its own environment. `sips -Z` also
/// enlarges, so it is asked only for a picture over the size.
pub const SAVE_SH: &str = r#"img=${1:?name the picture file}; shift
me=${KITCHEN_AGENT:?run this as a kitchen cook}; k=${KITCHEN_NAME:?run this as a kitchen cook}
case $me in *[!A-Za-z0-9_-]*) echo "Not an agent's name: $me" >&2; exit 2;; esac
case $k in .*|*/*) echo "Not a swarm's name: $k" >&2; exit 2;; esac
umask 077
d="$HOME/.yoke/progress/$k"; mkdir -p "$d" || exit 1
t=$(mktemp -d "$d/.new.XXXXXXXX") || exit 1
trap 'rm -rf "$t"' EXIT
cp -- "$img" "$t/in" || exit 1
big=$(sips -g pixelWidth -g pixelHeight "$t/in" 2>/dev/null | awk '/pixel(Width|Height):/ { n++; if ($2 > m) m = $2 } END { if (n == 2) print (m > 960) }')
case $big in 1) set -- "$*" -Z 960;; 0) set -- "$*";; *) echo "Can't read $img as a picture." >&2; exit 1;; esac
words=$(printf '%s' "$1" | LC_ALL=C tr '\000-\037\177' ' '); shift
sips -s format jpeg -s formatOptions 70 "$@" "$t/in" --out "$t/out.jpg" >/dev/null 2>&1 && [ -s "$t/out.jpg" ] || { echo "Can't read $img as a picture." >&2; exit 1; }
{ printf '%s\n' "$words"; base64 < "$t/out.jpg" | tr -d '\n'; } > "$t/picture" && mv -f "$t/picture" "$d/$me.picture" || exit 1
echo "Saved: Yoke shows it as $me's latest picture."
"#;

/// Prints the picture of each agent in swarm `$1` that `$2` names (between spaces; empty for
/// everyone's), but only its name and stamp for one named after them
/// as `AGENT:STAMP`, which the caller already has. A picture nobody replaced in a week is deleted.
/// It prints at most 8 MB of pictures: what is left out comes with the next read, whose caller has
/// these by then.
const READ_SCRIPT: &str = r#"d="$HOME/.yoke/progress/$1"; only=$2; shift 2
[ -d "$d" ] || exit 0
left=8000000
find "$d" -maxdepth 1 -name '*.picture' -mtime +7 -exec rm -f {} + 2>/dev/null
for f in "$d"/*.picture; do
  [ -f "$f" ] && [ ! -L "$f" ] || continue
  s=$(stat -f '%m-%i %z' "$f") || continue
  size=${s#* }; [ "$size" -le 2000000 ] || continue
  s=${s% *}; n=${f##*/}; n=${n%.picture}
  case "${only:- $n }" in *" $n "*) ;; *) continue;; esac
  case " $* " in *" $n:$s "*) size=0;; esac
  [ "$size" -le "$left" ] || continue
  left=$((left - size))
  printf '\036YOKE-FILE %s:%s\n' "$n" "$s"
  case " $* " in *" $n:$s "*) ;; *) cat "$f";; esac
  printf '\n\036YOKE-END\n'
done
"#;

const JPEG_URL: &str = "data:image/jpeg;base64,";

/// The words shown under a picture, at most.
const WORDS_MAX: usize = 200;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Picture {
    pub agent: String,
    /// Changes whenever the agent saves another picture.
    pub stamp: String,
    /// When it was saved, in milliseconds.
    pub at: u64,
    /// None when the caller already has this stamp.
    pub new: Option<Content>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Content {
    pub words: String,
    /// A JPEG data URL.
    pub image: String,
}

/// Every agent's newest picture in `project`'s swarm. `have` names the stamp the caller holds for
/// each agent, whose picture isn't sent again. With `only`, no other agent's is read, so none takes
/// up what one read may send.
pub fn latest(
    b: &KitchenBridge,
    project: &Project,
    have: &BTreeMap<String, String>,
    only: Option<&BTreeSet<String>>,
) -> Result<Vec<Picture>> {
    if only.is_some_and(BTreeSet::is_empty) {
        return Ok(Vec::new());
    }
    let k = b.kitchen_of(project)?;
    if k.name.is_empty() || k.name.starts_with('.') || k.name.contains('/') {
        return Err(BridgeError::Invalid(format!(
            "not a swarm's name: {:?}",
            k.name
        )));
    }
    let only: String = (only.into_iter().flatten())
        .map(|agent| format!(" {agent} "))
        .collect();
    let mut args = vec![k.name.clone(), only];
    args.extend(
        have.iter()
            .filter(|(a, s)| check_cook(a).is_ok() && saved_at(s).is_some())
            .map(|(a, s)| format!("{a}:{s}")),
    );
    let out = b.run_script(
        &k.host,
        &format!("set -- {}\n{READ_SCRIPT}", sh_join(&args)),
    )?;
    if !out.success() {
        return Err(BridgeError::Failed(format!(
            "reading the latest pictures: {}",
            out.stderr.trim()
        )));
    }
    Ok(parse_files(&out.stdout)
        .into_iter()
        .filter_map(|(head, body)| picture(&head, &body, have))
        .collect())
}

/// One printed picture; None for a name, stamp or content that isn't one.
fn picture(head: &str, body: &str, have: &BTreeMap<String, String>) -> Option<Picture> {
    let (agent, stamp) = head.split_once(':')?;
    check_cook(agent).ok()?;
    let at = saved_at(stamp)?;
    let new = if have.get(agent).is_some_and(|s| s == stamp) {
        None
    } else {
        let (words, b64) = body.split_once('\n')?;
        Some(content(words, b64)?)
    };
    Some(Picture {
        agent: agent.into(),
        stamp: stamp.into(),
        at,
        new,
    })
}

fn content(words: &str, b64: &str) -> Option<Content> {
    let bytes = base64::engine::general_purpose::STANDARD.decode(b64).ok()?;
    bytes.starts_with(b"\xff\xd8\xff").then(|| Content {
        words: words.trim().chars().take(WORDS_MAX).collect(),
        image: format!("{JPEG_URL}{b64}"),
    })
}

/// The pictures a host's app answered with, `None` when they can't be read. Each is checked as one
/// read from a file is, so an Owner's window loads nothing but a JPEG sent with the answer.
pub fn from_host(sent: &[u8]) -> Option<Vec<Picture>> {
    let all: Vec<Picture> = serde_json::from_slice(sent).ok()?;
    let checked = all.into_iter().filter_map(|p| {
        check_cook(&p.agent).ok()?;
        let at = saved_at(&p.stamp)?;
        let new = match p.new {
            Some(c) => Some(content(&c.words, c.image.strip_prefix(JPEG_URL)?)?),
            None => None,
        };
        Some(Picture { at, new, ..p })
    });
    Some(checked.collect())
}

/// The time in a stamp (`SECONDS-INODE`), in milliseconds.
fn saved_at(stamp: &str) -> Option<u64> {
    let (secs, inode) = stamp.split_once('-')?;
    inode.parse::<u64>().ok()?;
    secs.parse::<u64>().ok()?.checked_mul(1000)
}

/// The part of `keep_busy::install` that writes `SAVE_SH` into the folder `$d`.
pub fn install() -> String {
    format!(
        "cat > \"$d/progress-picture.sh.tmp\" <<'YOKE_PICTURE' || exit 1\n{SAVE_SH}YOKE_PICTURE\nmv -f \"$d/progress-picture.sh.tmp\" \"$d/progress-picture.sh\" || exit 1\n"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    const JPEG: &str = "/9j/4AAQ";

    fn none() -> BTreeMap<String, String> {
        BTreeMap::new()
    }

    #[test]
    fn a_picture_is_an_agents_words_and_a_jpeg_and_nothing_else_is_shown() {
        let got = picture("atlas:1700-9", &format!("The new Board \n{JPEG}"), &none()).unwrap();
        assert_eq!((got.agent.as_str(), got.at), ("atlas", 1_700_000));
        assert_eq!(
            got.new,
            Some(Content {
                words: "The new Board".into(),
                image: "data:image/jpeg;base64,/9j/4AAQ".into()
            })
        );
        for (head, body) in [
            ("../atlas:1700-9", format!("x\n{JPEG}")),
            ("atlas:soon", format!("x\n{JPEG}")),
            ("atlas:1700-9", "x\nPHN2Zz4=".to_string()),
            ("atlas:1700-9", format!("x\n{JPEG}\" onerror=\"x")),
            ("atlas:1700-9", "no picture".to_string()),
        ] {
            assert_eq!(picture(head, &body, &none()), None, "{head} {body}");
        }
        let long = picture(
            "atlas:1700-9",
            &format!("{}\n{JPEG}", "é".repeat(300)),
            &none(),
        );
        assert_eq!(long.unwrap().new.unwrap().words.chars().count(), 200);
    }

    #[test]
    fn a_picture_the_caller_has_comes_without_its_content() {
        let have = BTreeMap::from([("atlas".to_string(), "1700-9".to_string())]);
        assert_eq!(picture("atlas:1700-9", "", &have).unwrap().new, None);
        assert!(picture("atlas:1800-9", &format!("x\n{JPEG}"), &have)
            .unwrap()
            .new
            .is_some());
    }

    #[test]
    fn a_hosts_answer_shows_only_jpegs_it_carries() {
        let sent = |agent: &str, image: &str| Picture {
            agent: agent.into(),
            stamp: "1700-9".into(),
            at: 5,
            new: Some(Content {
                words: "é".repeat(300),
                image: image.into(),
            }),
        };
        let good = format!("data:image/jpeg;base64,{JPEG}");
        let all = [
            sent("atlas", &good),
            sent("birch", "https://example.com/seen.jpg"),
            sent("cedar", "data:image/svg+xml;base64,PHN2Zz4="),
            sent("../dove", &good),
        ];
        let got = from_host(&serde_json::to_vec(&all).unwrap()).unwrap();
        assert_eq!(got.len(), 1);
        assert_eq!((got[0].agent.as_str(), got[0].at), ("atlas", 1_700_000));
        let new = got[0].new.as_ref().unwrap();
        assert_eq!((new.words.chars().count(), &new.image), (200, &good));
        assert_eq!(from_host(b"{}"), None);
    }

    /// `pull_next` puts the step inside a double-quoted shell string.
    #[test]
    fn the_step_is_safe_inside_double_quotes() {
        assert!(!STEP.contains(['"', '$', '`', '\\', '\n']), "{STEP}");
    }

    #[cfg(target_os = "macos")]
    mod on_a_mac {
        use super::*;
        use std::path::Path;
        use std::process::Command;

        /// Runs `script` in `home` as agent `me` of swarm `yoke`: its exit code and what it printed.
        fn sh(home: &Path, me: &str, script: &str) -> (i32, String) {
            let out = Command::new("/bin/sh")
                .args(["-c", script])
                .env("HOME", home)
                .env("KITCHEN_AGENT", me)
                .env("KITCHEN_NAME", "yoke")
                .output()
                .unwrap();
            (
                out.status.code().unwrap(),
                String::from_utf8(out.stdout).unwrap() + &String::from_utf8(out.stderr).unwrap(),
            )
        }

        /// A plain picture file, as BMP: the smallest format to write by hand.
        fn bitmap(path: &Path, w: u32, h: u32) {
            let row = (w * 3).div_ceil(4) * 4;
            let mut f = b"BM".to_vec();
            for n in [
                54 + row * h,
                0,
                54,
                40,
                w,
                h,
                1 | 24 << 16,
                0,
                row * h,
                0,
                0,
                0,
                0,
            ] {
                f.extend(n.to_le_bytes());
            }
            f.resize((54 + row * h) as usize, 90);
            std::fs::write(path, f).unwrap();
        }

        fn width(home: &Path, c: &Content) -> String {
            let jpeg = base64::engine::general_purpose::STANDARD
                .decode(c.image.strip_prefix("data:image/jpeg;base64,").unwrap())
                .unwrap();
            let f = home.join("back.jpg");
            std::fs::write(&f, jpeg).unwrap();
            let (_, out) = sh(home, "x", &format!("sips -g pixelWidth '{}'", f.display()));
            out.rsplit(' ').next().unwrap().trim().to_string()
        }

        #[test]
        fn a_picture_an_agent_saves_is_read_back_small_and_the_next_replaces_it() {
            let rig = crate::bridge::tests::Rig::new();
            let p = rig.project("local", "yoke", "/work/yoke");
            let h = rig.dir.path();
            assert_eq!(latest(&rig.bridge, &p, &none(), None).unwrap(), []);
            assert_eq!(
                sh(
                    h,
                    "atlas",
                    &format!(
                        "d=\"$HOME/.yoke/keep-busy\"; mkdir -p \"$d\"\n{}",
                        install()
                    )
                )
                .0,
                0
            );
            bitmap(&h.join("my big.bmp"), 2000, 1000);
            bitmap(&h.join("small.bmp"), 100, 50);
            let save = |me: &str, args: &str| {
                sh(
                    h,
                    me,
                    &format!("cd \"$HOME\" && sh ~/.yoke/keep-busy/progress-picture.sh {args}"),
                )
            };
            assert_eq!(
                save("atlas", "'my big.bmp' 'The \"new\" Board: $5\nnow'"),
                (
                    0,
                    "Saved: Yoke shows it as atlas's latest picture.\n".into()
                )
            );
            assert_eq!(save("birch", "small.bmp Icons, drawn again").0, 0);

            let read =
                |have: &BTreeMap<String, String>| latest(&rig.bridge, &p, have, None).unwrap();
            let first = read(&none());
            let names: Vec<&str> = first.iter().map(|p| p.agent.as_str()).collect();
            assert_eq!(names, ["atlas", "birch"]);
            let (big, small) = (
                first[0].new.as_ref().unwrap(),
                first[1].new.as_ref().unwrap(),
            );
            assert_eq!(big.words, "The \"new\" Board: $5 now");
            assert_eq!(small.words, "Icons, drawn again");
            assert_eq!(
                (width(h, big), width(h, small)),
                ("960".into(), "100".into())
            );

            let mut have: BTreeMap<_, _> = first
                .iter()
                .map(|p| (p.agent.clone(), p.stamp.clone()))
                .collect();
            assert!(read(&have).iter().all(|p| p.new.is_none()));
            // A stamp or a name that isn't one never reaches the shell, and hides nothing.
            have.insert("$(touch pwned)".into(), "1-1".into());
            have.insert("cedar".into(), "* x".into());
            assert_eq!(read(&have).len(), 2);
            assert_eq!(save("birch", "small.bmp Second try").0, 0);
            let next = read(&have);
            assert_eq!(next[0].new, None);
            assert_eq!(next[1].new.as_ref().unwrap().words, "Second try");
            // Nothing is left behind but one file for each agent.
            let left = std::fs::read_dir(h.join(".yoke/progress/yoke"))
                .unwrap()
                .count();
            assert_eq!(left, 2);
            for name in ["../yoke", ".hidden"] {
                let elsewhere = rig.project("local", name, "/work/other");
                assert!(
                    latest(&rig.bridge, &elsewhere, &none(), None).is_err(),
                    "{name}"
                );
            }
        }

        /// What doesn't fit in one read comes with the next, which asks only for what is missing.
        #[test]
        fn one_read_sends_so_many_bytes_and_the_next_the_rest() {
            let rig = crate::bridge::tests::Rig::new();
            let p = rig.project("local", "yoke", "/work/yoke");
            let d = rig.dir.path().join(".yoke/progress/yoke");
            std::fs::create_dir_all(&d).unwrap();
            let big = format!("Big\n{JPEG}{}", "A".repeat(1_900_000));
            for n in 0..6 {
                std::fs::write(d.join(format!("a{n}.picture")), &big).unwrap();
            }
            let first = latest(&rig.bridge, &p, &none(), None).unwrap();
            let names: Vec<&str> = first.iter().map(|p| p.agent.as_str()).collect();
            assert_eq!(names, ["a0", "a1", "a2", "a3"]);
            let have = first
                .iter()
                .map(|p| (p.agent.clone(), p.stamp.clone()))
                .collect();
            let next = latest(&rig.bridge, &p, &have, None).unwrap();
            let new: Vec<bool> = next.iter().map(|p| p.new.is_some()).collect();
            assert_eq!(new, [false, false, false, false, true, true]);
        }

        #[test]
        fn a_file_that_is_no_picture_keeps_the_last_one() {
            let home = tempfile::tempdir().unwrap();
            let h = home.path();
            let script = |args: &str| format!("cd \"$HOME\"; set -- {args}\n{SAVE_SH}");
            bitmap(&h.join("a.bmp"), 20, 10);
            std::fs::write(h.join("notes.txt"), "hello").unwrap();
            assert_eq!(sh(h, "atlas", &script("a.bmp First")).0, 0);
            let kept = h.join(".yoke/progress/yoke/atlas.picture");
            let before = std::fs::read(&kept).unwrap();
            let (code, out) = sh(h, "atlas", &script("notes.txt Second"));
            assert_eq!(
                (code, out.as_str()),
                (1, "Can't read notes.txt as a picture.\n")
            );
            assert_ne!(sh(h, "atlas", &script("gone.bmp Third")).0, 0);
            assert_eq!(std::fs::read(&kept).unwrap(), before);
            assert_eq!(sh(h, "../x", &script("a.bmp Fourth")).0, 2);
        }
    }
}
