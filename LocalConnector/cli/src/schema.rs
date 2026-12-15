use crate::error::Error;
use serde_json::Value;

/// Cast mDNS advertisements are UUID-shaped 128-bit hex, not RFC 4122/9562
/// versions. Chromecast Ultra and Nest devices commonly use version nibbles
/// such as f and 9.
pub const CAST_SCREEN_ID: &str = r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";

pub fn is_cast_screen_id(value: &str) -> bool {
    if value.len() != 36 {
        return false;
    }
    let bytes = value.as_bytes();
    for (i, b) in bytes.iter().enumerate() {
        if i == 8 || i == 13 || i == 18 || i == 23 {
            if *b != b'-' {
                return false;
            }
        } else if !b.is_ascii_hexdigit() {
            return false;
        }
    }
    true
}

pub fn require_cast_screen_id(value: &str) -> Result<(), Error> {
    if is_cast_screen_id(value) {
        Ok(())
    } else {
        Err(Error::message(
            "Expected a Cast device ID from discover (8-4-4-4-12 hex). Chromecast IDs are not always RFC UUID versions.",
        ))
    }
}

/// Normalize a Cast TXT `id` (32 hex chars, optionally dashed) to 8-4-4-4-12 lowercase.
pub fn format_cast_id(raw: &str) -> Option<String> {
    let hex: String = raw
        .chars()
        .filter(|c| c.is_ascii_hexdigit())
        .map(|c| c.to_ascii_lowercase())
        .collect();
    if hex.len() != 32 {
        return None;
    }
    Some(format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    ))
}

pub fn require_confirmed(value: &Value) -> Result<(), Error> {
    match value.get("confirmed") {
        Some(Value::Bool(true)) => Ok(()),
        _ => Err(Error::message(
            "Ask the user to select and approve this screen before launching.",
        )),
    }
}

pub fn screen_id_from(args: &Value) -> Result<String, Error> {
    let id = args
        .get("screenID")
        .and_then(Value::as_str)
        .ok_or_else(|| Error::message("Expected screenID."))?;
    if !is_stream_screen_id(id) {
        require_cast_screen_id(id)?;
    }
    Ok(id.to_string())
}

pub fn is_stream_screen_id(id: &str) -> bool {
    id.strip_prefix("stream-").is_some_and(|s| {
        s.len() == 36
            && s.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b) || b == b'-')
    })
}

pub fn is_app_id(value: &str) -> bool {
    value.len() == 8 && value.bytes().all(|b| b.is_ascii_hexdigit())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_non_rfc_version_nibbles() {
        let ultra = "11111111-2222-f333-a444-555555555555";
        let kitchen = "22222222-3333-9444-a444-555555555555";
        let rfc = "11111111-1111-4111-8111-111111111111";
        assert!(is_cast_screen_id(ultra));
        assert!(is_cast_screen_id(kitchen));
        assert!(is_cast_screen_id(rfc));
        assert!(is_cast_screen_id(&ultra.to_uppercase()));
    }

    #[test]
    fn rejects_non_uuid_shaped_values() {
        assert!(!is_cast_screen_id("Demo TV"));
        assert!(!is_cast_screen_id("111111112222f333a444555555555555"));
        assert!(!is_cast_screen_id("not-a-uuid"));
    }

    #[test]
    fn admits_stream_ids_only_for_canvas_routing() {
        let stream = "stream-11111111-1111-4111-8111-111111111111";
        assert!(!is_cast_screen_id(stream));
        assert!(require_cast_screen_id(stream).is_err());
        assert!(screen_id_from(&serde_json::json!({ "screenID": stream })).is_ok());
    }

    #[test]
    fn formats_txt_ids() {
        assert_eq!(
            format_cast_id("111111112222F333A444555555555555").as_deref(),
            Some("11111111-2222-f333-a444-555555555555")
        );
        assert_eq!(
            format_cast_id("11111111-2222-f333-a444-555555555555").as_deref(),
            Some("11111111-2222-f333-a444-555555555555")
        );
    }
}
