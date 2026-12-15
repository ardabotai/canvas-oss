//! All wire protocol, trust, encryption and RTP/RTCP belong to Chromiacast.
use crate::{media::Config, Result};
use chromiacast::*;
use std::{net::SocketAddr, time::Duration};
use tokio::sync::mpsc;

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupOutcome {
    pub sender_shutdown: bool,
    pub application_stop: bool,
    pub connection_close: bool,
}

impl CleanupOutcome {
    // No receiver/session resources were acquired yet.
    pub fn not_started() -> Self {
        Self {
            sender_shutdown: true,
            application_stop: true,
            connection_close: true,
        }
    }

    pub fn detail(&self) -> serde_json::Value {
        let mut detail = serde_json::to_value(self).unwrap();
        detail["confirmed"] = self.result().is_ok().into();
        if let Err(error) = self.result() {
            detail["error"] = error.into();
        }
        detail
    }

    pub fn result(&self) -> Result<()> {
        if self.sender_shutdown && self.application_stop && self.connection_close {
            Ok(())
        } else {
            Err("cast_cleanup_unconfirmed")
        }
    }
}

#[derive(Debug)]
pub struct ConnectFailure {
    pub error: &'static str,
    pub cleanup: CleanupOutcome,
}

impl From<&'static str> for ConnectFailure {
    fn from(error: &'static str) -> Self {
        Self {
            error,
            cleanup: CleanupOutcome::not_started(),
        }
    }
}

// Explicit receiver idle apps that a Cast Streaming LAUNCH may displace.
const DISPLACEABLE_IDLE_APP_IDS: &[&str] = &[
    "E8C28D3C", // Chromecast Backdrop: firmware idle/ambient screen.
];

fn validate_receiver_apps<'a>(app_ids: impl IntoIterator<Item = &'a str>) -> Result<()> {
    if app_ids
        .into_iter()
        .any(|id| !DISPLACEABLE_IDLE_APP_IDS.contains(&id))
    {
        Err("cast_receiver_busy")
    } else {
        Ok(())
    }
}

// Only log bounded app IDs, never receiver payloads, names or session IDs.
fn diagnostic_app_id(id: &str) -> &str {
    if id.len() == 8 && id.bytes().all(|b| b.is_ascii_hexdigit()) {
        id
    } else {
        "<redacted>"
    }
}

// Shared read-only policy for probe and the immediate pre-launch recheck.
async fn receiver_status(connection: &CastConnection) -> Result<serde_json::Value> {
    let status = connection
        .status()
        .await
        .map_err(|_| "cast_status_failed")?;
    let idle = validate_receiver_apps(status.applications().iter().map(CastApp::app_id)).is_ok();
    let app_ids: Vec<_> = status
        .applications()
        .iter()
        .take(16)
        .map(|app| diagnostic_app_id(app.app_id()))
        .collect();
    Ok(serde_json::json!({"ok":true,"state":if idle { "idle" } else { "busy" },"appIds":app_ids}))
}

async fn verify_identity(connection: &CastConnection, expected_id: Option<&str>) -> Result<()> {
    if let Some(id) = expected_id {
        let info = connection
            .get_device_info()
            .await
            .map_err(|_| "cast_identity_unavailable")?;
        if normalize_id(info.device_id()) != normalize_id(id) {
            return Err("cast_identity_mismatch");
        }
    }
    Ok(())
}

/// Authenticate, observe status and close our connection. Never launch or STOP.
pub async fn probe(address: SocketAddr, expected_id: Option<&str>) -> Result<serde_json::Value> {
    let connection = CastConnection::connect_address(address)
        .await
        .map_err(|_| "cast_authentication_failed")?;
    let result = async {
        verify_identity(&connection, expected_id).await?;
        receiver_status(&connection).await
    }
    .await;
    let close = connection
        .close()
        .await
        .map_err(|_| "cast_probe_close_failed");
    // Preserve the initiating error, while always attempting connection close.
    let status = result?;
    close?;
    Ok(status)
}

pub fn offer(config: &Config) -> Result<Offer> {
    Offer::builder()
        .audio(AudioStreamConfig {
            codec: AudioCodec::Opus,
            bit_rate: AUDIO_BIT_RATE,
            sample_rate: 48000,
            channels: config.channels,
            target_delay: Duration::from_millis(u64::from(TARGET_DELAY_MS)),
        })
        .video(VideoStreamConfig {
            codec: VideoCodec::Vp8,
            max_bit_rate: VIDEO_BIT_RATE,
            max_frame_rate: Framerate::new(FRAME_RATE, 1).map_err(|_| "invalid_offer")?,
            resolutions: vec![
                Resolution::new(config.width, config.height).map_err(|_| "invalid_offer")?
            ],
            target_delay: Duration::from_millis(u64::from(TARGET_DELAY_MS)),
        })
        .build()
        .map_err(|_| "invalid_offer")
}

// Encoder contract in host/extension/capture.js. Resolution, frame rate, audio
// and delay are fixed, so tighter receiver constraints fail before sending.
// Video bitrate is adjustable through the host back channel: a receiver
// maximum between the adaptation floor and this ceiling is honored.
pub const VIDEO_BIT_RATE: u32 = 10_000_000;
const AUDIO_BIT_RATE: u32 = 128_000;
const FRAME_RATE: u32 = 30;
const TARGET_DELAY_MS: u32 = 400;

/// What the receiver ANSWER allows within the host encoder's contract.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Negotiated {
    /// Upper bound for congestion-driven video bitrate.
    pub video_max_bit_rate: u32,
}

pub fn validate_answer(answer: &Answer, config: &Config) -> Result<Negotiated> {
    answer.validate().map_err(|_| "cast_invalid_answer")?;
    if answer.send_indexes.len() != 2
        || !answer.send_indexes.contains(&0)
        || !answer.send_indexes.contains(&1)
    {
        return Err("cast_rejected_av");
    }
    let mut negotiated = Negotiated {
        video_max_bit_rate: VIDEO_BIT_RATE,
    };
    if let Some(constraints) = &answer.constraints {
        if let Some(audio) = &constraints.audio {
            if audio.max_sample_rate.is_some_and(|v| v < 48000)
                || audio.max_channels.is_some_and(|v| v < config.channels)
                || audio.min_bit_rate.is_some_and(|v| v > AUDIO_BIT_RATE)
                || audio.max_bit_rate.is_some_and(|v| v < AUDIO_BIT_RATE)
                || audio.max_delay.is_some_and(|v| v < TARGET_DELAY_MS)
            {
                return Err("cast_encoder_constraints_unsupported");
            }
        }
        if let Some(video) = &constraints.video {
            let ceiling = video
                .max_bit_rate
                .map_or(VIDEO_BIT_RATE, |v| v.min(VIDEO_BIT_RATE));
            if video.min_bit_rate.is_some_and(|v| v > ceiling)
                || ceiling < crate::adapt::MIN_VIDEO_BITRATE
                || video.max_delay.is_some_and(|v| v < TARGET_DELAY_MS)
                || video.max_pixels_per_second.is_some_and(|v| {
                    !v.is_finite()
                        || v < f64::from(config.width)
                            * f64::from(config.height)
                            * f64::from(FRAME_RATE)
                })
                || video
                    .min_resolution
                    .is_some_and(|v| v.width() > config.width || v.height() > config.height)
                || video.max_dimensions.is_some_and(|v| {
                    v.width < config.width
                        || v.height < config.height
                        || v.frame_rate
                            .is_some_and(|rate| rate.as_f64() < f64::from(FRAME_RATE))
                })
            {
                return Err("cast_encoder_constraints_unsupported");
            }
            negotiated.video_max_bit_rate = ceiling;
        }
    }
    Ok(negotiated)
}

pub struct Sink {
    connection: CastConnection,
    app: CastApp,
    pub negotiated: Negotiated,
    pub session: SenderSession,
    pub events: mpsc::Receiver<SenderEvent>,
    pub control: tokio::sync::broadcast::Receiver<ControlEvent>,
}
impl Sink {
    pub async fn connect(
        address: SocketAddr,
        expected_id: Option<&str>,
        config: &Config,
    ) -> std::result::Result<Self, ConnectFailure> {
        let connection = CastConnection::connect_address(address)
            .await
            .map_err(|_| "cast_authentication_failed")?;
        let prepared = async {
            verify_identity(&connection, expected_id).await?;
            if connection
                .get_app_availability(APP_MIRRORING)
                .await
                .map_err(|_| "cast_availability_failed")?
                != AppAvailability::Available
            {
                return Err("cast_streaming_unavailable");
            }
            // Only known idle apps may be displaced. Observing Backdrop does not
            // confer ownership; teardown still only STOPs the app we launch.
            let status = receiver_status(&connection).await?;
            if status["state"] != "idle" {
                eprintln!(
                    "{}",
                    serde_json::json!({"error":"cast_receiver_busy","appIds":status["appIds"]})
                );
                return Err("cast_receiver_busy");
            }
            let offer = offer(config)?;
            let transport = UdpTransport::bind(
                if address.is_ipv4() {
                    "0.0.0.0:0"
                } else {
                    "[::]:0"
                }
                .parse()
                .unwrap(),
            )
            .await
            .map_err(|_| "cast_udp_failed")?;
            Ok((offer, transport))
        }
        .await;
        let (offer, transport) = match prepared {
            Ok(v) => v,
            Err(e) => {
                let close = connection.close().await;
                return Err(ConnectFailure {
                    error: e,
                    cleanup: CleanupOutcome {
                        connection_close: close.is_ok(),
                        ..CleanupOutcome::not_started()
                    },
                });
            }
        };
        let app = match connection.launch(APP_MIRRORING).await {
            Ok(a) => a,
            Err(_) => {
                let close = connection.close().await;
                // LAUNCH may have reached the receiver without its reply reaching
                // us. No owned app handle means we cannot confirm an owned STOP.
                return Err(ConnectFailure {
                    error: "cast_launch_failed",
                    cleanup: CleanupOutcome {
                        application_stop: false,
                        connection_close: close.is_ok(),
                        ..CleanupOutcome::not_started()
                    },
                });
            }
        };
        let mut sender_shutdown = true;
        let negotiated = async {
            let answer = connection
                .exchange_offer(&offer, &app)
                .await
                .map_err(|_| "cast_negotiation_failed")?;
            let negotiated = validate_answer(&answer, config)?;
            let (session, events) =
                SenderSession::start_address(&offer, &answer, address, transport)
                    .await
                    .map_err(|_| "cast_sender_failed")?;
            if session.video().is_none() || session.audio().is_none() {
                sender_shutdown = session.shutdown().await.is_ok();
                return Err("cast_rejected_av");
            }
            Ok((session, events, negotiated))
        }
        .await;
        match negotiated {
            Ok((session, events, negotiated)) => {
                let control = connection.subscribe();
                Ok(Self {
                    connection,
                    app,
                    negotiated,
                    session,
                    events,
                    control,
                })
            }
            Err(e) => {
                let stop = connection.stop(&app).await;
                let close = connection.close().await;
                Err(ConnectFailure {
                    error: e,
                    cleanup: CleanupOutcome {
                        sender_shutdown,
                        application_stop: stop.is_ok(),
                        connection_close: close.is_ok(),
                    },
                })
            }
        }
    }
    pub async fn close(self) -> CleanupOutcome {
        // Always attempt every owned teardown step, even if an earlier step fails.
        // A Nest Hub stop/close may be unconfirmed; never erase that uncertainty
        // or the initiating send/control failure with an assumed successful stop.
        let sender = self.session.shutdown().await;
        let stop = self.connection.stop(&self.app).await;
        let close = self.connection.close().await;
        CleanupOutcome {
            sender_shutdown: sender.is_ok(),
            application_stop: stop.is_ok(),
            connection_close: close.is_ok(),
        }
    }
}
pub fn normalize_id(id: &str) -> String {
    id.chars()
        .filter(|c| *c != '-')
        .flat_map(char::to_lowercase)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cleanup_requires_all_three_teardown_steps() {
        for sender_shutdown in [false, true] {
            for application_stop in [false, true] {
                for connection_close in [false, true] {
                    let outcome = CleanupOutcome {
                        sender_shutdown,
                        application_stop,
                        connection_close,
                    };
                    assert_eq!(
                        outcome.result().is_ok(),
                        sender_shutdown && application_stop && connection_close
                    );
                }
            }
        }
    }

    #[test]
    fn empty_receiver_is_available() {
        assert_eq!(validate_receiver_apps([]), Ok(()));
    }

    #[test]
    fn backdrop_only_is_available() {
        assert_eq!(validate_receiver_apps(["E8C28D3C"]), Ok(()));
    }

    #[test]
    fn non_idle_apps_are_busy() {
        // YouTube, Netflix, existing Cast Streaming, and unknown/malformed IDs
        // must never be treated as idle (including future Nova CAF IDs).
        for id in [
            "233637DE",
            "CA5E8412",
            APP_MIRRORING,
            "DEADBEEF",
            "",
            "e8c28d3c",
        ] {
            assert_eq!(validate_receiver_apps([id]), Err("cast_receiver_busy"));
        }
    }

    #[test]
    fn mixed_backdrop_and_youtube_are_busy() {
        for ids in [["E8C28D3C", "233637DE"], ["233637DE", "E8C28D3C"]] {
            assert_eq!(validate_receiver_apps(ids), Err("cast_receiver_busy"));
        }
    }

    #[test]
    fn busy_diagnostics_only_expose_bounded_hex_app_ids() {
        assert_eq!(diagnostic_app_id("233637DE"), "233637DE");
        for id in [
            "",
            "receiver session data",
            "233637DE\n",
            "123456789",
            "secret!!",
        ] {
            assert_eq!(diagnostic_app_id(id), "<redacted>");
        }
    }
}
