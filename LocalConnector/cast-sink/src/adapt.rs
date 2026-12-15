//! Congestion-driven video bitrate (AIMD) from Cast sender statistics.
//!
//! Pure and clock-injected so the policy is unit-tested without a receiver.
//! The producer is told the new bitrate through the host back channel; this
//! module never touches encoded media.
use chromiacast::StreamStatistics;
use std::time::{Duration, Instant};

pub const MIN_VIDEO_BITRATE: u32 = 1_500_000;
/// Retransmitted / sent RTP packets above which the link is congested.
const LOSS_CONGESTED: f64 = 0.05;
/// Below this loss ratio (and pressure) a tick counts as clear.
const LOSS_CLEAR: f64 = 0.01;
/// In-flight media as a fraction of the receiver's acceptable window.
const PRESSURE_CONGESTED: f64 = 0.75;
const PRESSURE_CLEAR: f64 = 0.4;
const DECREASE: f64 = 0.7;
const INCREASE: f64 = 1.1;
const MIN_INCREASE_STEP: u32 = 250_000;
const DECREASE_HOLD: Duration = Duration::from_secs(2);
const INCREASE_HOLD: Duration = Duration::from_secs(5);
const CLEAR_TICKS_TO_INCREASE: u32 = 5;
/// Changes smaller than this are not worth an encoder reconfigure.
const MIN_RELATIVE_CHANGE: f64 = 0.05;

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Sample {
    pub loss_ratio: f64,
    pub pressure: f64,
    pub keyframe_requests: u32,
}

#[derive(Debug)]
pub struct BitrateController {
    ceiling: u32,
    current: u32,
    last_change: Option<Instant>,
    clear_ticks: u32,
    previous: Option<(u64, u64)>,
}

impl BitrateController {
    /// `ceiling` is the negotiated maximum (offer ∩ receiver answer).
    pub fn new(ceiling: u32) -> Self {
        let ceiling = ceiling.max(MIN_VIDEO_BITRATE);
        Self {
            ceiling,
            current: ceiling,
            last_change: None,
            clear_ticks: 0,
            previous: None,
        }
    }

    pub fn current(&self) -> u32 {
        self.current
    }

    pub fn ceiling(&self) -> u32 {
        self.ceiling
    }

    /// Derive one tick's sample from cumulative sender statistics.
    pub fn sample(&mut self, stats: &StreamStatistics, keyframe_requests: u32) -> Sample {
        let (sent, retransmitted) = (stats.packets_sent, stats.packets_retransmitted);
        let (prev_sent, prev_retx) = self.previous.unwrap_or((sent, retransmitted));
        self.previous = Some((sent, retransmitted));
        let sent_delta = sent.saturating_sub(prev_sent);
        let retx_delta = retransmitted.saturating_sub(prev_retx);
        let loss_ratio = if sent_delta == 0 {
            0.0
        } else {
            retx_delta as f64 / sent_delta as f64
        };
        let window = stats.max_acceptable_in_flight_duration.as_secs_f64();
        let pressure = if window > 0.0 {
            stats.in_flight_media_duration.as_secs_f64() / window
        } else {
            0.0
        };
        Sample {
            loss_ratio,
            pressure,
            keyframe_requests,
        }
    }

    /// Returns the new bitrate when the producer should be reconfigured.
    pub fn update(&mut self, sample: Sample, now: Instant) -> Option<u32> {
        let since = |hold: Duration| {
            self.last_change
                .is_none_or(|at| now.saturating_duration_since(at) >= hold)
        };
        let congested = sample.loss_ratio > LOSS_CONGESTED
            || sample.pressure > PRESSURE_CONGESTED
            || sample.keyframe_requests >= 2;
        let clear = sample.loss_ratio < LOSS_CLEAR
            && sample.pressure < PRESSURE_CLEAR
            && sample.keyframe_requests == 0;
        let target = if congested {
            self.clear_ticks = 0;
            if !since(DECREASE_HOLD) {
                return None;
            }
            ((f64::from(self.current) * DECREASE) as u32).max(MIN_VIDEO_BITRATE)
        } else if clear {
            self.clear_ticks += 1;
            if self.clear_ticks < CLEAR_TICKS_TO_INCREASE || !since(INCREASE_HOLD) {
                return None;
            }
            self.clear_ticks = 0;
            ((f64::from(self.current) * INCREASE) as u32)
                .max(self.current.saturating_add(MIN_INCREASE_STEP))
                .min(self.ceiling)
        } else {
            self.clear_ticks = 0;
            return None;
        };
        let relative =
            (f64::from(target) - f64::from(self.current)).abs() / f64::from(self.current);
        if relative < MIN_RELATIVE_CHANGE {
            return None;
        }
        self.current = target;
        self.last_change = Some(now);
        Some(target)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const S: Duration = Duration::from_secs(1);

    fn congested() -> Sample {
        Sample {
            loss_ratio: 0.2,
            ..Sample::default()
        }
    }

    #[test]
    fn decreases_multiplicatively_with_hold_and_floor() {
        let t0 = Instant::now();
        let mut c = BitrateController::new(10_000_000);
        assert_eq!(c.update(congested(), t0), Some(7_000_000));
        // Within the decrease hold nothing changes.
        assert_eq!(c.update(congested(), t0 + S), None);
        assert_eq!(c.update(congested(), t0 + 2 * S), Some(4_900_000));
        let mut t = t0 + 2 * S;
        for _ in 0..20 {
            t += 2 * S;
            c.update(congested(), t);
        }
        assert_eq!(c.current(), MIN_VIDEO_BITRATE);
        // At the floor, further congestion is a no-op rather than churn.
        assert_eq!(c.update(congested(), t + 2 * S), None);
    }

    #[test]
    fn increases_additively_only_after_sustained_clear_ticks() {
        let t0 = Instant::now();
        let mut c = BitrateController::new(10_000_000);
        c.update(congested(), t0);
        assert_eq!(c.current(), 7_000_000);
        let clear = Sample::default();
        for i in 1..5 {
            assert_eq!(c.update(clear, t0 + i * S), None, "tick {i}");
        }
        assert_eq!(c.update(clear, t0 + 5 * S), Some(7_700_000));
        // Any non-clear tick resets the streak.
        let mid = Sample {
            loss_ratio: 0.02,
            ..Sample::default()
        };
        for i in 6..10 {
            c.update(clear, t0 + i * S);
        }
        assert_eq!(c.update(mid, t0 + 10 * S), None);
        for i in 11..15 {
            assert_eq!(c.update(clear, t0 + i * S), None);
        }
        assert!(c.update(clear, t0 + 15 * S).is_some());
    }

    #[test]
    fn never_exceeds_the_negotiated_ceiling() {
        let t0 = Instant::now();
        let mut c = BitrateController::new(4_000_000);
        assert_eq!(c.update(Sample::default(), t0), None);
        for i in 0..60 {
            c.update(Sample::default(), t0 + i * S);
        }
        assert_eq!(c.current(), 4_000_000);
        assert_eq!(BitrateController::new(10).ceiling(), MIN_VIDEO_BITRATE);
    }

    #[test]
    fn pressure_and_repeated_keyframe_requests_count_as_congestion() {
        let t0 = Instant::now();
        let mut c = BitrateController::new(10_000_000);
        let pressure = Sample {
            pressure: 0.9,
            ..Sample::default()
        };
        assert!(c.update(pressure, t0).is_some());
        let mut c = BitrateController::new(10_000_000);
        let keys = Sample {
            keyframe_requests: 2,
            ..Sample::default()
        };
        assert!(c.update(keys, t0).is_some());
    }

    #[test]
    fn sample_uses_deltas_of_cumulative_counters() {
        let mut c = BitrateController::new(10_000_000);
        let mut stats = StreamStatistics::default();
        stats.packets_sent = 1000;
        stats.packets_retransmitted = 100;
        stats.in_flight_media_duration = Duration::from_millis(300);
        stats.max_acceptable_in_flight_duration = Duration::from_millis(600);
        // First observation has no baseline: no loss is inferred.
        let first = c.sample(&stats, 0);
        assert_eq!(first.loss_ratio, 0.0);
        assert!((first.pressure - 0.5).abs() < 1e-9);
        stats.packets_sent = 1200;
        stats.packets_retransmitted = 120;
        let second = c.sample(&stats, 1);
        assert!((second.loss_ratio - 0.1).abs() < 1e-9);
        assert_eq!(second.keyframe_requests, 1);
        // Missing window yields zero pressure, never a division by zero.
        stats.max_acceptable_in_flight_duration = Duration::ZERO;
        assert_eq!(c.sample(&stats, 0).pressure, 0.0);
    }
}
