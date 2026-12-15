use crate::{
    adapt::BitrateController,
    backpressure,
    encoder::{EncoderControl, HostEncoderControl},
    local,
    media::{self, Media},
    recovery::{self, KeyframeTracker, ReconnectPolicy},
    transport::{self, Sink},
    Result,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    io::Read,
    net::{IpAddr, Shutdown, SocketAddr},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::{mpsc, watch};

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Input {
    #[serde(rename = "sessionID")]
    session_id: Option<String>,
    target_name: Option<String>,
    #[serde(rename = "targetID")]
    target_id: Option<String>,
    address: Option<String>,
    #[serde(default)]
    dry_run: bool,
}
type State = Arc<Mutex<Value>>;
fn state_set(state: &State, key: &str, value: impl Into<Value>) {
    state.lock().unwrap()[key] = value.into();
}
fn snapshot(state: &State) -> Value {
    state.lock().unwrap().clone()
}
fn output(value: Value) {
    println!("{value}");
}

/// Foreground sink CLI. `nova-cast-sink COMMAND` and `nova-cast __sink_run COMMAND`
/// share this entry so installers only need the nova-cast binary.
pub fn run_cli() {
    if let Err(()) = run_async() {
        std::process::exit(1);
    }
}

fn command_name() -> Option<String> {
    let mut args = std::env::args().skip(1);
    match args.next()?.as_str() {
        "__sink_run" => args.next(),
        other => Some(other.to_owned()),
    }
}

#[tokio::main]
async fn run_async() -> std::result::Result<(), ()> {
    let result = async {
        let command = command_name().ok_or("expected_discover_probe_start_status_stop")?;
        if command == "--help" || command == "help" { println!("nova-cast __sink_run discover|probe|start|status|stop < input.json\nForeground sink: start stays in the foreground; status/stop use sessionID. Agents should prefer nova-cast probe/sink_start. See LocalConnector/cast-sink/README.md."); return Ok(()); }
        let mut bytes = Vec::new();
        std::io::stdin().take(16385).read_to_end(&mut bytes).map_err(|_| "input_failed")?;
        if bytes.len() > 16384 { return Err("input_too_large"); }
        let input: Input = serde_json::from_slice(if bytes.is_empty() { b"{}" } else { &bytes }).map_err(|_| "invalid_input")?;
        match command.as_str() {
            "discover" => {
                let devices = chromiacast::discover(Duration::from_secs(5)).await.map_err(|_| "discovery_failed")?;
                output(json!({"ok":true,"devices":devices.iter().map(|d| json!({"id":d.id(),"name":d.name(),"model":d.model(),"addresses":d.endpoints().iter().map(|e| e.address().to_string()).collect::<Vec<_>>()})).collect::<Vec<_>>(),"note":"Advertisements are untrusted; discovery never launches a receiver."}));
                Ok(())
            }
            "probe" => {
                if input.dry_run { return Err("probe_requires_live_target"); }
                validate_target(&input)?;
                let (address, id) = target(&input).await?;
                output(transport::probe(address, id.as_deref()).await?);
                Ok(())
            }
            "start" => start(input).await,
            "status" | "stop" => { output(control(&command, input.session_id.as_deref().ok_or("missing_session_id")?).await?); Ok(()) }
            _ => Err("unknown_sink_command"),
        }
    }.await;
    if let Err(error) = result {
        output(json!({"ok":false,"error":error}));
        return Err(());
    }
    Ok(())
}

fn validate_target(input: &Input) -> Result<()> {
    let count = usize::from(input.target_name.is_some())
        + usize::from(input.target_id.is_some())
        + usize::from(input.address.is_some());
    if input.dry_run {
        if count != 0 {
            return Err("dry_run_must_not_have_target");
        }
    } else {
        let pinned_id = count == 2 && input.address.is_some() && input.target_id.is_some();
        if count != 1 && !pinned_id {
            return Err("select_exactly_one_target");
        }
    }
    for value in [&input.target_name, &input.target_id].into_iter().flatten() {
        if value.is_empty() || value.len() > 256 || value.chars().any(char::is_control) {
            return Err("invalid_target");
        }
    }
    if let Some(address) = &input.address {
        local_address(address)?;
    }
    Ok(())
}
fn local_address(value: &str) -> Result<SocketAddr> {
    let address: SocketAddr = value
        .parse()
        .or_else(|_| value.parse::<IpAddr>().map(|ip| SocketAddr::new(ip, 8009)))
        .map_err(|_| "invalid_address")?;
    let local = match address.ip() {
        IpAddr::V4(ip) => ip.is_private() || ip.is_link_local(),
        IpAddr::V6(ip) => ip.is_unique_local() || ip.is_unicast_link_local(),
    };
    if !local || address.port() != 8009 {
        return Err("expected_local_cast_address");
    }
    Ok(address)
}
async fn target(input: &Input) -> Result<(SocketAddr, Option<String>)> {
    if let Some(address) = &input.address {
        return Ok((local_address(address)?, input.target_id.clone()));
    }
    let devices = chromiacast::discover(Duration::from_secs(5))
        .await
        .map_err(|_| "discovery_failed")?;
    let matches: Vec<_> = devices
        .iter()
        .filter(|d| {
            input.target_name.as_deref() == Some(d.name())
                || input.target_id.as_ref().is_some_and(|id| {
                    transport::normalize_id(id) == transport::normalize_id(d.id())
                })
        })
        .collect();
    if matches.len() != 1 {
        return Err(if matches.is_empty() {
            "target_not_found"
        } else {
            "ambiguous_target"
        });
    }
    let device = matches[0];
    let address = device.preferred_endpoint().address();
    local_address(&address.to_string())?;
    Ok((address, Some(device.id().to_owned())))
}
async fn control(command: &str, id: &str) -> Result<Value> {
    let Some(mut client) = local::connect_control(id).await? else {
        return Ok(
            json!({"ok":true,"sessionID":id,"state":"inactive","note":"No running sink; this does not confirm receiver teardown."}),
        );
    };
    tokio::time::timeout(Duration::from_secs(3), async {
        client
            .write_all(format!("{command}\n").as_bytes())
            .await
            .map_err(|_| "sink_unavailable")?;
        let mut bytes = Vec::new();
        client
            .read_to_end(&mut bytes)
            .await
            .map_err(|_| "sink_unavailable")?;
        serde_json::from_slice(&bytes).map_err(|_| "invalid_sink_reply")
    })
    .await
    .map_err(|_| "sink_timeout")?
}
async fn serve(listener: local::ControlListener, state: State, stop: watch::Sender<bool>) {
    loop {
        let Ok(mut client) = listener.accept().await else {
            break;
        };
        // A slow/invalid local client cannot block control indefinitely.
        let _ = tokio::time::timeout(Duration::from_secs(1), async {
            let mut command = Vec::new();
            for _ in 0..16 {
                let b = client.read_u8().await?;
                if b == b'\n' {
                    break;
                }
                command.push(b);
            }
            let reply = match command.as_slice() {
                b"status" => snapshot(&state),
                b"stop" => {
                    let _ = stop.send(true);
                    state_set(&state, "state", "stopping");
                    snapshot(&state)
                }
                _ => json!({"ok":false,"error":"invalid_control_command"}),
            };
            client.write_all(format!("{reply}\n").as_bytes()).await
        })
        .await;
    }
}
async fn stopped(stop: &mut watch::Receiver<bool>) {
    while !*stop.borrow_and_update() {
        if stop.changed().await.is_err() {
            break;
        }
    }
}

async fn start(input: Input) -> Result<()> {
    validate_target(&input)?;
    let id = input.session_id.as_deref().ok_or("missing_session_id")?;
    let lease = local::Lease::acquire(id)?;
    let listener = local::ControlListener::bind(&lease).await?;
    let state = Arc::new(Mutex::new(
        json!({"ok":true,"sessionID":id,"state":"starting","dryRun":input.dry_run,"videoFrames":0,"audioFrames":0,"bytes":0,"keyframeRequests":0,"keyframesSent":0,"reconnects":0,"receiverPlaybackProven":false}),
    ));
    let (stop_tx, mut stop) = watch::channel(false);
    let server = tokio::spawn(serve(listener, state.clone(), stop_tx.clone()));
    let signal = tokio::spawn(async move {
        wait_stop_signal().await;
        let _ = stop_tx.send(true);
    });
    output(snapshot(&state));
    let result = run(&input, &state, &mut stop).await;
    state_set(
        &state,
        "state",
        if result.is_ok() { "stopped" } else { "failed" },
    );
    state_set(&state, "ok", result.is_ok());
    if let Err(error) = result {
        state_set(&state, "error", error);
    }
    output(snapshot(&state));
    server.abort();
    signal.abort();
    drop(lease);
    result
}

async fn wait_stop_signal() {
    #[cfg(unix)]
    {
        if let Ok(mut term) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            tokio::select! { _ = tokio::signal::ctrl_c() => {}, _ = term.recv() => {} }
            return;
        }
    }
    let _ = tokio::signal::ctrl_c().await;
}

#[derive(Debug, PartialEq, Eq)]
enum SenderSignal {
    None,
    KeyFrame,
}

fn sender_event(event: Option<chromiacast::SenderEvent>) -> Result<SenderSignal> {
    use chromiacast::{SenderEvent as E, StreamType};
    match event {
        // Opus frames are independent; only video needs a fresh keyframe.
        Some(E::NeedsKeyFrame {
            stream: StreamType::Video,
        })
        | Some(E::PictureLoss {
            stream: StreamType::Video,
        }) => Ok(SenderSignal::KeyFrame),
        Some(E::ReceiverTimedOut) => Err("cast_receiver_timeout"),
        Some(E::FatalError(_)) | None => Err("cast_sender_failed"),
        _ => Ok(SenderSignal::None),
    }
}

fn control_event(
    event: std::result::Result<chromiacast::ControlEvent, tokio::sync::broadcast::error::RecvError>,
) -> Result<()> {
    match event {
        Ok(chromiacast::ControlEvent::Closed(_))
        | Ok(chromiacast::ControlEvent::ApplicationStopped(_))
        | Err(_) => Err("cast_control_closed"),
        _ => Ok(()),
    }
}

fn state_add(state: &State, key: &str, n: u64) {
    let mut state = state.lock().unwrap();
    state[key] = json!(state[key].as_u64().unwrap_or(0) + n);
}

/// Producer keyframe request on receiver picture loss (coalesced).
fn on_keyframe_request(
    keyframes: &mut KeyframeTracker,
    encoder: &dyn EncoderControl,
    state: &State,
) {
    if keyframes.on_request(Instant::now()) {
        encoder.request_keyframe();
    }
    state_set(state, "keyframeRequests", keyframes.requests);
}

type MediaRx = mpsc::Receiver<Result<Media>>;

/// Keep consuming the bounded host queue while `operation` runs, discarding
/// media. The host closes a consumer that stops reading for 250 ms, so a
/// Cast launch/negotiation must never stall the socket. The operation itself
/// always runs to completion so an owned launch can be cleaned up.
async fn drain_while<T>(
    operation: impl std::future::Future<Output = T>,
    rx: &mut MediaRx,
) -> (T, Result<u64>) {
    tokio::pin!(operation);
    let mut dropped = 0u64;
    let mut media: Result<()> = Ok(());
    loop {
        tokio::select! {
            biased;
            out = &mut operation => return (out, media.map(|()| dropped)),
            m = rx.recv(), if media.is_ok() => match m {
                Some(Ok(_)) => dropped += 1,
                Some(Err(e)) => media = Err(e),
                None => media = Err("host_stream_ended"),
            },
        }
    }
}

enum Flow {
    Continue,
    Stop,
}

/// One sink session's media pump: host media → (optional) Cast sender, with
/// keyframe recovery, bitrate adaptation and bounded owned reconnects.
struct Pump<'a> {
    state: &'a State,
    rx: &'a mut MediaRx,
    encoder: &'a dyn EncoderControl,
    config: media::Config,
    target: Option<(SocketAddr, Option<String>)>,
    sink: Option<Sink>,
    /// Cleanup outcome of the last owned session that is no longer held.
    cleanup: Result<()>,
    origin: Option<Instant>,
    last_media: Instant,
    keyframes: KeyframeTracker,
    bitrate: Option<BitrateController>,
    reconnects: ReconnectPolicy,
}

impl Pump<'_> {
    async fn connect(&mut self) -> Result<()> {
        let (address, id) = self.target.clone().ok_or("missing_target")?;
        state_set(self.state, "state", "connecting");
        // Deliberately do not drop launch/negotiation on stop: retain
        // ownership so a successful launch can always be closed.
        state_set(self.state, "cleanup", json!({"pending":true}));
        let (connected, media) =
            drain_while(Sink::connect(address, id.as_deref(), &self.config), self.rx).await;
        let sink = connected.map_err(|failure| {
            self.cleanup = failure.cleanup.result();
            record_connect_failure(self.state, failure)
        })?;
        let ceiling = sink.negotiated.video_max_bit_rate;
        self.sink = Some(sink);
        state_add(
            self.state,
            "droppedWhileConnecting",
            *media.as_ref().unwrap_or(&0),
        );
        media?;
        // Every Cast session must start on a keyframe; frames before it are
        // dropped (never sent as orphaned deltas).
        self.keyframes.require(Instant::now());
        self.encoder.request_keyframe();
        let controller = BitrateController::new(ceiling);
        self.encoder.set_video_bitrate(controller.current());
        state_set(self.state, "videoBitrate", controller.current());
        state_set(self.state, "videoBitrateCeiling", controller.ceiling());
        self.bitrate = Some(controller);
        self.last_media = Instant::now();
        Ok(())
    }

    /// Owned teardown, then a fresh session through the normal idle recheck.
    /// The initiating error is returned whenever recovery is not possible.
    async fn reconnect(
        &mut self,
        error: &'static str,
        stop: &mut watch::Receiver<bool>,
    ) -> Result<Flow> {
        let sink = self.sink.take().ok_or(error)?;
        let outcome = sink.close().await;
        state_set(self.state, "cleanup", outcome.detail());
        self.cleanup = outcome.result();
        // Never relaunch while an owned session may still be on the receiver.
        if self.cleanup.is_err() {
            return Err(error);
        }
        let Some(delay) = self.reconnects.next(Instant::now()) else {
            return Err(error);
        };
        state_add(self.state, "reconnects", 1);
        state_set(self.state, "lastReconnectError", error);
        state_set(self.state, "state", "reconnecting");
        output(snapshot(self.state));
        let (stopped_early, media) = drain_while(
            async {
                tokio::select! {
                    _ = stopped(stop) => true,
                    _ = tokio::time::sleep(delay) => false,
                }
            },
            self.rx,
        )
        .await;
        if stopped_early {
            return Ok(Flow::Stop);
        }
        media?;
        if let Err(reconnect_error) = self.connect().await {
            // Busy (someone else took the TV), identity or launch failure:
            // stop for good and keep the original reason.
            state_set(self.state, "reconnectError", reconnect_error);
            return Err(error);
        }
        state_set(self.state, "state", "sending");
        output(snapshot(self.state));
        Ok(Flow::Continue)
    }

    async fn tick(&mut self) -> Result<()> {
        let now = Instant::now();
        if now.saturating_duration_since(self.last_media) > MEDIA_STALL {
            return Err("media_stalled");
        }
        if self.keyframes.poll(now)? {
            self.encoder.request_keyframe();
        }
        let (Some(sink), Some(controller)) = (self.sink.as_ref(), self.bitrate.as_mut()) else {
            return Ok(());
        };
        let stats = sink
            .session
            .statistics()
            .await
            .map_err(|_| "cast_sender_failed")?;
        let Some(video) = stats.video else {
            return Ok(());
        };
        let sample = controller.sample(&video, self.keyframes.take_window());
        if let Some(bitrate) = controller.update(sample, now) {
            self.encoder.set_video_bitrate(bitrate);
            state_add(self.state, "bitrateChanges", 1);
        }
        let mut state = self.state.lock().unwrap();
        state["videoBitrate"] = json!(controller.current());
        state["rttMs"] = json!(video.current_rtt.map(|d| d.as_millis() as u64));
        state["retransmitRatio"] = json!((sample.loss_ratio * 1000.0).round() / 1000.0);
        state["inFlightPressure"] = json!((sample.pressure * 1000.0).round() / 1000.0);
        state["packetsRetransmitted"] = json!(video.packets_retransmitted);
        state["nackCount"] = json!(video.nack_count);
        Ok(())
    }

    async fn step(
        &mut self,
        ticks: &mut tokio::time::Interval,
        stop: &mut watch::Receiver<bool>,
    ) -> Result<Flow> {
        enum Item {
            Media(Media),
            KeyFrame,
            Tick,
            Nothing,
        }
        let Pump { sink, rx, .. } = self;
        let next = async {
            if let Some(s) = sink.as_mut() {
                tokio::select! {
                    e = s.events.recv() => sender_event(e).map(|signal| match signal {
                        SenderSignal::KeyFrame => Item::KeyFrame,
                        SenderSignal::None => Item::Nothing,
                    }),
                    e = s.control.recv() => control_event(e).map(|()| Item::Nothing),
                    m = rx.recv() => m.ok_or("host_stream_ended")?.map(Item::Media),
                    _ = ticks.tick() => Ok(Item::Tick),
                }
            } else {
                rx.recv().await.ok_or("host_stream_ended")?.map(Item::Media)
            }
        };
        let item = tokio::select! {
            biased;
            _ = stopped(stop) => return Ok(Flow::Stop),
            r = tokio::time::timeout(MEDIA_STALL, next) => r.map_err(|_| "media_stalled")??,
        };
        match item {
            Item::Nothing | Item::Media(Media::Config(_)) => Ok(Flow::Continue),
            Item::KeyFrame => {
                on_keyframe_request(&mut self.keyframes, self.encoder, self.state);
                Ok(Flow::Continue)
            }
            Item::Tick => self.tick().await.map(|()| Flow::Continue),
            Item::Media(Media::Packet(packet)) => self.forward(packet, stop).await,
        }
    }

    async fn forward(
        &mut self,
        packet: media::Packet,
        stop: &mut watch::Receiver<bool>,
    ) -> Result<Flow> {
        self.last_media = Instant::now();
        if self.sink.is_some() && packet.video {
            if self.keyframes.awaiting() && !packet.key {
                state_add(self.state, "droppedAwaitingKeyframe", 1);
                return Ok(Flow::Continue);
            }
            self.keyframes.on_video(packet.key);
        }
        let now = Instant::now();
        let origin = *self
            .origin
            .get_or_insert_with(|| now.checked_sub(packet.timestamp).unwrap_or(now));
        let reference = origin
            .checked_add(packet.timestamp)
            .ok_or("invalid_timestamp")?;
        // Live backpressure can legitimately delay the next queued packet.
        // Keep original A/V timestamps and bound total lag; dry-run is unchanged.
        let max_lag = Duration::from_secs(2)
            + if self.sink.is_some() {
                backpressure::STALL_TIMEOUT
            } else {
                Duration::ZERO
            };
        if reference > now + Duration::from_secs(2)
            || now.saturating_duration_since(reference) > max_lag
        {
            return Err("media_timeline_discontinuity");
        }
        tokio::select! { _ = stopped(stop) => return Ok(Flow::Stop), _ = tokio::time::sleep_until(reference.into()) => {} }
        let video = packet.video;
        let key = packet.key;
        let bytes = packet.data.len();
        let Pump {
            sink,
            keyframes,
            encoder,
            state,
            ..
        } = self;
        if let Some(s) = sink.as_mut() {
            let handle = if video {
                s.session.video()
            } else {
                s.session.audio()
            }
            .ok_or("cast_rejected_av")?;
            let session = &s.session;
            // Hold this exact packet and stop draining the bounded parser queue
            // until capacity returns. Never discard/retry a VP8 dependency.
            let send = backpressure::send_when_ready(
                || async {
                    let stats = session
                        .statistics()
                        .await
                        .map_err(|_| "cast_sender_failed")?;
                    if video { stats.video } else { stats.audio }.ok_or("cast_rejected_av")
                },
                async {
                    handle
                        .send(packet.encoded(origin))
                        .await
                        .map_err(|_| "cast_enqueue_failed")
                },
            );
            tokio::pin!(send);
            loop {
                tokio::select! {
                    biased;
                    _ = stopped(stop) => return Ok(Flow::Stop),
                    result = &mut send => { result?; break; },
                    e = s.events.recv() => if sender_event(e)? == SenderSignal::KeyFrame {
                        on_keyframe_request(keyframes, *encoder, state);
                    },
                    e = s.control.recv() => control_event(e)?,
                }
            }
        } else {
            let _ = packet.encoded(origin);
        }
        let mut state = state.lock().unwrap();
        let counter = if video { "videoFrames" } else { "audioFrames" };
        state[counter] = json!(state[counter].as_u64().unwrap_or(0) + 1);
        if video && key {
            state["keyframesSent"] = json!(state["keyframesSent"].as_u64().unwrap_or(0) + 1);
        }
        state["bytes"] = json!(state["bytes"].as_u64().unwrap_or(0) + bytes as u64);
        Ok(Flow::Continue)
    }
}

/// No media (host stalled) for this long fails the session.
const MEDIA_STALL: Duration = Duration::from_secs(8);

async fn run(input: &Input, state: &State, stop: &mut watch::Receiver<bool>) -> Result<()> {
    state_set(
        state,
        "cleanup",
        transport::CleanupOutcome::not_started().detail(),
    );
    // Resolve only when explicitly starting live; dry-run has no LAN operations.
    let selected = if input.dry_run {
        None
    } else {
        Some(tokio::select! { _ = stopped(stop) => return Ok(()), r = target(input) => r? })
    };
    if *stop.borrow() {
        return Ok(());
    }
    let id = input.session_id.clone().ok_or("missing_session_id")?;
    let (reader, cancel) = tokio::select! {
        biased;
        _ = stopped(stop) => return Ok(()),
        admission = local::host(&id) => admission?,
    };
    let encoder = HostEncoderControl::spawn(cancel.try_clone()?);
    let (tx, mut rx) = mpsc::channel::<Result<Media>>(16);
    let parser = tokio::task::spawn_blocking(move || {
        let result = media::demux(reader, |media| {
            tx.blocking_send(Ok(media)).map_err(|_| "sink_stopped")
        });
        if let Err(error) = result {
            let _ = tx.blocking_send(Err(error));
        }
    });
    let mut pump = None;
    let result = async {
        let config = tokio::select! {
            _ = stopped(stop) => return Ok(()),
            r = tokio::time::timeout(Duration::from_secs(8), rx.recv()) => match r.map_err(|_| "media_header_timeout")?.ok_or("empty_media")?? { Media::Config(c) => c, _ => return Err("missing_media_config") }
        };
        // Exercise the actual offer builder even for dry-run. Never serialize
        // the Offer: it contains per-session encryption secrets.
        let _ = transport::offer(&config)?;
        let p = pump.insert(Pump {
            state,
            rx: &mut rx,
            encoder: &encoder,
            config,
            target: selected,
            sink: None,
            cleanup: Ok(()),
            origin: None,
            last_media: Instant::now(),
            keyframes: KeyframeTracker::default(),
            bitrate: None,
            reconnects: ReconnectPolicy::default(),
        });
        if p.target.is_some() {
            p.connect().await?;
        }
        if *stop.borrow() { return Ok(()); }
        state_set(state,"reachedSending", !input.dry_run);
        state_set(state,"state", if input.dry_run { "dry_running" } else { "sending" });
        output(snapshot(state));
        let mut ticks = tokio::time::interval(Duration::from_secs(1));
        ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            match p.step(&mut ticks, stop).await {
                Ok(Flow::Continue) => {}
                Ok(Flow::Stop) => return Ok(()),
                Err(error) if p.sink.is_some() && recovery::reconnectable(error) => {
                    if let Flow::Stop = p.reconnect(error, stop).await? {
                        return Ok(());
                    }
                }
                Err(error) => return Err(error),
            }
        }
    }.await;
    // Capture the initiating outcome before teardown; a later stop request must
    // not turn a sender/control failure into an intentional successful stop.
    let stop_requested = *stop.borrow();
    state_set(state, "state", "stopping");
    let (sink, connect_cleanup) = match pump {
        Some(p) => (p.sink, p.cleanup),
        None => (None, Ok(())),
    };
    let _ = cancel.shutdown(Shutdown::Both);
    drop(rx); // Unblock the parser's bounded send before waiting for it.
    let _ = parser.await;
    let cleanup = if let Some(s) = sink {
        let outcome = s.close().await;
        let result = outcome.result();
        state_set(state, "cleanup", outcome.detail());
        result
    } else {
        connect_cleanup
    };
    finish_run(state, result, cleanup, stop_requested)
}

fn record_connect_failure(state: &State, failure: transport::ConnectFailure) -> &'static str {
    state_set(state, "cleanup", failure.cleanup.detail());
    failure.error
}

fn finish_run(
    state: &State,
    result: Result<()>,
    cleanup: Result<()>,
    stop_requested: bool,
) -> Result<()> {
    state_set(state, "stopRequested", stop_requested);
    state_set(
        state,
        "runOutcome",
        if result.is_err() {
            "failed"
        } else if stop_requested {
            "stopped"
        } else {
            "completed"
        },
    );
    // Cleanup is still attempted and separately reported, but never masks the
    // real reason that sending ended. Cleanup-only failure remains nonzero.
    result.and(cleanup)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn failed_connect_preserves_negotiation_error_and_each_teardown_outcome() {
        for sender_shutdown in [false, true] {
            for application_stop in [false, true] {
                for connection_close in [false, true] {
                    let state = Arc::new(Mutex::new(json!({})));
                    let cleanup = transport::CleanupOutcome {
                        sender_shutdown,
                        application_stop,
                        connection_close,
                    };
                    let cleanup_result = cleanup.result();
                    let error = record_connect_failure(
                        &state,
                        transport::ConnectFailure {
                            error: "cast_negotiation_failed",
                            cleanup,
                        },
                    );
                    assert_eq!(
                        finish_run(&state, Err(error), cleanup_result, true),
                        Err("cast_negotiation_failed")
                    );
                    let detail = snapshot(&state);
                    assert_eq!(detail["runOutcome"], "failed");
                    assert_eq!(detail["cleanup"]["senderShutdown"], sender_shutdown);
                    assert_eq!(detail["cleanup"]["applicationStop"], application_stop);
                    assert_eq!(detail["cleanup"]["connectionClose"], connection_close);
                    assert_eq!(detail["cleanup"]["confirmed"], cleanup_result.is_ok());
                    if cleanup_result.is_err() {
                        assert_eq!(detail["cleanup"]["error"], "cast_cleanup_unconfirmed");
                    }
                }
            }
        }
    }

    #[test]
    fn initiating_failure_survives_unconfirmed_cleanup_and_late_stop() {
        let state = Arc::new(Mutex::new(json!({})));
        for stop in [false, true] {
            assert_eq!(
                finish_run(
                    &state,
                    Err("cast_control_closed"),
                    Err("cast_cleanup_unconfirmed"),
                    stop
                ),
                Err("cast_control_closed")
            );
            assert_eq!(snapshot(&state)["runOutcome"], "failed");
        }
    }

    #[test]
    fn intentional_stop_keeps_cleanup_caveat_separate_and_nonzero() {
        let state = Arc::new(Mutex::new(json!({})));
        assert_eq!(
            finish_run(&state, Ok(()), Err("cast_cleanup_unconfirmed"), true),
            Err("cast_cleanup_unconfirmed")
        );
        assert_eq!(snapshot(&state)["runOutcome"], "stopped");
        assert_eq!(snapshot(&state)["stopRequested"], true);
        assert_eq!(finish_run(&state, Ok(()), Ok(()), true), Ok(()));
    }
    #[test]
    fn only_video_picture_loss_requests_a_keyframe() {
        use chromiacast::{SenderEvent as E, StreamType};
        for event in [
            E::NeedsKeyFrame {
                stream: StreamType::Video,
            },
            E::PictureLoss {
                stream: StreamType::Video,
            },
        ] {
            assert_eq!(sender_event(Some(event)), Ok(SenderSignal::KeyFrame));
        }
        // Opus frames are independent: audio loss is not a keyframe request
        // and, unlike before, picture loss is no longer a terminal error.
        assert_eq!(
            sender_event(Some(E::NeedsKeyFrame {
                stream: StreamType::Audio
            })),
            Ok(SenderSignal::None)
        );
        assert_eq!(
            sender_event(Some(E::ReceiverTimedOut)),
            Err("cast_receiver_timeout")
        );
        assert_eq!(sender_event(None), Err("cast_sender_failed"));
    }

    #[tokio::test]
    async fn drain_keeps_the_host_queue_moving_and_finishes_the_operation() {
        let (tx, mut rx) = mpsc::channel::<Result<Media>>(2);
        let producer = tokio::spawn(async move {
            for i in 0..10u64 {
                let packet = media::Packet {
                    video: false,
                    key: true,
                    timestamp: Duration::from_millis(i * 20),
                    duration: None,
                    data: bytes::Bytes::from_static(&[0xf8, 0]),
                };
                tx.send(Ok(Media::Packet(packet))).await.unwrap();
            }
            tx.send(Err("host_stream_ended")).await.unwrap();
        });
        // The operation outlives the media error; it must still complete.
        let (out, media) = drain_while(
            async {
                tokio::time::sleep(Duration::from_millis(50)).await;
                "launched"
            },
            &mut rx,
        )
        .await;
        producer.await.unwrap();
        assert_eq!(out, "launched");
        assert_eq!(media, Err("host_stream_ended"));
        let (tx, mut rx) = mpsc::channel::<Result<Media>>(2);
        let (out, media) = drain_while(async { 7 }, &mut rx).await;
        drop(tx);
        assert_eq!((out, media), (7, Ok(0)));
    }

    #[test]
    fn target_is_explicit_and_dry_run_is_network_free() {
        assert!(validate_target(&Input::default()).is_err());
        assert!(validate_target(&Input {
            dry_run: true,
            ..Default::default()
        })
        .is_ok());
        assert!(validate_target(&Input {
            dry_run: true,
            target_name: Some("Fixture Display".into()),
            ..Default::default()
        })
        .is_err());
        assert!(validate_target(&Input {
            target_name: Some("TV".into()),
            target_id: Some("id".into()),
            ..Default::default()
        })
        .is_err());
    }
    #[test]
    fn direct_address_is_local_and_cast_port_only() {
        assert!(local_address("192.168.1.4").is_ok());
        for address in [
            "example.com",
            "8.8.8.8",
            "127.0.0.1",
            "192.168.1.4:80",
            "224.0.0.1",
        ] {
            assert!(local_address(address).is_err());
        }
    }
}
