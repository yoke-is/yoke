//! What the person is asked before a running Concierge's autonomy is raised: which one it is, by its
//! project's name and id and its full folder path, each so that it can only be read as what it is.

use super::agents::{self, Agent};
use super::confirm::Confirm;
use crate::risk::Autonomy;
use std::path::Path;
use unicode_normalization::UnicodeNormalization;

/// The most characters of a project's name shown; its id beside it is always whole.
const NAME_SHOWN: usize = 60;
/// The most characters a folder's path may take to show. It is never cut, since its end is what
/// tells two folders apart, and macOS's window has room for only so much.
const FOLDER_SHOWN: usize = 200;

pub(super) const FOLDER_TOO_LONG: &str =
    "The path of this agent's folder is too long to show in full when \
    Yoke asks you to confirm. Start it again in a folder with a shorter path.";
pub(super) const CHANGED: &str =
    "This agent's project or folder changed while you were asked, so its level stays. Try again.";

/// Ask the person to let `a` act at `to`. `app` is the app's data folder. A yes counts only while the
/// project and folder are still the ones it named.
pub fn ask(confirm: &dyn Confirm, app: &Path, a: &Agent, to: Autonomy) -> Result<(), String> {
    let place = agents::real_folder(&a.folder)?;
    // The folder was a real path when the agent started: one that is a link now isn't it.
    if place.path != a.folder {
        return Err(CHANGED.into());
    }
    let name = project_name(app, &a.project);
    let reason = reason(a, to, name.as_deref())?;
    #[cfg(test)]
    ASKED.lock().unwrap().push(reason.clone());
    confirm.confirm(&reason)?;
    if agents::folder_stays(&place).is_err() || project_name(app, &a.project) != name {
        return Err(CHANGED.into());
    }
    Ok(())
}

/// Every question [`ask`] asked in this test run.
#[cfg(test)]
pub static ASKED: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());

/// What the prompt says after "Yoke wants to". A project the app doesn't list has only its id.
pub(super) fn reason(a: &Agent, to: Autonomy, name: Option<&str>) -> Result<String, String> {
    let folder = quoted(&a.folder, usize::MAX);
    if folder.chars().count() > FOLDER_SHOWN {
        return Err(FOLDER_TOO_LONG.into());
    }
    let project = match name {
        Some(name) => format!("{} ({})", quoted(name, NAME_SHOWN), a.project),
        None => a.project.clone(),
    };
    Ok(format!(
        "let {} act at {}, with less asking you first, in project {project}, folder {folder}",
        a.name,
        to.name()
    ))
}

/// `text` in curly quotes, cut to `most` characters as shown. Only what [`script`] knows is shown as
/// it is; the rest is written out (`\u{202e}`), so nothing can end the quotes, hide, or move the text
/// around it. A space that wouldn't be seen, at an end, by a slash or by another space, shows as
/// `\u{2423}`. An accent stored on its own is joined to its letter first: a Mac's disk takes both for
/// one name.
fn quoted(text: &str, most: usize) -> String {
    let text: String = text.nfc().collect();
    let (mut out, mut shown, mut before) = (String::from("\u{201c}"), 0, ' ');
    let mut chars = text.chars();
    for word in text.split_inclusive([' ', '/']) {
        // In a word of more than one kind, a letter that isn't Latin can pass for one that is, a
        // digit or a slash (`a\u{30ce}b`). What `script` doesn't know counts as a kind too: it is
        // written out, and the letter stays beside it.
        let mut kinds: Vec<_> = word.trim_end_matches(' ').chars().map(script).collect();
        kinds.retain(|s| *s != Some(Script::Punctuation));
        let mixed = kinds.windows(2).any(|two| two[0] != two[1]);
        for c in word.chars() {
            chars.next();
            let after = chars.clone().next().unwrap_or(' ');
            let unseen = [before, after].iter().any(|c| matches!(c, ' ' | '/'));
            // Two apostrophes look like the end of the quotes; these letters are drawn with one.
            let twice = matches!(c, '\'' | '\u{2019}')
                && matches!(before, '\'' | '\u{2019}' | 'ď' | 'Ľ' | 'ľ' | 'ť');
            let plain = match script(c) {
                None => false,
                Some(Script::Latin | Script::Digit) => true,
                Some(Script::Punctuation) => !twice,
                Some(Script::Greek | Script::Cyrillic | Script::EastAsian) => !mixed,
            };
            let written = match c {
                ' ' if unseen => "\u{2423}".to_string(),
                '\\' | '\n' | '\t' | '\r' => c.escape_default().to_string(),
                _ if plain || c == ' ' => c.to_string(),
                _ => c.escape_unicode().to_string(),
            };
            shown += written.chars().count();
            if shown > most {
                return out + "\u{2026}\u{201d}";
            }
            out.push_str(&written);
            before = c;
        }
    }
    out + "\u{201d}"
}

#[derive(Clone, Copy, PartialEq)]
enum Script {
    Latin,
    Greek,
    Cyrillic,
    EastAsian,
    Digit,
    Punctuation,
}

/// The script of a character that is always seen, keeps its place and can't be taken for a
/// quotation mark; none for any other. A list of what to show, since any list of what to hide
/// misses some. Emoji and letters written right to left aren't on it: some emoji have no picture
/// or vanish into the one before, and a line that wraps can put such letters out of order.
fn script(c: char) -> Option<Script> {
    match c {
        '"' | '\\' | '\u{149}' => None,
        'a'..='z' | 'A'..='Z' => Some(Script::Latin),
        '0'..='9' => Some(Script::Digit),
        '!'..='~' | '\u{2019}' => Some(Script::Punctuation),
        '\u{c0}'..='\u{17f}'
        | '\u{1a0}'
        | '\u{1a1}'
        | '\u{1af}'
        | '\u{1b0}'
        | '\u{218}'..='\u{21b}'
        | '\u{1ea0}'..='\u{1ef9}' => c.is_alphabetic().then_some(Script::Latin),
        '\u{386}'..='\u{3ce}' => c.is_alphabetic().then_some(Script::Greek),
        '\u{400}'..='\u{45f}' | '\u{490}' | '\u{491}' => Some(Script::Cyrillic),
        // Kana, Chinese characters, Hangul.
        '\u{3041}'..='\u{3096}'
        | '\u{30a1}'..='\u{30fa}'
        | '\u{30fc}'
        | '\u{4e00}'..='\u{9fff}'
        | '\u{ac00}'..='\u{d7a3}' => Some(Script::EastAsian),
        _ => None,
    }
}

/// The name the app shows for `project`, none when it has none there or the app's list can't be
/// read. Any program of this account could put a pipe or an endless file in the list's place, so the
/// read never waits and stops at a sensible size.
pub(super) fn project_name(app: &Path, project: &str) -> Option<String> {
    #[derive(serde::Deserialize)]
    struct Listed {
        projects: Vec<Project>,
    }
    #[derive(serde::Deserialize)]
    struct Project {
        id: String,
        name: String,
    }
    let bytes = crate::sketch_history::read_capped(&app.join("projects.json"), 8 << 20).ok()?;
    let listed: Listed = serde_json::from_slice(&bytes).ok()?;
    let name = (listed.projects.into_iter())
        .find(|p| p.id == project)?
        .name;
    (!name.trim().is_empty()).then_some(name)
}
