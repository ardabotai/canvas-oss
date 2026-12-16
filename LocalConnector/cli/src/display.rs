//! Cloud-paired thin displays. Credentials stay native; both endpoints dial HTTPS.
mod rtc;
use crate::{host, osutil, Error};
use reqwest::blocking::{Body, Client};
use serde_json::{json, Value};
use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};

const ORIGIN: &str = "https://canvas.ardabot.ai";
fn directory() -> PathBuf {
    crate::store::default_state_dir().join("display")
}
fn config_path() -> PathBuf {
    directory().join("current.json")
}
fn saved() -> Result<Value, Error> {
    Ok(serde_json::from_slice(&fs::read(config_path())?)?)
}
fn text<'a>(v: &'a Value, key: &str) -> Result<&'a str, Error> {
    v[key]
        .as_str()
        .filter(|v| !v.is_empty())
        .ok_or_else(|| Error::message("invalid_display_input"))
}
fn client(timeout: Option<Duration>) -> Result<Client, Error> {
    Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(timeout)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| Error::message("display_http_unavailable"))
}
fn origin(value: &str) -> Result<String, Error> {
    let u = url::Url::parse(value).map_err(|_| Error::message("invalid_display_origin"))?;
    if u.scheme() != "https" && !((u.scheme() == "http") && u.host_str() == Some("127.0.0.1")) {
        return Err(Error::message("display_origin_requires_https"));
    }
    if !u.username().is_empty()
        || u.password().is_some()
        || u.query().is_some()
        || u.fragment().is_some()
        || u.path() != "/"
    {
        return Err(Error::message("invalid_display_origin"));
    }
    Ok(u.origin().ascii_serialization())
}
fn post(c: &Client, config: &Value, role: &str, path: &str, body: &Value) -> Result<Value, Error> {
    let mut r = c
        .post(format!("{}{path}", text(config, "origin")?))
        .bearer_auth(text(config, role)?)
        .json(body);
    if role == "hostToken" {
        r = r.header("X-Nova-Host-Lease", text(config, "instance")?);
    }
    let response = r
        .send()
        .map_err(|_| Error::message("display_connection_lost"))?;
    response
        .json()
        .map_err(|_| Error::message("invalid_display_response"))
}
fn local(name: &str, args: &Value) -> Result<Value, Error> {
    let mut command = Command::new(std::env::current_exe()?);
    command.arg(name);
    crate::process::run(command, args, Duration::from_secs(90))
}
fn code(input: &str) -> Result<String, Error> {
    let candidate = if input.starts_with("https://") || input.starts_with("http://127.0.0.1") {
        let u = url::Url::parse(input).map_err(|_| Error::message("invalid_pairing_link"))?;
        u.fragment().unwrap_or("").to_owned()
    } else {
        input.trim().to_owned()
    };
    if candidate.len() != 47
        || !candidate.starts_with("dsp_")
        || !candidate[4..]
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(Error::message("expected_cloud_display_pairing_code"));
    }
    Ok(candidate)
}
pub fn input() -> Result<Value, Error> {
    let argv = std::env::args().skip(2).collect::<Vec<_>>();
    if argv.is_empty() {
        return crate::cli::read_stdin(350000);
    }
    use std::io::IsTerminal;
    let mut args = if std::io::stdin().is_terminal() {
        json!({})
    } else {
        crate::cli::read_stdin(350000)?
    };
    let mut iter = argv.iter();
    while let Some(flag) = iter.next() {
        if flag == "--" {
            args["argv"] = json!(iter.cloned().collect::<Vec<_>>());
            break;
        }
        let value = iter
            .next()
            .ok_or_else(|| Error::message("display_option_requires_value"))?;
        match flag.as_str() {
            "--screen" => {
                let path = profile_directory(&crate::store::default_state_dir(), value)?;
                std::env::set_var("NOVA_LOCAL_STATE_DIR", path);
                args["screenName"] = json!(value);
            }
            "--action" => args["action"] = json!(value),
            "--url" => args["url"] = json!(value),
            "--selector" => args["selector"] = json!(value),
            "--text" => args["text"] = json!(value),
            "--key" => args["key"] = json!(value),
            "--file" => args["file"] = json!(value),
            "--title" => args["title"] = json!(value),
            "--format" => args["format"] = json!(value),
            "--component" => args["componentID"] = json!(value),
            "--draft" => args["draftID"] = json!(value),
            "--version" => {
                args["version"] = json!(value
                    .parse::<u64>()
                    .map_err(|_| Error::message("invalid_draft_version"))?)
            }
            "--review" => args["review"] = json!(value),
            "--computer" => args["computer"] = json!(value),
            "--origin" => args["origin"] = json!(value),
            "--pairing-file" => {
                args["pairing"] = pairing_file(Path::new(value))?;
            }
            _ => return Err(Error::message("unknown_display_option")),
        }
    }
    Ok(args)
}
pub fn run(command: &str, args: Value) -> Result<Value, Error> {
    match command {
        "display_connect" => connect(args),
        "display_screens" => screens(),
        "display_browser" => browser(args),
        "display_browser_access" => browser_access(),
        "display_draft" => draft_file(args),
        "display_publish" => publish(args),
        "display_script" => script_file(args),
        "display_preview" => preview(args),
        "display_tools" => Ok(tools()),
        "display_run" => supervise(),
        "display_control" => control(args),
        "display_status" => {
            let c = saved()?;
            post(
                &client(Some(Duration::from_secs(20)))?,
                &c,
                "agentToken",
                "/display/agent/status",
                &json!({}),
            )
        }
        "display_shutdown" => {
            let config = saved()?;
            let _ = post(
                &client(Some(Duration::from_secs(8)))?,
                &config,
                "hostToken",
                "/display/host/close",
                &json!({}),
            );
            host::run("host_stop", &json!({"sessionID":config["sessionID"]}))
        }
        "display_doctor" => {
            let config = saved().ok();
            let relay = config.as_ref().and_then(|c| {
                post(
                    &client(Some(Duration::from_secs(5))).ok()?,
                    c,
                    "agentToken",
                    "/display/agent/status",
                    &json!({}),
                )
                .ok()
            });
            crate::doctor::run(config.as_ref(), relay.as_ref())
        }
        "display_diagnostics" => {
            let config = saved()?;
            Ok(
                json!({"ok":true,"computer":config["computer"],"origin":config["origin"],"startup":config["startup"],"host":host::run("host_status",&json!({"sessionID":config["sessionID"]}))?}),
            )
        }
        "display_stop" => {
            osutil::write_private(&directory().join("stop"), b"stop")?;
            let c = saved()?;
            post(
                &client(Some(Duration::from_secs(15)))?,
                &c,
                "hostToken",
                "/display/host/close",
                &json!({}),
            )
        }
        "display_setup" => Ok(
            json!({"ok":true,"chrome":setup_browser()?,"agentBrowser":host::agent_browser::install()?,"agentBrowserVersion":host::agent_browser::VERSION}),
        ),
        _ => Err(Error::message("unknown_display_command")),
    }
}
fn connect(args: Value) -> Result<Value, Error> {
    let computer = text(&args, "computer")?;
    if computer.len() > 128 {
        return Err(Error::message("selected_computer_required"));
    }
    let pairing = args.get("pairing").unwrap_or(&args);
    let raw = pairing
        .as_str()
        .or_else(|| pairing["url"].as_str())
        .or_else(|| pairing["code"].as_str())
        .ok_or_else(|| Error::message("pairing_code_required"))?;
    let pairing_code = code(raw)?;
    let from_link = url::Url::parse(raw)
        .ok()
        .map(|u| u.origin().ascii_serialization());
    let endpoint = origin(
        args["origin"]
            .as_str()
            .or(from_link.as_deref())
            .unwrap_or(ORIGIN),
    )?;
    osutil::create_private_dir(&directory())?;
    // An active local supervisor is never overwritten by another claim.
    let lock = osutil::open_private_write(&directory().join("supervisor.lock"), false)?;
    if directory().join("stop").exists() {
        for _ in 0..40 {
            if osutil::try_exclusive_lock(&lock) {
                break;
            }
            std::thread::sleep(Duration::from_millis(250));
        }
    }
    if !osutil::try_exclusive_lock(&lock) {
        let existing = saved()?;
        if existing["code"] == pairing_code && existing["computer"] == computer {
            return Ok(json!({"ok":true,"state":"already_running","computer":computer}));
        }
        return Err(Error::message(
            "another_display_is_running_use_separate_state_directory",
        ));
    }
    let chrome = setup_browser()?;
    let _ = host::agent_browser::install()?;
    let previous = saved().ok();
    let same = previous.as_ref().is_some_and(|p| {
        p["code"] == pairing_code && p["origin"] == endpoint && p["computer"] == computer
    });
    let claim_key = if same {
        previous.as_ref().unwrap()["claimKey"]
            .as_str()
            .unwrap_or("")
            .to_owned()
    } else {
        host::protocol::random_capability()
    };
    let mut config = json!({"screenName":args["screenName"],"origin":endpoint,"computer":computer,"code":pairing_code,"claimKey":claim_key,"chrome":chrome,"instance":host::protocol::random_capability()});
    osutil::write_private(&config_path(), config.to_string().as_bytes())?;
    let result: Value = client(Some(Duration::from_secs(20)))?
        .post(format!("{endpoint}/display/claim"))
        .json(&json!({"code":pairing_code,"claimKey":claim_key,"computer":computer}))
        .send()
        .map_err(|_| Error::message("display_claim_connection_failed"))?
        .json()
        .map_err(|_| Error::message("invalid_display_response"))?;
    if result["ok"] != true {
        return Ok(result);
    }
    for key in ["deviceID", "generation", "hostToken", "agentToken"] {
        config[key] = result["result"][key].clone();
    }
    let compact = text(&config, "deviceID")?.replace('-', "");
    if compact.len() != 32 {
        return Err(Error::message("invalid_display_id"));
    }
    let session = if same
        && previous.as_ref().is_some_and(|p| {
            p["deviceID"] == config["deviceID"] && p["generation"] == config["generation"]
        }) {
        text(previous.as_ref().unwrap(), "sessionID")?.to_owned()
    } else {
        recovery_session(&config)?
    };
    host::session_id(&session)?;
    config["sessionID"] = json!(session);
    osutil::write_private(&config_path(), config.to_string().as_bytes())?;
    let _ = fs::remove_file(directory().join("stop"));
    drop(lock);
    let startup = install_supervisor()?;
    config["startup"] = json!(startup);
    osutil::write_private(&config_path(), config.to_string().as_bytes())?;
    let c = client(Some(Duration::from_secs(5)))?;
    for _ in 0..45 {
        if let Ok(status) = post(
            &c,
            &config,
            "agentToken",
            "/display/agent/status",
            &json!({}),
        ) {
            if status["ready"] == true {
                return Ok(
                    json!({"ok":true,"state":"connected","computer":computer,"deviceID":config["deviceID"],"protocol":1,"startup":startup}),
                );
            }
        }
        std::thread::sleep(Duration::from_secs(2));
    }
    Ok(
        json!({"ok":true,"state":"starting","computer":computer,"deviceID":config["deviceID"],"next":"display_status"}),
    )
}
// Re-pairing after revocation must not recover the prior generation's board.
fn recovery_session(config: &Value) -> Result<String, Error> {
    use sha2::{Digest, Sha256};
    let generation = config["generation"]
        .as_u64()
        .ok_or_else(|| Error::message("invalid_display_generation"))?;
    let material = json!([
        text(config, "origin")?,
        text(config, "deviceID")?,
        generation
    ]);
    let digest = Sha256::digest(material.to_string().as_bytes());
    let compact = digest[..14]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    Ok(format!("dsp-{compact}"))
}

fn control(args: Value) -> Result<Value, Error> {
    let config = saved()?;
    let name = text(&args, "name")?;
    if crate::component_library::COMMANDS.contains(&name) {
        let mut input = args.get("args").cloned().unwrap_or(json!({}));
        // Display profile and paired identity fence the host-owned library.
        input["screenID"] = config["deviceID"].clone();
        let input = crate::contract::validate(name, input)?;
        let namespace = format!(
            "{}|{}",
            text(&config, "origin")?,
            text(&config, "deviceID")?
        );
        let (mut store, lock) =
            crate::store::Store::open_locked(crate::store::default_state_dir())?;
        if name != "show_component" {
            return crate::component_library::execute(&mut store, &namespace, name, input);
        }
        let request = crate::component_library::draft(&store, &namespace, &input)?;
        drop(lock);
        return control(json!({"name":"prepare_draft", "args":request}));
    }
    if name != "browser"
        && name != "request_control"
        && !crate::connector::CANVAS_COMMANDS.contains(&name)
    {
        return Err(Error::message("unsupported_canvas_command"));
    }
    if name == "request_control"
        && args
            .get("args")
            .is_some_and(|v| !v.is_object() || !v.as_object().unwrap().is_empty())
    {
        return Err(Error::message("invalid_private_control_request"));
    }
    let name = if name == "render" {
        if args["args"]["componentID"].is_string() {
            "update_component"
        } else {
            "create_component"
        }
    } else {
        name
    };
    post(
        &client(Some(Duration::from_secs(70)))?,
        &config,
        "agentToken",
        &format!("/display/control/{name}"),
        &args.get("args").cloned().unwrap_or(json!({})),
    )
}
fn unauthorized(v: &Value) -> bool {
    v["error"]["code"] == "unauthorized" || v["error"]["code"] == "session_revoked"
}
// Renderer selection is independent of NOVA_ORIGIN (control deployment).
// Only an explicit appliance override may change the historical product URL.
fn presentation_url(override_origin: Option<&str>) -> Result<String, Error> {
    let Some(value) = override_origin else {
        return Ok(host::PRODUCT_PRESENTATION_URL.to_owned());
    };
    let endpoint = origin(value)?;
    let url = url::Url::parse(&format!("{endpoint}/appliance"))
        .map_err(|_| Error::message("invalid_presentation_url"))?;
    host::protocol::admit_url(&url)?;
    Ok(url.to_string())
}

#[test]
fn renderer_origin_override_is_explicit_and_restricted() {
    assert_eq!(
        presentation_url(None).unwrap(),
        host::PRODUCT_PRESENTATION_URL
    );
    assert_eq!(
        presentation_url(Some("http://127.0.0.1:1234")).unwrap(),
        "http://127.0.0.1:1234/appliance"
    );
    for invalid in [
        "http://example.com",
        "https://example.com",
        "http://user:password@127.0.0.1",
        "http://127.0.0.1/path",
    ] {
        assert!(presentation_url(Some(invalid)).is_err());
    }
}

fn source(config: &Value) -> Result<String, Error> {
    let value = host::run(
        "host_start",
        &json!({"sessionID":config["sessionID"],"presentationURL":presentation_url(std::env::var("NOVA_DISPLAY_PRESENTATION_ORIGIN").ok().as_deref())?,"mode":"headless","chrome":config["chrome"]}),
    )?;
    if value["ok"] != true {
        return Err(Error::message("display_renderer_start_failed"));
    }
    source_binding(config, &value)
}
fn source_binding(config: &Value, status: &Value) -> Result<String, Error> {
    if status["ok"] != true
        || !["capturing", "streaming"].contains(&status["state"].as_str().unwrap_or(""))
    {
        return Err(Error::message("display_renderer_not_ready"));
    }
    let session = text(config, "sessionID")?;
    let (mut store, _lock) = crate::store::Store::open_locked(crate::store::default_state_dir())?;
    if let Some((id, _)) = crate::seat::screens(&store, session)
        .into_iter()
        .find(|(_, v)| v["hostBinding"]["hostGeneration"] == status["hostGeneration"])
    {
        return Ok(id);
    }
    let bound = crate::seat::bind(&mut store, session)?;
    Ok(text(&bound, "screenID")?.to_owned())
}
fn renderer_ready(status: &Value) -> Result<(), Error> {
    if status["ok"] == true && matches!(status["state"].as_str(), Some("capturing" | "streaming")) {
        Ok(())
    } else {
        Err(Error::message("display_renderer_not_ready"))
    }
}

fn apply_display(c: &Client, config: &Value, display: &Value) -> Result<(), Error> {
    if !display.is_object() {
        return Ok(());
    }
    let location = host::paths(text(config, "sessionID")?)?;
    let resized = host::worker::request(
        &location,
        &json!({"command":"display","display":display}),
        Duration::from_secs(15),
    )?;
    if resized["ok"] != true {
        return Err(Error::message("display_resize_failed"));
    }
    let applied = post(
        c,
        config,
        "hostToken",
        "/display/host/display",
        &json!({"display":display}),
    )?;
    if applied["ok"] != true {
        return Err(Error::message("stale_display"));
    }
    Ok(())
}

fn supervise() -> Result<Value, Error> {
    let config = saved()?;
    std::env::set_var("NOVA_HOST_CHROME", text(&config, "chrome")?);
    let lock = osutil::open_private_write(&directory().join("supervisor.lock"), false)?;
    if !osutil::try_exclusive_lock(&lock) {
        return Err(Error::message("display_supervisor_already_running"));
    }
    let c = client(Some(Duration::from_secs(40)))?;
    let media_active = Arc::new(AtomicBool::new(false));
    let rtc_supervisor = rtc::Supervisor::new(config.clone());
    let mut screen = None;
    let mut opened = false;
    let mut backoff = 2;
    while !directory().join("stop").exists() {
        if !opened {
            match post(
                &c,
                &config,
                "hostToken",
                "/display/host/open",
                &json!({"instance":config["instance"]}),
            ) {
                Ok(v) if unauthorized(&v) || v["error"]["code"] == "host_already_connected" => {
                    break
                }
                Ok(v) if v["ok"] == true => {
                    match source(&config) {
                        Ok(id) => screen = Some(id),
                        Err(_) => {
                            std::thread::sleep(Duration::from_secs(5));
                            continue;
                        }
                    }
                    if apply_display(&c, &config, &v["display"]).is_err() {
                        std::thread::sleep(Duration::from_secs(2));
                        continue;
                    }
                    let ready = post(
                        &c,
                        &config,
                        "hostToken",
                        "/display/host/ready",
                        &json!({"rtcCapable":rtc::capable(&config)}),
                    );
                    if !ready.is_ok_and(|v| v["ok"] == true) {
                        std::thread::sleep(Duration::from_secs(2));
                        continue;
                    }
                    opened = true;
                    if let Some(rtc) = &rtc_supervisor {
                        rtc.set_ready(true);
                    }
                    backoff = 2;
                }
                _ => {
                    std::thread::sleep(Duration::from_secs(backoff));
                    backoff = (backoff * 2).min(20);
                    continue;
                }
            }
        }
        let response = c
            .get(format!("{}/display/host/next", text(&config, "origin")?))
            .bearer_auth(text(&config, "hostToken")?)
            .header("X-Nova-Host-Lease", text(&config, "instance")?)
            .send();
        let value: Value = match response.and_then(|r| r.json()) {
            Ok(v) => v,
            Err(_) => {
                std::thread::sleep(Duration::from_secs(2));
                continue;
            }
        };
        if unauthorized(&value) {
            break;
        }
        if value["ok"] != true {
            opened = false;
            if let Some(rtc) = &rtc_supervisor {
                rtc.set_ready(false);
            }
            std::thread::sleep(Duration::from_secs(2));
            continue;
        }
        let item = &value["result"];
        // Also verifies the actual browser after recovery or agent-browser changes.
        // Never dispatch an agent action against dimensions that failed to apply.
        // Legacy receivers may provide no viewport at all. Probe the owned worker
        // independently so a dead worker still reopens after an idle poll.
        let admission = host::run("host_status", &json!({"sessionID":config["sessionID"]}))
            .and_then(|status| renderer_ready(&status))
            .and_then(|()| apply_display(&c, &config, &item["display"]));
        if let Err(error) = admission {
            // A crashed/exhausted worker may no longer have an IPC endpoint.
            // Re-open the owned source on the next pass; never replay this action.
            opened = false;
            if let Some(rtc) = &rtc_supervisor {
                rtc.set_ready(false);
            }
            if item["type"] == "control" {
                let _ = post(
                    &c,
                    &config,
                    "hostToken",
                    "/display/host/result",
                    &json!({"id":item["id"],"result":{"ok":false,"error":{"code":error.to_string()}}}),
                );
            } else if item["type"] == "stream" {
                let _ = post(
                    &c,
                    &config,
                    "hostToken",
                    "/display/host/stream_failed",
                    &json!({"streamID":item["streamID"]}),
                );
            }
            continue;
        }
        if item["type"] == "stream" {
            if media_active.swap(true, Ordering::SeqCst) {
                let _ = post(
                    &c,
                    &config,
                    "hostToken",
                    "/display/host/stream_failed",
                    &json!({"streamID":item["streamID"]}),
                );
                continue;
            }
            let config = config.clone();
            let id = item["streamID"].as_str().unwrap_or("").to_owned();
            let active = media_active.clone();
            std::thread::spawn(move || {
                let failed = upload(&config, &id).is_err();
                active.store(false, Ordering::SeqCst);
                if failed {
                    if let Ok(c) = client(Some(Duration::from_secs(10))) {
                        let _ = post(
                            &c,
                            &config,
                            "hostToken",
                            "/display/host/stream_failed",
                            &json!({"streamID":id}),
                        );
                    }
                }
            });
        } else if item["type"] == "control" {
            let name = item["name"].as_str().unwrap_or("");
            let mut args = item["args"].clone();
            let result = if name == "browser" {
                args["sessionID"] = config["sessionID"].clone();
                let result = host::run("host_browser", &args)
                    .unwrap_or_else(|_| json!({"ok":false,"error":{"code":"unknown_outcome"}}));
                if result["ok"] == true && args["action"] == "canvas" {
                    if let Ok((mut store, _lock)) =
                        crate::store::Store::open_locked(crate::store::default_state_dir())
                    {
                        if let Ok(bound) = crate::seat::bind(
                            &mut store,
                            config["sessionID"].as_str().unwrap_or(""),
                        ) {
                            screen = bound["screenID"].as_str().map(str::to_owned);
                        }
                    }
                }
                result
            } else if crate::connector::CANVAS_COMMANDS.contains(&name)
                && name != "disconnect_canvas"
                && args.is_object()
            {
                // Reconcile an owned capture recovery before action admission; never retry mutations.
                let status = host::run("host_status", &json!({"sessionID":config["sessionID"]}));
                if let Ok(ref status) = status {
                    if let Ok(id) = source_binding(&config, status) {
                        screen = Some(id);
                    }
                }

                args["screenID"] = json!(screen);
                // Source rendering uses the same primitive on older hosted releases too.
                let command = if name == "render" {
                    if args["componentID"].is_string() {
                        "update_component"
                    } else {
                        "create_component"
                    }
                } else {
                    name
                };
                local(command, &args)
                    .unwrap_or_else(|_| json!({"ok":false,"error":{"code":"unknown_outcome"}}))
            } else {
                json!({"ok":false,"error":{"code":"unsupported_command"}})
            };
            let _ = post(
                &c,
                &config,
                "hostToken",
                "/display/host/result",
                &json!({"id":item["id"],"result":result}),
            );
        }
    }
    drop(rtc_supervisor);
    let _ = host::run("host_stop", &json!({"sessionID":config["sessionID"]}));
    let _ = post(&c, &config, "hostToken", "/display/host/close", &json!({}));
    Ok(json!({"ok":true,"state":"stopped"}))
}
fn upload(config: &Value, id: &str) -> Result<(), Error> {
    let location = host::paths(text(config, "sessionID")?)?;
    let mut socket = host::ipc::IpcStream::connect(&location)?;
    socket.set_read_timeout(Some(Duration::from_secs(8)))?;
    socket.set_write_timeout(Some(Duration::from_secs(3)))?;
    socket.write_all(b"{\"command\":\"stream\"}\n")?;
    let mut reader = BufReader::new(socket);
    let mut line = Vec::new();
    reader.by_ref().take(16385).read_until(b'\n', &mut line)?;
    let reply: Value = serde_json::from_slice(&line)?;
    if line.len() > 16384 || reply["admitted"] != true || reply["ok"] != true {
        return Err(Error::message("display_stream_unavailable"));
    }
    let response = client(None)?
        .post(format!("{}/display/host/media", text(config, "origin")?))
        .bearer_auth(text(config, "hostToken")?)
        .header("X-Nova-Host-Lease", text(config, "instance")?)
        .header("X-Nova-Stream-ID", id)
        .header("Content-Type", "video/webm")
        .body(Body::new(reader))
        .send()
        .map_err(|_| Error::message("display_media_disconnected"))?;
    if !response.status().is_success() {
        return Err(Error::message("display_media_rejected"));
    }
    Ok(())
}
// Linux x86-64 native streaming uses an unpacked extension. Branded Chrome
// can report a healthy version while ignoring --load-extension. Prefer the
// managed Chrome for Testing build on this platform instead of PATH discovery.
fn prefer_managed_display_browser(os: &str, arch: &str) -> bool {
    os == "linux" && arch == "x86_64"
}

fn setup_browser() -> Result<String, Error> {
    let force_download = std::env::var_os("NOVA_DISPLAY_FORCE_DOWNLOAD").is_some();
    let cache = crate::store::default_state_dir().join("browser");
    let pointer = cache.join("chrome.path");
    if !force_download {
        if let Some(path) = std::env::var_os("NOVA_HOST_CHROME").filter(|p| !p.is_empty()) {
            let path = PathBuf::from(path);
            if !path.is_file() {
                return Err(Error::message("set_nova_host_chrome"));
            }
            ensure_browser(&path)?;
            return Ok(path.to_string_lossy().into_owned());
        }
        if let Ok(path) = fs::read_to_string(&pointer) {
            let path = PathBuf::from(path.trim());
            if path.is_file() && check_browser(&path).is_ok() {
                return Ok(path.to_string_lossy().into_owned());
            }
        }
        if !prefer_managed_display_browser(std::env::consts::OS, std::env::consts::ARCH) {
            if let Some(path) = host::chrome_find::find_chrome_auto() {
                ensure_browser(&path)?;
                return Ok(path.to_string_lossy().into_owned());
            }
        }
    }
    osutil::create_private_dir(&cache)?;
    let platform = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("linux", "x86_64") => "linux64",
        ("linux", "aarch64") => "linux-arm64",
        ("macos", "aarch64") => "mac-arm64",
        ("macos", "x86_64") => "mac-x64",
        ("windows", "x86_64") => "win64",
        _ => {
            return Err(Error::message(
                "automatic_chrome_install_unavailable_set_NOVA_HOST_CHROME",
            ))
        }
    };
    let c = client(Some(Duration::from_secs(300)))?;
    let manifest:Value=c.get("https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json").send().map_err(|_|Error::message("chrome_download_manifest_unavailable"))?.json().map_err(|_|Error::message("invalid_chrome_manifest"))?;
    let stable = &manifest["channels"]["Stable"];
    let version = text(stable, "version")?;
    if !version.bytes().all(|b| b.is_ascii_digit() || b == b'.') {
        return Err(Error::message("invalid_chrome_version"));
    }
    let download = stable["downloads"]["chrome"]
        .as_array()
        .and_then(|a| a.iter().find(|v| v["platform"] == platform))
        .and_then(|v| v["url"].as_str())
        .ok_or_else(|| Error::message("chrome_platform_download_unavailable"))?;
    let url = url::Url::parse(download).map_err(|_| Error::message("invalid_chrome_download"))?;
    if url.scheme() != "https"
        || url.host_str() != Some("storage.googleapis.com")
        || !url.path().starts_with("/chrome-for-testing-public/")
    {
        return Err(Error::message("untrusted_chrome_download"));
    }
    let archive = cache.join("chrome.zip");
    let mut response = c
        .get(download)
        .send()
        .and_then(|r| r.error_for_status())
        .map_err(|_| Error::message("chrome_download_failed"))?;
    let mut out = osutil::open_private_write(&archive, false)?;
    let n = std::io::copy(&mut response.by_ref().take(600_000_001), &mut out)?;
    if n > 600_000_000 {
        return Err(Error::message("chrome_download_too_large"));
    }
    drop(out);
    let target = cache.join(version);
    osutil::create_private_dir(&target)?;
    if cfg!(target_os = "macos") {
        let status = Command::new("/usr/bin/ditto")
            .args(["-xk"])
            .arg(&archive)
            .arg(&target)
            .status()?;
        if !status.success() {
            return Err(Error::message("chrome_archive_extract_failed"));
        }
    } else {
        let mut zip = zip::ZipArchive::new(fs::File::open(&archive)?)
            .map_err(|_| Error::message("chrome_archive_invalid"))?;
        for i in 0..zip.len() {
            let mut entry = zip
                .by_index(i)
                .map_err(|_| Error::message("chrome_archive_invalid"))?;
            let name = entry
                .enclosed_name()
                .ok_or_else(|| Error::message("chrome_archive_unsafe_path"))?
                .to_owned();
            let p = target.join(name);
            if entry.is_dir() {
                fs::create_dir_all(&p)?;
                continue;
            }
            if entry.unix_mode().is_some_and(|m| m & 0o170000 == 0o120000) {
                return Err(Error::message("chrome_archive_symlink_not_supported"));
            }
            if let Some(parent) = p.parent() {
                fs::create_dir_all(parent)?;
            }
            let mut f = fs::File::create(&p)?;
            std::io::copy(&mut entry, &mut f)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if let Some(mode) = entry.unix_mode() {
                    fs::set_permissions(&p, fs::Permissions::from_mode(mode & 0o777))?;
                }
            }
        }
    }
    let binary = if platform.starts_with("mac-") {
        target.join(format!("chrome-{platform}/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"))
    } else {
        target.join(format!(
            "chrome-{platform}/{}",
            if cfg!(windows) {
                "chrome.exe"
            } else {
                "chrome"
            }
        ))
    };
    ensure_browser(&binary)?;
    osutil::write_private(&pointer, binary.to_string_lossy().as_bytes())?;
    let _ = fs::remove_file(archive);
    Ok(binary.to_string_lossy().into_owned())
}
fn check_browser(path: &Path) -> Result<(), Error> {
    let output = Command::new(path)
        .arg("--version")
        .output()
        .map_err(|_| Error::message("chrome_cannot_execute"))?;
    if !output.status.success() {
        return Err(Error::message(
            "chrome_system_dependencies_missing_install_chromium_with_system_package_manager",
        ));
    }
    Ok(())
}

fn tools() -> Value {
    let mut result = crate::contract::contract()["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|t| {
            crate::connector::CANVAS_COMMANDS.contains(&t["name"].as_str().unwrap_or(""))
                || crate::component_library::COMMANDS.contains(&t["name"].as_str().unwrap_or(""))
        })
        .map(|t| {
            let mut t = t.clone();
            if let Some(props) = t["inputSchema"]["properties"].as_object_mut() {
                props.remove("screenID");
            }
            if let Some(required) = t["inputSchema"]["required"].as_array_mut() {
                required.retain(|v| v != "screenID");
            }
            t
        })
        .collect::<Vec<_>>();
    result.push(json!({"name":"request_control","description":"Issue a short-lived single-use private control link for this paired display. Anyone holding the unused link can redeem it first. No owner account required. Available only when the controlled private host pilot is running.","inputSchema":{"type":"object","properties":{},"additionalProperties":false}}));
    json!({"ok":true,"protocol":1,"usage":"display-control {name: TOOL, args: TOOL_ARGUMENTS}; screen selection and credentials are automatic","tools":result})
}
fn preview(args: Value) -> Result<Value, Error> {
    let draft = text(&args, "draftID")?;
    let data = control(json!({"name":"read_draft","args":{"draftID":draft}}))?;
    if data["ok"] != true {
        return Ok(data);
    }
    let r = &data["result"];
    let version = r["version"]
        .as_u64()
        .ok_or_else(|| Error::message("invalid_draft_version"))?;
    if args["expectedVersion"].as_u64() != Some(version) {
        return Err(Error::message("stale_draft_version"));
    }
    let canvas = control(json!({"name":"get_canvas","args":{}}))?;
    let display = &canvas["result"]["display"]["container"];
    let width = display["width"].as_u64().unwrap_or(1920);
    let height = display["height"].as_u64().unwrap_or(1080);
    let config = saved()?;
    let chrome = text(&config, "chrome")?;
    let bytes = host::preview::capture(Path::new(chrome), text(r, "previewURL")?, width, height)?;
    let folder = directory().join("previews");
    osutil::create_private_dir(&folder)?;
    // Caller IDs cannot choose paths. The filename is generated natively.
    let path = folder.join(format!("{}.jpg", host::protocol::uuid()));
    osutil::write_private(&path, &bytes)?;
    Ok(
        json!({"ok":true,"draftID":draft,"version":version,"path":path,"width":width,"height":height,"published":false}),
    )
}

fn systemd_quote(s: &str) -> String {
    format!(
        "\"{}\"",
        s.replace('\\', "\\\\")
            .replace('\"', "\\\"")
            .replace('%', "%%")
            .replace('\n', "\\n")
            .replace('\r', "\\r")
    )
}
fn install_supervisor() -> Result<String, Error> {
    let executable = pin_binary()?;
    #[cfg(target_os = "linux")]
    {
        if Command::new("systemctl")
            .args(["--user", "show-environment"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
        {
            use sha2::{Digest, Sha256};
            let digest = Sha256::digest(directory().to_string_lossy().as_bytes());
            let suffix = digest[..6]
                .iter()
                .map(|v| format!("{v:02x}"))
                .collect::<String>();
            let unit = format!("nova-display-{suffix}.service");
            let home = std::env::var_os("HOME")
                .ok_or_else(|| Error::message("home_directory_unavailable"))?;
            let folder = PathBuf::from(home).join(".config/systemd/user");
            fs::create_dir_all(&folder)?;
            let source=format!("[Unit]\nDescription=Canvas display renderer\nAfter=network-online.target\n[Service]\nType=simple\nEnvironment={}\nExecStart={} display_run\nExecStop={} display_shutdown\nRestart=on-failure\nRestartSec=3\nKillMode=mixed\nTimeoutStopSec=20\nUMask=0077\nStandardOutput=null\nStandardError=null\n[Install]\nWantedBy=default.target\n",systemd_quote(&format!("NOVA_LOCAL_STATE_DIR={}",crate::store::default_state_dir().display())),systemd_quote(&executable.to_string_lossy()),systemd_quote(&executable.to_string_lossy()));
            osutil::write_private(&folder.join(&unit), source.as_bytes())?;
            let reload = Command::new("systemctl")
                .args(["--user", "daemon-reload"])
                .status()?;
            if !reload.success() {
                return Err(Error::message("display_service_reload_failed"));
            }
            let enabled = Command::new("systemctl")
                .args(["--user", "enable", "--now", &unit])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()?;
            if !enabled.success() {
                return Err(Error::message("display_service_start_failed"));
            }
            return Ok(format!("systemd-user:{unit}"));
        }
    }
    let mut command = Command::new(executable);
    command
        .arg("display_run")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    osutil::detach_command(&mut command);
    let child = command.spawn()?;
    osutil::write_private(&directory().join("pid"), child.id().to_string().as_bytes())?;
    Ok("background-supervisor".into())
}

fn pairing_file(path: &Path) -> Result<Value, Error> {
    let bytes = fs::read(path)?;
    if bytes.len() > 30_000_000 {
        return Err(Error::message("pairing_photo_too_large"));
    }
    if let Ok(text) = std::str::from_utf8(&bytes) {
        let v: Value = serde_json::from_str(text).unwrap_or(json!(text.trim()));
        return Ok(v);
    }
    let mut reader = image::ImageReader::new(std::io::Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|_| Error::message("invalid_pairing_photo"))?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(8192);
    limits.max_image_height = Some(8192);
    limits.max_alloc = Some(256_000_000);
    reader.limits(limits);
    let gray = reader
        .decode()
        .map_err(|_| Error::message("invalid_pairing_photo"))?
        .to_luma8();
    let mut prepared = rqrr::PreparedImage::prepare(gray);
    for grid in prepared.detect_grids() {
        if let Ok((_, text)) = grid.decode() {
            if code(&text).is_ok() {
                return Ok(json!(text));
            }
        }
    }
    Err(Error::message(
        "no_cloud_display_qr_found_use_a_clearer_photo",
    ))
}

fn pin_binary() -> Result<PathBuf, Error> {
    use sha2::{Digest, Sha256};
    let bytes = fs::read(std::env::current_exe()?)?;
    let digest = Sha256::digest(&bytes)
        .iter()
        .map(|v| format!("{v:02x}"))
        .collect::<String>();
    let folder = directory().join("bin").join(&digest[..20]);
    osutil::create_private_dir(&folder)?;
    let path = folder.join(if cfg!(windows) {
        "nova-cast.exe"
    } else {
        "nova-cast"
    });
    if !path.is_file() {
        osutil::write_private(&path, &bytes)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o700))?;
        }
    }
    Ok(path)
}

fn ensure_browser(path: &Path) -> Result<(), Error> {
    if check_browser(path).is_ok() {
        return Ok(());
    }
    #[cfg(target_os = "linux")]
    {
        let libs = Command::new("ldd")
            .arg(path)
            .output()
            .map_err(|_| Error::message("chrome_system_dependencies_unavailable"))?;
        if !String::from_utf8_lossy(&libs.stdout).contains("not found") {
            return check_browser(path);
        }
        let invoke = |program: &str, args: &[&str]| -> Result<(), Error> {
            let mut c = if unsafe { libc::geteuid() } == 0 {
                Command::new(program)
            } else {
                let mut c = Command::new("sudo");
                c.args(["-n", program]);
                c
            };
            let status = c
                .args(args)
                .env("DEBIAN_FRONTEND", "noninteractive")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .map_err(|_| {
                    Error::message("automatic_dependency_install_requires_os_privileges")
                })?;
            if status.success() {
                Ok(())
            } else {
                Err(Error::message(
                    "automatic_dependency_install_requires_os_privileges",
                ))
            }
        };
        if Path::new("/usr/bin/apt-get").exists() {
            invoke("/usr/bin/apt-get", &["update"])?;
            let packages = [
                "libnss3",
                "libnspr4",
                "libatk1.0-0",
                "libatk-bridge2.0-0",
                "libcups2",
                "libdrm2",
                "libxkbcommon0",
                "libxcomposite1",
                "libxdamage1",
                "libxfixes3",
                "libxrandr2",
                "libgbm1",
                "libasound2",
                "libatspi2.0-0",
                "libx11-6",
                "libxcb1",
                "libxext6",
                "libxshmfence1",
                "libglib2.0-0",
            ];
            let packages = packages
                .iter()
                .map(|p| {
                    let t64 = format!("{p}t64");
                    if Command::new("apt-cache")
                        .args(["show", &t64])
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .status()
                        .is_ok_and(|s| s.success())
                    {
                        t64
                    } else {
                        p.to_string()
                    }
                })
                .collect::<Vec<_>>();
            let mut args = vec![
                "install",
                "-y",
                "--no-install-recommends",
                "-o",
                "Dpkg::Options::=--force-confold",
            ];
            args.extend(packages.iter().map(String::as_str));
            invoke("/usr/bin/apt-get", &args)?;
        } else if Path::new("/usr/bin/pacman").exists() {
            invoke(
                "/usr/bin/pacman",
                &["-S", "--needed", "--noconfirm", "chromium"],
            )?;
        } else if Path::new("/usr/bin/dnf").exists() {
            invoke("/usr/bin/dnf", &["install", "-y", "chromium"])?;
        } else {
            return Err(Error::message(
                "install_chrome_system_dependencies_with_your_package_manager",
            ));
        }
    }
    check_browser(path)
}

fn browser_access() -> Result<Value, Error> {
    let config = saved()?;
    host::run(
        "host_browser",
        &json!({"sessionID":config["sessionID"],"action":"access"}),
    )
}

/// Execute upstream directly, preserving native stdin/stdout, flags, exit status,
/// and the caller's working directory. Canvas supplies only the selected connection.
pub fn exec_browser(argv: Vec<String>) -> Result<(), Error> {
    let (screen, command) = direct_browser_args(&argv)?;
    if let Some(screen) = screen {
        std::env::set_var(
            "NOVA_LOCAL_STATE_DIR",
            profile_directory(&crate::store::default_state_dir(), &screen)?,
        );
    }
    let access = browser_access()?;
    if access["ok"] != true {
        return Err(Error::message("display_browser_access_unavailable"));
    }
    let config: Value = serde_json::from_slice(&fs::read(text(&access["result"], "configPath")?)?)
        .map_err(|_| Error::message("invalid_browser_access_file"))?;
    let mut child = Command::new(text(&config, "binary")?);
    for (key, _) in std::env::vars_os() {
        if key.to_string_lossy().starts_with("AGENT_BROWSER_") {
            child.env_remove(key);
        }
    }
    for (key, value) in config["env"]
        .as_object()
        .ok_or_else(|| Error::message("invalid_browser_access_file"))?
    {
        child.env(
            key,
            value
                .as_str()
                .ok_or_else(|| Error::message("invalid_browser_access_file"))?,
        );
    }
    child
        .args(command)
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // Artifacts created by the upstream process stay private by default.
        unsafe {
            libc::umask(0o077);
        }
        Err(child.exec().into())
    }
    #[cfg(not(unix))]
    {
        let status = child.status()?;
        std::process::exit(status.code().unwrap_or(1));
    }
}

fn direct_browser_args(argv: &[String]) -> Result<(Option<String>, Vec<String>), Error> {
    let boundary = argv
        .iter()
        .position(|v| v == "--")
        .ok_or_else(|| Error::message("agent_browser_arguments_require_double_dash"))?;
    let screen = match &argv[..boundary] {
        [] => None,
        [flag, name] if flag == "--screen" => Some(name.clone()),
        _ => {
            return Err(Error::message(
                "use_screen_before_double_dash_and_upstream_options_after_it",
            ))
        }
    };
    let command = argv[boundary + 1..].to_vec();
    if command.is_empty() {
        return Err(Error::message("agent_browser_command_required"));
    }
    Ok((screen, command))
}

fn browser(mut args: Value) -> Result<Value, Error> {
    if args["action"] == "script" {
        args["script"] = json!(source_file(&args, 32000)?);
    }
    for key in ["file", "screenName"] {
        args.as_object_mut().unwrap().remove(key);
    }
    let mut value = control(json!({"name":"browser","args":args}))?;
    if value["ok"] == true && value["result"]["image"].is_string() {
        use base64::Engine;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(value["result"]["image"].as_str().unwrap())
            .map_err(|_| Error::message("invalid_browser_image"))?;
        let folder = directory().join("previews");
        osutil::create_private_dir(&folder)?;
        let path = folder.join(format!("browser-{}.jpg", host::protocol::uuid()));
        osutil::write_private(&path, &bytes)?;
        value["result"].as_object_mut().unwrap().remove("image");
        value["result"]["path"] = json!(path);
    }
    Ok(value)
}

fn profile_directory(base: &Path, name: &str) -> Result<PathBuf, Error> {
    if name.is_empty()
        || name.len() > 64
        || !name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
    {
        return Err(Error::message(
            "screen_name_must_be_1_to_64_letters_digits_hyphens_or_underscores",
        ));
    }
    Ok(base.join("displays").join(name))
}
fn screens() -> Result<Value, Error> {
    let base = crate::store::default_state_dir();
    let mut entries = vec![];
    let paths = std::iter::once(("default".to_owned(), base.clone())).chain(
        fs::read_dir(base.join("displays"))
            .into_iter()
            .flatten()
            .filter_map(|e| e.ok())
            .filter(|e| e.path().is_dir())
            .map(|e| (e.file_name().to_string_lossy().into_owned(), e.path())),
    );
    for (name, path) in paths {
        if let Ok(bytes) = fs::read(path.join("display/current.json")) {
            if let Ok(config) = serde_json::from_slice::<Value>(&bytes) {
                entries.push(json!({"name":name,"computer":config["computer"],"deviceID":config["deviceID"],"origin":config["origin"]}));
            }
        }
    }
    entries.sort_by_key(|v| v["name"].as_str().unwrap_or("").to_owned());
    Ok(json!({"ok":true,"screens":entries}))
}
fn source_file(args: &Value, maximum: usize) -> Result<String, Error> {
    let file = fs::File::open(text(args, "file")?)?;
    let mut bytes = Vec::new();
    file.take(maximum as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > maximum {
        return Err(Error::message("source_file_too_large"));
    }
    String::from_utf8(bytes).map_err(|_| Error::message("source_file_requires_utf8"))
}
fn canvas_now() -> Result<Value, Error> {
    let result = control(json!({"name":"get_canvas","args":{}}))?;
    if result["ok"] != true {
        return Err(Error::message("display_canvas_unavailable"));
    }
    Ok(result["result"].clone())
}
fn draft_file(args: Value) -> Result<Value, Error> {
    let source = source_file(&args, 240000)?;
    let canvas = canvas_now()?;
    let target = args["componentID"]
        .as_str()
        .or(canvas["focusedID"].as_str())
        .filter(|v| *v != "new");
    let title = args["title"].as_str().unwrap_or("Canvas");
    let format = args["format"].as_str().unwrap_or("html");
    let mut request = json!({"operationID":host::protocol::uuid(),"expectedRevision":canvas["revision"],"action":if target.is_some(){"update"}else{"create"},"title":title,"format":format,"source":source});
    if let Some(id) = target {
        request["componentID"] = json!(id);
    }
    let result = control(json!({"name":"prepare_draft","args":request}))?;
    if result["ok"] != true {
        return Ok(result);
    }
    let draft = &result["result"];
    preview(json!({"draftID":draft["draftID"],"expectedVersion":draft["version"]}))
}
fn publish(args: Value) -> Result<Value, Error> {
    let review = text(&args, "review")?;
    if !["visual", "structural"].contains(&review) {
        return Err(Error::message("review_must_be_visual_or_structural"));
    }
    let canvas = canvas_now()?;
    control(
        json!({"name":"publish_draft","args":{"operationID":host::protocol::uuid(),"expectedRevision":canvas["revision"],"draftID":args["draftID"],"version":args["version"],"review":review}}),
    )
}
fn script_file(args: Value) -> Result<Value, Error> {
    let script = source_file(&args, 32000)?;
    let canvas = canvas_now()?;
    let id = args["componentID"]
        .as_str()
        .or(canvas["focusedID"].as_str())
        .ok_or_else(|| Error::message("no_active_component"))?;
    control(
        json!({"name":"execute_script","args":{"operationID":host::protocol::uuid(),"expectedRevision":canvas["revision"],"componentID":id,"script":script}}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn linux_x64_display_does_not_auto_select_branded_chrome() {
        assert!(prefer_managed_display_browser("linux", "x86_64"));
        assert!(!prefer_managed_display_browser("linux", "aarch64"));
        assert!(!prefer_managed_display_browser("macos", "aarch64"));
        assert!(!prefer_managed_display_browser("windows", "x86_64"));
    }

    #[test]
    fn worker_liveness_is_required_without_legacy_receiver_viewport() {
        for state in ["failed", "stopped", "stopping", "recovering", "starting"] {
            assert!(renderer_ready(&json!({"ok":true,"state":state,"display":null})).is_err());
        }
        for state in ["capturing", "streaming"] {
            assert!(renderer_ready(&json!({"ok":true,"state":state,"display":null})).is_ok());
            assert!(renderer_ready(&json!({"ok":false,"state":state,"display":null})).is_err());
        }
        assert!(renderer_ready(&Value::Null).is_err());
    }
    #[test]
    fn recovery_sessions_are_stable_and_fence_pairing_generation_and_origin() {
        let original =
            json!({"origin":"https://canvas.ardabot.ai","deviceID":"device-a","generation":1});
        let a = recovery_session(&original).unwrap();
        assert_eq!(a, recovery_session(&original).unwrap());
        host::session_id(&a).unwrap();
        let mut changed = original.clone();
        changed["generation"] = json!(2);
        assert_ne!(a, recovery_session(&changed).unwrap());
        changed = original.clone();
        changed["origin"] = json!("http://127.0.0.1:1234");
        assert_ne!(a, recovery_session(&changed).unwrap());
        changed = original.clone();
        changed["deviceID"] = json!("device-b");
        assert_ne!(a, recovery_session(&changed).unwrap());
    }
    #[test]
    fn direct_browser_preserves_upstream_global_flags_paths_and_stdin_commands() {
        let argv = [
            "--screen",
            "kitchen",
            "--",
            "--json",
            "--timeout",
            "60000",
            "screenshot",
            "shots/full page.png",
            "--full",
        ]
        .map(String::from);
        let (screen, command) = direct_browser_args(&argv).unwrap();
        assert_eq!(screen.as_deref(), Some("kitchen"));
        assert_eq!(command, argv[3..]);
        let argv = ["--", "eval", "--stdin"].map(String::from);
        assert_eq!(
            direct_browser_args(&argv).unwrap().1,
            vec!["eval", "--stdin"]
        );
        assert!(direct_browser_args(&["--".into()]).is_err());
    }
    #[test]
    fn screen_profiles_are_independent_and_cannot_escape() {
        let base = Path::new("/tmp/nova-test");
        assert_ne!(
            profile_directory(base, "kitchen").unwrap(),
            profile_directory(base, "studio").unwrap()
        );
        for name in ["", "../escape", "/tmp/escape", "a/b", "a\\b"] {
            assert!(profile_directory(base, name).is_err());
        }
    }
    #[test]
    fn pairing_codes_and_origins_are_scoped() {
        let c = format!("dsp_{}", "a".repeat(43));
        assert_eq!(
            code(&format!("https://nova.ardabot.ai/display/agent#{c}")).unwrap(),
            c
        );
        assert!(code("canvas-code").is_err());
        assert!(origin("https://evil.test/path").is_err());
        assert!(origin("https://user:password@evil.test").is_err());
        assert!(origin("http://192.168.0.1").is_err());
        assert!(origin("http://127.0.0.1:3050").is_ok());
    }
}
