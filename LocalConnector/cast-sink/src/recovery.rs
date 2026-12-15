//! Live-session recovery policy, clock-injected for hardware-free tests.
//!
//! * Keyframes: receiver picture loss asks the producer for a keyframe instead
//!   of ending the session. A request that is never answered still fails.
//! * Reconnect: a bounded number of fresh owned sessions after sender-side
//!   transport failures, only after confirmed owned teardown and the normal
//!   idle recheck in `Sink::connect`. Never after the receiver or another
//!   sender stopped us, and never on busy.
use std::time::{Duration, Instant};

/// Re-send an unanswered keyframe request at this spacing.
const KEYFRAME_RESEND: Duration = Duration::from_secs(1);
/// Coalesce PLI/NeedsKeyFrame bursts into one request.
const KEYFRAME_COALESCE: Duration = Duration::from_millis(300);
/// The producer's safety-net keyframe interval is 10 s; on-demand requests are
/// resent every second, so 6 s without any keyframe means the producer cannot
/// honor them.
pub const KEYFRAME_DEADLINE: Duration = Duration::from_secs(6);

#[derive(Debug, Default)]
pub struct KeyframeTracker {
    awaiting_since: Option<Instant>,
    last_sent: Option<Instant>,
    pub requests: u64,
    pub recovered: u64,
    window_requests: u32,
}

impl KeyframeTracker {
    /// Record a receiver request. Returns true when a producer request should
    /// be written now.
    pub fn on_request(&mut self, now: Instant) -> bool {
        self.requests += 1;
        self.window_requests += 1;
        self.awaiting_since.get_or_insert(now);
        let send = self
            .last_sent
            .is_none_or(|at| now.saturating_duration_since(at) >= KEYFRAME_COALESCE);
        if send {
            self.last_sent = Some(now);
        }
        send
    }

    /// Start waiting for a keyframe without a receiver request (new session).
    pub fn require(&mut self, now: Instant) {
        self.awaiting_since.get_or_insert(now);
        self.last_sent = Some(now);
    }

    pub fn awaiting(&self) -> bool {
        self.awaiting_since.is_some()
    }

    pub fn on_video(&mut self, key: bool) {
        if key && self.awaiting_since.take().is_some() {
            self.recovered += 1;
        }
    }

    /// Returns `Ok(true)` when the request should be re-sent.
    pub fn poll(&mut self, now: Instant) -> crate::Result<bool> {
        let Some(since) = self.awaiting_since else {
            return Ok(false);
        };
        if now.saturating_duration_since(since) > KEYFRAME_DEADLINE {
            return Err("encoder_keyframe_unavailable");
        }
        let resend = self
            .last_sent
            .is_none_or(|at| now.saturating_duration_since(at) >= KEYFRAME_RESEND);
        if resend {
            self.last_sent = Some(now);
        }
        Ok(resend)
    }

    /// Requests since the last call; feeds the bitrate controller.
    pub fn take_window(&mut self) -> u32 {
        std::mem::take(&mut self.window_requests)
    }
}

/// Sender-side transport failures where a fresh owned session can help.
/// Control-channel closure (receiver/app stopped, another sender), busy,
/// identity, media and host errors are terminal.
pub fn reconnectable(error: &str) -> bool {
    matches!(
        error,
        "cast_receiver_timeout"
            | "cast_sender_failed"
            | "cast_enqueue_failed"
            | "cast_backpressure_stalled"
    )
}

pub const MAX_RECONNECTS: usize = 2;
const RECONNECT_WINDOW: Duration = Duration::from_secs(600);
const BACKOFF: [Duration; MAX_RECONNECTS] = [Duration::from_secs(1), Duration::from_secs(3)];

#[derive(Debug, Default)]
pub struct ReconnectPolicy {
    attempts: Vec<Instant>,
}

impl ReconnectPolicy {
    /// Backoff before the next attempt, or None when the budget is spent.
    pub fn next(&mut self, now: Instant) -> Option<Duration> {
        self.attempts
            .retain(|at| now.saturating_duration_since(*at) < RECONNECT_WINDOW);
        let delay = *BACKOFF.get(self.attempts.len())?;
        self.attempts.push(now);
        Some(delay)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MS: Duration = Duration::from_millis(1);

    #[test]
    fn picture_loss_bursts_coalesce_into_one_producer_request() {
        let t0 = Instant::now();
        let mut k = KeyframeTracker::default();
        assert!(k.on_request(t0));
        assert!(!k.on_request(t0 + 50 * MS));
        assert!(!k.on_request(t0 + 299 * MS));
        assert!(k.on_request(t0 + 300 * MS));
        assert_eq!(k.requests, 4);
        assert_eq!(k.take_window(), 4);
        assert_eq!(k.take_window(), 0);
    }

    #[test]
    fn keyframe_clears_the_request_and_counts_recovery() {
        let t0 = Instant::now();
        let mut k = KeyframeTracker::default();
        k.on_request(t0);
        k.on_video(false);
        assert!(k.awaiting());
        k.on_video(true);
        assert!(!k.awaiting());
        assert_eq!(k.recovered, 1);
        // Unrequested keyframes are not recoveries.
        k.on_video(true);
        assert_eq!(k.recovered, 1);
        assert_eq!(k.poll(t0 + Duration::from_secs(60)), Ok(false));
    }

    #[test]
    fn unanswered_request_is_resent_then_fails_closed() {
        let t0 = Instant::now();
        let mut k = KeyframeTracker::default();
        k.on_request(t0);
        assert_eq!(k.poll(t0 + 500 * MS), Ok(false));
        assert_eq!(k.poll(t0 + 1000 * MS), Ok(true));
        assert_eq!(k.poll(t0 + 1500 * MS), Ok(false));
        assert_eq!(k.poll(t0 + 2000 * MS), Ok(true));
        assert_eq!(
            k.poll(t0 + KEYFRAME_DEADLINE + MS),
            Err("encoder_keyframe_unavailable")
        );
    }

    #[test]
    fn new_session_requires_a_keyframe_before_media() {
        let t0 = Instant::now();
        let mut k = KeyframeTracker::default();
        k.require(t0);
        assert!(k.awaiting());
        assert_eq!(k.requests, 0, "a fresh session is not a receiver request");
        k.on_video(true);
        assert!(!k.awaiting());
    }

    #[test]
    fn only_sender_transport_failures_reconnect() {
        for e in [
            "cast_receiver_timeout",
            "cast_sender_failed",
            "cast_enqueue_failed",
            "cast_backpressure_stalled",
        ] {
            assert!(reconnectable(e), "{e}");
        }
        for e in [
            "cast_control_closed",
            "cast_receiver_busy",
            "cast_identity_mismatch",
            "cast_rejected_av",
            "host_stream_ended",
            "media_timeline_discontinuity",
            "encoder_keyframe_unavailable",
            "cast_cleanup_unconfirmed",
        ] {
            assert!(!reconnectable(e), "{e}");
        }
    }

    #[test]
    fn reconnect_budget_is_bounded_with_backoff_and_window() {
        let t0 = Instant::now();
        let mut p = ReconnectPolicy::default();
        assert_eq!(p.next(t0), Some(Duration::from_secs(1)));
        assert_eq!(p.next(t0 + MS), Some(Duration::from_secs(3)));
        assert_eq!(p.next(t0 + 2 * MS), None);
        // Budget recovers only after a long stable window.
        assert_eq!(p.next(t0 + RECONNECT_WINDOW - MS), None);
        assert_eq!(
            p.next(t0 + RECONNECT_WINDOW + 3 * MS),
            Some(Duration::from_secs(1))
        );
    }
}
