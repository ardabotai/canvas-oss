//! Encoder control from the admitted live consumer (the Cast sink) back to the
//! capture page: on-demand keyframes after receiver picture loss and
//! congestion-driven video bitrate. Newline-delimited JSON on the same private
//! socket that carries the WebM. Only these two bounded commands exist; they
//! cannot navigate, script or reach anything beyond the owned encoder.
use super::viewer::Viewer;
use serde_json::Value;
use std::io::{self, Read};
use std::sync::Arc;
use std::time::{Duration, Instant};

pub const MAX_LINE: usize = 256;
pub const MIN_VIDEO_BITRATE: u64 = 1_000_000;
pub const MAX_VIDEO_BITRATE: u64 = 10_000_000;
const MIN_KEYFRAME_SPACING: Duration = Duration::from_millis(100);
const MIN_BITRATE_SPACING: Duration = Duration::from_millis(250);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EncoderCommand {
    KeyFrame,
    VideoBitrate(u64),
}

/// Encoder operations the capture implementation provides for one generation.
pub trait EncoderControl {
    fn request_keyframe(&self, generation: u64) -> Result<(), crate::Error>;
    fn set_video_bitrate(&self, generation: u64, bits_per_second: u64) -> Result<(), crate::Error>;
}

pub fn parse(line: &[u8]) -> Result<EncoderCommand, &'static str> {
    if line.len() > MAX_LINE {
        return Err("encoder_command_too_large");
    }
    let value: Value = serde_json::from_slice(line).map_err(|_| "invalid_encoder_command")?;
    let object = value.as_object().ok_or("invalid_encoder_command")?;
    match object.get("command").and_then(Value::as_str) {
        Some("keyframe") if object.len() == 1 => Ok(EncoderCommand::KeyFrame),
        Some("bitrate") if object.len() == 2 => {
            let bps = object
                .get("videoBitsPerSecond")
                .and_then(Value::as_u64)
                .ok_or("invalid_encoder_command")?;
            Ok(EncoderCommand::VideoBitrate(
                bps.clamp(MIN_VIDEO_BITRATE, MAX_VIDEO_BITRATE),
            ))
        }
        _ => Err("invalid_encoder_command"),
    }
}

/// Drops commands that arrive faster than the encoder can usefully act on.
/// The latest bitrate wins once the spacing has elapsed.
#[derive(Default)]
pub struct Limiter {
    last_keyframe: Option<Instant>,
    last_bitrate: Option<Instant>,
}

impl Limiter {
    pub fn admit(&mut self, command: EncoderCommand, now: Instant) -> bool {
        let (slot, spacing) = match command {
            EncoderCommand::KeyFrame => (&mut self.last_keyframe, MIN_KEYFRAME_SPACING),
            EncoderCommand::VideoBitrate(_) => (&mut self.last_bitrate, MIN_BITRATE_SPACING),
        };
        if slot.is_some_and(|at| now.saturating_duration_since(at) < spacing) {
            return false;
        }
        *slot = Some(now);
        true
    }
}

/// Serve commands until the consumer goes away. A malformed or oversized
/// command closes the consumer: the only writer is our own sink.
pub fn serve(
    mut reader: impl Read,
    viewer: Arc<Viewer>,
    dispatch: impl Fn(EncoderCommand) -> Result<(), crate::Error>,
) {
    let mut limiter = Limiter::default();
    let mut line = Vec::with_capacity(MAX_LINE);
    let mut buf = [0u8; 512];
    while !viewer.closed() {
        let n = match reader.read(&mut buf) {
            Ok(0) => return,
            Ok(n) => n,
            Err(e)
                if matches!(
                    e.kind(),
                    io::ErrorKind::WouldBlock
                        | io::ErrorKind::TimedOut
                        | io::ErrorKind::Interrupted
                ) =>
            {
                continue
            }
            Err(_) => return,
        };
        for &byte in &buf[..n] {
            if byte != b'\n' {
                if line.len() >= MAX_LINE {
                    viewer.close();
                    return;
                }
                line.push(byte);
                continue;
            }
            let command = match parse(&line) {
                Ok(command) => command,
                Err(_) => {
                    viewer.close();
                    return;
                }
            };
            line.clear();
            if viewer.closed() {
                return;
            }
            if limiter.admit(command, Instant::now()) {
                // Encoder control is best-effort; a failed call never tears
                // down media. Capture health still owns failure detection.
                let _ = dispatch(command);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::ipc::IpcStream;
    use std::io::Write;
    use std::sync::Mutex;

    #[test]
    fn parses_only_the_two_bounded_commands() {
        assert_eq!(
            parse(br#"{"command":"keyframe"}"#),
            Ok(EncoderCommand::KeyFrame)
        );
        assert_eq!(
            parse(br#"{"command":"bitrate","videoBitsPerSecond":4000000}"#),
            Ok(EncoderCommand::VideoBitrate(4_000_000))
        );
        // Clamped to the offered ceiling and the floor.
        assert_eq!(
            parse(br#"{"command":"bitrate","videoBitsPerSecond":99000000}"#),
            Ok(EncoderCommand::VideoBitrate(MAX_VIDEO_BITRATE))
        );
        assert_eq!(
            parse(br#"{"command":"bitrate","videoBitsPerSecond":1}"#),
            Ok(EncoderCommand::VideoBitrate(MIN_VIDEO_BITRATE))
        );
        for bad in [
            &br#"{"command":"keyframe","x":1}"#[..],
            br#"{"command":"navigate","url":"https://example.com"}"#,
            br#"{"command":"bitrate","videoBitsPerSecond":-5}"#,
            br#"{"command":"bitrate"}"#,
            br#"["keyframe"]"#,
            b"not json",
        ] {
            assert_eq!(parse(bad), Err("invalid_encoder_command"));
        }
        assert_eq!(
            parse(&[b' '; MAX_LINE + 1]),
            Err("encoder_command_too_large")
        );
    }

    #[test]
    fn limiter_coalesces_bursts_per_command_kind() {
        let mut limiter = Limiter::default();
        let t0 = Instant::now();
        assert!(limiter.admit(EncoderCommand::KeyFrame, t0));
        assert!(!limiter.admit(EncoderCommand::KeyFrame, t0 + Duration::from_millis(50)));
        // Independent budget for bitrate.
        assert!(limiter.admit(EncoderCommand::VideoBitrate(2_000_000), t0));
        assert!(limiter.admit(EncoderCommand::KeyFrame, t0 + Duration::from_millis(100)));
        assert!(!limiter.admit(
            EncoderCommand::VideoBitrate(3_000_000),
            t0 + Duration::from_millis(200)
        ));
        assert!(limiter.admit(
            EncoderCommand::VideoBitrate(3_000_000),
            t0 + Duration::from_millis(250)
        ));
    }

    #[test]
    fn serve_dispatches_commands_and_closes_on_protocol_violation() {
        let (mut sink_side, host_side) = IpcStream::pair().unwrap();
        let viewer = Viewer::new(host_side.try_clone().unwrap(), 4, |_| {});
        let seen = Arc::new(Mutex::new(Vec::new()));
        let record = seen.clone();
        let served = viewer.clone();
        let thread = std::thread::spawn(move || {
            serve(host_side, served, move |command| {
                record.lock().unwrap().push(command);
                Ok(())
            })
        });
        sink_side
            .write_all(b"{\"command\":\"keyframe\"}\n{\"command\":\"bitrate\",\"videoBitsPerSecond\":3000000}\n")
            .unwrap();
        // Coalesced: arrives within the keyframe spacing.
        sink_side
            .write_all(b"{\"command\":\"keyframe\"}\n")
            .unwrap();
        sink_side.write_all(b"{\"command\":\"reload\"}\n").unwrap();
        thread.join().unwrap();
        assert!(viewer.closed(), "unknown command must close the consumer");
        assert_eq!(
            *seen.lock().unwrap(),
            vec![
                EncoderCommand::KeyFrame,
                EncoderCommand::VideoBitrate(3_000_000)
            ]
        );
    }

    #[test]
    fn serve_closes_on_unterminated_oversized_line() {
        let (mut sink_side, host_side) = IpcStream::pair().unwrap();
        let viewer = Viewer::new(host_side.try_clone().unwrap(), 1, |_| {});
        let served = viewer.clone();
        let thread = std::thread::spawn(move || serve(host_side, served, |_| Ok(())));
        sink_side.write_all(&[b'a'; MAX_LINE + 8]).unwrap();
        thread.join().unwrap();
        assert!(viewer.closed());
    }
}
