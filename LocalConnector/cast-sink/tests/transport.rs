//! Exercise the reused sender with an in-memory datagram transport. This is
//! packet emission proof only, never device authentication/receiver playback.
use bytes::Bytes;
use chromiacast::{Answer, SenderSession, Transport};
use nova_cast_sink::{
    media::{Config, Packet},
    transport::offer,
};
use std::{
    io,
    net::SocketAddr,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
#[derive(Clone)]
struct MemoryTransport(Arc<Mutex<Vec<Vec<u8>>>>);
impl Transport for MemoryTransport {
    async fn send_to(&self, data: &[u8], _: SocketAddr) -> io::Result<usize> {
        self.0.lock().unwrap().push(data.to_vec());
        Ok(data.len())
    }
    async fn recv_from(&self, _: &mut [u8]) -> io::Result<(usize, SocketAddr)> {
        std::future::pending().await
    }
    fn local_addr(&self) -> io::Result<SocketAddr> {
        Ok("127.0.0.1:5000".parse().unwrap())
    }
}
#[tokio::test]
async fn both_tracks_reach_the_oss_packetizer_without_a_socket() {
    let offer = offer(&Config {
        width: 1280,
        height: 720,
        channels: 2,
    })
    .unwrap();
    let answer: Answer = serde_json::from_value(
        serde_json::json!({"udpPort":5001,"sendIndexes":[0,1],"ssrcs":[500,501]}),
    )
    .unwrap();
    let packets = Arc::new(Mutex::new(Vec::new()));
    let (session, mut events) = SenderSession::start_address(
        &offer,
        &answer,
        "127.0.0.1:8009".parse().unwrap(),
        MemoryTransport(packets.clone()),
    )
    .await
    .unwrap();
    let drain = tokio::spawn(async move { while events.recv().await.is_some() {} });
    let origin = Instant::now();
    for video in [false, true] {
        let frame = Packet {
            video,
            key: true,
            timestamp: Duration::ZERO,
            duration: Some(Duration::from_millis(20)),
            data: Bytes::from(vec![0x42; 256]),
        }
        .encoded(origin);
        let handle = if video {
            session.video()
        } else {
            session.audio()
        }
        .unwrap();
        handle.send(frame).await.unwrap();
    }
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let stats = session.statistics().await.unwrap();
            if stats.audio.unwrap().packets_sent > 0 && stats.video.unwrap().packets_sent > 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    session.shutdown().await.unwrap();
    drain.await.unwrap();
    let packets = packets.lock().unwrap();
    assert!(packets.len() >= 2);
    assert!(packets
        .iter()
        .all(|p| !p.starts_with(&[0x1a, 0x45, 0xdf, 0xa3])));
}

#[tokio::test]
async fn native_connection_reaches_authentication_without_upstream_gate() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let peer = tokio::spawn(async move {
        drop(listener.accept().await.unwrap());
    });
    let result = nova_cast_sink::transport::Sink::connect(
        address,
        None,
        &Config {
            width: 1920,
            height: 1080,
            channels: 2,
        },
    )
    .await;
    let Err(failure) = result else {
        panic!("authentication unexpectedly succeeded")
    };
    assert_eq!(failure.error, "cast_authentication_failed");
    assert!(failure.cleanup.result().is_ok());
    peer.await.unwrap();
}

#[test]
fn host_encoder_must_fit_receiver_constraints_with_negotiable_bitrate() {
    use nova_cast_sink::transport::validate_answer;
    let config = Config {
        width: 1920,
        height: 1080,
        channels: 2,
    };
    let base = serde_json::json!({"udpPort":5001,"sendIndexes":[0,1],"ssrcs":[500,501]});
    for constraints in [
        // Below the adaptation floor, or a minimum the encoder cannot reach.
        serde_json::json!({"video":{"maxBitRate":1_000_000}}),
        serde_json::json!({"video":{"minBitRate":12_000_000}}),
        serde_json::json!({"video":{"minBitRate":5_000_000,"maxBitRate":4_000_000}}),
        serde_json::json!({"video":{"maxPixelsPerSecond":1920*1080*29}}),
        serde_json::json!({"video":{"maxDimensions":{"width":1280,"height":720}}}),
        serde_json::json!({"video":{"maxDimensions":{"width":1920,"height":1080,"frameRate":"24/1"}}}),
        serde_json::json!({"video":{"minResolution":{"width":3840,"height":2160}}}),
        serde_json::json!({"video":{"maxDelay":399}}),
        serde_json::json!({"audio":{"maxSampleRate":44100}}),
        serde_json::json!({"audio":{"maxChannels":1}}),
        serde_json::json!({"audio":{"maxBitRate":64000}}),
        serde_json::json!({"audio":{"minBitRate":256000}}),
        serde_json::json!({"audio":{"maxDelay":399}}),
    ] {
        let mut value = base.clone();
        value["constraints"] = constraints;
        let answer = serde_json::from_value(value).unwrap();
        assert_eq!(
            validate_answer(&answer, &config),
            Err("cast_encoder_constraints_unsupported")
        );
    }
    let mut value = base.clone();
    value["constraints"] = serde_json::json!({
        "video":{"maxBitRate":10_000_000,"maxPixelsPerSecond":1920*1080*30,"maxDimensions":{"width":1920,"height":1080,"frameRate":"30/1"},"maxDelay":400},
        "audio":{"maxBitRate":128000,"maxChannels":2,"maxSampleRate":48000,"maxDelay":400}
    });
    assert_eq!(
        validate_answer(&serde_json::from_value(value).unwrap(), &config)
            .unwrap()
            .video_max_bit_rate,
        10_000_000
    );
    assert_eq!(
        validate_answer(&serde_json::from_value(base.clone()).unwrap(), &config)
            .unwrap()
            .video_max_bit_rate,
        10_000_000
    );
    // A receiver bitrate cap is negotiated down instead of failing the cast.
    let mut capped = base.clone();
    capped["constraints"] = serde_json::json!({"video":{"maxBitRate":4_000_000}});
    assert_eq!(
        validate_answer(&serde_json::from_value(capped).unwrap(), &config)
            .unwrap()
            .video_max_bit_rate,
        4_000_000
    );
    // A cap above the encoder ceiling never raises it.
    let mut generous = base.clone();
    generous["constraints"] = serde_json::json!({"video":{"maxBitRate":20_000_000}});
    assert_eq!(
        validate_answer(&serde_json::from_value(generous).unwrap(), &config)
            .unwrap()
            .video_max_bit_rate,
        10_000_000
    );
    let mut missing_audio = base;
    missing_audio["sendIndexes"] = serde_json::json!([1]);
    missing_audio["ssrcs"] = serde_json::json!([501]);
    assert_eq!(
        validate_answer(&serde_json::from_value(missing_audio).unwrap(), &config),
        Err("cast_rejected_av")
    );
}
