use serde_json::{json, Value};

const SECRET_KEYS: &[&str] = &[
    "claimkey",
    "claim_key",
    "controltoken",
    "control_token",
    "token",
    "ticket",
    "pair",
    "previewurl",
    "preview_url",
    "poll",
    "authorization",
    "capability",
];

fn is_secret_key(key: &str) -> bool {
    SECRET_KEYS.contains(&key.to_ascii_lowercase().as_str())
}

/// Strip pairing codes, claim keys, control tokens, tickets and preview URLs
/// from JSON that will be printed. Credentials stay in the private store.
pub fn redact(value: &mut Value) {
    match value {
        Value::Object(map) => {
            let keys: Vec<String> = map.keys().cloned().collect();
            for key in keys {
                if is_secret_key(&key) {
                    map.insert(key, json!("[redacted]"));
                } else if let Some(child) = map.get_mut(&key) {
                    redact(child);
                }
            }
        }
        Value::Array(items) => {
            for item in items {
                redact(item);
            }
        }
        Value::String(text) => {
            if let Some(redacted) = redact_string(text) {
                *text = redacted;
            }
        }
        _ => {}
    }
}

/// Agent tool results must retain private preview capabilities so the preview
/// workflow can work. They are data returned to the caller, never diagnostics.
pub fn tool_result(mut value: Value) -> Value {
    fn clean(v: &mut Value) {
        match v {
            Value::Object(map) => {
                for (k, v) in map {
                    if is_secret_key(k)
                        && !["previewurl", "preview_url"].contains(&k.to_ascii_lowercase().as_str())
                    {
                        *v = json!("[redacted]");
                    } else {
                        clean(v);
                    }
                }
            }
            Value::Array(items) => {
                for v in items {
                    clean(v);
                }
            }
            _ => {}
        }
    }
    clean(&mut value);
    value
}

fn redact_string(text: &str) -> Option<String> {
    let mut out = String::with_capacity(text.len());
    let bytes = text.as_bytes();
    let mut i = 0;
    let mut changed = false;
    while i < bytes.len() {
        if bytes[i] == b'#' {
            let start = i + 1;
            let mut end = start;
            while end < bytes.len() && is_b64url(bytes[end]) {
                end += 1;
            }
            if end - start >= 32 && end - start <= 64 {
                out.push_str("#[redacted]");
                i = end;
                changed = true;
                continue;
            }
        }
        out.push(bytes[i] as char);
        i += 1;
    }
    changed.then_some(out)
}

fn is_b64url(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'-' || b == b'_'
}

pub fn stringify(mut value: Value) -> String {
    redact(&mut value);
    value.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hides_credentials_and_pairing_fragments() {
        let mut value = json!({
            "screenID": "11111111-2222-f333-a444-555555555555",
            "claimKey": "secret-claim",
            "controlToken": "secret-token",
            "ticket": "launch-ticket",
            "pair": {"link": "https://nova.ardabot.ai/agent#AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"},
            "previewURL": "https://nova.ardabot.ai/preview/abc",
            "canvas": {"revision": 0}
        });
        redact(&mut value);
        let text = value.to_string();
        assert!(text.contains("11111111-2222-f333-a444-555555555555"));
        assert!(!text.contains("secret-claim"));
        assert!(!text.contains("secret-token"));
        assert!(!text.contains("launch-ticket"));
        assert!(!text.contains("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"));
        assert!(!text.contains("/preview/abc"));
        assert_eq!(value["canvas"]["revision"], 0);
    }
}
