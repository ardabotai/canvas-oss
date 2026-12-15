use super::diagnose::{self, Diagnosis};
use super::ipc::{IpcListener, IpcStream};
use super::protocol::{self, HostConfig, Location};
use super::viewer::Viewer;
use super::{capture, safe_error};
use crate::Error;
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

pub trait Capture: Send + super::backchannel::EncoderControl {
    fn record(&self, generation: u64) -> Result<(), Error>;
    fn stop_recording(&self, generation: u64) -> Result<(), Error>;
    fn health(&self) -> Result<capture::Health, Error>;
    fn rtc(&self, _args: &Value) -> Result<Value, Error> {
        Err(Error::message("rtc_unsupported"))
    }
    fn stream_metrics(&self) -> Result<Value, Error> {
        Ok(Value::Null)
    }
    fn set_stream_profile(&self, _profile: &str) -> Result<(), Error> {
        Err(Error::message("stream_profile_unsupported"))
    }
    fn display_matches(&self, _display: &Value) -> Result<bool, Error> {
        Ok(false)
    }
    fn resize(&self, _display: &Value) -> Result<(u64, u64), Error> {
        Err(Error::message("display_resize_unsupported"))
    }
    fn take_surface(&mut self) -> Option<super::surface::HostSurface>;
    fn invalidate(&mut self);
    fn close(&mut self);
}

pub fn request(location: &Location, command: &Value, timeout: Duration) -> Result<Value, Error> {
    let mut client =
        IpcStream::connect(location).map_err(|_| Error::message("host_worker_timeout"))?;
    client
        .set_write_timeout(Some(timeout))
        .map_err(|_| Error::message("host_worker_timeout"))?;
    client
        .set_read_timeout(Some(timeout))
        .map_err(|_| Error::message("host_worker_timeout"))?;
    client.write_all(format!("{command}\n").as_bytes())?;
    let _ = client.shutdown(std::net::Shutdown::Write);
    let mut bytes = Vec::new();
    let maximum = if command["command"] == "rtc" {
        150_000
    } else if command["command"] == "browser" {
        6_500_000
    } else {
        16_384
    };
    client.take(maximum + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > maximum {
        return Err(Error::message("invalid_host_reply"));
    }
    serde_json::from_slice(&bytes).map_err(|_| Error::message("invalid_host_reply"))
}

pub fn stream_stdout(input: &Value) -> Result<(), Error> {
    let session = input["sessionID"]
        .as_str()
        .ok_or_else(|| Error::message("invalid_session_id"))?;
    let location = protocol::paths(session)?;
    let status = request(
        &location,
        &json!({"command":"status"}),
        Duration::from_secs(3),
    )?;
    if !["capturing", "streaming"].contains(&status["state"].as_str().unwrap_or(""))
        || status["consumerConnected"] == true
    {
        return Err(Error::message("host_stream_unavailable"));
    }
    let mut socket =
        IpcStream::connect(&location).map_err(|_| Error::message("host_stream_unavailable"))?;
    socket.set_write_timeout(Some(Duration::from_secs(3)))?;
    socket.set_read_timeout(Some(Duration::from_secs(3)))?;
    socket.write_all(b"{\"command\":\"stream\"}\n")?;
    let mut reader = std::io::BufReader::new(socket);
    let mut line = Vec::new();
    std::io::BufRead::read_until(&mut reader, b'\n', &mut line)?;
    if line.len() > 16_384 {
        return Err(Error::message("invalid_host_reply"));
    }
    let admission: Value =
        serde_json::from_slice(&line).map_err(|_| Error::message("invalid_host_reply"))?;
    if admission["ok"] != true || admission["admitted"] != true {
        return Err(Error::message(
            admission["error"]
                .as_str()
                .unwrap_or("host_stream_unavailable"),
        ));
    }
    reader.get_ref().set_read_timeout(None)?;
    let mut media = 0usize;
    let mut stdout = std::io::stdout().lock();
    let mut buf = [0u8; 16_384];
    loop {
        let n = reader.read(&mut buf)?;
        if n == 0 {
            break;
        }
        media += n;
        stdout.write_all(&buf[..n])?;
    }
    if media == 0 {
        return Err(Error::message("host_stream_unavailable"));
    }
    Ok(())
}

pub fn run_worker(
    config: HostConfig,
    open: impl Fn(&HostConfig, Arc<dyn Fn(u64, String) + Send + Sync>) -> Result<Box<dyn Capture>, Error>
        + Send
        + Sync
        + 'static,
) -> Result<(), Error> {
    let location = protocol::paths(&config.session_id)?;
    protocol::private_directory(&location.dir)?;
    protocol::acquire_lock(&location.lock)?;
    let result = run_locked(&config, &location, open);
    protocol::release_lock(&location.lock);
    let _ = std::fs::remove_file(&location.socket);
    let _ = std::fs::remove_file(&location.port_file);
    result
}

fn run_locked(
    config: &HostConfig,
    location: &Location,
    open: impl Fn(&HostConfig, Arc<dyn Fn(u64, String) + Send + Sync>) -> Result<Box<dyn Capture>, Error>
        + Send
        + Sync
        + 'static,
) -> Result<(), Error> {
    let _ = std::fs::remove_file(&location.socket);
    let _ = std::fs::remove_file(&location.port_file);
    let listener = IpcListener::bind(location)?;
    listener.set_nonblocking(true)?;
    let stopped = Arc::new(AtomicBool::new(false));
    let status = Arc::new(Mutex::new(json!({
        "ok": true,
        "sessionID": config.session_id,
        "state": "starting",
        "mode": config.mode,
        "canvasSeat": url::Url::parse(&config.url).ok().is_some_and(|u| u.path() == "/appliance"),
        "transport": if cfg!(unix) { "private-unix-stream" } else { "private-loopback-tcp" },
        "container": "webm",
        "videoCodec": "vp8",
        "audioCodec": "opus",
        "width": 1920,
        "height": 1080,
        "rendererVersion": env!("CARGO_PKG_VERSION"),
        "displayProtocol": 1,
        "streamProfile": "animation",
        "streamMetrics": null,
        "audioCaptured": 0,
        "videoCaptured": 0,
        "bytesStreamed": 0,
        "consumerBitsPerSecond": null,
        "recoveryAttempts": 0,
        "consumerConnected": false,
        "tvDeliveryVerified": false
    })));
    let capture = Arc::new(Mutex::new(None::<Box<dyn Capture>>));
    let seat = Arc::new(Mutex::new(None::<super::seat::HostSeat>));
    let viewer: Arc<Mutex<Option<Arc<Viewer>>>> = Arc::new(Mutex::new(None));
    let generation = Arc::new(std::sync::atomic::AtomicU64::new(0));
    let transport = Arc::new(Mutex::new(()));
    let last_frame = Arc::new(Mutex::new((0u128, 0u128)));
    let stop = {
        let stopped = stopped.clone();
        let viewer = viewer.clone();
        let capture = capture.clone();
        let seat = seat.clone();
        let status = status.clone();
        let location = location.clone();
        move || {
            if stopped.swap(true, Ordering::SeqCst) {
                return;
            }
            if let Ok(mut value) = status.lock() {
                if value["state"] != "stopping" && value["state"] != "stopped" {
                    value["state"] = json!("stopping");
                }
            }
            release_viewer(&viewer);
            if let Ok(mut current) = capture.lock() {
                if let Some(host) = current.as_mut() {
                    host.invalidate();
                }
            }
            if let Ok(mut current) = seat.lock() {
                if let Some(host) = current.as_mut() {
                    host.invalidate();
                }
            }
            let _ = IpcStream::connect(&location);
        }
    };
    let stop: Arc<dyn Fn() + Send + Sync> = Arc::new(stop);
    install_stop_handler();
    let server = {
        let stopped = stopped.clone();
        let status = status.clone();
        let capture = capture.clone();
        let viewer = viewer.clone();
        let generation = generation.clone();
        let transport = transport.clone();
        let config = config.clone();
        let seat = seat.clone();
        let stop = stop.clone();
        thread::spawn(move || {
            let active = Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let mut handlers = Vec::new();
            while !session_should_stop(&stopped) {
                match listener.accept() {
                    Ok(socket) => {
                        if session_should_stop(&stopped) {
                            break;
                        }
                        if std::env::var("NOVA_DISPLAY_WEBRTC").as_deref() != Ok("1") {
                            handle_client(
                                socket,
                                &config,
                                &status,
                                &capture,
                                &seat,
                                &viewer,
                                &generation,
                                &stop,
                                &transport,
                            );
                            continue;
                        }
                        // A canvas mutation retains the seat mutex, but must not
                        // block short transport signaling on the independent capture.
                        if active.fetch_add(1, Ordering::SeqCst) >= 8 {
                            active.fetch_sub(1, Ordering::SeqCst);
                            drop(socket);
                            continue;
                        }
                        let (config, status, capture, seat, viewer, generation, stop, active) = (
                            config.clone(),
                            status.clone(),
                            capture.clone(),
                            seat.clone(),
                            viewer.clone(),
                            generation.clone(),
                            stop.clone(),
                            active.clone(),
                        );
                        handlers.retain(|h: &thread::JoinHandle<()>| !h.is_finished());
                        let transport = transport.clone();
                        handlers.push(thread::spawn(move || {
                            struct Finished(Arc<std::sync::atomic::AtomicUsize>);
                            impl Drop for Finished {
                                fn drop(&mut self) {
                                    self.0.fetch_sub(1, Ordering::SeqCst);
                                }
                            }
                            let _finished = Finished(active);
                            handle_client(
                                socket,
                                &config,
                                &status,
                                &capture,
                                &seat,
                                &viewer,
                                &generation,
                                &stop,
                                &transport,
                            );
                        }));
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(25));
                    }
                    Err(_) => break,
                }
            }
            for handler in handlers {
                let _ = handler.join();
            }
        })
    };
    let open = Arc::new(open);
    let mut last_diagnosis: Option<Diagnosis> = None;
    for attempt in 0..3 {
        if session_should_stop(&stopped) {
            break;
        }
        {
            let mut value = status.lock().unwrap();
            value["state"] = json!(if attempt == 0 {
                "starting"
            } else {
                "recovering"
            });
            value["recoveryAttempts"] = json!(attempt);
            value["streamMetrics"] = Value::Null;
        }
        persist_status(location, &status);
        *last_frame.lock().unwrap() = (0, 0);
        let deliver = {
            let viewer = viewer.clone();
            Arc::new(move |generation: u64, data: String| {
                // Clone the viewer, then drop the slot mutex before accept.
                // accept() may close a disconnected socket and on_close
                // reacquires this same non-reentrant mutex.
                let current = viewer.lock().ok().and_then(|guard| guard.clone());
                if let Some(current) = current {
                    current.accept(generation, &data);
                }
            }) as Arc<dyn Fn(u64, String) + Send + Sync>
        };
        match open(config, deliver) {
            Ok(mut host) => {
                let display = status.lock().unwrap()["display"].clone();
                if !display.is_null() {
                    let (width, height) = host.resize(&display)?;
                    let mut value = status.lock().unwrap();
                    value["width"] = json!(width);
                    value["height"] = json!(height);
                }
                let profile = status.lock().unwrap()["streamProfile"]
                    .as_str()
                    .unwrap_or("animation")
                    .to_owned();
                if profile != "animation" {
                    host.set_stream_profile(&profile)?;
                }
                let host_generation = protocol::uuid();
                {
                    let mut value = status.lock().unwrap();
                    value["hostGeneration"] = json!(host_generation);
                    value["ok"] = json!(true);
                    value.as_object_mut().unwrap().remove("error");
                    value.as_object_mut().unwrap().remove("reason");
                    value.as_object_mut().unwrap().remove("timedOut");
                    value.as_object_mut().unwrap().remove("zeroFrames");
                }
                persist_status(location, &status);
                if let Some(surface) = host.take_surface() {
                    let origin = url::Url::parse(&config.url)
                        .ok()
                        .map(|u| u.origin().ascii_serialization())
                        .unwrap_or_default();
                    *seat.lock().unwrap() = Some(super::seat::HostSeat::new(
                        &config.session_id,
                        &host_generation,
                        &origin,
                        location.dir.clone(),
                        surface,
                    ));
                }
                *capture.lock().unwrap() = Some(host);
                let started = Instant::now();
                let mut metrics_at: Option<Instant> = None;
                let mut byte_sample = None;
                while !session_should_stop(&stopped) {
                    thread::sleep(Duration::from_millis(250));
                    let stats = {
                        let mut guard = capture.lock().unwrap();
                        match guard.as_mut() {
                            Some(host) => {
                                if metrics_at
                                    .is_none_or(|at| at.elapsed() >= Duration::from_secs(1))
                                {
                                    let metrics = host.stream_metrics().unwrap_or(Value::Null);
                                    status.lock().unwrap()["streamMetrics"] = metrics;
                                    metrics_at = Some(Instant::now());
                                }
                                host.health()
                            }
                            None => break,
                        }
                    };
                    match stats {
                        Ok(stats) => {
                            let now = unix_ms();
                            let mut frames = last_frame.lock().unwrap();
                            if stats.last_audio_frame_at > 0.0 {
                                frames.0 = now.saturating_sub(
                                    (stats.now - stats.last_audio_frame_at) as u128,
                                );
                            }
                            if stats.last_video_frame_at > 0.0 {
                                frames.1 = now.saturating_sub(
                                    (stats.now - stats.last_video_frame_at) as u128,
                                );
                            }
                            let mut value = status.lock().unwrap();
                            value["audioCaptured"] = json!(stats.audio_captured);
                            value["videoCaptured"] = json!(stats.video_captured);
                            if frames.0 > 0
                                && frames.1 > 0
                                && ["starting", "recovering"]
                                    .contains(&value["state"].as_str().unwrap_or(""))
                            {
                                value["state"] = json!("capturing");
                                value["ok"] = json!(true);
                                value.as_object_mut().unwrap().remove("error");
                                value.as_object_mut().unwrap().remove("reason");
                                value.as_object_mut().unwrap().remove("timedOut");
                                value.as_object_mut().unwrap().remove("zeroFrames");
                            }
                            let consumer = viewer
                                .lock()
                                .ok()
                                .and_then(|g| g.as_ref().map(|v| !v.closed()))
                                .unwrap_or(false);
                            value["consumerBitsPerSecond"] = Value::Null;
                            if let Some(v) = viewer.lock().ok().and_then(|g| g.clone()) {
                                let bytes = v.bytes();
                                value["bytesStreamed"] = json!(bytes);
                                value["consumerBitsPerSecond"] = json!(sample_byte_rate(
                                    &mut byte_sample,
                                    generation.load(Ordering::SeqCst),
                                    now,
                                    bytes
                                ));
                            } else {
                                byte_sample = None;
                            }
                            value["consumerConnected"] = json!(consumer);
                            if started.elapsed() > Duration::from_secs(3)
                                && (frames.0 == 0
                                    || frames.1 == 0
                                    || now.saturating_sub(frames.0) > 3000
                                    || now.saturating_sub(frames.1) > 3000)
                            {
                                drop(value);
                                last_diagnosis = Some(fail(
                                    location,
                                    &status,
                                    &Error::message("capture_stalled"),
                                    attempt,
                                    true,
                                ));
                                break;
                            }
                            if !consumer
                                && frames.0 > 0
                                && frames.1 > 0
                                && !session_should_stop(&stopped)
                            {
                                value["state"] = json!("capturing");
                            }
                        }
                        Err(error) => {
                            last_diagnosis = Some(fail(location, &status, &error, attempt, true));
                            break;
                        }
                    }
                }
            }
            Err(error) => {
                last_diagnosis = Some(fail(
                    location,
                    &status,
                    &diagnose::map_open_error(error),
                    attempt,
                    false,
                ));
            }
        }
        if let Some(mut host) = capture.lock().unwrap().take() {
            host.invalidate();
            host.close();
        }
        if let Some(mut current) = seat.lock().unwrap().take() {
            current.close();
        }
        release_viewer(&viewer);
        if session_should_stop(&stopped) {
            break;
        }
        if last_diagnosis
            .as_ref()
            .is_some_and(|diagnosis| !diagnose::should_retry(diagnosis, attempt))
        {
            break;
        }
        if attempt < 2 {
            thread::sleep(Duration::from_millis(500));
        }
    }
    if !session_should_stop(&stopped) {
        let mut value = status.lock().unwrap();
        value["state"] = json!("failed");
        value["ok"] = json!(false);
        if value.get("error").and_then(Value::as_str).is_none() {
            value["error"] = json!(diagnose::HOST_START_TIMEOUT);
            value["reason"] = json!(diagnose::APPLIANCE_PAGE_NEVER_LOADED);
            value["timedOut"] = json!(diagnose::TIMED_OUT_WORKER_READY);
            value["zeroFrames"] = json!(
                value["videoCaptured"].as_u64().unwrap_or(0) == 0
                    && value["audioCaptured"].as_u64().unwrap_or(0) == 0
            );
        }
    }
    persist_status(location, &status);
    stop();
    let _ = server.join();
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn handle_client(
    mut socket: IpcStream,
    config: &HostConfig,
    status: &Arc<Mutex<Value>>,
    capture: &Arc<Mutex<Option<Box<dyn Capture>>>>,
    seat: &Arc<Mutex<Option<super::seat::HostSeat>>>,
    viewer: &Arc<Mutex<Option<Arc<Viewer>>>>,
    generation: &Arc<std::sync::atomic::AtomicU64>,
    stop: &Arc<dyn Fn() + Send + Sync>,
    transport: &Arc<Mutex<()>>,
) {
    let _ = socket.normalize_for_timeout_io();
    socket.set_read_timeout(Some(Duration::from_secs(1))).ok();
    let mut input = Vec::new();
    let mut buf = [0u8; 4096];
    loop {
        match socket.read(&mut buf) {
            Ok(0) => return,
            Ok(n) => {
                input.extend_from_slice(&buf[..n]);
                if input.len() > 350_000 {
                    return;
                }
                if input.contains(&b'\n') {
                    break;
                }
            }
            Err(_) => return,
        }
    }
    let Ok(request) =
        serde_json::from_slice::<Value>(input.split(|b| *b == b'\n').next().unwrap_or_default())
    else {
        return;
    };
    let command = request["command"].as_str().unwrap_or("").to_owned();
    let _transport = if ["stream", "display", "rtc"].contains(&command.as_str()) {
        Some(transport.lock().unwrap())
    } else {
        None
    };
    let command = command.as_str();
    match command {
        "rtc" => {
            let result = (|| {
                validate_rtc_command(&request)?;
                if std::env::var("NOVA_DISPLAY_WEBRTC").as_deref() != Ok("1") {
                    return Ok(json!({"ok":false,"error":"rtc_disabled"}));
                }
                if request["action"] == "offer" {
                    release_viewer(viewer);
                }
                let guard = capture
                    .lock()
                    .map_err(|_| Error::message("host_not_ready"))?;
                guard
                    .as_ref()
                    .ok_or_else(|| Error::message("host_not_ready"))?
                    .rtc(&request)
            })();
            let reply =
                result.unwrap_or_else(|_| json!({"ok":false,"error":"rtc_operation_failed"}));
            let _ = socket.write_all(reply.to_string().as_bytes());
        }
        "health" => {
            let result = seat
                .lock()
                .ok()
                .and_then(|s| s.as_ref().map(|s| s.health()));
            let reply = match result {
                Some(Ok(page)) => json!({"ok":true,"page":page}),
                _ => json!({"ok":false,"error":"page_health_unavailable"}),
            };
            let _ = socket.write_all(reply.to_string().as_bytes());
        }
        "status" => {
            let _ = socket.write_all(snapshot(status, viewer).to_string().as_bytes());
        }
        "ensure" => {
            let value = status.lock().unwrap().clone();
            let reply = if value["state"] == "stopping" || value["state"] == "stopped" {
                json!({"ok":false,"error":"host_stopping","sessionID":config.session_id,"state":"stopping"})
            } else if request["url"] != config.url
                || request["mode"] != config.mode
                || request["chrome"] != config.chrome
            {
                json!({"ok":false,"error":"session_configuration_conflict"})
            } else {
                snapshot(status, viewer)
            };
            let _ = socket.write_all(reply.to_string().as_bytes());
        }
        "stop" => {
            stop();
            let _ = socket.write_all(
                json!({"ok":true,"sessionID":config.session_id,"state":"stopping"})
                    .to_string()
                    .as_bytes(),
            );
        }
        "stream" => {
            let snapshot = snapshot(status, viewer);
            let busy = viewer
                .lock()
                .ok()
                .and_then(|g| g.as_ref().map(|v| !v.closed()))
                .unwrap_or(false);
            if !["capturing", "streaming"].contains(&snapshot["state"].as_str().unwrap_or(""))
                || busy
                || capture.lock().ok().is_none_or(|g| g.is_none())
            {
                let _ = socket.write_all(
                    json!({"ok":false,"error":"host_stream_unavailable"})
                        .to_string()
                        .as_bytes(),
                );
                return;
            }
            let next = generation.fetch_add(1, Ordering::SeqCst) + 1;
            let viewer_slot = viewer.clone();
            let capture_slot = capture.clone();
            let current = Viewer::new(socket.try_clone().unwrap(), next, move |generation| {
                if let Ok(mut host) = capture_slot.lock() {
                    if let Some(host) = host.as_mut() {
                        let _ = host.stop_recording(generation);
                    }
                }
                if let Ok(mut slot) = viewer_slot.lock() {
                    *slot = None;
                }
            });
            *viewer.lock().unwrap() = Some(current.clone());
            let _ = socket.write_all(json!({"ok":true,"admitted":true}).to_string().as_bytes());
            let _ = socket.write_all(b"\n");
            // The admitted consumer may send bounded encoder commands back on
            // this socket. The read timeout only lets the loop notice closure.
            if let Ok(reader) = socket.try_clone() {
                let _ = reader.set_read_timeout(Some(Duration::from_millis(500)));
                let served = current.clone();
                let capture_slot = capture.clone();
                thread::spawn(move || {
                    super::backchannel::serve(reader, served, move |command| {
                        let guard = capture_slot
                            .lock()
                            .map_err(|_| Error::message("host_not_ready"))?;
                        let host = guard
                            .as_ref()
                            .ok_or_else(|| Error::message("host_not_ready"))?;
                        match command {
                            super::backchannel::EncoderCommand::KeyFrame => {
                                host.request_keyframe(next)
                            }
                            super::backchannel::EncoderCommand::VideoBitrate(bps) => {
                                host.set_video_bitrate(next, bps)
                            }
                        }
                    })
                });
            }
            if let Ok(mut host) = capture.lock() {
                if let Some(host) = host.as_mut() {
                    let _ = host.record(next);
                }
            }
            if let Ok(mut value) = status.lock() {
                value["state"] = json!("streaming");
            }
            // Keep the connection until the viewer closes.
            let _ = current;
        }
        "stream_profile" => {
            let result = (|| {
                let profile = request["profile"]
                    .as_str()
                    .ok_or_else(|| Error::message("invalid_stream_profile"))?;
                if !["static", "animation"].contains(&profile) {
                    return Err(Error::message("invalid_stream_profile"));
                }
                let guard = capture
                    .lock()
                    .map_err(|_| Error::message("host_not_ready"))?;
                guard
                    .as_ref()
                    .ok_or_else(|| Error::message("host_not_ready"))?
                    .set_stream_profile(profile)?;
                status.lock().unwrap()["streamProfile"] = json!(profile);
                Ok(())
            })();
            let reply = match result {
                Ok(()) => json!({"ok":true,"profile":request["profile"]}),
                Err(e) => json!({"ok":false,"error":e.to_string()}),
            };
            let _ = socket.write_all(reply.to_string().as_bytes());
        }
        "display" => {
            let display = &request["display"];
            let result = super::display::metrics(display).and_then(|_| {
                if status.lock().unwrap()["display"] == *display {
                    let guard = capture
                        .lock()
                        .map_err(|_| Error::message("host_not_ready"))?;
                    if guard
                        .as_ref()
                        .ok_or_else(|| Error::message("host_not_ready"))?
                        .display_matches(display)?
                    {
                        return Ok(());
                    }
                }
                // End the old WebM before changing its header/encoder dimensions.
                release_viewer(viewer);
                let guard = capture
                    .lock()
                    .map_err(|_| Error::message("host_not_ready"))?;
                let (width, height) = guard
                    .as_ref()
                    .ok_or_else(|| Error::message("host_not_ready"))?
                    .resize(display)?;
                let mut value = status.lock().unwrap();
                value["display"] = display.clone();
                value["width"] = json!(width);
                value["height"] = json!(height);
                Ok(())
            });
            let reply = match result {
                Ok(()) => json!({"ok":true}),
                Err(e) => json!({"ok":false,"error":e.to_string()}),
            };
            let _ = socket.write_all(reply.to_string().as_bytes());
        }
        "bind" | "canvas" | "receiver" | "observe" | "input" | "browser" => {
            socket.set_read_timeout(Some(Duration::from_secs(45))).ok();
            let reply = seat_command(command, request, status, seat);
            let _ = socket.write_all(reply.to_string().as_bytes());
        }
        _ => {}
    }
}

fn seat_command(
    command: &str,
    request: Value,
    status: &Arc<Mutex<Value>>,
    seat: &Arc<Mutex<Option<super::seat::HostSeat>>>,
) -> Value {
    let state = status.lock().unwrap()["state"]
        .as_str()
        .unwrap_or("")
        .to_owned();
    if !["capturing", "streaming"].contains(&state.as_str()) {
        return json!({"ok":false,"error":"host_not_ready"});
    }
    let mut guard = match seat.lock() {
        Ok(guard) => guard,
        Err(_) => return json!({"ok":false,"error":"host_not_ready"}),
    };
    // A timed-out sidecar request must not navigate after a later restore.
    // Check after acquiring the seat: the request may have waited in its queue.
    if command == "browser" && request.get("privateDeadline").is_some()
        && request["privateDeadline"].as_u64().map_or(true, |deadline| deadline <= crate::connector::now_ms()) {
        return json!({"ok":false,"error":"private_navigation_expired"});
    }
    let Some(host) = guard.as_mut() else {
        return json!({"ok":false,"error":"host_not_ready"});
    };
    let result = match command {
        "bind" => host.bind(request["screenID"].as_str()),
        "canvas" => host.command(request),
        "receiver" => host.receiver(request),
        "observe" => host.observe(request),
        "browser" => host.browser(request),
        "input" => host.input(request),
        _ => Err(Error::message("unknown_host_command")),
    };
    match result {
        Ok(value) if command == "browser" => value,
        Ok(value) => json!({"ok":true,"result":value}),
        Err(error) => json!({"ok":false,"error":safe_error(&error.to_string())}),
    }
}

/// Drop the slot mutex before close(). close() may reacquire it via on_close.
fn release_viewer(viewer: &Mutex<Option<Arc<Viewer>>>) {
    if let Some(current) = Viewer::take_from(viewer) {
        current.close();
    }
}

fn snapshot(status: &Arc<Mutex<Value>>, viewer: &Arc<Mutex<Option<Arc<Viewer>>>>) -> Value {
    let mut value = status.lock().unwrap().clone();
    let consumer = viewer
        .lock()
        .ok()
        .and_then(|g| g.as_ref().map(|v| !v.closed()))
        .unwrap_or(false);
    value["consumerConnected"] = json!(consumer);
    if let Some(v) = viewer.lock().ok().and_then(|g| g.clone()) {
        value["bytesStreamed"] = json!(v.bytes());
    }
    value
}

fn fail(
    location: &Location,
    status: &Arc<Mutex<Value>>,
    error: &Error,
    attempt: usize,
    frames_seen: bool,
) -> Diagnosis {
    let extra = error.extra().cloned();
    let diagnosis = diagnose::diagnose(&error.to_string(), extra.as_ref(), frames_seen);
    {
        let mut value = status.lock().unwrap();
        diagnose::apply_to_status(&mut value, &diagnosis, attempt);
    }
    persist_status(location, status);
    diagnosis
}

fn persist_status(location: &Location, status: &Mutex<Value>) {
    if let Ok(value) = status.lock() {
        let _ = protocol::write_last_status(location, &value);
    }
}

fn unix_ms() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

/// Process-wide stop request from SIGTERM/SIGINT / ConsoleCtrl.
/// The handler only stores this flag. Ordinary worker loops observe it
/// and run `stop()` so mutex/CDP work never runs in the signal context.
static SIGNAL_STOP: AtomicBool = AtomicBool::new(false);

/// Async-signal-safe: atomic store only. Never lock, allocate, or talk to Chrome.
pub(crate) fn request_stop(flag: &AtomicBool) {
    flag.store(true, Ordering::SeqCst);
}

fn session_should_stop(stopped: &AtomicBool) -> bool {
    stopped.load(Ordering::SeqCst) || SIGNAL_STOP.load(Ordering::SeqCst)
}

fn install_stop_handler() {
    #[cfg(unix)]
    unsafe {
        libc::signal(libc::SIGTERM, handle as *const () as usize);
        libc::signal(libc::SIGINT, handle as *const () as usize);
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::Console::SetConsoleCtrlHandler;
        unsafe {
            SetConsoleCtrlHandler(Some(win_handle), 1);
        }
    }
}

#[cfg(unix)]
extern "C" fn handle(_: i32) {
    request_stop(&SIGNAL_STOP);
}

#[cfg(windows)]
unsafe extern "system" fn win_handle(_: u32) -> i32 {
    request_stop(&SIGNAL_STOP);
    1
}

// Successfully written private-consumer bytes only, excluding transport overhead.
// Reset at reconnect so a new consumer never inherits a negative/old rate.
fn sample_byte_rate(
    previous: &mut Option<(u64, u128, u64)>,
    generation: u64,
    now: u128,
    bytes: u64,
) -> Option<f64> {
    let result = previous.and_then(|(old_generation, then, before)| {
        if generation == old_generation && now > then && bytes >= before {
            Some((bytes - before) as f64 * 8000.0 / (now - then) as f64)
        } else {
            None
        }
    });
    *previous = Some((generation, now, bytes));
    result
}

fn validate_rtc_command(request: &Value) -> Result<(), Error> {
    let action = request["action"].as_str().unwrap_or("");
    if !["capabilities", "offer", "answer", "stop", "stats", "touch"].contains(&action) {
        return Err(Error::message("rtc_invalid_action"));
    }
    if action != "capabilities" {
        let id = request["rtcID"].as_str().unwrap_or("");
        if id.is_empty()
            || id.len() > 128
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        {
            return Err(Error::message("rtc_invalid_id"));
        }
    }
    if let Some(policy) = request.get("iceTransportPolicy").filter(|v| !v.is_null()) {
        if action != "offer" || !matches!(policy.as_str(), Some("all" | "relay")) {
            return Err(Error::message("rtc_invalid_ice"));
        }
    }
    if let Some(ice) = request.get("iceServers").filter(|v| !v.is_null()) {
        if action != "offer" || !ice.is_array() || ice.as_array().is_none_or(|v| v.len() > 5)
            || ice.to_string().len() > 16384 {
            return Err(Error::message("rtc_invalid_ice"));
        }
    }
    if action == "answer"
        && request["sdp"]
            .as_str()
            .is_none_or(|s| s.is_empty() || s.len() > 131072)
    {
        return Err(Error::message("rtc_invalid_sdp"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicU64;

    #[test]
    fn private_navigation_deadline_is_rechecked_after_seat_contention() {
        let status = Arc::new(Mutex::new(json!({"state":"capturing"})));
        // An empty seat is intentional: reaching host lookup would return
        // host_not_ready, rather than the expired-navigation fence below.
        let seat = Arc::new(Mutex::new(None::<super::super::seat::HostSeat>));
        let held = seat.lock().unwrap();
        let deadline = crate::connector::now_ms() + 300;
        let request = json!({
            "action":"navigate", "url":"http://127.0.0.1:1/never-navigate",
            "privateDeadline":deadline
        });
        let worker_status = status.clone();
        let worker_seat = seat.clone();
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let (result_tx, result_rx) = std::sync::mpsc::channel();
        let worker = thread::spawn(move || {
            started_tx.send(()).unwrap();
            let result = seat_command("browser", request, &worker_status, &worker_seat);
            result_tx.send(result).unwrap();
        });
        started_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        assert!(matches!(
            result_rx.recv_timeout(Duration::from_millis(40)),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout)
        ));
        while crate::connector::now_ms() <= deadline {
            thread::sleep(Duration::from_millis(5));
        }
        drop(held);
        let result = result_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        worker.join().unwrap();
        assert_eq!(result["error"], "private_navigation_expired");
        // Control proves the request otherwise reaches host lookup.
        let ordinary = seat_command("browser", json!({"action":"canvas"}), &status, &seat);
        assert_eq!(ordinary["error"], "host_not_ready");
    }

    #[test]
    fn rtc_commands_are_bounded_and_private() {
        assert!(validate_rtc_command(&json!({"action":"offer","rtcID":"attempt-1"})).is_ok());
        assert!(validate_rtc_command(&json!({"action":"capabilities"})).is_ok());
        assert!(validate_rtc_command(&json!({"action":"execute_script","rtcID":"x"})).is_err());
        assert!(validate_rtc_command(&json!({"action":"offer","rtcID":"../private"})).is_err());
        assert!(validate_rtc_command(
            &json!({"action":"answer","rtcID":"x","sdp":"x".repeat(131073)})
        )
        .is_err());
    }

    #[test]
    fn byte_rates_reset_on_reconnect_and_invalid_clock_or_counter() {
        let mut sample = None;
        assert_eq!(sample_byte_rate(&mut sample, 1, 100, 10), None);
        assert_eq!(sample_byte_rate(&mut sample, 1, 1100, 1010), Some(8000.0));
        assert_eq!(sample_byte_rate(&mut sample, 2, 2100, 20), None);
        assert_eq!(sample_byte_rate(&mut sample, 2, 2100, 30), None);
        assert_eq!(sample_byte_rate(&mut sample, 2, 2200, 1), None);
    }

    #[test]
    fn signal_stop_request_does_not_take_mutexes() {
        let flag = AtomicBool::new(false);
        let blocked = Arc::new(Mutex::new(()));
        let held = blocked.clone();
        let (ready, wait_held) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let locker = thread::spawn(move || {
            let _guard = held.lock().unwrap();
            ready.send(()).unwrap();
            let _ = release_rx.recv();
        });
        wait_held.recv().unwrap();
        let started = Instant::now();
        request_stop(&flag);
        assert!(
            started.elapsed() < Duration::from_millis(50),
            "signal notify waited for a mutex the interrupted thread could hold"
        );
        assert!(flag.load(Ordering::SeqCst));
        let _ = release_tx.send(());
        locker.join().unwrap();
    }

    #[test]
    fn recovery_teardown_does_not_hold_the_viewer_mutex_across_close() {
        let (_reader, writer) = IpcStream::pair().unwrap();
        let slot: Arc<Mutex<Option<Arc<Viewer>>>> = Arc::new(Mutex::new(None));
        let on_close_slot = slot.clone();
        let closed = Arc::new(AtomicU64::new(0));
        let notify = closed.clone();
        let viewer = Viewer::new(writer, 7, move |_| {
            let _guard = on_close_slot.lock().unwrap();
            notify.store(1, Ordering::SeqCst);
        });
        *slot.lock().unwrap() = Some(viewer.clone());
        let started = Instant::now();
        release_viewer(&slot);
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "recovery teardown held the viewer mutex across close()"
        );
        assert!(viewer.closed());
        assert_eq!(closed.load(Ordering::SeqCst), 1);
        assert!(slot.lock().unwrap().is_none());
    }
}
