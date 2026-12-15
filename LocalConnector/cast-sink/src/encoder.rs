//! Producer control: tell the host's capture encoder to emit a keyframe or to
//! change video bitrate. Writes bounded newline-delimited JSON back on the
//! admitted host socket (see cli/src/host/backchannel.rs). Never blocks the
//! media loop: commands go through a small queue to a writer thread, and a
//! full queue drops the command (the next PLI or tick re-sends it).
use crate::local::HostStream;
use std::io::Write;
use std::sync::mpsc::{sync_channel, SyncSender, TrySendError};
use std::time::Duration;

pub trait EncoderControl: Send + Sync {
    fn request_keyframe(&self) -> bool;
    fn set_video_bitrate(&self, bits_per_second: u32) -> bool;
}

pub struct HostEncoderControl {
    tx: SyncSender<String>,
}

impl HostEncoderControl {
    pub fn spawn(mut stream: HostStream) -> Self {
        let (tx, rx) = sync_channel::<String>(8);
        let _ = stream.set_write_timeout(Some(Duration::from_millis(500)));
        std::thread::spawn(move || {
            while let Ok(line) = rx.recv() {
                if stream.write_all(line.as_bytes()).is_err() {
                    return;
                }
            }
        });
        Self { tx }
    }

    fn send(&self, line: String) -> bool {
        match self.tx.try_send(line) {
            Ok(()) => true,
            Err(TrySendError::Full(_) | TrySendError::Disconnected(_)) => false,
        }
    }
}

impl EncoderControl for HostEncoderControl {
    fn request_keyframe(&self) -> bool {
        self.send("{\"command\":\"keyframe\"}\n".into())
    }

    fn set_video_bitrate(&self, bits_per_second: u32) -> bool {
        self.send(format!(
            "{{\"command\":\"bitrate\",\"videoBitsPerSecond\":{bits_per_second}}}\n"
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader};

    #[cfg(unix)]
    #[test]
    fn writes_the_host_backchannel_wire_format() {
        let (a, b) = std::os::unix::net::UnixStream::pair().unwrap();
        let control = HostEncoderControl::spawn(HostStream::Unix(a));
        assert!(control.request_keyframe());
        assert!(control.set_video_bitrate(3_500_000));
        let mut lines = BufReader::new(b).lines();
        assert_eq!(lines.next().unwrap().unwrap(), r#"{"command":"keyframe"}"#);
        assert_eq!(
            lines.next().unwrap().unwrap(),
            r#"{"command":"bitrate","videoBitsPerSecond":3500000}"#
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_stalled_host_never_blocks_the_caller() {
        let (a, _b) = std::os::unix::net::UnixStream::pair().unwrap();
        let control = HostEncoderControl::spawn(HostStream::Unix(a));
        let started = std::time::Instant::now();
        for _ in 0..10_000 {
            control.request_keyframe();
        }
        assert!(started.elapsed() < Duration::from_secs(1));
    }
}
