use std::process::{Command, Stdio};

use serde_json::{json, Value};

fn bin() -> Command {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_nova-cast"));
    cmd.env("NOVA_ORIGIN", "https://nova.ardabot.ai");
    cmd.stdin(Stdio::null());
    cmd
}

#[test]
fn list_screens_returns_empty_json() {
    let dir = tempfile::tempdir().unwrap();
    let output = bin()
        .env("NOVA_LOCAL_STATE_DIR", dir.path())
        .arg("list_screens")
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let value: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(value["screens"], json!([]));
    assert!(!value.to_string().contains("token"));
}

#[test]
fn connect_screen_accepts_cast_hex_ids_and_requires_confirmation() {
    let dir = tempfile::tempdir().unwrap();
    let ultra = "11111111-2222-f333-a444-555555555555";
    let output = Command::new(env!("CARGO_BIN_EXE_nova-cast"))
        .env("NOVA_ORIGIN", "https://nova.ardabot.ai")
        .env("NOVA_LOCAL_STATE_DIR", dir.path())
        .arg("connect_screen")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    // confirmed missing → schema error, not RFC uuid rejection
    let mut child = output;
    use std::io::Write;
    child
        .stdin
        .as_mut()
        .unwrap()
        .write_all(format!(r#"{{"screenID":"{ultra}","confirmed":false}}"#).as_bytes())
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(!output.status.success());
    let value: Value = serde_json::from_slice(&output.stdout).unwrap();
    let error = value["error"].as_str().unwrap_or("");
    assert!(
        error.contains("select and approve") || error.contains("Discovery expired"),
        "{error}"
    );
    assert!(
        !error.to_ascii_lowercase().contains("invalid uuid"),
        "{error}"
    );
}

#[test]
fn unknown_command_matches_node_contract() {
    let dir = tempfile::tempdir().unwrap();
    let output = bin()
        .env("NOVA_LOCAL_STATE_DIR", dir.path())
        .arg("not_a_tool")
        .output()
        .unwrap();
    assert!(!output.status.success());
    let value: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(value["ok"], false);
    assert!(value["error"]
        .as_str()
        .unwrap()
        .contains("discover, login, finish_login, connect_screen"));
}

#[test]
fn help_documents_live_binary_output_without_requiring_a_helper() {
    let output = bin().arg("--help").output().unwrap();
    assert!(output.status.success());
    let text = String::from_utf8(output.stdout).unwrap();
    assert!(text.contains("host_stream"));
    assert!(text.contains("Binary live WebM"));
    assert!(text.contains("cast-sink/README.md"));
    assert!(text.contains("Node and npm are not required"));
    assert!(text.contains("nova-cast 0.4.0"));
    assert!(text.contains("NOVA_HOST_CHROME"));
    assert!(text.contains("cli.mjs"));
    assert!(!text.to_ascii_lowercase().contains("npm ci"));
}

#[test]
fn missing_stream_helper_never_corrupts_binary_stdout_with_json() {
    let dir = tempfile::tempdir().unwrap();
    let output = bin()
        .arg("host_stream")
        .env("NOVA_HOST_HELPER", dir.path().join("missing.mjs"))
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    let error: Value = serde_json::from_slice(&output.stderr).unwrap();
    assert_eq!(error["ok"], false);
}

#[test]
fn binary_stream_replaces_wrapper_so_consumer_signals_reach_the_helper() {
    use std::io::{BufRead, BufReader};
    let dir = tempfile::tempdir().unwrap();
    let helper = dir.path().join("helper.sh");
    std::fs::write(&helper, "#!/bin/sh\necho $$\nexec sleep 30\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&helper, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let mut child = bin()
        .arg("host_stream")
        .env("NOVA_HOST_HELPER", helper)
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut line = String::new();
    BufReader::new(child.stdout.take().unwrap())
        .read_line(&mut line)
        .unwrap();
    let helper_pid: u32 = line.trim().parse().unwrap();
    let expected_pid = child.id();
    unsafe {
        libc::kill(expected_pid as i32, libc::SIGTERM);
    }
    child.wait().unwrap();
    assert_eq!(helper_pid, expected_pid);
}

#[test]
fn forget_screen_respects_confirmation_lock_and_private_state() {
    use std::io::Write;
    let dir = tempfile::tempdir().unwrap();
    let id = "00000000-0000-0000-0000-000000000001";
    let path = dir.path().join("state.json");
    let before = json!({"screens":{id:{"token":"saved-token"},"other":{"token":"other-token"}},"authorization":{"token":"account-token"},"origin":"https://nova.ardabot.ai"});
    std::fs::write(&path, before.to_string()).unwrap();
    let invoke = |args: Value| {
        let mut child = bin()
            .arg("forget_screen")
            .env("NOVA_LOCAL_STATE_DIR", dir.path())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(args.to_string().as_bytes())
            .unwrap();
        child.wait_with_output().unwrap()
    };
    for args in [
        json!({"screenID":id}),
        json!({"screenID":id,"confirmed":false}),
    ] {
        assert!(!invoke(args).status.success());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), before.to_string());
    }
    let lock = nova_cast::store::Lock::acquire(&path).unwrap();
    assert!(!invoke(json!({"screenID":id,"confirmed":true}))
        .status
        .success());
    assert_eq!(std::fs::read_to_string(&path).unwrap(), before.to_string());
    drop(lock);
    let output = invoke(json!({"screenID":id,"confirmed":true}));
    assert!(output.status.success());
    let response: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(response["forgotten"], true);
    assert!(!response.to_string().contains("token"));
    let mut expected = before;
    expected["screens"].as_object_mut().unwrap().remove(id);
    assert_eq!(
        serde_json::from_str::<Value>(&std::fs::read_to_string(&path).unwrap()).unwrap(),
        expected
    );
    assert!(!dir.path().join("state.json.lock").exists());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
}
