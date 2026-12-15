//! Native host renderer for macOS, Linux and Windows. Chrome is required.
//! `NOVA_HOST_HELPER` is a disposable test override that execs a binary, not Node.
mod agent_bridge;
pub mod agent_browser;
pub mod backchannel;
pub mod capture;
mod cdp;
mod chrome;
pub mod chrome_find;
pub mod diagnose;
pub mod display;
pub mod ipc;
pub mod preview;
pub mod protocol;
pub(crate) mod recovery;
mod seat;
pub mod surface;
mod viewer;
pub mod worker;

use crate::{osutil, process, seat as connector_seat, Error};
use serde_json::{json, Value};
use std::io::Write;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

pub use protocol::{admit_config, paths, safe_error, session_id, PRODUCT_PRESENTATION_URL};
pub use worker::run_worker;

pub const HELP: &str = r#"canvas COMMAND < input.json

Existing Cast commands: discover, connect_screen (legacy CAF), get_canvas, ...

Headless live A/V (macOS, Linux, Windows):
  host_start  {sessionID|targetID,presentationURL,mode?:headless|hidden}
  host_profile {sessionID,profile:static|animation}  Explicit workload ceiling; local pressure tuning.
  host_status {sessionID|targetID}
  host_stop   {sessionID|targetID}
  host_stream {sessionID|targetID}  Binary live WebM on stdout; diagnostics on stderr.

Product presentationURL: https://canvas.ardabot.ai/appliance (pairing + canvas).
Native host_start launches Chrome, binds the appliance canvas and returns
binding.screenID. Canvas tools accept stream- IDs. Run nova-cast mcp for all
stdio MCP tools. Product URL is exact; local harnesses may use clean
http://127.0.0.1 paths. No userinfo, query, fragment, /agent or /preview/.
CAF /cast?boot=… is rejected. sessionID: 1-32 lowercase letters, digits,
underscores or hyphens. One live consumer per session.
Setup: install canvas 0.4.0 (nova-cast 0.4.0 compatibility alias) for this OS and Chrome (auto-detected,
or set NOVA_HOST_CHROME). Node and npm are not required. There is no
setup.sh, cli.mjs, npm, or npx install path. NOVA_LOCAL_STATE_DIR
selects private local session storage. Probe and sink_start live in this
same binary. Windows mDNS browse may need a firewall allow; pin address
if discover is empty. See LocalConnector/cast-sink/README.md.
"#;

fn helper_override() -> Option<PathBuf> {
    std::env::var_os("NOVA_HOST_HELPER").map(PathBuf::from)
}

fn run_helper(command: &str, args: &Value) -> Result<Value, Error> {
    let helper = helper_override().unwrap();
    if !helper.is_file() {
        return Err(Error::message(
            "NOVA_HOST_HELPER does not point to an existing helper.",
        ));
    }
    let mut child = Command::new(&helper);
    child.arg(command);
    process::run(
        child,
        args,
        Duration::from_secs(if command == "host_start" { 60 } else { 20 }),
    )
}

pub fn exec_stream() -> Result<(), Error> {
    if let Some(helper) = helper_override() {
        if !helper.is_file() {
            return Err(Error::message(
                "NOVA_HOST_HELPER does not point to an existing helper.",
            ));
        }
        let mut child = Command::new(&helper);
        child
            .arg("host_stream")
            .stdin(Stdio::inherit())
            .stdout(Stdio::inherit())
            .stderr(Stdio::inherit());
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            let _ = child.exec();
        }
        #[cfg(not(unix))]
        {
            let status = child
                .status()
                .map_err(|_| Error::message("host_stream_unavailable"))?;
            if !status.success() {
                return Err(Error::message("host_stream_unavailable"));
            }
            return Ok(());
        }
        return Err(Error::message("host_stream_unavailable"));
    }
    let input = normalize_stream_args(crate::cli::read_stdin(16_384)?)?;
    worker::stream_stdout(&input)
}

fn normalize_stream_args(input: Value) -> Result<Value, Error> {
    let input = crate::streaming::admit_device_session(input)?;
    protocol::session_id(
        input["sessionID"]
            .as_str()
            .ok_or_else(|| Error::message("invalid_session_id"))?,
    )?;
    Ok(input)
}

pub fn run(command: &str, args: &Value) -> Result<Value, Error> {
    if helper_override().is_some() {
        return run_helper(command, args);
    }
    match command {
        "host_start" => start(args),
        "host_status" => status(args),
        "host_profile" => {
            let session = args["sessionID"]
                .as_str()
                .ok_or_else(|| Error::message("invalid_session_id"))?;
            connector_seat::session_id(session)?;
            let location = protocol::paths(session)?;
            worker::request(
                &location,
                &json!({"command":"stream_profile","profile":args["profile"]}),
                Duration::from_secs(3),
            )
        }
        "host_browser" => {
            let session = args["sessionID"]
                .as_str()
                .ok_or_else(|| Error::message("invalid_session_id"))?;
            connector_seat::session_id(session)?;
            let location = protocol::paths(session)?;
            let mut request = args.clone();
            request["command"] = json!("browser");
            worker::request(&location, &request, Duration::from_secs(30))
        }
        "host_stop" => stop(args),
        _ => Err(Error::message("unknown_host_command")),
    }
}

pub fn validate_presentation(url: &url::Url) -> Result<(), Error> {
    protocol::admit_url(url)
}

pub fn supervise(input: Value) -> Result<(), Error> {
    let config = protocol::admit_config(&input)?;
    worker::run_worker(config, capture::open)
}

fn start(args: &Value) -> Result<Value, Error> {
    let config = protocol::admit_config(args)?;
    let location = protocol::paths(&config.session_id)?;
    protocol::private_directory(&location.dir)?;
    let ensure = json!({
        "command": "ensure",
        "url": config.url,
        "mode": config.mode,
        "chrome": config.chrome,
    });
    match protocol::lock_state(&location.lock)? {
        protocol::LockState::Busy => {
            let status = match worker::request(&location, &ensure, Duration::from_secs(3)) {
                Ok(value) => value,
                Err(_) => json!({"ok":false,"error":"host_stopping","state":"stopping"}),
            };
            if status["error"] == "host_stopping"
                || status["state"] == "stopping"
                || status["state"] == "stopped"
            {
                wait_lock_free(&location.lock, Duration::from_secs(15))?;
                if protocol::lock_state(&location.lock)? == protocol::LockState::Busy {
                    return Ok(json!({
                        "ok": false,
                        "error": "host_stopping",
                        "sessionID": config.session_id,
                        "state": "stopping"
                    }));
                }
                spawn_worker(&config, &location, &ensure)
            } else {
                Ok(status)
            }
        }
        _ => spawn_worker(&config, &location, &ensure),
    }
}

fn spawn_worker(
    config: &protocol::HostConfig,
    location: &protocol::Location,
    ensure: &Value,
) -> Result<Value, Error> {
    protocol::private_directory(&location.dir)?;
    protocol::clear_last_status(location);
    let mut command = Command::new(std::env::current_exe()?);
    command
        .arg("__host_supervise")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    osutil::detach_command(&mut command);
    let mut child = command.spawn()?;
    let result = (|| {
        child.stdin.take().unwrap().write_all(
            serde_json::to_string(&json!({
                "sessionID": config.session_id,
                "presentationURL": config.url,
                "mode": config.mode,
                "chrome": config.chrome,
            }))?
            .as_bytes(),
        )?;
        wait_for_ready_or_fail(config, location, ensure, &mut child)
    })();
    if result.as_ref().is_ok_and(|value| value["ok"] == true) {
        thread::spawn(move || {
            let _ = child.wait();
        });
    } else {
        // Keep ownership until startup succeeds. A stop request can miss a
        // not-yet-created socket; it is never proof that the child exited.
        stop_spawned_worker(&mut child, location, Duration::from_secs(15))?;
    }
    result
}

fn stop_spawned_worker(
    child: &mut Child,
    location: &protocol::Location,
    timeout: Duration,
) -> Result<(), Error> {
    let deadline = Instant::now() + timeout;
    while child.try_wait()?.is_none() {
        if Instant::now() >= deadline {
            child.kill()?;
            child.wait()?;
            return Ok(());
        }
        let _ = worker::request(
            location,
            &json!({"command":"stop"}),
            Duration::from_millis(200),
        );
        thread::sleep(Duration::from_millis(100));
    }
    Ok(())
}

fn wait_for_ready_or_fail(
    config: &protocol::HostConfig,
    location: &protocol::Location,
    ensure: &Value,
    child: &mut Child,
) -> Result<Value, Error> {
    let deadline = Instant::now() + Duration::from_secs(45);
    let mut last = None;
    while Instant::now() < deadline {
        if child.try_wait()?.is_some() {
            break;
        }
        if let Ok(value) = worker::request(
            location,
            &json!({"command":"status"}),
            Duration::from_millis(200),
        ) {
            last = Some(value.clone());
            match value["state"].as_str() {
                Some("capturing") | Some("streaming") => {
                    return worker::request(location, ensure, Duration::from_secs(3));
                }
                Some("failed") | Some("stopped") => {
                    return Err(diagnose::error_from_status(
                        &value,
                        diagnose::HOST_START_TIMEOUT,
                    ));
                }
                _ => {}
            }
        }
        // A missing lock/socket is normal before the child begins executing.
        // Only its owned process handle proves exit, including before locking.
        thread::sleep(Duration::from_millis(100));
    }
    let snapshot = protocol::read_last_status(location)
        .or(last)
        .unwrap_or_else(|| {
            json!({
                "sessionID": config.session_id,
                "state": "failed",
                "error": diagnose::HOST_START_TIMEOUT,
                "reason": diagnose::APPLIANCE_PAGE_NEVER_LOADED,
                "timedOut": diagnose::TIMED_OUT_WORKER_READY,
                "recoveryAttempts": 0,
                "videoCaptured": 0,
                "audioCaptured": 0
            })
        });
    Err(diagnose::error_from_start_timeout(&snapshot))
}

fn status(args: &Value) -> Result<Value, Error> {
    let session = args["sessionID"]
        .as_str()
        .ok_or_else(|| Error::message("invalid_session_id"))?;
    connector_seat::session_id(session)?;
    let location = protocol::paths(session)?;
    if protocol::lock_state(&location.lock)? != protocol::LockState::Busy {
        return Ok(idle_status(session, &location));
    }
    match worker::request(
        &location,
        &json!({"command":"status"}),
        Duration::from_secs(3),
    ) {
        Ok(value) => Ok(value),
        Err(error) => {
            if let Some(failed) = protocol::read_last_status(&location) {
                return Ok(failed);
            }
            Err(diagnose::error_from_status(
                &json!({
                    "ok": false,
                    "error": diagnose::HOST_WORKER_TIMEOUT,
                    "reason": diagnose::APPLIANCE_PAGE_NEVER_LOADED,
                    "timedOut": diagnose::TIMED_OUT_WORKER_READY,
                    "sessionID": session,
                    "state": "failed",
                    "recoveryAttempts": 0,
                    "videoCaptured": 0,
                    "audioCaptured": 0,
                    "zeroFrames": true
                }),
                &error.to_string(),
            ))
        }
    }
}

fn idle_status(session: &str, location: &protocol::Location) -> Value {
    if let Some(mut last) = protocol::read_last_status(location) {
        let failed = last["state"] == "failed" || last["ok"] == false || last["error"].is_string();
        if failed {
            last["ok"] = json!(false);
            last["state"] = json!("failed");
            last["sessionID"] = json!(session);
            return last;
        }
    }
    json!({"ok":true,"sessionID":session,"state":"stopped"})
}

fn stop(args: &Value) -> Result<Value, Error> {
    let session = args["sessionID"]
        .as_str()
        .ok_or_else(|| Error::message("invalid_session_id"))?;
    connector_seat::session_id(session)?;
    let location = protocol::paths(session)?;
    if protocol::lock_state(&location.lock)? != protocol::LockState::Busy {
        return Ok(json!({"ok":true,"sessionID":session,"state":"stopped"}));
    }
    let _ = worker::request(
        &location,
        &json!({"command":"stop"}),
        Duration::from_secs(3),
    );
    let busy = wait_lock_free(&location.lock, Duration::from_secs(15)).is_err();
    if !busy {
        protocol::clear_last_status(&location);
    }
    Ok(json!({
        "ok": true,
        "sessionID": session,
        "state": if busy { "stopping" } else { "stopped" }
    }))
}

fn wait_lock_free(lock: &std::path::Path, timeout: Duration) -> Result<(), Error> {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if protocol::lock_state(lock)? != protocol::LockState::Busy {
            return Ok(());
        }
        thread::sleep(Duration::from_millis(100));
    }
    Err(Error::message("host_stopping"))
}

#[cfg(test)]
mod stream_args_tests {
    use super::*;

    #[test]
    fn discovery_target_and_screen_ids_resolve_to_the_same_session() {
        let device = "01234567-89ab-cdef-0123-456789abcdef";
        for key in ["targetID", "screenID"] {
            let input = json!({key: device});
            let admitted = normalize_stream_args(input.clone()).unwrap();
            assert_eq!(admitted["sessionID"], "0123456789abcdef0123456789abcdef");
            assert_eq!(admitted[key], device);
            assert_eq!(
                admitted,
                crate::streaming::admit_device_session(input).unwrap()
            );
        }
    }

    #[test]
    fn explicit_session_is_preserved_even_with_a_target() {
        for input in [
            json!({"sessionID": "studio"}),
            json!({"sessionID": "studio", "targetID": "01234567-89ab-cdef-0123-456789abcdef"}),
        ] {
            assert_eq!(normalize_stream_args(input.clone()).unwrap(), input);
        }
    }

    #[test]
    fn missing_or_invalid_session_selectors_fail_closed() {
        for input in [
            json!({}),
            json!({"targetID": "not-a-discovery-id"}),
            json!({"screenID": "not-a-discovery-id"}),
            json!({"sessionID": "../studio"}),
            json!({"sessionID": "INVALID", "targetID": "01234567-89ab-cdef-0123-456789abcdef"}),
        ] {
            assert_eq!(
                normalize_stream_args(input).unwrap_err().to_string(),
                "invalid_session_id"
            );
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader};

    fn config() -> protocol::HostConfig {
        protocol::HostConfig {
            session_id: "startup".into(),
            url: PRODUCT_PRESENTATION_URL.into(),
            mode: "headless".into(),
            chrome: "unused".into(),
        }
    }

    #[test]
    fn startup_waits_for_delayed_socket_without_a_lock() {
        let dir = tempfile::tempdir().unwrap();
        let location = protocol::paths_in(dir.path(), "startup").unwrap();
        protocol::private_directory(&location.dir).unwrap();
        let peer_location = location.clone();
        let peer = thread::spawn(move || {
            thread::sleep(Duration::from_millis(300));
            let listener = ipc::IpcListener::bind(&peer_location).unwrap();
            for expected in ["status", "ensure"] {
                let socket = listener.accept().unwrap();
                let mut reader = BufReader::new(socket);
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                assert_eq!(
                    serde_json::from_str::<Value>(&line).unwrap()["command"],
                    expected
                );
                reader
                    .get_mut()
                    .write_all(b"{\"ok\":true,\"state\":\"capturing\"}\n")
                    .unwrap();
            }
        });
        let mut child = Command::new("sleep").arg("30").spawn().unwrap();
        let result = wait_for_ready_or_fail(
            &config(),
            &location,
            &json!({"command":"ensure"}),
            &mut child,
        );
        stop_spawned_worker(&mut child, &location, Duration::ZERO).unwrap();
        assert_eq!(result.unwrap()["state"], "capturing");
        peer.join().unwrap();
        assert!(child.try_wait().unwrap().is_some());
    }

    #[test]
    fn startup_detects_exit_before_lock_and_keeps_terminal_diagnostics() {
        let dir = tempfile::tempdir().unwrap();
        let location = protocol::paths_in(dir.path(), "startup").unwrap();
        protocol::private_directory(&location.dir).unwrap();
        protocol::write_last_status(
            &location,
            &json!({
                "ok":false, "state":"failed", "error":"host_start_timeout",
                "reason":"appliance_page_never_loaded", "timedOut":"chrome_debug_pipe",
                "recoveryAttempts":1, "videoCaptured":0, "audioCaptured":0
            }),
        )
        .unwrap();
        let mut child = Command::new("sleep").arg("0.3").spawn().unwrap();
        let result = wait_for_ready_or_fail(
            &config(),
            &location,
            &json!({"command":"ensure"}),
            &mut child,
        );
        assert!(
            child.try_wait().unwrap().is_some(),
            "must not fail merely because the lock is absent"
        );
        assert_eq!(
            result.unwrap_err().to_json()["timedOut"],
            "chrome_debug_pipe"
        );
    }

    #[test]
    fn failed_start_without_socket_terminates_and_reaps_owned_child() {
        let dir = tempfile::tempdir().unwrap();
        let location = protocol::paths_in(dir.path(), "startup").unwrap();
        let mut child = Command::new("sleep").arg("30").spawn().unwrap();
        stop_spawned_worker(&mut child, &location, Duration::from_millis(100)).unwrap();
        assert!(child.try_wait().unwrap().is_some());
    }
}
