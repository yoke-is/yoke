//! Words in a recorded voice note, decoded on this Mac with the same speech model talk-to-type
//! uses. The window sends the note in pieces of 16 kHz mono 16-bit PCM; nothing leaves the Mac.

use super::{engine, model, transcribe};
use base64::Engine as _;

/// The longest piece one call takes. The window cuts a note into pieces of about 20 s.
pub const PIECE_MAX_SECONDS: usize = 60;

/// The samples in `pcm`, base64 of little-endian 16-bit mono PCM at 16 kHz, as -1.0..1.0.
pub fn samples(pcm: &str) -> Result<Vec<f32>, String> {
    let most = PIECE_MAX_SECONDS * transcribe::SAMPLE_RATE as usize * 2;
    // Refused before decoding, so an oversize piece is never held twice.
    if pcm.len() > most.div_ceil(3) * 4 {
        return Err("That piece of the recording is too long.".into());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(pcm)
        .map_err(|_| "That recording couldn't be read.".to_string())?;
    if bytes.len() % 2 != 0 {
        return Err("That recording couldn't be read.".into());
    }
    if bytes.len() > most {
        return Err("That piece of the recording is too long.".into());
    }
    Ok(bytes
        .as_chunks::<2>()
        .0
        .iter()
        .map(|b| f32::from(i16::from_le_bytes(*b)) / 32768.0)
        .collect())
}

/// The words in `samples`: each stretch of speech the voice detector finds, decoded and joined.
pub fn words(segments: Vec<Vec<f32>>, decode: impl Fn(&[f32]) -> String) -> String {
    segments
        .iter()
        .map(|s| decode(s).trim().to_string())
        .filter(|w| !w.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

/// Transcribe one piece. Needs the speech model on disk already: a voice note never starts the
/// download, which talk-to-type's setup does with the person watching.
pub fn transcribe_piece(pcm: &str) -> Result<String, (&'static str, String)> {
    let samples = samples(pcm).map_err(|m| ("invalid", m))?;
    let root = model::default_root();
    if !model::is_ready(&root) {
        return Err((
            "model",
            "Yoke's speech model isn't on this Mac yet. To get it, choose \"to talk\" under the chat's message box.".into(),
        ));
    }
    let (paths, decoder) = engine::prepare(&root, &|_| {}).map_err(|m| ("model", m.to_string()))?;
    let mut vad =
        transcribe::VadSession::new(&paths).map_err(|m| ("model", model::cant_open(m)))?;
    let mut segments = vad.accept(&samples);
    segments.extend(vad.finalize());
    Ok(words(segments, |s| decoder.transcribe(s)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pcm(values: &[i16]) -> String {
        let bytes: Vec<u8> = values.iter().flat_map(|v| v.to_le_bytes()).collect();
        base64::engine::general_purpose::STANDARD.encode(bytes)
    }

    #[test]
    fn pcm_reads_as_samples_between_minus_one_and_one() {
        assert_eq!(
            samples(&pcm(&[0, 16384, -32768])).unwrap(),
            vec![0.0, 0.5, -1.0]
        );
    }

    #[test]
    fn a_piece_that_isnt_whole_samples_or_is_too_long_is_refused() {
        let odd = base64::engine::general_purpose::STANDARD.encode([1u8, 2, 3]);
        assert_eq!(
            samples(&odd).unwrap_err(),
            "That recording couldn't be read."
        );
        assert_eq!(
            samples("not base64!").unwrap_err(),
            "That recording couldn't be read."
        );
        // Too long is said before the text is decoded: this isn't base64 either.
        assert_eq!(
            samples(&"!".repeat(3_000_000)).unwrap_err(),
            "That piece of the recording is too long."
        );
        let over = vec![0i16; 60 * 16_000 + 1];
        assert_eq!(
            samples(&pcm(&over)).unwrap_err(),
            "That piece of the recording is too long."
        );
        assert_eq!(
            samples(&pcm(&vec![0i16; 60 * 16_000])).unwrap().len(),
            960_000
        );
    }

    #[test]
    fn the_words_of_each_stretch_of_speech_are_joined_skipping_silent_ones() {
        let segments = vec![vec![1.0], vec![2.0], vec![3.0]];
        let said = |s: &[f32]| match s[0] as i32 {
            1 => " I need support ".to_string(),
            2 => "  ".to_string(),
            _ => "for my agents.".to_string(),
        };
        assert_eq!(words(segments, said), "I need support for my agents.");
    }
}
