use serde_json::{json, Value};

use crate::connector::{Connector, CANVAS_COMMANDS, LOCAL_COMMANDS};
use crate::error::Error;
use crate::schema::{require_confirmed, screen_id_from};

const UNKNOWN: &str = "Unknown command. Use discover, login, finish_login, connect_screen, forget_screen, list_screens, logout, host_*/probe/sink_* Cast Streaming tools, or a canvas tool.";

pub fn execute<H, C>(
    connector: &mut Connector<'_, H, C>,
    name: &str,
    args: Value,
) -> Result<Value, Error>
where
    H: crate::http::HttpClient,
    C: crate::connector::CastClient,
{
    execute_with_streaming(connector, name, args, crate::streaming::execute)
}

fn execute_with_streaming<H: crate::http::HttpClient, C: crate::connector::CastClient>(
    connector: &mut Connector<'_, H, C>,
    name: &str,
    args: Value,
    run: impl FnOnce(&mut crate::store::Store, &str, &str, Value) -> Result<Value, Error>,
) -> Result<Value, Error> {
    let args = crate::contract::validate(name, args)?;
    if crate::component_library::COMMANDS.contains(&name) {
        let id = screen_id_from(&args)?.to_ascii_lowercase();
        let namespace = format!("{}|{}", connector.origin, id);
        if name == "show_component" {
            // Do not send saved source to the legacy receiver-rendered path.
            if !connector
                .store
                .screens()
                .get(&id)
                .is_some_and(|s| s["hostBinding"].is_object())
            {
                return Err(Error::message("saved_component_requires_streaming_host"));
            }
            let request = crate::component_library::draft(connector.store, &namespace, &args)?;
            return connector.command(&id, "prepare_draft", request);
        }
        return crate::component_library::execute(connector.store, &namespace, name, args);
    }
    if crate::streaming::COMMANDS.contains(&name) {
        let args = if name == "probe" {
            args
        } else {
            crate::streaming::admit_device_session(args)?
        };
        let session = args["sessionID"].as_str().map(str::to_string);
        let result = run(connector.store, &connector.origin, name, args);
        if let Some(session) = session {
            // Only confirmed *host* termination drops supervision. Sink terminal
            // states (e.g. sink_status during recovery cleanup) must not cancel
            // the host watch — the MCP tick already keys off host.state.
            let host_terminal = matches!(name, "host_start" | "host_status")
                && result.as_ref().is_ok_and(|v| {
                    ["stopped", "stopping", "failed"].contains(&v["state"].as_str().unwrap_or(""))
                });
            if name == "host_stop" || host_terminal {
                connector.watched_sessions.remove(&session);
            } else if result.is_ok()
                && matches!(
                    name,
                    "host_start" | "host_status" | "sink_start" | "sink_status"
                )
            {
                connector.watched_sessions.insert(session);
            }
        }
        return result;
    }
    if name.is_empty() || (!LOCAL_COMMANDS.contains(&name) && !CANVAS_COMMANDS.contains(&name)) {
        return Err(Error::message(UNKNOWN));
    }
    match name {
        "discover" => connector.discover(),
        "list_screens" => Ok(connector.list()),
        "connect_screen" => {
            let id = screen_id_from(&args)?;
            require_confirmed(&args)?;
            connector.connect(&id, true)
        }
        "forget_screen" => {
            let id = screen_id_from(&args)?;
            connector.forget(&id, args["confirmed"] == true)
        }
        "reset_launch" => {
            let id = screen_id_from(&args)?;
            require_confirmed(&args).map_err(|_| {
                Error::message("Only an explicitly confirmed unknown launch can be reset.")
            })?;
            connector.reset(&id, true)
        }
        "name_screen" => {
            let id = screen_id_from(&args)?;
            let name = args.get("name").and_then(Value::as_str).ok_or_else(|| {
                Error::message("Use a screen name of 1–100 printable characters.")
            })?;
            connector.rename(&id, name)
        }
        "login" => connector.login(),
        "finish_login" => connector.finish_login(),
        "logout" => connector.logout(),
        other if CANVAS_COMMANDS.contains(&other) => {
            let id = screen_id_from(&args)?;
            connector.command(&id, other, args)
        }
        _ => Err(Error::message(UNKNOWN)),
    }
}

pub fn read_stdin(limit: usize) -> Result<Value, Error> {
    use std::io::Read;
    if atty() {
        return Ok(json!({}));
    }
    let mut buf = Vec::new();
    std::io::stdin()
        .lock()
        .take((limit + 1) as u64)
        .read_to_end(&mut buf)?;
    if buf.len() > limit {
        return Err(Error::message("Input too large."));
    }
    let text = String::from_utf8_lossy(&buf);
    let trimmed = text.trim();
    if trimmed.is_empty() {
        Ok(json!({}))
    } else {
        serde_json::from_str(trimmed).map_err(|_| Error::message("Invalid JSON input."))
    }
}

fn atty() -> bool {
    crate::osutil::stdin_is_tty()
}

#[cfg(test)]
mod tests {
    use super::*;

    struct NoServices;
    impl crate::http::HttpClient for NoServices {
        fn post_json(&self, _: &str, _: Value, _: Option<&str>) -> Result<Value, Error> {
            panic!("unexpected HTTP")
        }
    }
    impl crate::connector::CastClient for NoServices {
        fn discover(&self) -> Result<Vec<crate::cast::CastDevice>, Error> {
            panic!("unexpected discovery")
        }
        fn verify(&self, _: &crate::cast::CastDevice, _: &str) -> Result<(), Error> {
            panic!("unexpected receiver verification")
        }
        fn launch(
            &self,
            _: &crate::cast::CastDevice,
            _: &str,
            _: &str,
        ) -> Result<crate::cast::LaunchSession, Error> {
            panic!("unexpected launch")
        }
    }

    #[test]
    fn probe_selectors_bypass_session_admission_but_host_commands_do_not() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = crate::store::Store::open(dir.path()).unwrap();
        let mut connector = Connector::new(
            &mut store,
            "https://nova.ardabot.ai",
            NoServices,
            NoServices,
        )
        .unwrap();
        for args in [
            json!({"targetName":"Fixture TV"}),
            json!({"address":"192.168.1.9:8009"}),
        ] {
            let expected = args.clone();
            let result =
                execute_with_streaming(&mut connector, "probe", args, |_, _, name, admitted| {
                    assert_eq!(name, "probe");
                    assert_eq!(admitted, expected);
                    assert!(admitted.get("sessionID").is_none());
                    Ok(json!({"ok":true,"state":"idle"}))
                })
                .unwrap();
            assert_eq!(result["state"], "idle");
        }
        assert!(connector.watched_sessions.is_empty());
        let error =
            execute_with_streaming(&mut connector, "host_status", json!({}), |_, _, _, _| {
                panic!("host_status must still require a session")
            })
            .unwrap_err();
        assert!(!error.to_string().is_empty());
    }

    #[test]
    fn forget_removes_only_the_confirmed_screen_without_services() {
        let dir = tempfile::tempdir().unwrap();
        let (mut store, _lock) = crate::store::Store::open_locked(dir.path()).unwrap();
        let id = "00000000-0000-0000-0000-000000000001";
        store.value = json!({
            "screens": {id: {"token":"private-token","pair":"private-pair","claimKey":"private-key","unknownLaunch":true,"hostBinding":{"sessionID":"forgotten-session"}}, "other": {"token":"other-token"}},
            "authorization": {"token":"account-token"},
            "discovery": {"at":123,"devices":[]},
            "custom": {"keep":true},
            "origin": "https://nova.ardabot.ai"
        });
        store.save().unwrap();
        let before = store.value.clone();
        let mut c = Connector::new(
            &mut store,
            "https://nova.ardabot.ai",
            NoServices,
            NoServices,
        )
        .unwrap();
        c.watched_sessions.insert("forgotten-session".into());
        c.watched_sessions.insert("other-session".into());
        for args in [
            json!({"screenID":id}),
            json!({"screenID":id,"confirmed":false}),
        ] {
            assert!(execute(&mut c, "forget_screen", args).is_err());
            assert_eq!(c.store.value, before);
            assert_eq!(crate::store::Store::open(dir.path()).unwrap().value, before);
        }
        let path = c.store.path.clone();
        c.store.path = dir.path().join("missing").join("state.json");
        assert!(execute(
            &mut c,
            "forget_screen",
            json!({"screenID":id,"confirmed":true})
        )
        .is_err());
        assert_eq!(c.store.value, before);
        assert!(c.watched_sessions.contains("forgotten-session"));
        assert_eq!(crate::store::Store::open(dir.path()).unwrap().value, before);
        c.store.path = path;
        let result = execute(
            &mut c,
            "forget_screen",
            json!({"screenID":id,"confirmed":true}),
        )
        .unwrap();
        assert_eq!(result, json!({"screenID":id,"forgotten":true}));
        assert!(!c.watched_sessions.contains("forgotten-session"));
        assert!(c.watched_sessions.contains("other-session"));
        let mut expected = before;
        expected["screens"].as_object_mut().unwrap().remove(id);
        assert_eq!(
            crate::store::Store::open(dir.path()).unwrap().value,
            expected
        );
        assert_eq!(
            execute(
                &mut c,
                "forget_screen",
                json!({"screenID":id,"confirmed":true})
            )
            .unwrap()["forgotten"],
            false
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(&c.store.path)
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o600
            );
        }
    }

    #[test]
    fn unknown_command_matches_node() {
        // Type-level check: message constant is stable for agents.
        assert!(UNKNOWN.contains("discover"));
        assert!(UNKNOWN.contains("connect_screen"));
    }
}
