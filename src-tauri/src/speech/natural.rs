//! Authenticated relay transport for one prepared paragraph. Only typed audio and timing
//! fields cross IPC; provider error responses and the Clerk token stay in the core.

use serde::{Deserialize, Serialize};

#[cfg(target_os = "macos")]
const VOICE: &str = "natural-us-c";
#[cfg(target_os = "macos")]
const MAX_RESPONSE: usize = 32 * 1024 * 1024;
#[cfg(target_os = "macos")]
const MAX_ERROR: usize = 4 * 1024;

#[derive(Deserialize, Serialize)]
pub(super) struct Word {
    start_ms: u32,
    end_ms: u32,
    text_start: usize,
    text_end: usize,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Event {
    Audio { mp3_b64: String },
    Words { words: Vec<Word> },
    Done { chars_billed: u32 },
}

#[derive(Serialize)]
pub(super) struct Clip {
    mp3_b64: String,
    words: Vec<Word>,
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub(super) enum Reply {
    Audio { clips: Vec<Clip> },
    Partial { clips: Vec<Clip> },
    Fallback,
    PaidFallback,
    NoCredits,
    Unavailable,
}

#[cfg(target_os = "macos")]
pub(super) async fn synthesize(text: &str, allowed: &impl Fn() -> bool) -> Reply {
    if let Some(refusal) = preflight(text, allowed) {
        return refusal;
    }
    let base = crate::relay::base();
    // Replies can only go to Yoke's own relay, even on a Mac with a custom room relay.
    if ![crate::relay::STAGING_RELAY, crate::relay::PRODUCTION_RELAY]
        .contains(&base.trim_end_matches('/'))
    {
        return Reply::Fallback;
    }
    let Ok(url) = crate::ai::endpoint_for(&base, "/api/speech") else {
        return Reply::Fallback;
    };
    let server = base.clone();
    let Ok(Ok(token)) =
        // one-shot: fetches the Clerk token for this synthesis request
        tauri::async_runtime::spawn_blocking(move || crate::relay::clerk_token()(&server)).await
    else {
        return Reply::Fallback;
    };
    if !allowed() {
        return Reply::Unavailable;
    }
    // This future is aborted by Speech::stop, which drops the request or response body.
    let Ok(client) = client() else {
        return Reply::Fallback;
    };
    let body =
        serde_json::json!({ "operation": crate::store::new_id(), "voice": VOICE, "text": text });
    let Ok(mut response) = client
        .post(&url)
        .bearer_auth(token)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(body.to_string())
        .send()
        .await
    else {
        // An interrupted answer does not establish whether the operation was charged.
        return Reply::Unavailable;
    };
    let status = response.status().as_u16();
    if status != 200 {
        let (body, finished) = read_body(&mut response, MAX_ERROR).await;
        let code = finished
            .then(|| serde_json::from_slice::<serde_json::Value>(&body).ok())
            .flatten();
        return refusal(
            status,
            code.as_ref().and_then(|json| json["error"].as_str()),
        );
    }
    let (body, finished) = read_body(&mut response, MAX_RESPONSE).await;
    read_clips(&body, text.encode_utf16().count(), finished)
}

#[cfg(target_os = "macos")]
pub(super) fn client() -> reqwest::Result<reqwest::Client> {
    // Use the same TLS provider already bundled for the app updater.
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        #[allow(deprecated)]
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
    reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(55))
        .redirect(reqwest::redirect::Policy::none())
        .build()
}

fn preflight(text: &str, allowed: &impl Fn() -> bool) -> Option<Reply> {
    if !allowed() {
        return Some(Reply::Unavailable);
    }
    (text.trim().is_empty() || text.chars().count() > 1_000 || crate::secrets::redact(text) != text)
        .then_some(Reply::Fallback)
}

fn refusal(status: u16, code: Option<&str>) -> Reply {
    // Nothing was charged; the Mac's own charge gets the same refusal and says what to do.
    if crate::ai::needs_verified_email(status, code) {
        return Reply::Fallback;
    }
    match (status, code) {
        (402, _) => Reply::NoCredits,
        (401, Some("unauthorized"))
        | (404, Some("not_found"))
        | (429, Some("rate_limited" | "daily_limit" | "monthly_limit" | "speech_busy"))
        | (502 | 503, Some("speech_unavailable")) => Reply::Fallback,
        _ => Reply::Unavailable,
    }
}

#[cfg(target_os = "macos")]
async fn read_body(response: &mut reqwest::Response, limit: usize) -> (Vec<u8>, bool) {
    let mut body = Vec::new();
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) => {
                let remaining = limit - body.len();
                body.extend_from_slice(&chunk[..chunk.len().min(remaining)]);
                if chunk.len() > remaining {
                    return (body, false);
                }
            }
            Ok(None) => return (body, true),
            Err(_) => return (body, false),
        }
    }
}

fn read_clips(body: &[u8], text_len: usize, finished: bool) -> Reply {
    let mut clips = Vec::new();
    let mut audio = None;
    let mut text_end = 0;
    let mut done = false;
    let mut clean = true;
    for line in body.split_inclusive(|byte| *byte == b'\n') {
        if done || !line.ends_with(b"\n") {
            clean = false;
            break;
        }
        match serde_json::from_slice(line) {
            Ok(Event::Audio { mp3_b64 }) if audio.is_none() && !mp3_b64.is_empty() => {
                audio = Some(mp3_b64);
            }
            Ok(Event::Words { words }) if !words.is_empty() && audio.is_some() => {
                let mut time_end = 0;
                clean = words.iter().all(|word| {
                    if word.start_ms < time_end
                        || word.end_ms <= word.start_ms
                        || word.text_start < text_end
                        || word.text_end <= word.text_start
                        || word.text_end > text_len
                    {
                        return false;
                    }
                    time_end = word.end_ms;
                    text_end = word.text_end;
                    true
                });
                if !clean {
                    break;
                }
                if let Some(mp3_b64) = audio.take() {
                    clips.push(Clip { mp3_b64, words });
                }
            }
            Ok(Event::Done { chars_billed })
                if chars_billed > 0 && audio.is_none() && !clips.is_empty() =>
            {
                done = true;
            }
            _ => {
                clean = false;
                break;
            }
        }
    }
    if clips.is_empty() {
        Reply::Unavailable
    } else if finished && clean && done {
        Reply::Audio { clips }
    } else {
        Reply::Partial { clips }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const CLIP: &str = concat!(
        "{\"type\":\"audio\",\"mp3_b64\":\"YQ==\"}\n",
        "{\"type\":\"words\",\"words\":[{\"start_ms\":0,\"end_ms\":200,\"text_start\":0,\"text_end\":2}]}\n",
    );

    #[test]
    fn gates_and_local_screening_run_before_relay_access() {
        assert!(matches!(
            preflight("Hello", &|| false),
            Some(Reply::Unavailable)
        ));
        let secret = ["ghp_", "NON_SECRET_TEST_VALUE_123"].concat();
        assert!(matches!(
            preflight(&secret, &|| true),
            Some(Reply::Fallback)
        ));
        assert!(preflight("Hello", &|| true).is_none());
    }

    #[test]
    fn keeps_complete_pairs_on_truncation_without_accepting_an_unaligned_clip() {
        let complete = format!("{CLIP}{{\"type\":\"done\",\"chars_billed\":17}}\n");
        let Reply::Audio { clips } = read_clips(complete.as_bytes(), 2, true) else {
            panic!("expected a complete paragraph");
        };
        assert_eq!(clips.len(), 1);
        assert_eq!(clips[0].words[0].end_ms, 200);
        for (body, finished) in [
            (CLIP.to_string(), true),
            (CLIP.to_string(), false),
            (
                format!("{CLIP}{{\"type\":\"audio\",\"mp3_b64\":\"YQ==\"}}\n{{\"type\":\"words\""),
                true,
            ),
        ] {
            let Reply::Partial { clips } = read_clips(body.as_bytes(), 2, finished) else {
                panic!("expected the paid clip before the cutoff");
            };
            assert_eq!(clips.len(), 1);
        }
        assert!(matches!(
            read_clips(complete.as_bytes(), 1, true),
            Reply::Unavailable
        ));
    }

    #[test]
    fn classifies_only_confirmed_refusals_as_safe_for_mac_billing() {
        assert!(matches!(
            refusal(502, Some("speech_unavailable")),
            Reply::Fallback
        ));
        assert!(matches!(
            refusal(409, Some("verified_email_required")),
            Reply::Fallback
        ));
        assert!(matches!(refusal(502, None), Reply::Unavailable));
        assert!(matches!(
            refusal(402, Some("insufficient_credits")),
            Reply::NoCredits
        ));
        assert!(matches!(
            refusal(409, Some("operation_closed")),
            Reply::Unavailable
        ));
    }
}
