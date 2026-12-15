//! Private host-seat IPC. Product path is the native binary only.
use crate::{host, store::Store, Error};
use serde_json::{json, Value};
use std::{
    io::{Read, Write},
    net::Shutdown,
    path::Path,
    time::{Duration, Instant},
};

pub fn session_id(id: &str) -> Result<(), Error> {
    if id.is_empty()
        || id.len() > 32
        || !id.bytes().next().unwrap().is_ascii_lowercase()
            && !id.bytes().next().unwrap().is_ascii_digit()
        || !id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
    {
        return Err(Error::message("invalid_session_id"));
    }
    Ok(())
}

pub fn request(root: &Path, session: &str, mut payload: Value) -> Result<Value, Error> {
    session_id(session)?;
    let screenshot = payload["command"] == "canvas" && payload["name"] == "screenshot_draft";
    let mutation = payload["command"] == "input"
        || (payload["command"] == "canvas"
            && ![
                "get_canvas",
                "read_component",
                "read_draft",
                "screenshot_draft",
                "get_console",
                "get_operation",
            ]
            .contains(&payload["name"].as_str().unwrap_or("")));
    payload["sessionID"] = json!(session);
    let location = host::protocol::paths_in(root, session)?;
    let transport = || -> Result<Value, Error> {
        let mut socket = host::ipc::IpcStream::connect(&location)
            .map_err(|_| Error::message("host_seat_unavailable"))?;
        socket.set_write_timeout(Some(Duration::from_secs(45)))?;
        socket.write_all(format!("{payload}\n").as_bytes())?;
        // A fast peer may already have closed its write half. Reading its
        // buffered reply remains valid even when shutdown reports ENOTCONN.
        let _ = socket.shutdown(Shutdown::Write);
        let deadline = Instant::now() + Duration::from_secs(45);
        let mut bytes = Vec::new();
        let max = if screenshot { 6_500_000 } else { 2_200_000 };
        loop {
            wait_readable(&socket, deadline)?;
            let mut buf = [0u8; 8192];
            let n = socket.read(&mut buf)?;
            if n == 0 {
                break;
            }
            bytes.extend_from_slice(&buf[..n]);
            if bytes.len() > max {
                return Err(Error::message("invalid_host_reply"));
            }
        }
        serde_json::from_slice(&bytes).map_err(|_| Error::message("invalid_host_reply"))
    };
    let reply = transport().map_err(|_| {
        Error::message(if mutation {
            "unknown_outcome"
        } else {
            "host_seat_unavailable"
        })
    })?;
    if reply["ok"] != true {
        return Err(Error::message(safe_error(
            reply["error"].as_str().unwrap_or("host_seat_unavailable"),
        )));
    }
    Ok(reply["result"].clone())
}

pub fn safe_error(message: &str) -> String {
    if (2..=64).contains(&message.len())
        && message
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
    {
        message.to_owned()
    } else {
        "host_operation_failed".into()
    }
}

pub fn screens(store: &Store, session: &str) -> Vec<(String, Value)> {
    store
        .screens()
        .iter()
        .filter(|(id, s)| {
            crate::schema::is_stream_screen_id(id) && s["hostBinding"]["sessionID"] == session
        })
        .map(|(id, s)| (id.clone(), s.clone()))
        .collect()
}
pub fn public(binding: &Value) -> Value {
    let mut b = binding.clone();
    if let Some(obj) = b.as_object_mut() {
        obj.remove("capability");
    }
    b
}
pub fn bind(store: &mut Store, session: &str) -> Result<Value, Error> {
    let existing = screens(store, session).into_iter().next();
    let mut input = json!({"command":"bind"});
    if let Some((id, _)) = &existing {
        input["screenID"] = json!(id);
    }
    let binding = request(store.path.parent().unwrap(), session, input)?;
    let id = binding["screenID"]
        .as_str()
        .filter(|id| crate::schema::is_stream_screen_id(id))
        .ok_or_else(|| Error::message("invalid_host_binding"))?
        .to_owned();
    if binding["sessionID"] != session
        || !binding["capability"].is_string()
        || !binding["hostGeneration"].is_string()
        || !binding["canvasID"].is_string()
    {
        return Err(Error::message("invalid_host_binding"));
    }
    if existing
        .as_ref()
        .is_some_and(|(previous, _)| *previous != id)
    {
        return Err(Error::message("wrong_host_binding"));
    }
    let name = existing
        .map(|(_, s)| s["name"].clone())
        .unwrap_or_else(|| json!(format!("Streaming {session}")));
    // Discovery aliases remain addressable, but never nominate a seat ID.
    // Refresh them with the canonical binding during generation recovery.
    store.screens_mut()?.retain(|key, screen| {
        screen["hostBinding"]["sessionID"] != session
            || key == &id
            || !crate::schema::is_stream_screen_id(key)
    });
    for screen in store.screens_mut()?.values_mut() {
        if screen["hostBinding"]["sessionID"] == session {
            screen["hostBinding"] = binding.clone();
        }
    }
    store
        .screens_mut()?
        .insert(id, json!({"name":name,"hostBinding":binding}));
    store.save()?;
    Ok(public(&binding))
}
pub fn action(store: &Store, command: &str, mut args: Value) -> Result<Value, Error> {
    let session = args["sessionID"].as_str().unwrap_or("").to_owned();
    let id = args["screenID"].as_str().unwrap_or("");
    let binding = &store.value["screens"][id]["hostBinding"];
    if binding.is_null() || binding["sessionID"] != session {
        return Err(Error::message("wrong_host_binding"));
    }
    if binding["hostGeneration"] != args["hostGeneration"]
        || binding["canvasID"] != args["canvasID"]
    {
        return Err(Error::message("stale_host_generation"));
    }
    args["capability"] = binding["capability"].clone();
    args["command"] = json!(command);
    request(store.path.parent().unwrap(), &session, args)
}

/// Use poll rather than changing SO_RCVTIMEO after each chunk: Darwin can
/// return EINVAL for setsockopt after a fast peer has already sent FIN, even
/// though a complete reply remains buffered. Preserve one absolute deadline.
pub fn wait_readable(socket: &host::ipc::IpcStream, deadline: Instant) -> Result<(), Error> {
    socket.wait_readable(deadline)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::ipc::IpcStream;
    use std::net::Shutdown;

    #[test]
    fn recovery_bind_prefers_stream_id_and_refreshes_discovery_alias() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = Store::open(dir.path()).unwrap();
        let alias = "00000000-0000-0000-0000-000000000001";
        let stream = "stream-00000000-0000-0000-0000-000000000001";
        let old = json!({"screenID":stream,"sessionID":"test","hostGeneration":"old","canvasID":"canvas","capability":"old-cap"});
        store.value["screens"][alias] = json!({"name":"TV", "hostBinding":old});
        store.value["screens"][stream] = json!({"name":"TV", "hostBinding":old});
        assert_eq!(screens(&store, "test")[0].0, stream);
        let mut fresh = old.clone();
        fresh["hostGeneration"] = json!("new");
        fresh["capability"] = json!("new-cap");
        let location = host::protocol::paths_in(dir.path(), "test").unwrap();
        host::protocol::private_directory(&location.dir).unwrap();
        let listener = host::ipc::IpcListener::bind(&location).unwrap();
        let reply = fresh.clone();
        let peer = std::thread::spawn(move || {
            use std::io::{BufRead, BufReader};
            let mut reader = BufReader::new(listener.accept().unwrap());
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            let request: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(request["command"], "bind");
            assert_eq!(request["screenID"], stream);
            writeln!(reader.get_mut(), "{}", json!({"ok":true,"result":reply})).unwrap();
        });
        let result = bind(&mut store, "test").unwrap();
        peer.join().unwrap();
        assert_eq!(result["screenID"], stream);
        assert_eq!(store.value["screens"][alias]["hostBinding"], fresh);
        assert_eq!(screens(&store, "test").len(), 1);
    }

    #[test]
    fn fast_peer_fin_keeps_buffered_reply_readable() {
        for _ in 0..100 {
            let (mut sender, mut reader) = IpcStream::pair().unwrap();
            sender.write_all(b"{}\n").unwrap();
            sender.shutdown(Shutdown::Write).unwrap();
            drop(sender);
            wait_readable(&reader, Instant::now() + Duration::from_secs(1)).unwrap();
            let mut buf = [0; 16];
            assert_eq!(reader.read(&mut buf).unwrap(), 3);
            wait_readable(&reader, Instant::now() + Duration::from_secs(1)).unwrap();
            assert_eq!(reader.read(&mut buf).unwrap(), 0);
        }
    }
    #[test]
    fn absolute_read_deadline_expires_without_peer_output() {
        let (_sender, mut reader) = IpcStream::pair().unwrap();
        let started = Instant::now();
        // Unix waits in poll; Windows arms SO_RCVTIMEO for the next read.
        // Exercise the same wait/read sequence as request() on both transports.
        let result = wait_readable(&reader, started + Duration::from_millis(10))
            .and_then(|()| reader.read(&mut [0u8; 1]).map_err(Error::from));
        assert!(result.is_err());
        assert!(started.elapsed() < Duration::from_secs(1));
    }
}
