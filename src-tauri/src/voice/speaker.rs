//! Speaker verification: is this segment the owner's voice?
//!
//! The owner records a short sample once (Settings > Your voice). Its speaker embedding (CAM++,
//! trained on VoxCeleb, from 3D-Speaker via sherpa-onnx's release, Apache-2.0) is kept in
//! `voiceprint.json` in Yoke's data folder. Each closed speech segment is embedded the same way and
//! scored by cosine similarity; the UI holds segments that score below their
//! [`match_threshold`].
//!
//! Nothing runs until a voiceprint exists: the model is downloaded at enrollment, and loaded the
//! first time a segment needs scoring.

use super::model;
use super::transcribe::{cached_or_build, SAMPLE_RATE};
use crate::pinned::{self, Pinned};
use serde::{Deserialize, Serialize};
use sherpa_onnx::{SpeakerEmbeddingExtractor, SpeakerEmbeddingExtractorConfig};
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

/// The address names a commit, so what it serves can't change.
pub(crate) const MODEL_URL: &str = "https://huggingface.co/csukuangfj/speaker-embedding-models/resolve/7829dca2f727a909e19d85983779c16db91a8f98";

/// Published 2024-01 by sherpa-onnx's author (checked 2026-12-28).
pub const MODEL: Pinned = Pinned {
    name: "3dspeaker_speech_campplus_sv_en_voxceleb_16k.onnx",
    size: 29_596_979,
    sha256: "98daf9bcf1c8abf3db374fec4c27a5eda7c58705bb3f180d057b085a72a88bb5",
};

pub const FILE: &str = "voiceprint.json";

/// Cosine similarity at or above which a segment of 2 s or more counts as the owner's. On
/// LibriSpeech dev-clean-2 (26 speakers) with simulated room echo and noise, it refused 2.5% of
/// the speaker's own 2 s clips and none of their 6 s ones, and passed 0.5-1% of other speakers'.
/// Over two weeks of one owner's laptop mic, segments of 5 or more words scored 32 or less, or
/// 45 or more (x100), with nothing between.
pub const MATCH_THRESHOLD: f32 = 0.45;

/// The same for a segment under [`SHORT_SAMPLES`]. The less speech there is, the lower everyone
/// scores: at 0.45 the simulated room refused 14% of the speaker's own 1 s clips. This refuses 8%
/// and passes 0.5-1.3% of other speakers' clips, about what [`MATCH_THRESHOLD`] passes at 6 s.
pub const SHORT_MATCH_THRESHOLD: f32 = 0.40;

/// Segments shorter than this are held to [`SHORT_MATCH_THRESHOLD`].
const SHORT_SAMPLES: usize = SAMPLE_RATE as usize * 2;

/// Shorter segments embed too noisily to judge ("yes", "mm-hmm"); they pass unjudged, and the
/// UI's short-draft rules decide them.
pub const MIN_JUDGE_SAMPLES: usize = SAMPLE_RATE as usize;

/// Scored at most this much of a segment (its end), which bounds the work on a long segment.
const MAX_JUDGE_SAMPLES: usize = SAMPLE_RATE as usize * 6;

/// The lowest cosine allowed between a window of an enrollment recording (2 s or more) and the
/// rest of it. Below it, the recording holds more than one voice (or mostly noise), and its mean
/// would match neither. On sherpa-onnx's sample speakers, single clips scored 0.51 or more and
/// two speakers' clips together 0.43 or less. A voice change inside one 6 s window blends into
/// it and usually isn't caught.
pub const MIN_WINDOW_AGREEMENT: f32 = 0.45;

/// Windows shorter than this are too noisy to call out as another voice.
const MIN_AGREEMENT_SAMPLES: usize = SAMPLE_RATE as usize * 2;

const CANT_MAKE: &str = "Yoke couldn't make a voiceprint from that recording. Try again.";

/// The lowest cosine between a window and the rest of the recording (the weighted sum of the
/// other windows): a second voice shows as a window unlike the others. Windows of 2 s or more
/// are checked, or every window when none is that long. None when there is only one window.
fn least_agreement(embeddings: &[(Vec<f32>, f32)]) -> Option<f32> {
    let long = |n: f32| n as usize >= MIN_AGREEMENT_SAMPLES;
    let any_long = embeddings.iter().any(|(_, n)| long(*n));
    let dim = embeddings.first()?.0.len();
    (0..embeddings.len())
        .filter(|&i| !any_long || long(embeddings[i].1))
        .filter_map(|i| {
            // Summed from the others, not `sum - this`, so no rounding residue is left to judge.
            let others = embeddings.iter().enumerate().filter(|&(j, _)| j != i);
            let rest = weighted_sum(others.map(|(_, w)| w), dim);
            usable(&rest).then(|| cosine(&embeddings[i].0, &rest))
        })
        .reduce(f32::min)
}

/// The unit embeddings of an enrollment's windows, each with its length in samples; windows that
/// fail to embed, or embed to something unusable or of another size, are left out.
fn window_embeddings(
    windows: Vec<&[f32]>,
    embed: impl Fn(&[f32]) -> Option<Vec<f32>>,
) -> Vec<(Vec<f32>, f32)> {
    let mut embeddings: Vec<(Vec<f32>, f32)> = windows
        .into_iter()
        .filter_map(|w| embed(w).map(|e| (e, w.len() as f32)))
        .filter(|(e, _)| usable(e))
        .map(|(e, n)| (normalized(e), n))
        .collect();
    let dim = embeddings.first().map_or(0, |(e, _)| e.len());
    embeddings.retain(|(e, _)| e.len() == dim);
    embeddings
}

fn weighted_sum<'a>(
    embeddings: impl IntoIterator<Item = &'a (Vec<f32>, f32)>,
    dim: usize,
) -> Vec<f32> {
    let mut sum = vec![0.0; dim];
    for (e, n) in embeddings {
        sum.iter_mut().zip(e).for_each(|(m, x)| *m += x * n);
    }
    sum
}

/// Speech needed for a voiceprint.
pub const ENROLL_SPEECH_SAMPLES: usize = SAMPLE_RATE as usize * 8;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Voiceprint {
    /// The model file the embedding came from; a print from another model is ignored.
    pub model: String,
    /// Unix seconds.
    pub enrolled_at: u64,
    pub embedding: Vec<f32>,
}

/// How a segment scored against the voiceprint.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct VoiceMatch {
    pub score: f32,
    pub matched: bool,
    /// Set when a voiceprint exists but the check failed. Such a segment is not matched: with a
    /// voice enrolled, Speak holds what it can't check.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unchecked: Option<Unchecked>,
}

/// Why a segment couldn't be checked. The detail goes to the log, not the UI.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Unchecked {
    /// The model is missing or won't load; recording the voice again fetches it.
    Model,
    /// The model is loaded but measured nothing for this segment.
    Measure,
}

pub fn model_path(root: &Path) -> PathBuf {
    root.join(MODEL.name)
}

/// Download the model into `root` unless it is already there at its pinned size and digest. An error
/// is worded for the person.
pub fn ensure_model(root: &Path) -> Result<PathBuf, String> {
    let path = model_path(root);
    if pinned::check_pinned(&path, MODEL).is_ok() {
        return Ok(path);
    }
    let staging = root.join(format!(".incomplete-speaker-{}", std::process::id()));
    std::fs::create_dir_all(&staging).map_err(model::cant_save)?;
    let got = model::fetch(MODEL_URL, &[MODEL], &staging, &|_| {})
        .and_then(|()| std::fs::rename(staging.join(MODEL.name), &path).map_err(model::cant_save));
    let _ = std::fs::remove_dir_all(&staging);
    got.map(|()| path)
}

pub struct Extractor {
    inner: Mutex<SpeakerEmbeddingExtractor>,
}

impl Extractor {
    /// The embedding of `samples` (16 kHz mono), unit length.
    pub fn embed(&self, samples: &[f32]) -> Option<Vec<f32>> {
        let ex = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        let stream = ex.create_stream()?;
        stream.accept_waveform(SAMPLE_RATE as i32, samples);
        stream.input_finished();
        if !ex.is_ready(&stream) {
            return None;
        }
        ex.compute(&stream).map(normalized)
    }
}

static EXTRACTOR: Mutex<Option<Arc<Extractor>>> = Mutex::new(None);

/// The process-wide extractor (about 30 MB), loaded on first use.
pub fn shared_extractor(root: &Path) -> Result<Arc<Extractor>, String> {
    cached_or_build(&EXTRACTOR, || {
        let path = model_path(root);
        // A malformed .onnx aborts the process inside ONNX Runtime, so check before loading.
        pinned::check_pinned(&path, MODEL)?;
        let cfg = SpeakerEmbeddingExtractorConfig {
            model: Some(path.to_string_lossy().into_owned()),
            num_threads: 1,
            ..Default::default()
        };
        let inner = SpeakerEmbeddingExtractor::create(&cfg)
            .ok_or("failed to load the voice model (check the model file)")?;
        Ok(Arc::new(Extractor {
            inner: Mutex::new(inner),
        }))
    })
}

fn normalized(mut v: Vec<f32>) -> Vec<f32> {
    let n = v.iter().map(|x| x * x).sum::<f32>().sqrt();
    if n > 0.0 {
        v.iter_mut().for_each(|x| *x /= n);
    }
    v
}

pub fn cosine(a: &[f32], b: &[f32]) -> f32 {
    if a.len() != b.len() {
        return 0.0;
    }
    let dot: f32 = a.iter().zip(b).map(|(x, y)| x * y).sum();
    let na = a.iter().map(|x| x * x).sum::<f32>().sqrt();
    let nb = b.iter().map(|x| x * x).sum::<f32>().sqrt();
    if na == 0.0 || nb == 0.0 {
        0.0
    } else {
        dot / (na * nb)
    }
}

/// The part of a segment worth scoring, or None when it is too short to judge.
pub fn judged_part(segment: &[f32]) -> Option<&[f32]> {
    if segment.len() < MIN_JUDGE_SAMPLES {
        return None;
    }
    Some(&segment[segment.len().saturating_sub(MAX_JUDGE_SAMPLES)..])
}

/// The score a segment of `samples` samples needs to count as the owner's.
fn match_threshold(samples: usize) -> f32 {
    if samples < SHORT_SAMPLES {
        SHORT_MATCH_THRESHOLD
    } else {
        MATCH_THRESHOLD
    }
}

/// How a segment of `samples` samples that scored `score` is judged.
pub fn verdict(score: f32, samples: usize) -> VoiceMatch {
    VoiceMatch {
        score,
        matched: score >= match_threshold(samples),
        unchecked: None,
    }
}

/// An enrollment recording's speech cut into the windows a check would judge: every stretch of a
/// segment up to the judged length, without the leftovers too short to judge.
pub fn enroll_windows(segments: &[Vec<f32>]) -> Vec<&[f32]> {
    segments
        .iter()
        .flat_map(|s| s.chunks(MAX_JUDGE_SAMPLES))
        .filter(|w| w.len() >= MIN_JUDGE_SAMPLES)
        .collect()
}

/// Whether an embedding can be compared with: finite and not all zero.
fn usable(v: &[f32]) -> bool {
    let n = v.iter().map(|x| x * x).sum::<f32>();
    !v.is_empty() && n.is_finite() && n > 0.0
}

/// One voiceprint from the speech segments of an enrollment recording: the mean of the
/// embeddings of its windows (see [`enroll_windows`]).
pub fn voiceprint_from(
    segments: &[Vec<f32>],
    embed: impl Fn(&[f32]) -> Option<Vec<f32>>,
    enrolled_at: u64,
) -> Result<Voiceprint, String> {
    let windows = enroll_windows(segments);
    let speech: usize = windows.iter().map(|w| w.len()).sum();
    if speech < ENROLL_SPEECH_SAMPLES {
        return Err(format!(
            "Yoke heard {} seconds of speech and needs {}. Read the passage aloud, close to the microphone.",
            speech / SAMPLE_RATE as usize,
            ENROLL_SPEECH_SAMPLES / SAMPLE_RATE as usize
        ));
    }
    // Each window weighs by its length: a short tail says less.
    let embeddings = window_embeddings(windows, embed);
    let weight: f32 = embeddings.iter().map(|(_, n)| n).sum();
    if (weight as usize) < ENROLL_SPEECH_SAMPLES {
        return Err(CANT_MAKE.into());
    }
    if least_agreement(&embeddings).is_some_and(|a| a < MIN_WINDOW_AGREEMENT) {
        return Err(
            "That recording didn't sound like one voice throughout. Record again where only you are talking."
                .into(),
        );
    }
    let dim = embeddings.first().map_or(0, |(e, _)| e.len());
    let embedding = normalized(weighted_sum(&embeddings, dim));
    Ok(Voiceprint {
        model: MODEL.name.into(),
        enrolled_at,
        embedding,
    })
}

/// The voiceprint in `dir`, if there is one made with the current model.
pub fn load(dir: &Path) -> Option<Voiceprint> {
    let text = std::fs::read_to_string(dir.join(FILE)).ok()?;
    let vp: Voiceprint = serde_json::from_str(&text).ok()?;
    (vp.model == MODEL.name && usable(&vp.embedding)).then_some(vp)
}

pub fn save(dir: &Path, vp: &Voiceprint) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let text = serde_json::to_string(vp).map_err(|e| e.to_string())?;
    let tmp = dir.join(format!("{FILE}.tmp"));
    // A voiceprint is biometric: readable by the owner's account only.
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(&tmp)
        .map_err(|e| e.to_string())?;
    // `mode` applies only to a new file; a tmp left by a crash keeps its own.
    f.set_permissions(std::fs::Permissions::from_mode(0o600))
        .map_err(|e| e.to_string())?;
    f.write_all(text.as_bytes()).map_err(|e| e.to_string())?;
    drop(f);
    std::fs::rename(&tmp, dir.join(FILE)).map_err(|e| e.to_string())
}

pub fn forget(dir: &Path) -> Result<(), String> {
    match std::fs::remove_file(dir.join(FILE)) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

/// The voiceprint the pipeline checks against. Read from disk once, then kept in step by
/// enrollment and Forget, so a change applies to the session already listening. Every caller
/// passes Yoke's one data folder, so the cache isn't keyed on it.
static CURRENT: Mutex<Option<Option<Arc<Voiceprint>>>> = Mutex::new(None);

pub fn current(dir: &Path) -> Option<Arc<Voiceprint>> {
    let mut slot = CURRENT.lock().unwrap_or_else(|p| p.into_inner());
    slot.get_or_insert_with(|| load(dir).map(Arc::new)).clone()
}

pub fn set_current(vp: Option<Voiceprint>) {
    *CURRENT.lock().unwrap_or_else(|p| p.into_inner()) = Some(vp.map(Arc::new));
}

/// Score a closed segment against the current voiceprint: None when there is no voiceprint or
/// the segment is too short to judge. With a voiceprint, a segment the model can't score is
/// unmatched, with the reason, so it is held rather than sent.
pub fn check(dir: &Path, models: &Path, segment: &[f32]) -> Option<VoiceMatch> {
    check_against(current(dir).as_deref(), models, segment)
}

/// `part` scored against `vp`, or None when `embed` measures nothing.
fn judge(
    vp: &Voiceprint,
    part: &[f32],
    embed: impl Fn(&[f32]) -> Option<Vec<f32>>,
) -> Option<VoiceMatch> {
    embed(part).map(|e| verdict(cosine(&e, &vp.embedding), part.len()))
}

fn check_against(vp: Option<&Voiceprint>, models: &Path, segment: &[f32]) -> Option<VoiceMatch> {
    let vp = vp?;
    let part = judged_part(segment)?;
    let unchecked = |kind: Unchecked, why: &str| {
        eprintln!("yoke voice: couldn't check the speaker: {why}");
        Some(VoiceMatch {
            score: 0.0,
            matched: false,
            unchecked: Some(kind),
        })
    };
    let ex = match shared_extractor(models) {
        Ok(ex) => ex,
        Err(e) => return unchecked(Unchecked::Model, &e),
    };
    match judge(vp, part, |p| ex.embed(p)) {
        Some(v) => Some(v),
        None => unchecked(
            Unchecked::Measure,
            "the model measured nothing for this segment",
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cosine_of_same_opposite_and_mismatched_vectors() {
        assert!((cosine(&[1.0, 2.0], &[2.0, 4.0]) - 1.0).abs() < 1e-6);
        assert!((cosine(&[1.0, 0.0], &[-1.0, 0.0]) + 1.0).abs() < 1e-6);
        assert_eq!(cosine(&[1.0], &[1.0, 0.0]), 0.0);
        assert_eq!(cosine(&[0.0, 0.0], &[1.0, 0.0]), 0.0);
    }

    #[test]
    fn the_threshold_splits_matched_from_not() {
        assert!(verdict(MATCH_THRESHOLD, MAX_JUDGE_SAMPLES).matched);
        assert!(!verdict(MATCH_THRESHOLD - 0.01, MAX_JUDGE_SAMPLES).matched);
    }

    #[test]
    fn a_segment_under_two_seconds_passes_at_a_lower_score() {
        let two_seconds = SAMPLE_RATE as usize * 2;
        for samples in [MIN_JUDGE_SAMPLES, two_seconds - 1] {
            assert!(verdict(0.41, samples).matched);
            assert!(!verdict(0.39, samples).matched);
        }
        assert!(!verdict(0.41, two_seconds).matched);
        // The check judges a segment by its own length.
        let vp = Voiceprint {
            model: MODEL.name.into(),
            enrolled_at: 0,
            embedding: vec![1.0, 0.0],
        };
        let matched = |samples: usize| {
            judge(&vp, &vec![0.1; samples], |_| Some(at(0.42)))
                .unwrap()
                .matched
        };
        assert!(matched(two_seconds - 1));
        assert!(!matched(two_seconds));
    }

    #[test]
    fn short_segments_are_not_judged_and_long_ones_are_trimmed_to_their_end() {
        assert!(judged_part(&vec![0.0; MIN_JUDGE_SAMPLES - 1]).is_none());
        let long: Vec<f32> = (0..MAX_JUDGE_SAMPLES + 10).map(|i| i as f32).collect();
        let part = judged_part(&long).unwrap();
        assert_eq!(part.len(), MAX_JUDGE_SAMPLES);
        assert_eq!(part[0], 10.0);
    }

    /// A unit vector at cosine `c` from (1, 0).
    fn at(c: f32) -> Vec<f32> {
        vec![c, (1.0 - c * c).sqrt()]
    }

    #[test]
    fn enrollment_needs_enough_speech_and_averages_what_it_can_judge() {
        // Windows of all-1.0 samples embed as (1, 0), all-0.0 ones at cosine 0.8 from it.
        let fake = |s: &[f32]| Some(if s[0] > 0.5 { at(1.0) } else { at(0.8) });
        let short = vec![vec![1.0; ENROLL_SPEECH_SAMPLES - 1]];
        assert!(voiceprint_from(&short, fake, 0)
            .unwrap_err()
            .contains("needs 8"));
        let half = ENROLL_SPEECH_SAMPLES / 2;
        // Speech too short to judge counts for neither the total nor the mean.
        let thin = vec![vec![1.0; half], vec![0.5; MIN_JUDGE_SAMPLES - 1]];
        assert!(voiceprint_from(&thin, fake, 0)
            .unwrap_err()
            .contains("heard 4 seconds"));
        let segs = vec![vec![1.0; half], vec![0.0; half], vec![0.5; 100]];
        let vp = voiceprint_from(&segs, fake, 7).unwrap();
        assert_eq!(vp.model, MODEL.name);
        assert_eq!(vp.enrolled_at, 7);
        // Halfway between the two: cosine 0.8 apart, so cos(half the angle) from each.
        let half_angle = ((1.0 + 0.8) / 2.0f32).sqrt();
        assert!((cosine(&vp.embedding, &at(1.0)) - half_angle).abs() < 1e-5);
        assert!((cosine(&vp.embedding, &at(0.8)) - half_angle).abs() < 1e-5);
    }

    #[test]
    fn windows_that_would_not_match_each_other_make_no_voiceprint() {
        let segs = vec![
            vec![1.0; MAX_JUDGE_SAMPLES],
            vec![0.0; MAX_JUDGE_SAMPLES],
            vec![0.5; MAX_JUDGE_SAMPLES],
        ];
        let with = |second: f32, third: f32| {
            move |s: &[f32]| {
                Some(match s[0] {
                    x if x > 0.7 => at(1.0),
                    x if x < 0.3 => at(second),
                    _ => at(third),
                })
            }
        };
        // Two voices, as different speakers score (about 0.2): refused, even though the mean of
        // three unit vectors would still be long.
        assert!(voiceprint_from(&segs, with(0.95, 0.2), 0)
            .unwrap_err()
            .contains("one voice"));
        // Just under and just over the bar.
        let under = MIN_WINDOW_AGREEMENT - 0.01;
        let over = MIN_WINDOW_AGREEMENT + 0.01;
        assert!(voiceprint_from(&segs, with(1.0, under), 0).is_err());
        assert!(voiceprint_from(&segs, with(1.0, over), 0).is_ok());
    }

    #[test]
    fn a_long_segment_is_enrolled_window_by_window() {
        let long = vec![0.0; MAX_JUDGE_SAMPLES * 2 + MIN_JUDGE_SAMPLES - 1];
        let windows = enroll_windows(std::slice::from_ref(&long));
        assert_eq!(
            windows.iter().map(|w| w.len()).collect::<Vec<_>>(),
            vec![MAX_JUDGE_SAMPLES, MAX_JUDGE_SAMPLES]
        );
        let calls = std::cell::Cell::new(0);
        voiceprint_from(
            &[long],
            |_| {
                calls.set(calls.get() + 1);
                Some(vec![1.0, 0.0])
            },
            0,
        )
        .unwrap();
        assert_eq!(calls.get(), 2);
    }

    #[test]
    fn embeddings_that_cancel_out_or_are_not_finite_make_no_voiceprint() {
        let segs = vec![vec![1.0; MAX_JUDGE_SAMPLES], vec![0.0; MAX_JUDGE_SAMPLES]];
        let cancel = |s: &[f32]| {
            Some(if s[0] > 0.5 {
                vec![1.0, 0.0]
            } else {
                vec![-1.0, 0.0]
            })
        };
        assert!(voiceprint_from(&segs, cancel, 0)
            .unwrap_err()
            .contains("one voice"));
        let nan = |_: &[f32]| Some(vec![f32::NAN, 1.0]);
        assert!(voiceprint_from(&segs, nan, 0).is_err());
        let d = tempfile::tempdir().unwrap();
        save(
            d.path(),
            &Voiceprint {
                model: MODEL.name.into(),
                enrolled_at: 1,
                embedding: vec![0.0, 0.0],
            },
        )
        .unwrap();
        assert!(load(d.path()).is_none());
    }

    #[test]
    fn no_voiceprint_or_a_short_segment_is_not_judged() {
        let d = tempfile::tempdir().unwrap();
        let long = vec![0.1; MAX_JUDGE_SAMPLES];
        assert_eq!(check_against(None, d.path(), &long), None);
        let vp = Voiceprint {
            model: MODEL.name.into(),
            enrolled_at: 1,
            embedding: vec![1.0, 0.0],
        };
        // Too short: decided before the model is needed (there is none in this folder).
        let short = vec![0.1; MIN_JUDGE_SAMPLES - 1];
        assert_eq!(check_against(Some(&vp), d.path(), &short), None);
    }

    #[test]
    fn with_a_voiceprint_a_segment_that_cannot_be_checked_is_not_matched() {
        let d = tempfile::tempdir().unwrap();
        let vp = Voiceprint {
            model: MODEL.name.into(),
            enrolled_at: 1,
            embedding: vec![1.0, 0.0],
        };
        // No model in this folder: the segment is held with the reason, never passed unjudged.
        let got = check_against(Some(&vp), d.path(), &vec![0.1; MAX_JUDGE_SAMPLES]).unwrap();
        assert!(!got.matched);
        assert_eq!(got.unchecked, Some(Unchecked::Model));
    }

    #[test]
    fn a_match_names_why_it_was_unchecked_only_when_it_was() {
        let json = |m: &VoiceMatch| serde_json::to_value(m).unwrap();
        assert_eq!(
            json(&verdict(0.5, MAX_JUDGE_SAMPLES)),
            serde_json::json!({ "score": 0.5, "matched": true })
        );
        let failed = VoiceMatch {
            score: 0.0,
            matched: false,
            unchecked: Some(Unchecked::Measure),
        };
        assert_eq!(json(&failed)["unchecked"], "measure");
        let broken = VoiceMatch {
            unchecked: Some(Unchecked::Model),
            ..failed
        };
        assert_eq!(json(&broken)["unchecked"], "model");
    }

    #[test]
    fn a_short_window_moves_the_voiceprint_less_than_a_long_one() {
        let long = vec![1.0; MAX_JUDGE_SAMPLES];
        let short = vec![0.0; MIN_JUDGE_SAMPLES];
        let segs = vec![long.clone(), long, short];
        let fake = |s: &[f32]| Some(if s[0] > 0.5 { at(1.0) } else { at(0.6) });
        let vp = voiceprint_from(&segs, fake, 0).unwrap();
        // Weighted 12 s to 1 s: (12 + 0.6, 0.8), not 2 windows to 1: (2.6, 0.8).
        assert!((vp.embedding[1] / vp.embedding[0] - 0.8 / 12.6).abs() < 1e-4);
    }

    #[test]
    fn each_long_window_is_checked_against_the_rest_and_short_ones_cannot_veto() {
        let w = |c: f32, secs: f32| (at(c), secs * SAMPLE_RATE as f32);
        // Three 6 s windows, one another voice: refused.
        assert!(
            least_agreement(&[w(1.0, 6.0), w(0.95, 6.0), w(0.2, 6.0)]).unwrap()
                < MIN_WINDOW_AGREEMENT
        );
        // The same odd voice in a 1.5 s tail among long windows isn't judged on its own.
        assert!(
            least_agreement(&[w(1.0, 6.0), w(0.95, 6.0), w(0.2, 1.5)]).unwrap()
                >= MIN_WINDOW_AGREEMENT
        );
        // All windows short: every one is checked, so the odd one is caught.
        let short: Vec<_> = [1.0, 0.95, 0.97, 0.99, 1.0, 0.2]
            .iter()
            .map(|c| w(*c, 1.5))
            .collect();
        assert!(least_agreement(&short).unwrap() < MIN_WINDOW_AGREEMENT);
        // Two windows: each is the other's rest.
        assert!((least_agreement(&[w(1.0, 6.0), w(0.3, 6.0)]).unwrap() - 0.3).abs() < 1e-5);
        // One window has nothing to be compared with.
        assert_eq!(least_agreement(&[w(1.0, 6.0)]), None);
    }

    #[test]
    fn speech_that_fails_to_embed_does_not_count_towards_the_eight_seconds() {
        let segs = vec![vec![1.0; MAX_JUDGE_SAMPLES], vec![0.0; MAX_JUDGE_SAMPLES]];
        let one = |s: &[f32]| (s[0] > 0.5).then(|| at(1.0));
        assert!(voiceprint_from(&segs, one, 0)
            .unwrap_err()
            .contains("couldn't make a voiceprint"));
    }

    #[test]
    fn a_saved_voiceprint_loads_and_forget_removes_it() {
        let d = tempfile::tempdir().unwrap();
        assert!(load(d.path()).is_none());
        let vp = Voiceprint {
            model: MODEL.name.into(),
            enrolled_at: 1,
            embedding: vec![0.6, 0.8],
        };
        // A tmp left by a crash, readable by everyone, must not pass its mode on.
        let stale = d.path().join(format!("{FILE}.tmp"));
        std::fs::write(&stale, b"old").unwrap();
        std::fs::set_permissions(&stale, std::fs::Permissions::from_mode(0o644)).unwrap();
        save(d.path(), &vp).unwrap();
        assert_eq!(load(d.path()), Some(vp.clone()));
        let mode = std::fs::metadata(d.path().join(FILE))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
        // A print from another model is ignored, not misread.
        save(
            d.path(),
            &Voiceprint {
                model: "other.onnx".into(),
                ..vp
            },
        )
        .unwrap();
        assert!(load(d.path()).is_none());
        forget(d.path()).unwrap();
        assert!(!d.path().join(FILE).exists());
        forget(d.path()).unwrap();
    }

    /// Calibration on recorded speakers: `YOKE_SPEAKER_WAVS` is a folder of 16 kHz WAVs named
    /// `<speaker>_*.wav`, and the model is in `YOKE_MODEL_DIR` (or the app's model folder).
    /// Prints every pair's score; fails if any same-speaker pair scores below the threshold for
    /// the shorter clip or any cross-speaker pair at or above it.
    #[test]
    #[ignore = "needs the speaker model and sample WAVs"]
    fn threshold_separates_recorded_speakers() {
        let root = std::env::var("YOKE_MODEL_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|_| model::default_root());
        let ex = shared_extractor(&root).expect("model");
        let dir = PathBuf::from(std::env::var("YOKE_SPEAKER_WAVS").expect("YOKE_SPEAKER_WAVS"));
        let mut items: Vec<(String, String, Vec<f32>, Vec<f32>)> = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.extension().is_some_and(|x| x == "wav"))
            .map(|p| {
                let name = p.file_stem().unwrap().to_string_lossy().into_owned();
                let who = name.split('_').next().unwrap().to_string();
                let s = super::super::engine::read_wav(&p).unwrap();
                let t = std::time::Instant::now();
                let e = ex.embed(judged_part(&s).unwrap()).unwrap();
                eprintln!(
                    "{name}: {:.1} s embedded in {:?}",
                    s.len() as f32 / 16000.0,
                    t.elapsed()
                );
                (who, name, e, s)
            })
            .collect();
        items.sort_by(|a, b| a.1.cmp(&b.1));
        let mut bad = Vec::new();
        for (i, a) in items.iter().enumerate() {
            for b in &items[i + 1..] {
                let s = cosine(&a.2, &b.2);
                let same = a.0 == b.0;
                eprintln!(
                    "{:>5} {s:.3}  {} ~ {}",
                    if same { "same" } else { "diff" },
                    a.1,
                    b.1
                );
                let judged = a.3.len().min(b.3.len()).min(MAX_JUDGE_SAMPLES);
                if same != verdict(s, judged).matched {
                    bad.push(format!("{} ~ {} = {s:.3}", a.1, b.1));
                }
            }
        }
        // Enrollment is one recording: a clip with enough speech makes a print, and two speakers'
        // clips together are refused. A segment that changes speaker midway blends inside one
        // window and is not caught; that is counted and printed, not asserted.
        let agreement = |segs: &[Vec<f32>]| {
            least_agreement(&window_embeddings(enroll_windows(segs), |w| ex.embed(w)))
        };
        let enough = |c: &[Vec<f32>]| {
            enroll_windows(c).iter().map(|w| w.len()).sum::<usize>() >= ENROLL_SPEECH_SAMPLES
        };
        let three = 3 * SAMPLE_RATE as usize;
        let (mut same_min, mut diff_max) = (f32::MAX, f32::MIN);
        let (mut spliced_in, mut splices) = (0, 0);
        for (i, a) in items.iter().enumerate() {
            let alone = vec![a.3.clone()];
            // The same clip as short phrases: every 1.5 s window is checked, none may veto.
            let phrases: Vec<Vec<f32>> =
                a.3.chunks(SAMPLE_RATE as usize * 3 / 2)
                    .map(<[f32]>::to_vec)
                    .collect();
            if enough(&phrases) {
                same_min = same_min.min(agreement(&phrases).unwrap_or(1.0));
                if voiceprint_from(&phrases, |w| ex.embed(w), 0).is_err() {
                    bad.push(format!("{} as short phrases was refused", a.1));
                }
            }
            if enough(&alone) {
                same_min = same_min.min(agreement(&alone).unwrap_or(1.0));
                if voiceprint_from(&alone, |w| ex.embed(w), 0).is_err() {
                    bad.push(format!("{} alone was refused", a.1));
                }
            }
            for b in items[i + 1..].iter().filter(|b| b.0 != a.0) {
                let mixed = vec![a.3.clone(), b.3.clone()];
                // `a`, then a segment that is `a` for 3 s and `b` for the next 3.
                let spliced = vec![
                    a.3.clone(),
                    [
                        &a.3[a.3.len().saturating_sub(three)..],
                        &b.3[..three.min(b.3.len())],
                    ]
                    .concat(),
                ];
                if enough(&mixed) {
                    diff_max = diff_max.max(agreement(&mixed).unwrap_or(-1.0));
                    if voiceprint_from(&mixed, |w| ex.embed(w), 0).is_ok() {
                        bad.push(format!("{} with {} was accepted", a.1, b.1));
                    }
                }
                if enough(&spliced) {
                    splices += 1;
                    spliced_in += voiceprint_from(&spliced, |w| ex.embed(w), 0).is_ok() as usize;
                }
            }
        }
        eprintln!("enrollment agreement: one voice >= {same_min:.3}, two voices <= {diff_max:.3}");
        eprintln!("a 3 s splice of another voice got through {spliced_in} of {splices} times");
        assert!(bad.is_empty(), "misjudged: {bad:?}");
    }
}
