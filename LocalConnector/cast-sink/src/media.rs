//! Adapt the host's streaming WebM into complete access units, never RTP.
use crate::Result;
use bytes::Bytes;
use chromiacast::{EncodedFrame, FrameDependency};
use std::{
    io::Read,
    time::{Duration, Instant},
};
use webm_iterable::{
    matroska_spec::{Master, MatroskaSpec as Tag, SimpleBlock},
    WebmIterator,
};

pub const MAX_FRAME: usize = 1024 * 1024;
#[derive(Clone, Debug, PartialEq)]
pub struct Config {
    pub width: u32,
    pub height: u32,
    pub channels: u8,
}
#[derive(Debug)]
pub struct Packet {
    pub video: bool,
    pub key: bool,
    pub timestamp: Duration,
    pub duration: Option<Duration>,
    pub data: Bytes,
}
impl Packet {
    pub fn encoded(self, origin: Instant) -> EncodedFrame {
        let mut frame = EncodedFrame::new(
            if self.key {
                FrameDependency::KeyFrame
            } else {
                FrameDependency::Delta
            },
            self.data,
            self.timestamp,
            origin + self.timestamp,
        );
        frame.duration = self.duration;
        frame
    }
}
#[derive(Debug)]
pub enum Media {
    Config(Config),
    Packet(Packet),
}
#[derive(Default)]
struct Track {
    id: u64,
    kind: u64,
    codec: String,
    width: u32,
    height: u32,
    channels: u8,
    rate: f64,
    delay: u64,
    private: Vec<u8>,
}

// RFC 6716 section 3: a packet's TOC describes frame size/count. No decoding.
fn opus_duration(data: &[u8]) -> Result<Duration> {
    let toc = *data.first().ok_or("invalid_opus")?;
    let config = toc >> 3;
    let micros = if config >= 16 {
        2500 << (config & 3)
    } else if config >= 12 {
        10000 << (config & 1)
    } else {
        [10000, 20000, 40000, 60000][(config & 3) as usize]
    };
    let count = match toc & 3 {
        0 => 1,
        1 | 2 => 2,
        _ => (data.get(1).ok_or("invalid_opus")? & 63) as u64,
    };
    let total = micros * count;
    if count == 0 || total > 120000 {
        return Err("invalid_opus");
    }
    Ok(Duration::from_micros(total))
}

/// No seeking, file buffering, or concatenating recovery timelines. The bounded
/// emitter applies backpressure to the admitted host socket.
pub fn demux(reader: impl Read, mut emit: impl FnMut(Media) -> Result<()>) -> Result<()> {
    let mut tags = WebmIterator::new(reader, &[]);
    tags.set_max_allowable_tag_size(Some(MAX_FRAME));
    let mut track = None::<Track>;
    let (mut audio, mut video) = (None::<Track>, None::<Track>);
    let mut scale = 1_000_000u64;
    let mut cluster = None::<u64>;
    let mut configured = false;
    let mut last = [None::<Duration>; 2];
    let mut counts = [0u64; 2];
    for tag in &mut tags {
        let tag = tag.map_err(|_| "invalid_webm")?;
        match tag {
            Tag::TimestampScale(value) if !configured && value > 0 && value <= 1_000_000_000 => {
                scale = value
            }
            Tag::TimestampScale(_) => return Err("unsupported_timestamp_scale"),
            Tag::TrackEntry(Master::Start) if !configured && track.is_none() => {
                track = Some(Track::default())
            }
            Tag::TrackEntry(Master::End) => {
                let t = track.take().ok_or("invalid_tracks")?;
                if t.id == 0 {
                    return Err("invalid_tracks");
                }
                match (t.kind, t.codec.as_str()) {
                    (1, "V_VP8")
                        if video.is_none()
                            && (1..=1920).contains(&t.width)
                            && (1..=1080).contains(&t.height) =>
                    {
                        video = Some(t)
                    }
                    (2, "A_OPUS")
                        if audio.is_none()
                            && (1..=2).contains(&t.channels)
                            && t.rate == 48000.0 =>
                    {
                        // Cast Opus has no WebM CodecPrivate field. Restrict to
                        // the host's mapping-family-0 Opus packet layout.
                        if t.private.len() != 19
                            || &t.private[..8] != b"OpusHead"
                            || t.private[8] != 1
                            || t.private[9] != t.channels
                            || t.private[18] != 0
                            || t.delay > 120_000_000
                        {
                            return Err("unsupported_opus_header");
                        }
                        audio = Some(t);
                    }
                    _ => return Err("unsupported_tracks"),
                }
            }
            Tag::TrackNumber(v) => track.as_mut().ok_or("invalid_tracks")?.id = v,
            Tag::TrackType(v) => track.as_mut().ok_or("invalid_tracks")?.kind = v,
            Tag::CodecID(v) => track.as_mut().ok_or("invalid_tracks")?.codec = v,
            Tag::PixelWidth(v) => {
                track.as_mut().ok_or("invalid_tracks")?.width =
                    u32::try_from(v).map_err(|_| "invalid_dimensions")?
            }
            Tag::PixelHeight(v) => {
                track.as_mut().ok_or("invalid_tracks")?.height =
                    u32::try_from(v).map_err(|_| "invalid_dimensions")?
            }
            Tag::Channels(v) => {
                track.as_mut().ok_or("invalid_tracks")?.channels =
                    u8::try_from(v).map_err(|_| "invalid_channels")?
            }
            Tag::SamplingFrequency(v) => track.as_mut().ok_or("invalid_tracks")?.rate = v,
            Tag::CodecDelay(v) => track.as_mut().ok_or("invalid_tracks")?.delay = v,
            Tag::CodecPrivate(v) => track.as_mut().ok_or("invalid_tracks")?.private = v,
            Tag::Tracks(Master::End) if !configured => {
                let v = video.as_ref().ok_or("missing_video")?;
                let a = audio.as_ref().ok_or("missing_audio")?;
                if v.id == a.id {
                    return Err("duplicate_track");
                }
                emit(Media::Config(Config {
                    width: v.width,
                    height: v.height,
                    channels: a.channels,
                }))?;
                configured = true;
            }
            Tag::Cluster(Master::Start) => cluster = None,
            Tag::Timestamp(v) => cluster = Some(v),
            Tag::SimpleBlock(_) if configured => {
                let block = SimpleBlock::try_from(&tag).map_err(|_| "invalid_block")?;
                if block.lacing.is_some() || block.invisible {
                    return Err("unsupported_block_layout");
                }
                let v = video.as_ref().ok_or("missing_video")?;
                let a = audio.as_ref().ok_or("missing_audio")?;
                let is_video = block.track == v.id;
                if !is_video && block.track != a.id {
                    return Err("unknown_track");
                }
                let data = block.raw_frame_data();
                if data.is_empty() || data.len() > MAX_FRAME {
                    return Err("invalid_frame_size");
                }
                let ticks = i128::from(cluster.ok_or("missing_cluster_time")?)
                    + i128::from(block.timestamp);
                // Shift the entire shared timeline by audio CodecDelay. Audio
                // becomes raw block time; video gets the same positive offset.
                // Thus effective audio PTS = block time - CodecDelay is retained
                // without negative Duration or independent track rebasing.
                let nanos =
                    ticks * i128::from(scale) + if is_video { i128::from(a.delay) } else { 0 };
                let timestamp =
                    Duration::from_nanos(u64::try_from(nanos).map_err(|_| "invalid_timestamp")?);
                let index = usize::from(is_video);
                if last[index].is_some_and(|prev| timestamp <= prev) {
                    return Err("non_monotonic_media");
                }
                let key = !is_video || data[0] & 1 == 0;
                if is_video && counts[index] == 0 && !key {
                    return Err("first_video_not_keyframe");
                }
                if is_video && key && (data.len() < 10 || data[3..6] != [0x9d, 0x01, 0x2a]) {
                    return Err("invalid_vp8_keyframe");
                }
                let duration = if is_video {
                    None
                } else {
                    Some(opus_duration(data)?)
                };
                emit(Media::Packet(Packet {
                    video: is_video,
                    key,
                    timestamp,
                    duration,
                    data: Bytes::copy_from_slice(data),
                }))?;
                last[index] = Some(timestamp);
                counts[index] += 1;
            }
            Tag::Block(_) | Tag::SimpleBlock(_) | Tag::ContentEncodings(_) => {
                return Err("unsupported_webm")
            }
            _ => {}
        }
    }
    if counts.contains(&0) {
        return Err("empty_media");
    }
    // A host stream is live. EOF always requires an explicit new sink session.
    Err("host_stream_ended")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn opus_packet_duration() {
        assert_eq!(
            opus_duration(&[0xf8, 0]).unwrap(),
            Duration::from_millis(20)
        );
        assert_eq!(opus_duration(&[0x80]).unwrap(), Duration::from_micros(2500));
        assert!(opus_duration(&[3, 63]).is_err());
        assert!(opus_duration(&[]).is_err());
    }
    #[test]
    fn shared_clock_mapping() {
        let now = Instant::now();
        let p = Packet {
            video: false,
            key: true,
            timestamp: Duration::from_millis(90),
            duration: Some(Duration::from_millis(20)),
            data: Bytes::from_static(&[0xf8, 0]),
        };
        let f = p.encoded(now);
        assert_eq!(f.reference_time, now + f.media_timestamp);
        assert_eq!(f.duration, Some(Duration::from_millis(20)));
    }
}
