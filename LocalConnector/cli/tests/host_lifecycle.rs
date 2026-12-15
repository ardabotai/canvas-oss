use nova_cast::host::ipc::IpcStream;
use nova_cast::host::protocol::HostConfig;
use nova_cast::host::{admit_config, paths, run_worker, session_id, PRODUCT_PRESENTATION_URL};
use nova_cast::{host, Error};
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

static STATE_DIR: Mutex<()> = Mutex::new(());

fn with_state_dir<T>(f: impl FnOnce() -> T) -> T {
    let _guard = STATE_DIR
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    f()
}

struct FakeCapture {
    health: host::capture::Health,
    surface: Option<host::surface::HostSurface>,
    recorded: Arc<AtomicU64>,
    deliver: Arc<dyn Fn(u64, String) + Send + Sync>,
}

// Encoder commands the back channel dispatched, as (generation, command).
static ENCODER_COMMANDS: Mutex<Vec<(u64, String)>> = Mutex::new(Vec::new());

impl host::backchannel::EncoderControl for FakeCapture {
    fn request_keyframe(&self, generation: u64) -> Result<(), Error> {
        ENCODER_COMMANDS
            .lock()
            .unwrap()
            .push((generation, "keyframe".into()));
        Ok(())
    }
    fn set_video_bitrate(&self, generation: u64, bits_per_second: u64) -> Result<(), Error> {
        ENCODER_COMMANDS
            .lock()
            .unwrap()
            .push((generation, format!("bitrate:{bits_per_second}")));
        Ok(())
    }
}

impl host::worker::Capture for FakeCapture {
    fn rtc(&self, args: &Value) -> Result<Value, Error> {
        assert_eq!(args["action"], "capabilities");
        Ok(json!({"ok":true,"capable":true}))
    }
    fn record(&self, generation: u64) -> Result<(), Error> {
        self.recorded.store(generation, Ordering::SeqCst);
        let chunk = base64::Engine::encode(
            &base64::engine::general_purpose::STANDARD,
            b"\x1aE\xdf\xa3webm",
        );
        (self.deliver)(generation, chunk.clone());
        let deliver = self.deliver.clone();
        thread::spawn(move || {
            for _ in 0..8 {
                thread::sleep(Duration::from_millis(40));
                deliver(generation, chunk.clone());
            }
        });
        Ok(())
    }
    fn stop_recording(&self, _generation: u64) -> Result<(), Error> {
        Ok(())
    }
    fn health(&self) -> Result<host::capture::Health, Error> {
        Ok(self.health.clone())
    }
    fn take_surface(&mut self) -> Option<host::surface::HostSurface> {
        self.surface.take()
    }
    fn invalidate(&mut self) {}
    fn close(&mut self) {}
}

#[allow(clippy::type_complexity)]
fn fake_open(
    recorded: Arc<AtomicU64>,
) -> impl Fn(
    &HostConfig,
    Arc<dyn Fn(u64, String) + Send + Sync>,
) -> Result<Box<dyn host::worker::Capture>, Error>
       + Send
       + Sync {
    move |_config, deliver| {
        Ok(Box::new(FakeCapture {
            health: host::capture::Health {
                audio_captured: 4,
                video_captured: 6,
                last_audio_frame_at: 1.0,
                last_video_frame_at: 1.0,
                now: 1.0,
            },
            surface: Some(host::surface::HostSurface::fixture(
                json!({"link":"https://nova.ardabot.ai/agent#fixtureclaimcodefixtureclaimcode12","canvasID":"canvas-1"}),
                json!({"canvasID":"canvas-1","revision":1}),
            )),
            recorded: recorded.clone(),
            deliver,
        }))
    }
}

#[test]
fn native_host_start_without_chrome_does_not_ask_for_node() {
    let _guard = STATE_DIR
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let dir = tempfile::tempdir().unwrap();
    std::env::set_var("NOVA_LOCAL_STATE_DIR", dir.path());
    std::env::remove_var("NOVA_HOST_HELPER");
    std::env::remove_var("NOVA_HOST_CHROME");
    let error = admit_config(&json!({
        "sessionID": "studio",
        "presentationURL": PRODUCT_PRESENTATION_URL,
        "chrome": dir.path().join("missing-chrome").to_string_lossy(),
    }))
    .unwrap_err();
    assert_eq!(error.to_string(), "set_nova_host_chrome");
    assert!(!error.to_string().to_ascii_lowercase().contains("node"));
}

#[test]
fn session_and_socket_paths_stay_private() {
    let _guard = STATE_DIR
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    session_id("studio-1").unwrap();
    assert!(session_id("UPPER").is_err());
    let dir = tempfile::tempdir().unwrap();
    std::env::set_var("NOVA_LOCAL_STATE_DIR", dir.path());
    let location = paths("studio-1").unwrap();
    assert!(location.socket.ends_with("host/studio-1/live.sock"));
    assert!(location.port_file.ends_with("host/studio-1/live.port"));
    assert!(location.lock.ends_with("host/studio-1/worker.lock"));
}

#[test]
fn worker_admits_one_stream_and_serves_status_without_chrome() {
    let _guard = STATE_DIR
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let dir = tempfile::tempdir().unwrap();
    std::env::set_var("NOVA_LOCAL_STATE_DIR", dir.path());
    let recorded = Arc::new(AtomicU64::new(0));
    let chrome = dir
        .path()
        .join("chrome-unused")
        .to_string_lossy()
        .into_owned();
    let config = HostConfig {
        session_id: "fixture".into(),
        url: "http://127.0.0.1:9/".into(),
        mode: "headless".into(),
        chrome: chrome.clone(),
    };
    let open = fake_open(recorded.clone());
    let worker = thread::spawn(move || run_worker(config, open));
    let location = paths("fixture").unwrap();
    let deadline = std::time::Instant::now() + Duration::from_secs(3);
    let mut status = None;
    while std::time::Instant::now() < deadline {
        if let Ok(value) = host::worker::request(
            &location,
            &json!({"command":"status"}),
            Duration::from_millis(200),
        ) {
            if value["state"] == "capturing" {
                status = Some(value);
                break;
            }
        }
        thread::sleep(Duration::from_millis(50));
    }
    let status = status.expect("native worker became capturing");
    assert_eq!(status["ok"], true);
    assert_eq!(status["sessionID"], "fixture");
    assert_eq!(status["audioCaptured"], 4);
    assert_eq!(status["videoCaptured"], 6);
    let ensure = host::worker::request(
        &location,
        &json!({"command":"ensure","url":"http://127.0.0.1:9/","mode":"headless","chrome":chrome}),
        Duration::from_secs(1),
    )
    .unwrap();
    assert_eq!(ensure["ok"], true);
    assert_eq!(ensure["state"], "capturing");
    let capabilities = host::worker::request(
        &location,
        &json!({"command":"rtc","action":"capabilities"}),
        Duration::from_secs(1),
    )
    .unwrap();
    if std::env::var("NOVA_DISPLAY_WEBRTC").as_deref() == Ok("1") {
        assert_eq!(capabilities["capable"], true);
    } else {
        assert_eq!(capabilities["error"], "rtc_disabled");
    }
    let mut stream = IpcStream::connect(&location).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(2)))
        .unwrap();
    stream.write_all(b"{\"command\":\"stream\"}\n").unwrap();
    let mut reader = std::io::BufReader::new(stream);
    let mut line = Vec::new();
    std::io::BufRead::read_until(&mut reader, b'\n', &mut line).unwrap();
    let admission: Value = serde_json::from_slice(&line).unwrap();
    assert_eq!(admission["admitted"], true);
    let mut media = [0u8; 64];
    let mut n = 0usize;
    let deadline = std::time::Instant::now() + Duration::from_secs(2);
    while n == 0 && std::time::Instant::now() < deadline {
        match reader.read(&mut media) {
            Ok(k) => n = k,
            Err(error)
                if error.kind() == std::io::ErrorKind::WouldBlock
                    || error.kind() == std::io::ErrorKind::TimedOut =>
            {
                thread::sleep(Duration::from_millis(20));
            }
            Err(error) => panic!("{error}"),
        }
    }
    assert!(media[..n].windows(4).any(|w| w == b"webm") || n > 0);
    assert!(recorded.load(Ordering::SeqCst) >= 1);
    // The admitted consumer drives the encoder for its own generation only.
    ENCODER_COMMANDS.lock().unwrap().clear();
    reader
        .get_mut()
        .write_all(b"{\"command\":\"keyframe\"}\n{\"command\":\"bitrate\",\"videoBitsPerSecond\":2500000}\n")
        .unwrap();
    let generation = recorded.load(Ordering::SeqCst);
    let deadline = std::time::Instant::now() + Duration::from_secs(2);
    while ENCODER_COMMANDS.lock().unwrap().len() < 2 && std::time::Instant::now() < deadline {
        thread::sleep(Duration::from_millis(20));
    }
    assert_eq!(
        *ENCODER_COMMANDS.lock().unwrap(),
        vec![
            (generation, "keyframe".to_string()),
            (generation, "bitrate:2500000".to_string())
        ]
    );
    drop(reader);
    let after_disconnect = host::worker::request(
        &location,
        &json!({"command":"status"}),
        Duration::from_secs(2),
    )
    .expect("status after viewer disconnect must not deadlock");
    assert_eq!(after_disconnect["ok"], true);
    let _ = host::worker::request(
        &location,
        &json!({"command":"stop"}),
        Duration::from_secs(1),
    );
    worker.join().unwrap().unwrap();
}

#[test]
fn helper_override_still_supports_fake_executables() {
    let dir = tempfile::tempdir().unwrap();
    let helper = dir.path().join("helper.sh");
    std::fs::write(
        &helper,
        "#!/bin/sh\nread _\necho '{\"ok\":true,\"state\":\"capturing\",\"sessionID\":\"fixture\"}'\n",
    )
    .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&helper, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let mut child = std::process::Command::new(env!("CARGO_BIN_EXE_nova-cast"))
        .arg("host_status")
        .env("NOVA_LOCAL_STATE_DIR", dir.path())
        .env("NOVA_HOST_HELPER", &helper)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .as_mut()
        .unwrap()
        .write_all(br#"{"sessionID":"fixture"}"#)
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let value: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(value["state"], "capturing");
}

#[test]
fn kitchen_page_never_loaded_fails_closed_without_chrome_relaunch_spin() {
    with_state_dir(|| {
        let dir = tempfile::tempdir().unwrap();
        std::env::set_var("NOVA_LOCAL_STATE_DIR", dir.path());
        let opens = Arc::new(AtomicU64::new(0));
        let config = HostConfig {
            session_id: "kitchen".into(),
            url: "https://nova.ardabot.ai/appliance".into(),
            mode: "headless".into(),
            chrome: dir.path().join("chrome").to_string_lossy().into_owned(),
        };
        let counted = opens.clone();
        let open = move |_config: &HostConfig, _deliver| {
            counted.fetch_add(1, Ordering::SeqCst);
            Err(nova_cast::host::diagnose::navigation_timeout())
        };
        let worker = thread::spawn(move || run_worker(config, open));
        worker.join().unwrap().unwrap();
        let location = paths("kitchen").unwrap();
        let status = host::run("host_status", &json!({"sessionID": "kitchen"})).unwrap();
        assert_eq!(status["ok"], false);
        assert_eq!(status["state"], "failed");
        assert_eq!(status["error"], "appliance_page_never_loaded");
        assert_eq!(status["reason"], "appliance_page_never_loaded");
        assert_eq!(status["timedOut"], "appliance_navigation");
        assert_eq!(status["videoCaptured"], 0);
        assert_eq!(status["audioCaptured"], 0);
        assert_eq!(status["zeroFrames"], true);
        assert!(status["recoveryAttempts"].as_u64().unwrap() < 2);
        assert_eq!(
            opens.load(Ordering::SeqCst),
            1,
            "navigation that never started must not relaunch Chrome"
        );
        assert!(
            !location.socket.exists(),
            "failed worker must not leave a wedged live socket"
        );
    });
}

#[test]
fn recoverable_capture_failure_retries_without_a_manual_relaunch() {
    let _guard = STATE_DIR
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let dir = tempfile::tempdir().unwrap();
    std::env::set_var("NOVA_LOCAL_STATE_DIR", dir.path());
    let opens = Arc::new(AtomicU64::new(0));
    let recorded = Arc::new(AtomicU64::new(0));
    let config = HostConfig {
        session_id: "retry".into(),
        url: "http://127.0.0.1:9/".into(),
        mode: "headless".into(),
        chrome: dir.path().join("chrome").to_string_lossy().into_owned(),
    };
    let counted = opens.clone();
    let recorded_open = recorded.clone();
    let open = move |_config: &HostConfig, deliver| {
        let n = counted.fetch_add(1, Ordering::SeqCst);
        if n == 0 {
            return Err(Error::message("capture_failed"));
        }
        Ok(Box::new(FakeCapture {
            health: host::capture::Health {
                audio_captured: 4,
                video_captured: 6,
                last_audio_frame_at: 1.0,
                last_video_frame_at: 1.0,
                now: 1.0,
            },
            surface: None,
            recorded: recorded_open.clone(),
            deliver,
        }) as Box<dyn host::worker::Capture>)
    };
    let worker = thread::spawn(move || run_worker(config, open));
    let location = paths("retry").unwrap();
    let deadline = std::time::Instant::now() + Duration::from_secs(3);
    let mut status = None;
    while std::time::Instant::now() < deadline {
        if let Ok(value) = host::worker::request(
            &location,
            &json!({"command":"status"}),
            Duration::from_millis(200),
        ) {
            if value["state"] == "capturing" {
                status = Some(value);
                break;
            }
        }
        thread::sleep(Duration::from_millis(20));
    }
    let status = status.expect("recoverable capture failure retried into capturing");
    assert_eq!(status["ok"], true);
    assert_eq!(status["videoCaptured"], 6);
    assert!(opens.load(Ordering::SeqCst) >= 2);
    let _ = host::worker::request(
        &location,
        &json!({"command":"stop"}),
        Duration::from_secs(1),
    );
    worker.join().unwrap().unwrap();
}

#[test]
fn unrecoverable_host_worker_timeout_does_not_spin() {
    with_state_dir(|| {
        let dir = tempfile::tempdir().unwrap();
        std::env::set_var("NOVA_LOCAL_STATE_DIR", dir.path());
        let opens = Arc::new(AtomicU64::new(0));
        let config = HostConfig {
            session_id: "wedge".into(),
            url: "https://nova.ardabot.ai/appliance".into(),
            mode: "headless".into(),
            chrome: dir.path().join("chrome").to_string_lossy().into_owned(),
        };
        let counted = opens.clone();
        let open = move |_config: &HostConfig, _deliver| {
            counted.fetch_add(1, Ordering::SeqCst);
            Err(Error::message("host_worker_timeout"))
        };
        let worker = thread::spawn(move || run_worker(config, open));
        worker.join().unwrap().unwrap();
        let status = host::run("host_status", &json!({"sessionID": "wedge"})).unwrap();
        assert_eq!(status["error"], "host_worker_timeout");
        assert_eq!(status["reason"], "appliance_page_never_loaded");
        assert_eq!(status["timedOut"], "chrome_debug_pipe");
        assert_eq!(status["zeroFrames"], true);
        assert_eq!(status["state"], "failed");
        let launches = opens.load(Ordering::SeqCst);
        assert!(
            launches <= 2,
            "Kitchen relaunched Chrome every 21s; bounded retry, got {launches}"
        );
        assert!(launches >= 1);
    });
}

#[test]
fn capture_target_mismatch_is_named_and_does_not_spin() {
    with_state_dir(|| {
        let dir = tempfile::tempdir().unwrap();
        std::env::set_var("NOVA_LOCAL_STATE_DIR", dir.path());
        let opens = Arc::new(AtomicU64::new(0));
        let config = HostConfig {
            session_id: "mismatch".into(),
            url: "https://nova.ardabot.ai/appliance".into(),
            mode: "headless".into(),
            chrome: dir.path().join("chrome").to_string_lossy().into_owned(),
        };
        let counted = opens.clone();
        let open = move |_config: &HostConfig, _deliver| {
            counted.fetch_add(1, Ordering::SeqCst);
            Err(Error::message("capture_target_mismatch"))
        };
        let worker = thread::spawn(move || run_worker(config, open));
        worker.join().unwrap().unwrap();
        let status = host::run("host_status", &json!({"sessionID": "mismatch"})).unwrap();
        assert_eq!(status["error"], "capture_target_mismatch");
        assert_eq!(status["reason"], "capture_target_mismatch");
        assert_eq!(status["state"], "failed");
        assert_eq!(opens.load(Ordering::SeqCst), 1);
    });
}

#[test]
fn start_timeout_json_names_the_page_attempts_and_zero_frames() {
    let err = nova_cast::host::diagnose::error_from_start_timeout(&json!({
        "sessionID": "kitchen",
        "state": "recovering",
        "error": "host_worker_timeout",
        "reason": "appliance_page_never_loaded",
        "timedOut": "chrome_debug_pipe",
        "recoveryAttempts": 2,
        "videoCaptured": 0,
        "audioCaptured": 0
    }));
    let value = err.to_json();
    assert_eq!(value["error"], "host_start_timeout");
    assert_eq!(value["reason"], "appliance_page_never_loaded");
    assert_eq!(value["recoveryAttempts"], 2);
    assert_eq!(value["videoCaptured"], 0);
    assert_eq!(value["audioCaptured"], 0);
    assert_eq!(value["zeroFrames"], true);
    assert_eq!(value["ok"], false);
}

#[test]
fn sink_without_override_reenters_this_binary() {
    std::env::remove_var("NOVA_SINK");
    let cmd = nova_cast::sink::command().unwrap();
    let program = format!("{cmd:?}");
    assert!(program.contains("__sink_run"));
}

#[test]
fn folded_sink_help_does_not_need_a_separate_binary() {
    let output = std::process::Command::new(env!("CARGO_BIN_EXE_nova-cast"))
        .args(["__sink_run", "--help"])
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let text = String::from_utf8_lossy(&output.stdout);
    assert!(text.contains("__sink_run"));
    assert!(text.contains("probe"));
    assert!(!text.to_ascii_lowercase().contains("npm"));
}

#[test]
fn native_host_start_binary_asks_for_chrome_not_node() {
    let dir = tempfile::tempdir().unwrap();
    let mut child = std::process::Command::new(env!("CARGO_BIN_EXE_nova-cast"))
        .arg("host_start")
        .env("NOVA_LOCAL_STATE_DIR", dir.path())
        .env_remove("NOVA_HOST_HELPER")
        .env("NOVA_HOST_CHROME", dir.path().join("missing-chrome"))
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .as_mut()
        .unwrap()
        .write_all(
            br#"{"sessionID":"studio","presentationURL":"https://nova.ardabot.ai/appliance"}"#,
        )
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(!output.status.success());
    let text = format!(
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(text.contains("set_nova_host_chrome"), "{text}");
    assert!(!text.to_ascii_lowercase().contains("node"));
    assert!(!text.to_ascii_lowercase().contains("npm"));
}
