//! Retain each encoded frame while the receiver catches up; never skip dependencies.
use crate::Result;
use chromiacast::StreamStatistics;
use std::{future::Future, time::Duration};

pub const STALL_TIMEOUT: Duration = Duration::from_secs(10);
const SOFT_LIMIT: Duration = Duration::from_secs(1);
const POLL_INTERVAL: Duration = Duration::from_millis(20);

/// One absolute deadline covers pressure polling and enqueue acknowledgment.
/// Partial relief above the soft limit does not restart the deadline.
pub async fn send_when_ready<S, F, E, T>(mut statistics: S, enqueue: E) -> Result<T>
where
    S: FnMut() -> F,
    F: Future<Output = Result<StreamStatistics>>,
    E: Future<Output = Result<T>>,
{
    tokio::time::timeout(STALL_TIMEOUT, async {
        loop {
            let pressure = statistics().await?;
            if pressure.in_flight_frames == 0 || pressure.in_flight_media_duration <= SOFT_LIMIT {
                return enqueue.await;
            }
            tokio::time::sleep(POLL_INTERVAL).await;
        }
    })
    .await
    .map_err(|_| "cast_backpressure_stalled")?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use tokio::time::Instant;

    fn pressure(frames: usize, millis: u64) -> StreamStatistics {
        let mut stats = StreamStatistics::default();
        stats.in_flight_frames = frames;
        stats.in_flight_media_duration = Duration::from_millis(millis);
        stats
    }

    #[tokio::test(start_paused = true)]
    async fn waits_for_relief_then_enqueues_the_retained_frame_once() {
        let start = Instant::now();
        let calls = Cell::new(0);
        let sent = Cell::new(0);
        let frame = vec![1, 2, 3];
        let result = send_when_ready(
            || {
                let n = calls.get();
                calls.set(n + 1);
                std::future::ready(Ok(pressure(30, if n < 150 { 1100 } else { 1000 })))
            },
            async {
                sent.set(sent.get() + 1);
                Ok(frame)
            },
        )
        .await;
        assert_eq!(result, Ok(vec![1, 2, 3]));
        assert_eq!(sent.get(), 1);
        assert_eq!(Instant::now() - start, Duration::from_secs(3));
    }

    #[tokio::test(start_paused = true)]
    async fn continuing_pressure_has_an_absolute_deadline_and_never_enqueues() {
        let start = Instant::now();
        let calls = Cell::new(0);
        let sent = Cell::new(false);
        let result = send_when_ready(
            || {
                calls.set(calls.get() + 1);
                // Even apparent progress must not extend this wait forever.
                std::future::ready(Ok(pressure(30, 2000 - calls.get().min(999))))
            },
            async {
                sent.set(true);
                Ok(())
            },
        )
        .await;
        assert_eq!(result, Err("cast_backpressure_stalled"));
        assert_eq!(Instant::now() - start, STALL_TIMEOUT);
        assert!(!sent.get());
    }

    #[tokio::test(start_paused = true)]
    async fn empty_or_at_limit_pressure_enqueues_without_sleeping() {
        for stats in [pressure(0, 1100), pressure(30, 1000)] {
            let start = Instant::now();
            assert_eq!(
                send_when_ready(|| std::future::ready(Ok(stats.clone())), async { Ok(()) }).await,
                Ok(())
            );
            assert_eq!(Instant::now(), start);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn unresponsive_statistics_and_enqueue_are_also_bounded() {
        assert_eq!(
            send_when_ready(std::future::pending::<Result<StreamStatistics>>, async {
                Ok(())
            })
            .await,
            Err("cast_backpressure_stalled")
        );
        assert_eq!(
            send_when_ready(
                || std::future::ready(Ok(pressure(0, 0))),
                std::future::pending::<Result<()>>()
            )
            .await,
            Err("cast_backpressure_stalled")
        );
    }

    #[tokio::test(start_paused = true)]
    async fn stop_cancels_pressure_wait_without_enqueuing() {
        let start = Instant::now();
        let sent = Cell::new(false);
        let send = send_when_ready(|| std::future::ready(Ok(pressure(30, 1100))), async {
            sent.set(true);
            Ok(())
        });
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_millis(50)) => {},
            _ = send => panic!("pressure must still be blocking"),
        }
        assert!(!sent.get());
        assert_eq!(Instant::now() - start, Duration::from_millis(50));
    }

    #[tokio::test(start_paused = true)]
    async fn sender_failures_propagate_without_retry() {
        let sent = Cell::new(false);
        assert_eq!(
            send_when_ready(|| std::future::ready(Err("cast_sender_failed")), async {
                sent.set(true);
                Ok(())
            })
            .await,
            Err("cast_sender_failed")
        );
        assert!(!sent.get());
        assert_eq!(
            send_when_ready(|| std::future::ready(Ok(pressure(0, 0))), async {
                Err::<(), _>("cast_enqueue_failed")
            })
            .await,
            Err("cast_enqueue_failed")
        );
    }
}
