//! Read a chat into Memory through the real Sparkle API, as the app's Memory tab does, and
//! print what Sparkle found. It keeps what it reads in a throwaway data folder, never the app's.
//!
//! Usage: YOKE_SPARKLE_KEY=spk_test_… yoke-memory [--thread FILE.jsonl] [--title NAME]
//! Without `--thread` it sends a short built-in planning chat. With it, that thread file's chat
//! goes to Sparkle, which keeps what it is sent. Only test keys are taken: a test key is never
//! billed.

use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};
use yoke_lib::chat::{Author, Event};
use yoke_lib::sparkle;
use yoke_lib::store::new_id;

/// The Mac's own person, as the chat names them.
const HOST: &str = "Host";

fn main() {
    let (mut thread, mut title) = (None, "Memory check".to_string());
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        match a.as_str() {
            "--thread" => {
                thread = Some(PathBuf::from(
                    args.next().unwrap_or_else(|| fail("--thread FILE.jsonl")),
                ))
            }
            "--title" => title = args.next().unwrap_or_else(|| fail("--title NAME")),
            _ => fail("usage: YOKE_SPARKLE_KEY=spk_test_… yoke-memory [--thread FILE.jsonl] [--title NAME]"),
        }
    }
    // Trimmed as Settings trims a pasted key.
    let key = std::env::var("YOKE_SPARKLE_KEY")
        .unwrap_or_default()
        .trim()
        .to_string();
    if !key.starts_with("spk_test_") {
        fail("set YOKE_SPARKLE_KEY to a Sparkle test key (spk_test_…)");
    }
    let events = match &thread {
        Some(path) => {
            let text = std::fs::read_to_string(path)
                .unwrap_or_else(|e| fail(&format!("{}: {e}", path.display())));
            let lines: Vec<&str> = text.lines().filter(|l| !l.trim().is_empty()).collect();
            let events: Vec<Event> = lines
                .iter()
                .filter_map(|l| serde_json::from_str(l).ok())
                .collect();
            if events.is_empty() {
                fail(&format!("{}: no chat events in it", path.display()));
            }
            if events.len() < lines.len() {
                eprintln!(
                    "yoke-memory: skipped {} lines that aren't chat events",
                    lines.len() - events.len()
                );
            }
            events
        }
        None => sample(),
    };
    let dir = std::env::temp_dir().join(format!("yoke-memory-{}", new_id()));
    std::fs::create_dir_all(&dir).unwrap_or_else(|e| fail(&e.to_string()));
    let project = new_id();
    let (turns, _) = sparkle::turns(&events, HOST);
    println!("project {project}: {} turns sent to Sparkle", turns.len());
    let read = sparkle::read(
        &sparkle::Http::new(key),
        &dir,
        &project,
        &title,
        &events,
        HOST,
        sparkle::WAIT,
        &|| true,
    );
    let _ = std::fs::remove_dir_all(&dir);
    let read = read.unwrap_or_else(|e| fail(&e));
    let still = if read.reading {
        " (Sparkle is still reading)"
    } else {
        ""
    };
    println!("{} moments{still}", read.moments.len());
    for m in &read.moments {
        let by = m.human.as_deref().unwrap_or("(no human)");
        let what = m.title.as_deref().unwrap_or(&m.text);
        println!(
            "- {:<11} {what} | {} | {by} | msg {}",
            m.kind,
            m.speaker.name,
            m.message.as_deref().unwrap_or("-")
        );
    }
}

/// A short planning chat between two people and the project's chief of staff, with a decision,
/// something to remember and work handed out.
fn sample() -> Vec<Event> {
    let start = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
        .saturating_sub(3_600_000);
    let lena = Author::guest("mbr_lena", "Lena Ortiz");
    let host = Author::default();
    let lines: [(&Author, &str, &str); 4] = [
        (&host, "We're going with Postgres for the job queue, not Redis. Decided.", "Noted: the job queue moves to Postgres. I'll file it as a task."),
        (&lena, "Please remember that the staging database resets every Sunday night, so don't schedule migrations then.", "Saved as mem:staging-resets-sunday."),
        (&host, "Lena, can you write the migration plan by Thursday? And I'll review the queue schema tomorrow.", "Filed: migration plan (Lena, due Thursday) and schema review (you, tomorrow)."),
        (&lena, "Yes, I'll have the migration plan done by Thursday.", "Great, I've put it on the board."),
    ];
    let mut out = Vec::new();
    for (i, (author, said, answer)) in lines.iter().enumerate() {
        let at = start + i as u64 * 300_000;
        let id = new_id();
        out.push(Event::Sent {
            source: None,
            ticket: None,
            group_id: None,
            unwatched: false,
            id: id.clone(),
            at,
            text: (*said).to_string(),
            to: "memory-check".into(),
            label: "AD".into(),
            cook: None,
            context: None,
            author: (*author).clone(),
        });
        out.push(Event::Reply {
            id,
            at: at + 60_000,
            file: format!("reply-{i}.md"),
            seq: None,
            from: None,
            is_final: true,
            text: (*answer).to_string(),
        });
    }
    out
}

fn fail(why: &str) -> ! {
    eprintln!("yoke-memory: {why}");
    std::process::exit(1)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_sample_chat_becomes_turns_from_both_people_and_the_agent() {
        let (turns, origins) = sparkle::turns(&sample(), HOST);
        assert_eq!(turns.len(), 8);
        let speakers: std::collections::BTreeSet<&str> =
            turns.iter().map(|t| t.speaker.as_str()).collect();
        assert!(speakers.contains("person:Host"), "{speakers:?}");
        assert!(speakers.contains("person:Lena Ortiz"), "{speakers:?}");
        assert!(
            speakers.iter().any(|s| s.starts_with("agent:")),
            "{speakers:?}"
        );
        assert_eq!(origins.len(), 8);
    }
}
