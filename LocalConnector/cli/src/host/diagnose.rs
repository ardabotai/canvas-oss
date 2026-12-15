//! Host start/recovery diagnosis. Keep error *codes* stable and attach a
//! visible reason so a worker that never paints cannot fail silently.
use crate::Error;
use serde_json::{json, Value};

pub const APPLIANCE_PAGE_NEVER_LOADED: &str = "appliance_page_never_loaded";
pub const CAPTURE_TARGET_MISMATCH: &str = "capture_target_mismatch";
pub const HOST_START_TIMEOUT: &str = "host_start_timeout";
pub const HOST_WORKER_TIMEOUT: &str = "host_worker_timeout";
pub const CHROME_DEBUG_PIPE_TIMEOUT: &str = "chrome_debug_pipe_timeout";
pub const EXTENSION_READY_TIMEOUT: &str = "extension_ready_timeout";

pub const TIMED_OUT_CHROME_DEBUG_PIPE: &str = "chrome_debug_pipe";
pub const TIMED_OUT_APPLIANCE_NAVIGATION: &str = "appliance_navigation";
pub const TIMED_OUT_WORKER_READY: &str = "worker_ready";
pub const TIMED_OUT_EXTENSION_READY: &str = "extension_ready";
pub const TIMED_OUT_CAPTURE_FRAMES: &str = "capture_frames";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Diagnosis {
    pub error: String,
    pub reason: String,
    pub timed_out: Option<String>,
    pub recoverable: bool,
}

pub fn diagnose(error: &str, extra: Option<&Value>, frames_seen: bool) -> Diagnosis {
    let extra_reason = extra.and_then(|v| v["reason"].as_str()).unwrap_or("");
    let extra_timeout = extra
        .and_then(|v| v["timedOut"].as_str())
        .map(str::to_owned);
    if error == APPLIANCE_PAGE_NEVER_LOADED || extra_reason == APPLIANCE_PAGE_NEVER_LOADED {
        let timed_out = extra_timeout.or_else(|| {
            Some(
                if error == HOST_WORKER_TIMEOUT || error == CHROME_DEBUG_PIPE_TIMEOUT {
                    TIMED_OUT_CHROME_DEBUG_PIPE
                } else if error == EXTENSION_READY_TIMEOUT {
                    TIMED_OUT_EXTENSION_READY
                } else {
                    TIMED_OUT_APPLIANCE_NAVIGATION
                }
                .to_owned(),
            )
        });
        return Diagnosis {
            error: if error == HOST_WORKER_TIMEOUT || error == HOST_START_TIMEOUT {
                error.to_owned()
            } else {
                APPLIANCE_PAGE_NEVER_LOADED.to_owned()
            },
            reason: APPLIANCE_PAGE_NEVER_LOADED.to_owned(),
            timed_out,
            // Relaunching Chrome cannot load a page that never started unless
            // the debug pipe wedged before navigation had a chance.
            recoverable: error == HOST_WORKER_TIMEOUT || error == CHROME_DEBUG_PIPE_TIMEOUT,
        };
    }
    if error == CAPTURE_TARGET_MISMATCH {
        return Diagnosis {
            error: CAPTURE_TARGET_MISMATCH.to_owned(),
            reason: CAPTURE_TARGET_MISMATCH.to_owned(),
            timed_out: extra_timeout,
            recoverable: false,
        };
    }
    if matches!(
        error,
        HOST_WORKER_TIMEOUT | CHROME_DEBUG_PIPE_TIMEOUT | EXTENSION_READY_TIMEOUT
    ) && !frames_seen
    {
        return Diagnosis {
            error: if matches!(error, EXTENSION_READY_TIMEOUT | CHROME_DEBUG_PIPE_TIMEOUT) {
                HOST_WORKER_TIMEOUT.to_owned()
            } else {
                error.to_owned()
            },
            reason: APPLIANCE_PAGE_NEVER_LOADED.to_owned(),
            timed_out: extra_timeout.or(Some(
                if error == EXTENSION_READY_TIMEOUT {
                    TIMED_OUT_EXTENSION_READY
                } else {
                    TIMED_OUT_CHROME_DEBUG_PIPE
                }
                .to_owned(),
            )),
            recoverable: error != EXTENSION_READY_TIMEOUT,
        };
    }
    let recoverable = matches!(
        error,
        "capture_stalled"
            | "capture_failed"
            | "capture_target_lost"
            | "capture_track_failed"
            | "capture_pipe_closed"
            | "capture_encoder_failed"
            | "capture_backpressure"
            | HOST_WORKER_TIMEOUT
            | CHROME_DEBUG_PIPE_TIMEOUT
    );
    Diagnosis {
        error: crate::host::safe_error(error),
        reason: if extra_reason.is_empty() {
            error.to_owned()
        } else {
            extra_reason.to_owned()
        },
        timed_out: extra_timeout
            .or_else(|| (error == "capture_stalled").then(|| TIMED_OUT_CAPTURE_FRAMES.to_owned())),
        recoverable,
    }
}

pub fn should_retry(diagnosis: &Diagnosis, attempt: usize) -> bool {
    if !diagnosis.recoverable {
        return false;
    }
    if diagnosis.reason == APPLIANCE_PAGE_NEVER_LOADED {
        // One relaunch only: a wedged debug pipe may recover. Navigation that
        // never started must not spin Chrome every ~20s.
        return attempt < 1;
    }
    attempt < 2
}

pub fn apply_to_status(status: &mut Value, diagnosis: &Diagnosis, attempt: usize) {
    status["ok"] = json!(false);
    status["error"] = json!(diagnosis.error);
    status["reason"] = json!(diagnosis.reason);
    if let Some(timed_out) = &diagnosis.timed_out {
        status["timedOut"] = json!(timed_out);
    }
    status["recoveryAttempts"] = json!(attempt);
    let video = status["videoCaptured"].as_u64().unwrap_or(0);
    let audio = status["audioCaptured"].as_u64().unwrap_or(0);
    status["zeroFrames"] = json!(video == 0 && audio == 0);
    status["state"] = json!(if should_retry(diagnosis, attempt) {
        "recovering"
    } else {
        "failed"
    });
}

pub fn error_from_status(status: &Value, fallback: &str) -> Error {
    let error = status["error"].as_str().unwrap_or(fallback);
    Error::detailed(error, status.clone())
}

pub fn error_from_start_timeout(status: &Value) -> Error {
    let reason = status["reason"].as_str().unwrap_or("");
    let existing = status["error"].as_str().unwrap_or("");
    let error = if reason == APPLIANCE_PAGE_NEVER_LOADED || existing == APPLIANCE_PAGE_NEVER_LOADED
    {
        if existing == HOST_WORKER_TIMEOUT {
            HOST_START_TIMEOUT
        } else {
            APPLIANCE_PAGE_NEVER_LOADED
        }
    } else if !existing.is_empty() && existing != HOST_START_TIMEOUT {
        existing
    } else {
        HOST_START_TIMEOUT
    };
    let mut extra = status.clone();
    if !extra.is_object() {
        extra = json!({});
    }
    extra["ok"] = json!(false);
    extra["error"] = json!(error);
    extra["state"] = json!("failed");
    if extra["reason"].as_str().unwrap_or("").is_empty() {
        extra["reason"] = json!(if extra["videoCaptured"].as_u64().unwrap_or(0) == 0
            && extra["audioCaptured"].as_u64().unwrap_or(0) == 0
        {
            APPLIANCE_PAGE_NEVER_LOADED
        } else {
            HOST_START_TIMEOUT
        });
    }
    if extra.get("timedOut").and_then(Value::as_str).is_none() {
        extra["timedOut"] = json!(TIMED_OUT_WORKER_READY);
    }
    extra["zeroFrames"] = json!(
        extra["videoCaptured"].as_u64().unwrap_or(0) == 0
            && extra["audioCaptured"].as_u64().unwrap_or(0) == 0
    );
    Error::detailed(error, extra)
}

pub fn pipe_timeout() -> Error {
    Error::detailed(
        HOST_WORKER_TIMEOUT,
        json!({
            "reason": APPLIANCE_PAGE_NEVER_LOADED,
            "timedOut": TIMED_OUT_CHROME_DEBUG_PIPE,
        }),
    )
}

pub fn navigation_timeout() -> Error {
    Error::detailed(
        APPLIANCE_PAGE_NEVER_LOADED,
        json!({
            "reason": APPLIANCE_PAGE_NEVER_LOADED,
            "timedOut": TIMED_OUT_APPLIANCE_NAVIGATION,
        }),
    )
}

pub fn map_open_error(error: Error) -> Error {
    let extra = error.extra().cloned();
    let diagnosis = diagnose(&error.to_string(), extra.as_ref(), false);
    let mut payload = extra.unwrap_or_else(|| json!({}));
    payload["reason"] = json!(diagnosis.reason);
    if let Some(timed_out) = &diagnosis.timed_out {
        payload["timedOut"] = json!(timed_out);
    }
    Error::detailed(diagnosis.error, payload)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kitchen_debug_pipe_timeout_is_page_never_loaded() {
        let diagnosis = diagnose(HOST_WORKER_TIMEOUT, None, false);
        assert_eq!(diagnosis.error, HOST_WORKER_TIMEOUT);
        assert_eq!(diagnosis.reason, APPLIANCE_PAGE_NEVER_LOADED);
        assert_eq!(
            diagnosis.timed_out.as_deref(),
            Some(TIMED_OUT_CHROME_DEBUG_PIPE)
        );
        assert!(should_retry(&diagnosis, 0));
        assert!(!should_retry(&diagnosis, 1));
    }

    #[test]
    fn appliance_navigation_miss_does_not_relaunch_chrome() {
        let diagnosis = diagnose(APPLIANCE_PAGE_NEVER_LOADED, None, false);
        assert_eq!(diagnosis.error, APPLIANCE_PAGE_NEVER_LOADED);
        assert_eq!(diagnosis.reason, APPLIANCE_PAGE_NEVER_LOADED);
        assert!(!diagnosis.recoverable);
        assert!(!should_retry(&diagnosis, 0));
    }

    #[test]
    fn capture_target_mismatch_fails_closed() {
        let diagnosis = diagnose(CAPTURE_TARGET_MISMATCH, None, false);
        assert_eq!(diagnosis.error, CAPTURE_TARGET_MISMATCH);
        assert!(!should_retry(&diagnosis, 0));
    }

    #[test]
    fn recoverable_capture_stall_retries_then_stops() {
        let diagnosis = diagnose("capture_stalled", None, true);
        assert!(diagnosis.recoverable);
        assert!(should_retry(&diagnosis, 0));
        assert!(should_retry(&diagnosis, 1));
        assert!(!should_retry(&diagnosis, 2));
        assert_eq!(
            diagnosis.timed_out.as_deref(),
            Some(TIMED_OUT_CAPTURE_FRAMES)
        );
    }

    #[test]
    fn start_timeout_surfaces_page_reason_attempts_and_zero_frames() {
        let status = json!({
            "sessionID": "kitchen",
            "state": "recovering",
            "error": HOST_WORKER_TIMEOUT,
            "reason": APPLIANCE_PAGE_NEVER_LOADED,
            "timedOut": TIMED_OUT_CHROME_DEBUG_PIPE,
            "recoveryAttempts": 2,
            "videoCaptured": 0,
            "audioCaptured": 0
        });
        let err = error_from_start_timeout(&status);
        let value = err.to_json();
        assert_eq!(value["ok"], false);
        assert_eq!(value["error"], HOST_START_TIMEOUT);
        assert_eq!(value["reason"], APPLIANCE_PAGE_NEVER_LOADED);
        assert_eq!(value["timedOut"], TIMED_OUT_CHROME_DEBUG_PIPE);
        assert_eq!(value["recoveryAttempts"], 2);
        assert_eq!(value["videoCaptured"], 0);
        assert_eq!(value["audioCaptured"], 0);
        assert_eq!(value["zeroFrames"], true);
        assert_eq!(value["state"], "failed");
    }

    #[test]
    fn unrecoverable_codes_do_not_spin() {
        for code in [
            "host_start_failed",
            "set_nova_host_chrome",
            "invalid_session_id",
        ] {
            let diagnosis = diagnose(code, None, false);
            assert!(!should_retry(&diagnosis, 0), "{code}");
        }
    }
}
