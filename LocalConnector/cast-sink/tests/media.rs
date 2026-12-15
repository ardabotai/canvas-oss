use nova_cast_sink::media::{demux, Media};
use std::io::{self, Read};
use webm_iterable::{
    matroska_spec::{Master as M, MatroskaSpec as T},
    WebmWriter,
};

// Container fixture, not decodable AV: enough VP8/Opus packet structure to
// check demux boundaries/timestamps. Actual codecs are covered by browser smoke.
fn fixture(codec: &str, flags: u8, second_time: i16) -> Vec<u8> {
    let mut out = Vec::new();
    let mut w = WebmWriter::new(&mut out);
    let mut opus = b"OpusHead\x01\x02\x38\x01\x80\xbb\x00\x00\x00\x00\x00".to_vec();
    assert_eq!(opus.len(), 19);
    for tag in [
        T::Ebml(M::Start),
        T::DocType("webm".into()),
        T::Ebml(M::End),
        T::Segment(M::Start),
        T::Info(M::Start),
        T::TimestampScale(1_000_000),
        T::Info(M::End),
        T::Tracks(M::Start),
        T::TrackEntry(M::Start),
        T::TrackNumber(1),
        T::TrackType(1),
        T::CodecID(codec.into()),
        T::Video(M::Start),
        T::PixelWidth(1280),
        T::PixelHeight(720),
        T::Video(M::End),
        T::TrackEntry(M::End),
        T::TrackEntry(M::Start),
        T::TrackNumber(2),
        T::TrackType(2),
        T::CodecID("A_OPUS".into()),
        T::CodecPrivate(std::mem::take(&mut opus)),
        T::CodecDelay(6_500_000),
        T::Audio(M::Start),
        T::Channels(2),
        T::SamplingFrequency(48000.0),
        T::Audio(M::End),
        T::TrackEntry(M::End),
        T::Tracks(M::End),
        T::Cluster(M::Start),
        T::Timestamp(100),
        T::SimpleBlock(vec![
            0x81, 0, 0, flags, 0x10, 0, 0, 0x9d, 1, 0x2a, 0, 5, 0xd0, 2,
        ]),
        T::SimpleBlock(vec![0x82, 0, 0, 0x80, 0xf8, 0]),
        T::SimpleBlock({
            let mut v = vec![0x82];
            v.extend_from_slice(&second_time.to_be_bytes());
            v.extend_from_slice(&[0x80, 0xf8, 0]);
            v
        }),
        T::Cluster(M::End),
        T::Segment(M::End),
    ] {
        w.write(&tag).unwrap();
    }
    w.flush().unwrap();
    out
}
struct Fragmented<'a>(&'a [u8]);
impl Read for Fragmented<'_> {
    fn read(&mut self, b: &mut [u8]) -> io::Result<usize> {
        let n = b.len().min(3);
        self.0.read(&mut b[..n])
    }
}
#[test]
fn extracts_fragmented_access_units_and_preserves_av_offset() {
    let data = fixture("V_VP8", 0x80, 20);
    let mut packets = Vec::new();
    let mut configs = 0;
    let r = demux(Fragmented(&data), |m| {
        match m {
            Media::Config(c) => {
                configs += 1;
                assert_eq!((c.width, c.height, c.channels), (1280, 720, 2));
            }
            Media::Packet(p) => packets.push(p),
        };
        Ok(())
    });
    assert_eq!(r, Err("host_stream_ended"));
    assert_eq!(configs, 1);
    assert_eq!(packets.len(), 3);
    assert_eq!(packets[0].timestamp.as_micros(), 106500);
    assert_eq!(packets[1].timestamp.as_micros(), 100000);
    assert_eq!(packets[2].timestamp.as_micros(), 120000);
    assert_eq!(packets[1].duration.unwrap().as_millis(), 20);
    assert_eq!(&packets[1].data[..], &[0xf8, 0]);
}
#[test]
fn rejects_unsupported_codec_lacing_and_reordered_timestamps() {
    assert_eq!(
        demux(&fixture("V_VP9", 0x80, 20)[..], |_| Ok(())),
        Err("unsupported_tracks")
    );
    assert_eq!(
        demux(&fixture("V_VP8", 0x82, 20)[..], |_| Ok(())),
        Err("unsupported_block_layout")
    );
    assert_eq!(
        demux(&fixture("V_VP8", 0x80, 0)[..], |_| Ok(())),
        Err("non_monotonic_media")
    );
}
#[test]
fn invalid_or_truncated_stream_cannot_succeed() {
    assert!(demux(&b"not webm"[..], |_| Ok(())).is_err());
    let mut f = fixture("V_VP8", 0x80, 20);
    f.truncate(f.len() - 8);
    assert!(demux(&f[..], |_| Ok(())).is_err());
}

// Golden bytes produced by the shipped host/extension/capture.js muxer
// (LocalConnector/host/tests/mux-fixture.mjs). The Node test pins the writer to
// these exact bytes; this test pins the sink's reading of them.
#[test]
fn demuxes_the_webcodecs_capture_muxer_fixture() {
    let data = include_bytes!("fixtures/webcodecs-mux.webm");
    let mut config = None;
    let mut packets = Vec::new();
    let result = demux(Fragmented(data), |m| {
        match m {
            Media::Config(c) => config = Some(c),
            Media::Packet(p) => packets.push((p.video, p.key, p.timestamp.as_micros())),
        }
        Ok(())
    });
    // A live stream always ends with an explicit host EOF error.
    assert_eq!(result, Err("host_stream_ended"));
    let config = config.unwrap();
    assert_eq!(
        (config.width, config.height, config.channels),
        (1920, 1080, 2)
    );
    // Video carries the audio CodecDelay (6.5 ms) on the shared timeline.
    let video: Vec<_> = packets.iter().filter(|p| p.0).map(|p| (p.1, p.2)).collect();
    assert_eq!(
        video,
        vec![
            (true, 9_500),
            (false, 42_500),
            (false, 43_500),
            (false, 5_206_500),
            (true, 5_239_500)
        ]
    );
    let audio: Vec<_> = packets.iter().filter(|p| !p.0).map(|p| p.2).collect();
    assert_eq!(
        audio,
        vec![5_000, 25_000, 45_000, 65_000, 85_000, 105_000, 5_201_000]
    );
}
