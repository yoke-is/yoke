// Copied from try-sparkle/sparkle @ 787cec14f52b7cc1556b948ac0055a43765f1f20
// Original path: apps/desktop/src-tauri/src/audio.rs, lines 11-50 (an excerpt).
// Licensed under the Apache License, Version 2.0: see LICENSES/Apache-2.0.txt and NOTICE-sparkle
// at the repository root. "Sparkle" is a trademark of its owners; Yoke does not use it.
// Unmodified below this header except for the tests module at the end, which is Yoke's.

pub fn rms_level(frame: &[f32]) -> f32 {
    if frame.is_empty() {
        return 0.0;
    }
    let sum_sq: f32 = frame.iter().map(|s| s * s).sum();
    (sum_sq / frame.len() as f32).sqrt()
}

/// Average channels to mono, then decimate to 16 kHz with a box-filter (moving-average)
/// low-pass so we don't alias. The previous version point-sampled (`mono[i*ratio]`),
/// which folds energy above 8 kHz back down into the speech band as noise — directly
/// hurting ASR accuracy. Averaging every input sample that maps to an output sample is a
/// crude but real anti-aliasing filter (a length-`ratio` boxcar), it costs one pass over
/// the input, and it keeps us free of a heavyweight resampler dependency. Used by both the
/// on-device model and the cloud (PCM16) path, so the win applies everywhere.
pub fn downmix_resample(input: &[f32], channels: u16, in_rate: u32) -> Vec<f32> {
    let ch = channels.max(1) as usize;
    let mono: Vec<f32> = input
        .chunks(ch)
        .map(|c| c.iter().sum::<f32>() / ch as f32)
        .collect();
    if in_rate == 16_000 || mono.is_empty() {
        return mono;
    }
    let ratio = in_rate as f32 / 16_000.0;
    // round() preserves the trailing sample (floor would drop ~1 sample/callback).
    let out_len = (mono.len() as f32 / ratio).round().max(1.0) as usize;
    let n = mono.len();
    (0..out_len)
        .map(|i| {
            // Boxcar window [start, end) of the input samples mapping to output sample i.
            // Clamp into bounds and guarantee end > start so every output averages ≥1 sample
            // (the final window's ideal end can run just past the buffer).
            let start = ((i as f32 * ratio) as usize).min(n - 1);
            let end = (((i + 1) as f32 * ratio) as usize).clamp(start + 1, n);
            let win = &mono[start..end];
            win.iter().sum::<f32>() / win.len() as f32
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rms_of_silence_is_zero_and_of_a_constant_is_its_magnitude() {
        assert_eq!(rms_level(&[]), 0.0);
        assert_eq!(rms_level(&[0.0; 64]), 0.0);
        assert!((rms_level(&[0.5, -0.5, 0.5, -0.5]) - 0.5).abs() < 1e-6);
    }

    #[test]
    fn downmix_averages_channels_and_resamples_48k_to_16k() {
        // Stereo 48 kHz: left 0.2, right 0.4 -> mono 0.3, one output sample per three input frames.
        let input: Vec<f32> = (0..96).flat_map(|_| [0.2f32, 0.4]).collect();
        let out = downmix_resample(&input, 2, 48_000);
        assert_eq!(out.len(), 32);
        assert!(out.iter().all(|s| (s - 0.3).abs() < 1e-6));
    }

    #[test]
    fn mono_16k_passes_through_untouched() {
        let input = vec![0.1, -0.2, 0.3];
        assert_eq!(downmix_resample(&input, 1, 16_000), input);
    }
}
