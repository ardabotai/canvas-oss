//! Bounded helper execution. Only children created here may be signalled.
use crate::Error;
use serde_json::Value;
use std::{
    io::{Read, Write},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

pub fn bounded_read(mut reader: impl Read, limit: usize) -> std::io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    reader
        .by_ref()
        .take((limit + 1) as u64)
        .read_to_end(&mut bytes)?;
    if bytes.len() > limit {
        return Err(std::io::Error::other("helper_output_too_large"));
    }
    Ok(bytes)
}

pub fn run(mut command: Command, input: &Value, timeout: Duration) -> Result<Value, Error> {
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|_| Error::message("streaming_runtime_unavailable"))?;
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    let out = thread::spawn(move || bounded_read(stdout, 2_200_000));
    let err = thread::spawn(move || bounded_read(stderr, 200_000));
    if child
        .stdin
        .take()
        .unwrap()
        .write_all(input.to_string().as_bytes())
        .is_err()
    {
        let _ = child.kill();
        let _ = child.wait();
        return Err(Error::message("streaming_input_failed"));
    }
    let deadline = Instant::now() + timeout;
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err(Error::message("streaming_command_timeout"));
        }
        thread::sleep(Duration::from_millis(20));
    };
    let stdout = out
        .join()
        .map_err(|_| Error::message("streaming_output_failed"))??;
    let stderr = err
        .join()
        .map_err(|_| Error::message("streaming_output_failed"))??;
    let source = if stdout.is_empty() { &stderr } else { &stdout };
    let line = source
        .split(|c| *c == b'\n')
        .find(|s| !s.is_empty())
        .ok_or_else(|| Error::message("streaming_command_failed"))?;
    let mut payload: Value =
        serde_json::from_slice(line).map_err(|_| Error::message("streaming_command_failed"))?;
    if !payload.is_object() {
        return Err(Error::message("invalid_helper_reply"));
    }
    if !status.success() && payload["ok"] != false {
        payload["ok"] = false.into();
        payload["error"] = "streaming_command_failed".into();
    }
    Ok(payload)
}
