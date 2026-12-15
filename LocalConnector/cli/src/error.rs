use serde_json::{json, Value};

/// Agent-facing CLI failure. `message` is the Node-compatible `error` string.
#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("{message}")]
    Cast { code: &'static str, message: String },
    #[error("{0}")]
    Message(String),
    #[error("{message}")]
    Detailed { message: String, extra: Value },
}

impl Error {
    pub fn message(text: impl Into<String>) -> Self {
        Error::Message(text.into())
    }

    pub fn detailed(message: impl Into<String>, extra: Value) -> Self {
        Error::Detailed {
            message: message.into(),
            extra,
        }
    }

    pub fn cast(code: &'static str, message: impl Into<String>) -> Self {
        Error::Cast {
            code,
            message: message.into(),
        }
    }

    pub fn code(&self) -> Option<&'static str> {
        match self {
            Error::Cast { code, .. } => Some(*code),
            Error::Message(_) | Error::Detailed { .. } => None,
        }
    }

    pub fn extra(&self) -> Option<&Value> {
        match self {
            Error::Detailed { extra, .. } => Some(extra),
            _ => None,
        }
    }

    pub fn to_json(&self) -> Value {
        match self {
            Error::Detailed { message, extra } => {
                let mut value = if extra.is_object() {
                    extra.clone()
                } else {
                    json!({})
                };
                value["ok"] = json!(false);
                value["error"] = json!(message);
                value
            }
            other => {
                let mut value = json!({ "ok": false, "error": other.to_string() });
                if let Some(code) = other.code() {
                    value["code"] = json!(code);
                }
                value
            }
        }
    }
}

impl From<std::io::Error> for Error {
    fn from(err: std::io::Error) -> Self {
        Error::message(err.to_string())
    }
}

impl From<serde_json::Error> for Error {
    fn from(err: serde_json::Error) -> Self {
        Error::message(err.to_string())
    }
}

impl From<url::ParseError> for Error {
    fn from(_: url::ParseError) -> Self {
        Error::message("Receiver returned an invalid pairing link.")
    }
}
