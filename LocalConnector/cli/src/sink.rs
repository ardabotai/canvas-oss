//! Background sink supervisor. Persists terminal cleanup after the CLI exits;
//! never signals a PID read from disk or bypasses the sink's idle/owner checks.
use crate::{osutil, process, seat, store::default_state_dir, Error};
use serde_json::{json, Value};
use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

/// Spawn the folded sink. `NOVA_SINK` remains a test/fake override; production
/// re-enters this same nova-cast binary through `__sink_run`.
pub fn command() -> Result<Command, Error> {
    if let Some(path) = std::env::var_os("NOVA_SINK") {
        let path = PathBuf::from(path);
        return if path.is_file() {
            Ok(Command::new(path))
        } else {
            Err(Error::message(
                "NOVA_SINK does not point to an existing sink executable.",
            ))
        };
    }
    let mut cmd = Command::new(std::env::current_exe()?);
    cmd.arg("__sink_run");
    Ok(cmd)
}
pub fn run(name: &str, args: &Value) -> Result<Value, Error> {
    let mut cmd = command()?;
    cmd.arg(name);
    process::run(cmd, args, Duration::from_secs(20))
}
pub fn private_dir(path: &Path) -> Result<(), Error> {
    osutil::create_private_dir(path).map_err(|_| Error::message("unsafe_session_directory"))
}
pub fn directory(root: &Path, session: &str) -> Result<PathBuf, Error> {
    seat::session_id(session)?;
    let path = root.join("cast-sink").join(session);
    private_dir(&path)?;
    Ok(path)
}
pub fn write_json(path: &Path, value: &Value) -> Result<(), Error> {
    osutil::write_private(path, value.to_string().as_bytes())
        .map_err(|_| Error::message("unsafe_session_directory"))
}
pub fn terminal(root: &Path, session: &str) -> Option<Value> {
    let path = directory(root, session).ok()?.join("mcp.terminal.json");
    serde_json::from_slice(&fs::read(path).ok()?).ok()
}
pub fn launch(root: &Path, session: &str) -> Option<Value> {
    let path = directory(root, session).ok()?.join("mcp.launch.json");
    let value: Value = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
    (value["sessionID"] == session).then_some(value)
}
pub fn remember(root: &Path, session: &str, input: &Value) -> Result<(), Error> {
    let mut value = json!({"sessionID":session,"wanted":input["wanted"] != false,"dryRun":input["dryRun"] == true});
    for key in ["targetID", "targetName", "address"] {
        if let Some(v) = input.get(key) {
            value[key] = v.clone();
        }
    }
    write_json(&directory(root, session)?.join("mcp.launch.json"), &value)
}
pub fn wanted(root: &Path, session: &str, wanted: bool) -> Result<(), Error> {
    if let Some(mut value) = launch(root, session) {
        value["wanted"] = json!(wanted);
        remember(root, session, &value)?;
    }
    Ok(())
}
fn pid_alive(path: &Path) -> bool {
    let pid = fs::read_to_string(path)
        .ok()
        .and_then(|s| s.trim().parse::<u32>().ok())
        .filter(|p| *p > 0);
    pid.is_some_and(osutil::pid_alive)
}
pub fn is_running(root: &Path, session: &str) -> Result<bool, Error> {
    Ok(pid_alive(&directory(root, session)?.join("mcp.pid")))
}
fn with_terminal(session: &str, terminal: Value) -> Value {
    let mut result = json!({"ok":terminal["ok"],"sessionID":session,"state": if terminal["ok"] == true { "stopped" } else { "failed" },"terminal":terminal});
    if let Some(fields) = terminal["final"].as_object() {
        result.as_object_mut().unwrap().extend(fields.clone());
    }
    result
}
pub fn status(root: &Path, session: &str) -> Result<Value, Error> {
    let retained = terminal(root, session);
    match run("status", &json!({"sessionID":session})) {
        Ok(mut value) => {
            if let Some(t) = retained {
                if value["state"].is_null() || value["state"] == "inactive" {
                    return Ok(with_terminal(session, t));
                }
                value["terminal"] = t;
            }
            Ok(value)
        }
        Err(e) => retained.map(|t| with_terminal(session, t)).ok_or(e),
    }
}
pub fn stop(root: &Path, session: &str) -> Result<Value, Error> {
    let acknowledged = match run("stop", &json!({"sessionID":session})) {
        Ok(v) => v,
        Err(e) => {
            return terminal(root, session)
                .map(|t| with_terminal(session, t))
                .ok_or(e)
        }
    };
    let deadline = Instant::now() + Duration::from_secs(8);
    loop {
        if let Some(t) = terminal(root, session).filter(|_| {
            !pid_alive(&root.join("cast-sink").join(session).join("mcp.pid"))
                || Instant::now() >= deadline
        }) {
            let mut value = with_terminal(session, t);
            value["acknowledged"] = acknowledged;
            return Ok(value);
        }
        if Instant::now() >= deadline || !pid_alive(&directory(root, session)?.join("mcp.pid")) {
            break;
        }
        thread::sleep(Duration::from_millis(100));
    }
    // Do not remove a live supervisor's PID on a stop timeout.
    Ok(acknowledged)
}
pub fn start(root: &Path, input: &Value) -> Result<Value, Error> {
    let session = input["sessionID"]
        .as_str()
        .ok_or_else(|| Error::message("invalid_session_id"))?;
    let dir = directory(root, session)?;
    if pid_alive(&dir.join("mcp.pid")) {
        return Err(Error::message("sink_already_running"));
    }
    // A separate Rust process owns stdout/stderr and wait(), even for one-shot CLI.
    let mut command = Command::new(std::env::current_exe()?);
    command
        .arg("__sink_supervise")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    osutil::detach_command(&mut command);
    let mut child = command.spawn()?;
    child
        .stdin
        .take()
        .unwrap()
        .write_all(input.to_string().as_bytes())?;
    let pid = child.id();
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        if child.try_wait()?.is_some() {
            let t = terminal(root, session).unwrap_or_default();
            return Err(Error::message(
                t["error"].as_str().unwrap_or("sink_start_exited"),
            ));
        }
        // Terminal from a previous run is ignored until this supervisor owns PID.
        if fs::read_to_string(dir.join("mcp.pid"))
            .ok()
            .is_some_and(|s| s == pid.to_string())
        {
            if let Ok(mut status) = run("status", &json!({"sessionID":session})) {
                if let Some(state) = status["state"].as_str() {
                    if status["ok"] == false || ["failed", "stopped"].contains(&state) {
                        thread::spawn(move || {
                            let _ = child.wait();
                        });
                        return Err(Error::message(
                            status["error"].as_str().unwrap_or("sink_start_exited"),
                        ));
                    }
                    if state != "inactive" {
                        status["started"] = true.into();
                        status["pid"] = pid.into();
                        // Reap this owned child without blocking a long-lived MCP.
                        thread::spawn(move || {
                            let _ = child.wait();
                        });
                        return Ok(status);
                    }
                }
            }
        }
        if Instant::now() >= deadline {
            thread::spawn(move || {
                let _ = child.wait();
            });
            return Ok(
                json!({"ok":true,"started":true,"sessionID":session,"state":"starting","pid":pid,"note":"Poll sink_status for admission and terminal cleanup."}),
            );
        }
        thread::sleep(Duration::from_millis(100));
    }
}

/// Internal detached process, reachable only with the same validated sink input.
pub fn supervise(input: Value) -> Result<(), Error> {
    let input = crate::contract::validate("sink_start", input)?;
    let session = input["sessionID"].as_str().unwrap();
    let dir = directory(&default_state_dir(), session)?;
    let lock = osutil::open_private_write(&dir.join("mcp.supervisor.lock"), false)?;
    if !osutil::try_exclusive_lock(&lock) || pid_alive(&dir.join("mcp.pid")) {
        return Err(Error::message("sink_already_running"));
    }
    let _ = fs::remove_file(dir.join("mcp.terminal.json"));
    let mut pidfile = osutil::open_private_write(&dir.join("mcp.pid"), false)?;
    write!(pidfile, "{}", std::process::id())?;
    let result = supervise_child(&input);
    let value = result.unwrap_or_else(
        |e| json!({"ok":false,"exitCode":1,"error":seat::safe_error(&e.to_string()),"final":null}),
    );
    let persisted = write_json(&dir.join("mcp.terminal.json"), &value);
    let _ = fs::remove_file(dir.join("mcp.pid"));
    persisted
}
fn supervise_child(input: &Value) -> Result<Value, Error> {
    let mut child = command()?
        .arg("start")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let stderr = child.stderr.take().unwrap();
    // Discard diagnostics; they must never become a persistent private-content log.
    let drain = thread::spawn(move || {
        let _ = std::io::copy(&mut BufReader::new(stderr), &mut std::io::sink());
    });
    let _ = child
        .stdin
        .take()
        .unwrap()
        .write_all(input.to_string().as_bytes());
    let mut reader = BufReader::new(child.stdout.take().unwrap());
    let mut final_record = Value::Null;
    let mut trailing = Value::Null;
    loop {
        let mut line = Vec::new();
        let n = reader.by_ref().take(512_001).read_until(b'\n', &mut line)?;
        if n == 0 {
            break;
        }
        if n > 512_000 {
            let _ = child.kill();
            break;
        }
        if let Ok(value) = serde_json::from_slice::<Value>(&line) {
            if ["state", "cleanup", "runOutcome"]
                .iter()
                .any(|k| value.get(k).is_some())
            {
                final_record = value.clone();
            }
            trailing = value;
        }
    }
    let status = child.wait()?;
    let _ = drain.join();
    if final_record.is_null() {
        final_record = trailing.clone();
    }
    let error = final_record
        .get("error")
        .or_else(|| trailing.get("error"))
        .cloned()
        .unwrap_or_else(|| {
            if status.success() {
                Value::Null
            } else {
                json!("sink_exited")
            }
        });
    let trailing_error = if trailing != final_record && trailing["ok"] == false {
        trailing["error"].clone()
    } else {
        Value::Null
    };
    let mut value = json!({"ok":status.success(),"exitCode":status.code().unwrap_or(1),"final":final_record,"trailingError":trailing_error,"error":error,"at":crate::connector::now_ms()});
    crate::secrets::redact(&mut value);
    Ok(value)
}
