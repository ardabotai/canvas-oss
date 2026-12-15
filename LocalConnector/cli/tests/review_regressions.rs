//! PR 42 regressions through the real CLI/MCP dispatch, without receivers.
use serde_json::{json, Value};
use std::{
    io::Write,
    process::{Command, Stdio},
};

fn run(
    dir: &std::path::Path,
    command: &str,
    input: Value,
    sink: Option<&std::path::Path>,
) -> Value {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_nova-cast"));
    cmd.arg(command)
        .env("NOVA_LOCAL_STATE_DIR", dir)
        .env("NOVA_ORIGIN", "https://nova.ardabot.ai")
        .env_remove("NOVA_HOST_HELPER")
        .env_remove("NOVA_SINK")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(sink) = sink {
        cmd.env("NOVA_SINK", sink);
    }
    let mut child = cmd.spawn().unwrap();
    writeln!(child.stdin.take().unwrap(), "{input}").unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap()
}

#[cfg(unix)]
#[test]
fn probe_name_and_address_reach_sink_without_session() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let helper = dir.path().join("sink.sh");
    std::fs::write(
        &helper,
        r#"#!/bin/sh
[ "$1" = probe ] || exit 1
input=$(cat)
printf '{"ok":true,"state":"idle","received":%s}\n' "$input"
"#,
    )
    .unwrap();
    std::fs::set_permissions(&helper, std::fs::Permissions::from_mode(0o700)).unwrap();
    for args in [
        json!({"targetName":"Fixture TV"}),
        json!({"address":"192.168.1.9:8009"}),
    ] {
        let value = run(dir.path(), "probe", args.clone(), Some(&helper));
        assert_eq!(value["received"], args);
        assert_eq!(value["state"], "idle");
    }
}

#[test]
fn mcp_dispatch_preserves_detailed_host_timeout() {
    let dir = tempfile::tempdir().unwrap();
    let location = nova_cast::host::protocol::paths_in(dir.path(), "fixture").unwrap();
    nova_cast::host::protocol::private_directory(&location.dir).unwrap();
    nova_cast::host::protocol::write_last_status(
        &location,
        &json!({
            "ok":false,"state":"failed","error":"host_worker_timeout",
            "reason":"appliance_page_never_loaded","timedOut":"chrome_debug_pipe",
            "recoveryAttempts":1,"videoCaptured":0,"audioCaptured":0,"zeroFrames":true
        }),
    )
    .unwrap();
    let response = run(
        dir.path(),
        "mcp",
        json!({
            "jsonrpc":"2.0","id":1,"method":"tools/call","params":{
                "name":"sink_start","arguments":{
                    "sessionID":"fixture","targetID":"00000000-0000-0000-0000-000000000001"
                }
            }
        }),
        None,
    );
    assert_eq!(response["result"]["isError"], true);
    let error: Value =
        serde_json::from_str(response["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(error["error"], "host_worker_timeout");
    assert_eq!(error["reason"], "appliance_page_never_loaded");
    assert_eq!(error["timedOut"], "chrome_debug_pipe");
    assert_eq!(error["recoveryAttempts"], 1);
    assert_eq!(error["videoCaptured"], 0);
    assert_eq!(error["audioCaptured"], 0);
    assert_eq!(error["zeroFrames"], true);
}
