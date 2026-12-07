//! Standalone proof of the ReShot 0.5.0 default Video Depth Anything Small
//! temporal stitching and linear, non-inverted grayscale conversion.
//!
//! Algorithm sources (Apache-2.0):
//! https://github.com/DepthAnything/Video-Depth-Anything/blob/main/video_depth_anything/video_depth.py
//! https://github.com/maosika-ai/reshot/blob/main/reshot/postprocess.py

pub const WINDOW_FRAMES: usize = 32;
const OVERLAP: usize = 10;
const BLEND_FRAMES: usize = 8;
const WINDOW_STEP: usize = WINDOW_FRAMES - OVERLAP;
const KEYFRAMES: [usize; OVERLAP] = [0, 12, 24, 25, 26, 27, 28, 29, 30, 31];
const PENDING_START: usize = WINDOW_FRAMES - BLEND_FRAMES;
const ANCHOR_FRAMES: usize = OVERLAP - BLEND_FRAMES;

/// Absolute source-frame indexes. The ten carried positions come from the
/// previous *actual* model input, including any carry from earlier windows.
pub fn frame_windows(frame_count: usize) -> impl Iterator<Item = [usize; WINDOW_FRAMES]> {
    let mut previous: Option<[usize; WINDOW_FRAMES]> = None;
    (0..frame_count).step_by(WINDOW_STEP).map(move |start| {
        let mut input = std::array::from_fn(|i| start.saturating_add(i).min(frame_count - 1));
        if let Some(prior) = previous {
            for (slot, prior_index) in KEYFRAMES.into_iter().enumerate() {
                input[slot] = prior[prior_index];
            }
        }
        previous = Some(input);
        input
    })
}

/// Match NumPy's blocked pairwise Float32 reduction order for contiguous axes.
fn pairwise_sum(start: usize, len: usize, value: &impl Fn(usize) -> f32) -> f32 {
    if len < 8 {
        return (start..start + len).fold(-0.0, |sum, i| sum + value(i));
    }
    if len > 128 {
        let left = (len / 2) / 8 * 8;
        return pairwise_sum(start, left, value) + pairwise_sum(start + left, len - left, value);
    }
    let mut lane: [f32; 8] = std::array::from_fn(|i| value(start + i));
    let full = len / 8 * 8;
    for offset in (8..full).step_by(8) {
        for (i, sum) in lane.iter_mut().enumerate() {
            *sum += value(start + offset + i);
        }
    }
    let combined =
        ((lane[0] + lane[1]) + (lane[2] + lane[3])) + ((lane[4] + lane[5]) + (lane[6] + lane[7]));
    (full..len).fold(combined, |sum, i| sum + value(start + i))
}

fn fit_scale_shift(prediction: [&[f32]; 2], target: [&[f32]; 2]) -> (f32, f32) {
    let pixels = prediction[0].len();
    let len = 2 * pixels;
    let x = |i: usize| prediction[i / pixels][i % pixels];
    let y = |i: usize| target[i / pixels][i % pixels];
    let a00 = pairwise_sum(0, len, &|i| x(i) * x(i));
    let a01 = pairwise_sum(0, len, &x);
    let a11 = len as f32;
    let b0 = pairwise_sum(0, len, &|i| x(i) * y(i));
    let b1 = pairwise_sum(0, len, &y);
    let det = a00 * a11 - a01 * a01;
    if det == 0.0 {
        (1.0, 0.0)
    } else {
        ((a11 * b0 - a01 * b1) / det, (-a01 * b0 + a00 * b1) / det)
    }
}

/// Streams finalized Float32 frames, retaining only the first anchor, the
/// rolling second anchor, and the eight frames that the next window can blend.
/// Supply model output resized to the decoded processing frame size with
/// bilinear align_corners=true, as ReShot does before fitting the anchors.
pub struct TemporalAlignment {
    frame_count: usize,
    pixels: usize,
    windows: usize,
    emitted: usize,
    first_anchor: Vec<f32>,
    rolling_anchor: Vec<f32>,
    pending: Vec<Vec<f32>>,
}

impl TemporalAlignment {
    pub fn new(frame_count: usize, pixels: usize) -> Result<Self, &'static str> {
        if frame_count == 0 || pixels == 0 {
            return Err("empty depth clip");
        }
        Ok(Self {
            frame_count,
            pixels,
            windows: 0,
            emitted: 0,
            first_anchor: Vec::new(),
            rolling_anchor: Vec::new(),
            pending: Vec::with_capacity(BLEND_FRAMES),
        })
    }

    pub fn push_window(
        &mut self,
        mut window: [Vec<f32>; WINDOW_FRAMES],
        mut emit: impl FnMut(&[f32]) -> Result<(), &'static str>,
    ) -> Result<(), &'static str> {
        if self.windows >= self.frame_count.div_ceil(WINDOW_STEP) {
            return Err("too many depth windows");
        }
        if window
            .iter()
            .any(|frame| frame.len() != self.pixels || frame.iter().any(|x| !x.is_finite()))
        {
            return Err("invalid depth window");
        }

        let start = if self.windows == 0 {
            self.first_anchor.clone_from(&window[KEYFRAMES[0]]);
            0
        } else {
            let (scale, shift) = fit_scale_shift(
                [&window[0], &window[1]],
                [&self.first_anchor, &self.rolling_anchor],
            );
            if !scale.is_finite() || !shift.is_finite() {
                return Err("non-finite depth calibration");
            }
            for frame in &mut window[ANCHOR_FRAMES..] {
                for value in frame {
                    *value = (*value * scale + shift).max(0.0);
                    if !value.is_finite() {
                        return Err("non-finite aligned depth");
                    }
                }
            }
            let pending = std::mem::take(&mut self.pending);
            for (i, mut older) in pending.into_iter().enumerate() {
                let step = 1.0_f64 / (BLEND_FRAMES - 1) as f64;
                let new_weight = i as f64 * step;
                let old_weight = (1.0 - new_weight) as f32;
                for (old, new) in older.iter_mut().zip(&window[ANCHOR_FRAMES + i]) {
                    *old = *old * old_weight + new * new_weight as f32;
                }
                self.emit_frame(&older, &mut emit)?;
            }
            OVERLAP
        };
        self.rolling_anchor.clone_from(&window[KEYFRAMES[1]]);

        for (i, frame) in window.into_iter().enumerate().skip(start) {
            if i < PENDING_START {
                self.emit_frame(&frame, &mut emit)?;
            } else {
                self.pending.push(frame);
            }
        }
        self.windows += 1;
        Ok(())
    }

    pub fn finish(
        mut self,
        mut emit: impl FnMut(&[f32]) -> Result<(), &'static str>,
    ) -> Result<(), &'static str> {
        if self.windows != self.frame_count.div_ceil(WINDOW_STEP) {
            return Err("missing depth windows");
        }
        for frame in std::mem::take(&mut self.pending) {
            self.emit_frame(&frame, &mut emit)?;
        }
        Ok(())
    }

    fn emit_frame(
        &mut self,
        frame: &[f32],
        emit: &mut impl FnMut(&[f32]) -> Result<(), &'static str>,
    ) -> Result<(), &'static str> {
        if self.emitted < self.frame_count {
            emit(frame)?;
            self.emitted += 1;
        }
        Ok(())
    }
}

/// Observe each finalized frame while spooling its Float32 values. On a second
/// pass, use the single clip range to convert each frame to bytes.
pub struct ClipRange {
    lo: f32,
    hi: f32,
}

impl Default for ClipRange {
    fn default() -> Self {
        Self {
            lo: f32::INFINITY,
            hi: f32::NEG_INFINITY,
        }
    }
}

impl ClipRange {
    pub fn observe(&mut self, frame: &[f32]) -> Result<(), &'static str> {
        if frame.is_empty() || frame.iter().any(|x| !x.is_finite()) {
            return Err("invalid depth frame");
        }
        for &value in frame {
            self.lo = self.lo.min(value);
            self.hi = self.hi.max(value);
        }
        Ok(())
    }

    pub fn grayscale(&self, frame: &[f32], output: &mut [u8]) -> Result<(), &'static str> {
        if self.lo > self.hi || frame.len() != output.len() {
            return Err("invalid grayscale input");
        }
        let span = f64::from(self.hi) - f64::from(self.lo);
        if span < 1e-6 {
            output.fill(0);
        } else {
            for (&depth, gray) in frame.iter().zip(output) {
                let fraction = ((depth - self.lo) / span as f32).clamp(0.0, 1.0);
                *gray = (fraction * 255.0 + 0.5) as u8;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_repeat_tail_and_propagate_the_actual_sparse_carry() {
        assert_eq!(frame_windows(0).count(), 0);
        assert_eq!(frame_windows(1).collect::<Vec<_>>(), vec![[0; 32]]);
        assert_eq!(frame_windows(22).count(), 1);
        assert_eq!(frame_windows(23).count(), 2);
        let windows = frame_windows(50).collect::<Vec<_>>();
        assert_eq!(windows[0], std::array::from_fn(|i| i));
        assert_eq!(windows[1][..10], [0, 12, 24, 25, 26, 27, 28, 29, 30, 31]);
        assert_eq!(
            windows[1][10..],
            [
                32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 49, 49, 49,
                49
            ]
        );
        assert_eq!(windows[2][..10], [0, 34, 46, 47, 48, 49, 49, 49, 49, 49]);
        assert_eq!(windows[2][10..], [49; 22]);
    }

    #[test]
    fn affine_alignment_blends_eight_frames_and_updates_the_rolling_anchor() {
        let frame_count = 55;
        let mut temporal = TemporalAlignment::new(frame_count, 2).unwrap();
        let mut aligned = Vec::new();
        let mut collect = |frame: &[f32]| {
            aligned.push(frame.to_vec());
            Ok(())
        };
        for (window_index, inputs) in frame_windows(frame_count).enumerate() {
            let raw = std::array::from_fn(|slot| {
                let first = inputs[slot] as f32 + 4.0;
                let (scale, shift) = [(1.0, 0.0), (2.0, 1.0), (4.0, 2.0)][window_index];
                let deviation = if window_index == 1 && (2..10).contains(&slot) {
                    14.0
                } else {
                    0.0
                };
                vec![
                    (first + deviation - shift) / scale,
                    (first + 1.0 + deviation - shift) / scale,
                ]
            });
            temporal.push_window(raw, &mut collect).unwrap();
        }
        temporal.finish(collect).unwrap();
        assert_eq!(aligned.len(), frame_count);
        for (i, frame) in aligned.iter().enumerate() {
            let added = if (24..32).contains(&i) {
                2.0 * (i - 24) as f32
            } else {
                0.0
            };
            let expected = i as f32 + 4.0 + added;
            assert!((frame[0] - expected).abs() < 0.0001, "frame {i}: {frame:?}");
            assert!(
                (frame[1] - expected - 1.0).abs() < 0.0001,
                "frame {i}: {frame:?}"
            );
        }
    }

    #[test]
    fn degenerate_fit_uses_identity_and_negative_calibrated_depth_is_clamped() {
        assert_eq!(
            fit_scale_shift([&[2.0], &[2.0]], [&[6.0], &[8.0]]),
            (1.0, 0.0)
        );
        let mut temporal = TemporalAlignment::new(33, 1).unwrap();
        let mut aligned = Vec::new();
        let mut collect = |frame: &[f32]| {
            aligned.push(frame[0]);
            Ok(())
        };
        temporal
            .push_window(std::array::from_fn(|i| vec![i as f32]), &mut collect)
            .unwrap();
        // Fit y=x-1 from the first two anchors, then use zero for the new frames.
        temporal
            .push_window(
                std::array::from_fn(|i| {
                    vec![match i {
                        0 => 1.0,
                        1 => 13.0,
                        _ => 0.0,
                    }]
                }),
                &mut collect,
            )
            .unwrap();
        temporal.finish(collect).unwrap();
        assert_eq!(aligned[24], 24.0);
        assert_eq!(aligned[31..], [0.0, 0.0]);
    }

    #[test]
    fn blocked_reduction_and_partial_lanes_fit_both_anchor_frames() {
        let left: [f32; 67] = std::array::from_fn(|i| (i % 8) as f32);
        let right = left.map(|value| value + 1.0);
        let left_target = left.map(|value| 2.0 * value + 3.0);
        let right_target = right.map(|value| 2.0 * value + 3.0);
        assert_eq!(
            fit_scale_shift([&left, &right], [&left_target, &right_target]),
            (2.0, 3.0)
        );
    }

    #[test]
    fn one_clip_range_preserves_static_gray_and_rounds_half_to_128() {
        let mut range = ClipRange::default();
        let mut gray = [0; 2];
        range.observe(&[3.0, 7.0]).unwrap();
        range.observe(&[11.0, 7.0]).unwrap();
        range.grayscale(&[3.0, 7.0], &mut gray).unwrap();
        assert_eq!(gray, [0, 128]);
        range.grayscale(&[11.0, 7.0], &mut gray).unwrap();
        assert_eq!(gray, [255, 128]);
        let mut flat = ClipRange::default();
        flat.observe(&[7.0, 7.0]).unwrap();
        flat.grayscale(&[7.0, 7.0], &mut gray).unwrap();
        assert_eq!(gray, [0, 0]);
    }

    #[test]
    fn incomplete_and_non_finite_inputs_fail_closed() {
        let mut temporal = TemporalAlignment::new(23, 1).unwrap();
        assert!(temporal
            .push_window(std::array::from_fn(|_| vec![f32::NAN]), |_| Ok(()))
            .is_err());
        temporal
            .push_window(std::array::from_fn(|_| vec![1.0]), |_| Ok(()))
            .unwrap();
        assert!(temporal.finish(|_| Ok(())).is_err());
        assert!(ClipRange::default().observe(&[f32::INFINITY]).is_err());
    }
}
