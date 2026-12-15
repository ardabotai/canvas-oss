//! Developer check: demux a recorded host WebM with the sink's own parser and
//! print packet/keyframe counts. Used by host/tests/encoder-browser.mjs.
use nova_cast_sink::media::{demux, Media};

fn main() {
    let path = std::env::args()
        .nth(1)
        .expect("usage: demux-file FILE.webm");
    let file = std::fs::File::open(path).expect("open");
    let (mut video, mut audio, mut keys) = (0u64, 0u64, 0u64);
    let mut config = None;
    let mut last_video_ms = 0u128;
    let result = demux(std::io::BufReader::new(file), |m| {
        match m {
            Media::Config(c) => config = Some(format!("{}x{} ch{}", c.width, c.height, c.channels)),
            Media::Packet(p) if p.video => {
                video += 1;
                keys += u64::from(p.key);
                last_video_ms = p.timestamp.as_millis();
            }
            Media::Packet(_) => audio += 1,
        }
        Ok(())
    });
    println!(
        "{}",
        serde_json::json!({
            // A complete file ends with host_stream_ended: the parser treats
            // every host stream as live.
            "end": result.err(),
            "config": config,
            "video": video,
            "audio": audio,
            "keyframes": keys,
            "lastVideoMs": last_video_ms as u64,
        })
    );
}
