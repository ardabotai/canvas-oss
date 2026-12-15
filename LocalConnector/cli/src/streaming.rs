//! Streaming lifecycle and fail-closed generation recovery, shared by CLI/MCP.
use crate::{host, seat, sink, store::Store, Error};
use serde_json::{json, Value};
use std::{
    fs::OpenOptions,
    io::{BufRead, BufReader, Read, Write},
    path::Path,
    time::{Duration, Instant},
};

#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;

pub const COMMANDS: &[&str] = &[
    "host_start",
    "host_status",
    "host_profile",
    "host_stop",
    "host_stream",
    "host_observe",
    "host_input",
    "probe",
    "sink_start",
    "sink_status",
    "sink_stop",
];

/// Local host/sink session for a discovered Cast device. Same 32-hex identity
/// as discovery `id` / probe `targetID` / canvas `screenID` — not a new id.
pub fn session_for_device(device_id: &str) -> Result<String, Error> {
    let dashed = crate::schema::format_cast_id(device_id).ok_or_else(|| {
        Error::message(
            "Expected a Cast device ID from discover (8-4-4-4-12 hex). Chromecast IDs are not always RFC UUID versions.",
        )
    })?;
    Ok(dashed.chars().filter(|c| *c != '-').collect())
}

pub fn admit_device_session(mut args: Value) -> Result<Value, Error> {
    let has_session = args
        .get("sessionID")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.is_empty());
    if !has_session {
        if let Some(target) = args
            .get("targetID")
            .and_then(Value::as_str)
            .or_else(|| args.get("screenID").and_then(Value::as_str))
        {
            if let Ok(session) = session_for_device(target) {
                args["sessionID"] = json!(session);
            }
        }
    }
    if args.get("sessionID").and_then(Value::as_str).is_none() {
        return Err(Error::message("invalid_session_id"));
    }
    Ok(args)
}

fn discovered_device(store: &Store, device_id: &str) -> Result<Value, Error> {
    let id = crate::schema::format_cast_id(device_id).ok_or_else(|| {
        Error::message(
            "Expected a Cast device ID from discover (8-4-4-4-12 hex). Chromecast IDs are not always RFC UUID versions.",
        )
    })?;
    let discovery = store.value.get("discovery").cloned().ok_or_else(|| {
        Error::message("Discovery expired. Discover again and confirm the same screen.")
    })?;
    let at = discovery["at"].as_u64().unwrap_or(0);
    if crate::connector::now_ms().saturating_sub(at) > 60_000 {
        return Err(Error::message(
            "Discovery expired. Discover again and confirm the same screen.",
        ));
    }
    discovery["devices"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|device| device["id"].as_str() == Some(id.as_str()))
        .cloned()
        .ok_or_else(|| Error::message("Select an ID from discovery."))
}

fn alias_device_binding(
    store: &mut Store,
    device_id: &str,
    session: &str,
    name: &str,
) -> Result<(), Error> {
    let Some((_, screen)) = seat::screens(store, session).into_iter().next() else {
        return Ok(());
    };
    let mut record = json!({
        "name": name,
        "hostBinding": screen["hostBinding"]
    });
    if let Some(existing) = store.screens().get(device_id) {
        if let Some(token) = existing.get("token") {
            record["token"] = token.clone();
        }
        if existing
            .get("name")
            .and_then(Value::as_str)
            .is_some_and(|n| !n.is_empty())
        {
            record["name"] = existing["name"].clone();
        }
    }
    store.screens_mut()?.insert(device_id.to_owned(), record);
    store.save()?;
    Ok(())
}

/// Probe → host_start (appliance URL + tab capture) → bind → sink for one
/// discovered Cast device id. Agent path is discover, then render(screenID).
pub fn ensure_device(store: &mut Store, origin: &str, device_id: &str) -> Result<Value, Error> {
    ensure_device_with_services(store, origin, device_id, host::run, sink::run)
}

fn ensure_device_with_services(
    store: &mut Store,
    origin: &str,
    device_id: &str,
    mut run_host: impl FnMut(&str, &Value) -> Result<Value, Error>,
    mut run_sink: impl FnMut(&str, &Value) -> Result<Value, Error>,
) -> Result<Value, Error> {
    let id = crate::schema::format_cast_id(device_id).ok_or_else(|| {
        Error::message(
            "Expected a Cast device ID from discover (8-4-4-4-12 hex). Chromecast IDs are not always RFC UUID versions.",
        )
    })?;
    crate::schema::require_cast_screen_id(&id)?;
    let session = session_for_device(&id)?;
    if store
        .screens()
        .get(&id)
        .and_then(|s| s.get("hostBinding"))
        .is_some()
    {
        let host_status = ensure_saved_host(&session, &id, &mut run_host, &mut run_sink)?;
        let recovered = reconcile(store, &session, Some(host_status))?;
        if recovered["ok"] == false {
            return Err(host::diagnose::error_from_status(
                recovered.get("host").unwrap_or(&recovered),
                recovered["error"].as_str().unwrap_or("host_not_ready"),
            ));
        }
        alias_device_binding(store, &id, &session, "")?;
        start_sink_for_device(store, origin, &id, &session)?;
        return Ok(json!({
            "ok": true,
            "screenID": id,
            "sessionID": session,
            "binding": recovered["binding"],
            "host": recovered["host"],
            "recovery": recovered["recovery"]
        }));
    }
    let device = discovered_device(store, &id)?;
    if device["screen"] != true {
        return Err(Error::message(
            "Device display capability is unknown; verify compatibility before launch.",
        ));
    }
    let address = match (device["host"].as_str(), device["port"].as_u64()) {
        (Some(host), Some(port)) if port > 0 => Some(format!("{host}:{port}")),
        _ => None,
    };
    let mut probe_args = json!({"targetID": id});
    if let Some(address) = &address {
        probe_args["address"] = json!(address);
    }
    let probe = run_sink("probe", &probe_args)?;
    if probe["ok"] == false || probe["state"] == "busy" {
        return Err(Error::message(
            probe["error"]
                .as_str()
                .or_else(|| probe["state"].as_str())
                .unwrap_or("cast_receiver_busy"),
        ));
    }
    let host_args = json!({
        "sessionID": session,
        "presentationURL": host::PRODUCT_PRESENTATION_URL,
        "mode": "headless",
        "targetID": id
    });
    let host_status = match run_host("host_start", &host_args) {
        Ok(value) if value["ok"] == true => value,
        Ok(value) => {
            return Err(host::diagnose::error_from_status(
                &value,
                "host_start_failed",
            ))
        }
        Err(error) => return Err(error),
    };
    let recovered = reconcile(store, &session, Some(host_status.clone()))?;
    if recovered["ok"] == false {
        return Err(host::diagnose::error_from_status(
            recovered.get("host").unwrap_or(&recovered),
            recovered["error"].as_str().unwrap_or("host_rebind_failed"),
        ));
    }
    alias_device_binding(store, &id, &session, device["name"].as_str().unwrap_or(""))?;
    start_sink_for_device(store, origin, &id, &session)?;
    Ok(json!({
        "ok": true,
        "screenID": id,
        "sessionID": session,
        "binding": recovered["binding"],
        "host": recovered.get("host").cloned().unwrap_or(host_status),
        "recovery": recovered["recovery"]
    }))
}

/// A retained binding identifies the seat, not a running producer.
fn ensure_saved_host(
    session: &str,
    device_id: &str,
    mut run_host: impl FnMut(&str, &Value) -> Result<Value, Error>,
    mut run_sink: impl FnMut(&str, &Value) -> Result<Value, Error>,
) -> Result<Value, Error> {
    if let Ok(status) = run_host("host_status", &json!({"sessionID": session})) {
        if status["ok"] == true
            && matches!(status["state"].as_str(), Some("capturing" | "streaming"))
        {
            return Ok(status);
        }
    }
    // Recheck the selected receiver before restarting a stopped/missing host.
    let probe = run_sink("probe", &json!({"targetID": device_id}))?;
    if probe["ok"] != true || probe["state"] != "idle" {
        return Err(Error::message(
            probe["error"].as_str().unwrap_or("cast_receiver_busy"),
        ));
    }
    let status = run_host(
        "host_start",
        &json!({
            "sessionID": session,
            "targetID": device_id,
            "presentationURL": host::PRODUCT_PRESENTATION_URL,
            "mode": "headless"
        }),
    )?;
    if status["ok"] != true {
        return Err(host::diagnose::error_from_status(
            &status,
            "host_start_failed",
        ));
    }
    Ok(status)
}

fn start_sink_for_device(
    store: &mut Store,
    origin: &str,
    device_id: &str,
    session: &str,
) -> Result<(), Error> {
    let root = store.path.parent().unwrap().to_path_buf();
    if sink::is_running(&root, session)? {
        return Ok(());
    }
    let mut sink_args = json!({"sessionID": session, "targetID": device_id});
    if let Ok(device) = discovered_device(store, device_id) {
        if let (Some(host), Some(port)) = (device["host"].as_str(), device["port"].as_u64()) {
            if port > 0 {
                sink_args["address"] = json!(format!("{host}:{port}"));
            }
        }
    }
    execute(store, origin, "sink_start", sink_args)?;
    Ok(())
}

fn cleanup_confirmed(value: &Value) -> bool {
    [
        "/cleanup/confirmed",
        "/terminal/final/cleanup/confirmed",
        "/final/cleanup/confirmed",
        "/terminal/cleanup/confirmed",
    ]
    .iter()
    .any(|p| value.pointer(p) == Some(&Value::Bool(true)))
}
fn busy(value: &Value) -> bool {
    [
        "/error",
        "/terminal/error",
        "/terminal/final/error",
        "/terminal/trailingError",
    ]
    .iter()
    .any(|p| {
        value
            .pointer(p)
            .and_then(Value::as_str)
            .is_some_and(|s| s.contains("busy"))
    })
}
fn fail_closed_stop(root: &Path, session: &str, recovery: &mut Value) -> Result<(), Error> {
    let stop = || -> Result<(Value, bool), Error> {
        let status = sink::status(root, session)?;
        let state = status["state"]
            .as_str()
            .ok_or_else(|| Error::message("sink_status_unavailable"))?;
        if busy(&status) {
            sink::wanted(root, session, false)?;
        }
        if ["inactive", "stopped", "failed"].contains(&state) {
            let no_intent = sink::launch(root, session).is_none_or(|v| v["wanted"] != true);
            if state == "inactive"
                && status.get("terminal").is_none()
                && status.get("cleanup").is_none()
                && status.get("final").is_none()
                && no_intent
            {
                return Ok((status, false));
            }
            if cleanup_confirmed(&status) {
                return Ok((status, false));
            }
            return Err(Error::message("cast_cleanup_unconfirmed"));
        }
        let result = sink::stop(root, session)?;
        if busy(&result) {
            sink::wanted(root, session, false)?;
        }
        if !cleanup_confirmed(&result) {
            return Err(Error::message("cast_cleanup_unconfirmed"));
        }
        Ok((result, true))
    };
    match stop() {
        Ok((value, stopped)) => {
            recovery["sinkStopped"] = json!(stopped);
            if busy(&value) {
                recovery["sinkWantedCleared"] = true.into();
            }
            Ok(())
        }
        Err(e) => {
            sink::wanted(root, session, false)?;
            recovery["sinkStopError"] = json!(e.to_string());
            Err(e)
        }
    }
}
pub fn reconcile(store: &mut Store, session: &str, status: Option<Value>) -> Result<Value, Error> {
    let mut host = match status {
        Some(s) => s,
        None => host::run("host_status", &json!({"sessionID":session}))?,
    };
    // A running state with explicit zero-frame evidence is not usable capture.
    if host["ok"] == true && matches!(host["state"].as_str(), Some("capturing" | "streaming")) {
        if let Err(error) = crate::connector::validate_render_outcome(&host) {
            host["ok"] = json!(false);
            host["state"] = json!("failed");
            host["error"] = error.to_json()["code"].clone();
            host["code"] = error.to_json()["code"].clone();
            host["hint"] = error.to_json()["hint"].clone();
            if host["code"] == "zero_frames" {
                host["zeroFrames"] = json!(true);
            }
        }
    }
    let root = store.path.parent().unwrap().to_path_buf();
    let screens = seat::screens(store, session);
    let matched = screens
        .iter()
        .find(|(_, s)| s["hostBinding"]["hostGeneration"] == host["hostGeneration"]);
    let binding = matched
        .map(|(_, s)| seat::public(&s["hostBinding"]))
        .unwrap_or(Value::Null);
    let mut recovery = json!({"rebinding":false,"rebound":false,"sinkStopped":false,"sinkRestarted":false,"error":null});
    let state = host["state"].as_str().unwrap_or("");
    let mut error = Value::Null;
    let mut binding = binding;
    let mut started_sink = None;
    match state {
        "stopped" | "stopping" => {}
        "failed" => {
            let _ = fail_closed_stop(&root, session, &mut recovery);
            error = host
                .get("error")
                .cloned()
                .unwrap_or_else(|| json!("host_failed"));
        }
        "recovering" | "starting" => {
            if host["ok"] == false {
                error = host
                    .get("error")
                    .cloned()
                    .unwrap_or_else(|| json!("host_not_ready"));
                recovery["error"] = error.clone();
                if host["reason"] == host::diagnose::APPLIANCE_PAGE_NEVER_LOADED {
                    recovery["rebinding"] = false.into();
                }
            }
            if sink::launch(&root, session).is_some_and(|l| l["wanted"] == true)
                || (host["canvasSeat"] == true && matched.is_none())
            {
                recovery["rebinding"] = true.into();
                let _ = fail_closed_stop(&root, session, &mut recovery);
            }
        }
        "capturing" | "streaming" if host["canvasSeat"] == true && matched.is_none() => {
            recovery["rebinding"] = true.into();
            let result = (|| -> Result<(), Error> {
                fail_closed_stop(&root, session, &mut recovery)?;
                binding = seat::bind(store, session)?;
                recovery["rebound"] = true.into();
                if let Some(mut launch) =
                    sink::launch(&root, session).filter(|l| l["wanted"] == true)
                {
                    receiver(store, session, &launch, &host)?;
                    launch.as_object_mut().unwrap().remove("wanted");
                    if sink::launch(&root, session).is_some_and(|v| v["wanted"] == true) {
                        started_sink = Some(sink::start(&root, &launch)?);
                        recovery["sinkRestarted"] = true.into();
                    }
                }
                Ok(())
            })();
            if let Err(e) = result {
                error = json!(e.to_string());
                recovery["error"] = error.clone();
                if e.to_string().contains("busy") {
                    sink::wanted(&root, session, false)?;
                    recovery["sinkWantedCleared"] = true.into();
                }
            }
        }
        _ => {}
    }
    let mut result = json!({"ok":error.is_null() && host["ok"] != false,"host":host,"binding":binding,"recovery":recovery});
    if !error.is_null() {
        result["error"] = error;
    }
    if let Some(sink) = started_sink {
        result["sink"] = sink;
    }
    Ok(result)
}
fn receiver(store: &Store, session: &str, input: &Value, status: &Value) -> Result<(), Error> {
    let screens = seat::screens(store, session);
    if screens.is_empty() {
        if status["canvasSeat"] == true {
            return Err(Error::message("host_canvas_unbound"));
        }
        return Ok(());
    }
    let mut binding = screens
        .iter()
        .find(|(_, s)| s["hostBinding"]["hostGeneration"] == status["hostGeneration"])
        .map(|(_, s)| s["hostBinding"].clone())
        .ok_or_else(|| Error::message("stale_host_generation"))?;
    if input["dryRun"] != true && !input["targetID"].is_string() {
        return Err(Error::message("bound_sink_requires_probed_target_id"));
    }
    let mut receiver = if input["dryRun"] == true {
        json!({"dryRun":true})
    } else {
        json!({"targetID":input["targetID"]})
    };
    if let Some(address) = input.get("address") {
        receiver["address"] = address.clone();
    }
    binding["command"] = json!("receiver");
    binding["receiver"] = receiver;
    seat::request(store.path.parent().unwrap(), session, binding)?;
    Ok(())
}
pub fn execute(store: &mut Store, origin: &str, name: &str, args: Value) -> Result<Value, Error> {
    let args = if matches!(
        name,
        "host_start"
            | "host_status"
            | "host_profile"
            | "host_stop"
            | "host_stream"
            | "sink_start"
            | "sink_status"
            | "sink_stop"
    ) {
        admit_device_session(args)?
    } else {
        args
    };
    let session = args["sessionID"].as_str().unwrap_or("");
    let root = store.path.parent().unwrap().to_path_buf();
    match name {
        "probe" => sink::run("probe", &args),
        "host_observe" => seat::action(store, "observe", args),
        "host_input" => seat::action(store, "input", args),
        "host_start" | "host_status" => {
            if name == "host_start" {
                let url = url::Url::parse(args["presentationURL"].as_str().unwrap())
                    .map_err(|_| Error::message("invalid_presentation_url"))?;
                host::validate_presentation(&url)?;
                if url.path() == "/appliance" && url.origin().ascii_serialization() != origin {
                    return Err(Error::message("host_origin_mismatch"));
                }
            }
            let mut status = host::run(name, &args)?;
            if name == "host_start"
                && (status["ok"] != true
                    || args["presentationURL"] != "https://nova.ardabot.ai/appliance")
            {
                return Ok(status);
            }
            let result = reconcile(store, session, Some(status.clone()))?;
            if result["ok"] == false {
                status = result["host"].clone();
                status["ok"] = json!(false);
            }
            if name == "host_start" && result["binding"].is_null() {
                return Err(Error::message(
                    result["error"].as_str().unwrap_or("host_rebind_failed"),
                ));
            }
            if !result["binding"].is_null() {
                status["binding"] = result["binding"].clone();
            }
            status["recovery"] = result["recovery"].clone();
            if let Some(error) = result.get("error") {
                status["recoveryError"] = error.clone();
            }
            Ok(status)
        }
        "host_profile" => host::run(name, &args),
        "host_stop" => {
            sink::wanted(&root, session, false)?;
            host::run(name, &args)
        }
        "sink_stop" => {
            sink::wanted(&root, session, false)?;
            sink::stop(&root, session)
        }
        "sink_status" => {
            let recovered = reconcile(store, session, None)?;
            if recovered["recovery"]["sinkRestarted"] == true {
                let mut s = recovered["sink"].clone();
                s["recovery"] = recovered["recovery"].clone();
                return Ok(s);
            }
            sink::status(&root, session)
        }
        "sink_start" => {
            // Refuse duplicates before replacing the existing restart target.
            if sink::is_running(&root, session)? {
                return Err(Error::message("sink_already_running"));
            }
            // Validate native selector constraints before saving restart intent.
            let count = ["targetID", "targetName", "address"]
                .iter()
                .filter(|k| args.get(**k).is_some())
                .count();
            if args["dryRun"] == true && count != 0 {
                return Err(Error::message("dry_run_must_not_have_target"));
            }
            if args["dryRun"] != true
                && count != 1
                && !(count == 2 && args.get("targetID").is_some() && args.get("address").is_some())
            {
                return Err(Error::message("select_exactly_one_target"));
            }
            // Reconcile first: a brand-new wanted flag is not teardown evidence.
            let recovered = reconcile(store, session, None)?;
            if recovered["ok"] == false {
                let host = recovered.get("host").cloned().unwrap_or(recovered.clone());
                return Err(host::diagnose::error_from_status(
                    &host,
                    recovered["error"].as_str().unwrap_or("host_not_ready"),
                ));
            }
            receiver(store, session, &args, &recovered["host"])?;
            if recovered["recovery"]["sinkRestarted"] == true {
                return Ok(recovered["sink"].clone());
            }
            sink::remember(&root, session, &args)?;
            match sink::start(&root, &args) {
                Ok(result) => Ok(result),
                Err(e) => {
                    sink::wanted(&root, session, false)?;
                    Err(e)
                }
            }
        }
        "host_stream" => capture(&root, &args),
        _ => Err(Error::message("unknown_streaming_command")),
    }
}
fn capture(root: &Path, args: &Value) -> Result<Value, Error> {
    let session = args["sessionID"].as_str().unwrap();
    seat::session_id(session)?;
    let status = host::run("host_status", &json!({"sessionID":session}))?;
    if !["capturing", "streaming"].contains(&status["state"].as_str().unwrap_or(""))
        || status["consumerConnected"] == true
    {
        return Err(Error::message("host_stream_unavailable"));
    }
    let path = std::path::absolute(args["outputPath"].as_str().unwrap())?;
    // Refuse to clobber an existing file, including a symlink to private state.
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let mut file_opts = OpenOptions::new();
    file_opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        file_opts.mode(0o600);
    }
    let mut file = file_opts.open(&path)?;
    let max = args["maxBytes"].as_u64().unwrap_or(1_048_576) as usize;
    let transfer = (|| -> Result<usize, Error> {
        let location = host::protocol::paths_in(root, session)?;
        let mut socket = host::ipc::IpcStream::connect(&location)?;
        socket.set_write_timeout(Some(Duration::from_secs(3)))?;
        socket.set_read_timeout(Some(Duration::from_secs(3)))?;
        writeln!(socket, "{{\"command\":\"stream\"}}")?;
        let mut reader = BufReader::new(socket);
        let mut line = Vec::new();
        reader.by_ref().take(16_385).read_until(b'\n', &mut line)?;
        if line.len() > 16_384 {
            return Err(Error::message("invalid_host_reply"));
        }
        let admission: Value = serde_json::from_slice(&line)?;
        if admission["ok"] != true || admission["admitted"] != true {
            return Err(Error::message("host_stream_unavailable"));
        }
        let deadline = Instant::now() + Duration::from_secs(15);
        let mut bytes = 0;
        while bytes < max {
            if reader.buffer().is_empty() {
                seat::wait_readable(reader.get_ref(), deadline)?;
            }
            let mut buffer = vec![0; (max - bytes).min(16_384)];
            let n = reader.read(&mut buffer)?;
            if n == 0 {
                break;
            }
            file.write_all(&buffer[..n])?;
            bytes += n;
        }
        if bytes == 0 {
            return Err(Error::message("host_stream_unavailable"));
        }
        file.sync_all()?;
        Ok(bytes)
    })();
    match transfer {
        Ok(bytes) => Ok(
            json!({"ok":true,"sessionID":session,"outputPath":path,"bytes":bytes,"maxBytes":max,"capped":bytes == max,"exitCode":0}),
        ),
        Err(_) => {
            drop(file);
            let _ = std::fs::remove_file(path);
            Err(Error::message("host_stream_failed"))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Store;
    use serde_json::json;

    #[test]
    fn saved_binding_restarts_only_an_unhealthy_or_missing_host() {
        let device = "00000000-0000-0000-0000-000000000001";
        let stream = "stream-00000000-0000-0000-0000-000000000001";
        let session = session_for_device(device).unwrap();
        for state in ["stopped", "failed", "missing", "capturing", "streaming"] {
            let dir = tempfile::tempdir().unwrap();
            let mut store = Store::open(dir.path()).unwrap();
            let screen = json!({"hostBinding":{"sessionID":session,"screenID":stream,"hostGeneration":"gen"}});
            store.value["screens"][device] = screen.clone();
            store.value["screens"][stream] = screen;
            // A local fixture claims a running sink so no external process or
            // receiver is needed after the host selection under test.
            let root = sink::directory(dir.path(), &session).unwrap();
            std::fs::write(root.join("mcp.pid"), std::process::id().to_string()).unwrap();
            let mut host_calls = Vec::new();
            let mut probes = 0;
            let result = ensure_device_with_services(
                &mut store, "https://nova.ardabot.ai", device,
                |command, args| {
                    host_calls.push(command.to_owned());
                    assert_eq!(args["sessionID"], session);
                    if command == "host_status" && state == "missing" {
                        return Err(Error::message("host_seat_unavailable"));
                    }
                    if command == "host_start" {
                        assert_eq!(args["presentationURL"], host::PRODUCT_PRESENTATION_URL);
                        assert_eq!(args["targetID"], device);
                    }
                    Ok(json!({"ok":true,"state":if command == "host_start" {"capturing"} else {state},"hostGeneration":"gen","canvasSeat":true}))
                },
                |command, args| {
                    assert_eq!(command, "probe");
                    assert_eq!(args["targetID"], device);
                    probes += 1;
                    Ok(json!({"ok":true,"state":"idle"}))
                },
            ).unwrap();
            assert_eq!(result["ok"], true);
            if matches!(state, "capturing" | "streaming") {
                assert_eq!(host_calls, ["host_status"]);
                assert_eq!(probes, 0);
            } else {
                assert_eq!(host_calls, ["host_status", "host_start"]);
                assert_eq!(probes, 1);
            }
        }
    }

    #[test]
    fn saved_host_restart_refuses_busy_receiver() {
        let mut calls = Vec::new();
        let result = ensure_saved_host(
            "test",
            "device",
            |command, _| {
                calls.push(command.to_owned());
                Ok(json!({"ok":true,"state":"stopped"}))
            },
            |_, _| Ok(json!({"ok":true,"state":"busy"})),
        );
        assert_eq!(result.unwrap_err().to_string(), "cast_receiver_busy");
        assert_eq!(calls, ["host_status"]);
    }

    #[test]
    fn sink_start_surfaces_host_page_never_loaded() {
        let dir = tempfile::tempdir().unwrap();
        std::env::set_var("NOVA_LOCAL_STATE_DIR", dir.path());
        let mut store = Store::open(dir.path()).unwrap();
        let location = host::protocol::paths("kitchen").unwrap();
        host::protocol::private_directory(&location.dir).unwrap();
        host::protocol::write_last_status(
            &location,
            &json!({
                "ok": false,
                "sessionID": "kitchen",
                "state": "failed",
                "error": "host_worker_timeout",
                "reason": "appliance_page_never_loaded",
                "timedOut": "chrome_debug_pipe",
                "recoveryAttempts": 1,
                "videoCaptured": 0,
                "audioCaptured": 0,
                "zeroFrames": true
            }),
        )
        .unwrap();
        let err = execute(
            &mut store,
            "https://nova.ardabot.ai",
            "sink_start",
            json!({"sessionID":"kitchen","targetID":"2222222233339444b555666666666666"}),
        )
        .unwrap_err();
        let value = err.to_json();
        assert_eq!(value["reason"], "appliance_page_never_loaded");
        assert_eq!(value["timedOut"], "chrome_debug_pipe");
        assert_eq!(value["videoCaptured"], 0);
        assert_eq!(value["zeroFrames"], true);
        assert_eq!(value["error"], "host_worker_timeout");
    }

    #[test]
    fn session_for_device_reuses_discovery_id() {
        let kitchen = "22222222-3333-9444-a444-555555555555";
        let ultra = "11111111-2222-f333-a444-555555555555";
        assert_eq!(
            session_for_device(kitchen).unwrap(),
            "2222222233339444a444555555555555"
        );
        assert_eq!(
            session_for_device(&kitchen.replace('-', "")).unwrap(),
            session_for_device(kitchen).unwrap()
        );
        assert_eq!(
            session_for_device(ultra).unwrap(),
            "111111112222f333a444555555555555"
        );
        assert_ne!(
            session_for_device(kitchen).unwrap(),
            session_for_device(ultra).unwrap()
        );
        assert!(session_for_device("device-1").is_err());
    }

    #[test]
    fn admit_device_session_accepts_target_or_session() {
        let kitchen = "22222222-3333-9444-a444-555555555555";
        let admitted = admit_device_session(json!({"targetID": kitchen})).unwrap();
        assert_eq!(admitted["sessionID"], "2222222233339444a444555555555555");
        assert_eq!(admitted["targetID"], kitchen);
        assert!(admitted.get("deviceID").is_none());
        let studio = admit_device_session(json!({"sessionID": "studio"})).unwrap();
        assert_eq!(studio["sessionID"], "studio");
        let legacy = admit_device_session(json!({
            "sessionID": "studio",
            "targetID": kitchen
        }))
        .unwrap();
        assert_eq!(legacy["sessionID"], "studio");
        assert_eq!(legacy["targetID"], kitchen);
    }

    #[test]
    fn render_without_discovery_does_not_invent_a_device() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = Store::open(dir.path()).unwrap();
        let kitchen = "22222222-3333-9444-a444-555555555555";
        let err = ensure_device(&mut store, "https://nova.ardabot.ai", kitchen).unwrap_err();
        assert!(err.to_string().contains("Discover again"));
        assert!(store.screens().get(kitchen).is_none());
    }
    #[test]
    fn supervision_rejects_capturing_with_zero_video_frames() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = Store::open(dir.path()).unwrap();
        let status = json!({"ok":true,"state":"capturing","videoCaptured":0,"audioCaptured":20});
        let result = reconcile(&mut store, "test", Some(status)).unwrap();
        assert_eq!(result["ok"], false);
        assert_eq!(result["error"], "zero_frames");
        assert_eq!(result["host"]["zeroFrames"], true);
        assert!(result["host"]["hint"].is_string());
    }
}
