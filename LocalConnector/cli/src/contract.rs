//! Embedded Node MCP schemas plus Zod refinements that JSON Schema cannot encode.
use crate::Error;
use serde_json::Value;
use std::{collections::HashMap, sync::OnceLock};

pub fn contract() -> &'static Value {
    static CONTRACT: OnceLock<Value> = OnceLock::new();
    CONTRACT.get_or_init(|| serde_json::from_str(include_str!("../schema/mcp.json")).unwrap())
}

pub fn validate(name: &str, mut args: Value) -> Result<Value, Error> {
    static VALIDATORS: OnceLock<HashMap<String, jsonschema::Validator>> = OnceLock::new();
    let validators = VALIDATORS.get_or_init(|| {
        contract()["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|tool| {
                (
                    tool["name"].as_str().unwrap().to_owned(),
                    jsonschema::options()
                        .should_validate_formats(true)
                        .build(&tool["inputSchema"])
                        .unwrap(),
                )
            })
            .collect()
    });
    let validator = validators.get(name).ok_or_else(|| {
        Error::message("Unknown command. Use discover, login, finish_login, connect_screen, forget_screen, list_screens, logout, host_*/probe/sink_* Cast Streaming tools, or a canvas tool.")
    })?;
    if matches!(name, "connect_screen" | "reset_launch") {
        crate::schema::require_confirmed(&args)?;
    }
    if name == "forget_screen" && args["confirmed"] != true {
        return Err(Error::message(
            "Confirm forgetting this saved screen with confirmed:true.",
        ));
    }
    // Zod's trims/defaults are transformations, absent from validation semantics.
    for key in ["slot", "name"] {
        if key == "name" && crate::component_library::COMMANDS.contains(&name) {
            continue;
        }
        if let Some(Value::String(value)) = args.get_mut(key) {
            *value = value.trim().to_string();
        }
    }
    let spec = contract()["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["name"] == name)
        .unwrap();
    if let Some(object) = args.as_object_mut() {
        for (key, schema) in spec["inputSchema"]["properties"].as_object().unwrap() {
            if !object.contains_key(key) {
                if let Some(default) = schema.get("default") {
                    object.insert(key.clone(), default.clone());
                }
            }
        }
    }
    // JavaScript/Zod string lengths count UTF-16 code units, while JSON
    // Schema counts Unicode scalars. Preserve Node's bounds for astral text.
    for (key, schema) in spec["inputSchema"]["properties"].as_object().unwrap() {
        if let Some(text) = args.get(key).and_then(Value::as_str) {
            let length = text.encode_utf16().count() as u64;
            if schema["maxLength"].as_u64().is_some_and(|max| length > max)
                || schema["minLength"].as_u64().is_some_and(|min| length < min)
            {
                return Err(Error::message(
                    "Invalid tool arguments; string length exceeds schema bounds.",
                ));
            }
        }
    }
    // Zod's Cast regex is case-insensitive; JSON Schema loses regex flags.
    let mut validation_args = args.clone();
    if let Some(Value::String(id)) = validation_args.get_mut("screenID") {
        if crate::schema::is_cast_screen_id(id) {
            *id = id.to_ascii_lowercase();
        }
    }
    if !validator.is_valid(&validation_args) {
        // Never echo invalid argument values (source, credentials or URLs).
        return Err(Error::message(
            "Invalid tool arguments; use the tool's inputSchema.",
        ));
    }
    let present = |key: &str| args.get(key).is_some();
    let target = present("targetName") || present("targetID") || present("address");
    let session_or_device = present("sessionID") || present("targetID") || present("screenID");
    let valid = match name {
        "probe" => target,
        "sink_start" => args["dryRun"] == true || target,
        "host_start" | "host_status" | "host_profile" | "host_stop" | "host_stream"
        | "sink_status" | "sink_stop" => session_or_device,
        "navigate" => present("componentID") != present("direction"),
        "prepare_draft" | "queue_component" => {
            (args["action"] == "update") == present("componentID")
                && (!present("slot")
                    || (args["action"] == "update"
                        && args["source"].as_str().unwrap_or("").encode_utf16().count() <= 64000))
        }
        _ => true,
    };
    if !valid {
        return Err(Error::message("Invalid tool argument combination."));
    }
    for key in ["state", "data", "params"] {
        if let Some(value) = args.get(key) {
            if !valid_json(value, 0) || value.to_string().encode_utf16().count() > 32000 {
                return Err(Error::message(
                    "Expected a JSON object of at most 32KB and depth 20 without prototype keys",
                ));
            }
        }
    }
    Ok(args)
}

fn valid_json(value: &Value, depth: usize) -> bool {
    if depth > 20 {
        return false;
    }
    match value {
        Value::Object(map) => map.iter().all(|(key, value)| {
            !["__proto__", "constructor", "prototype"].contains(&key.as_str())
                && valid_json(value, depth + 1)
        }),
        Value::Array(items) => items.iter().all(|v| valid_json(v, depth + 1)),
        _ => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    const SCREEN: &str = "stream-11111111-1111-4111-8111-111111111111";

    #[test]
    fn streaming_profile_is_bounded_and_requires_a_session() {
        assert!(validate(
            "host_profile",
            serde_json::json!({"sessionID":"fixture","profile":"static"})
        )
        .is_ok());
        assert!(validate(
            "host_profile",
            serde_json::json!({"sessionID":"fixture","profile":"animation"})
        )
        .is_ok());
        assert!(validate("host_profile", serde_json::json!({"profile":"static"})).is_err());
        assert!(validate(
            "host_profile",
            serde_json::json!({"sessionID":"fixture","profile":"unknown"})
        )
        .is_err());
    }

    #[test]
    fn entire_contract_has_a_native_dispatcher() {
        let tools = contract()["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 51);
        for tool in tools {
            let name = tool["name"].as_str().unwrap();
            assert!(
                crate::connector::LOCAL_COMMANDS.contains(&name)
                    || crate::connector::CANVAS_COMMANDS.contains(&name)
                    || crate::streaming::COMMANDS.contains(&name)
                    || crate::component_library::COMMANDS.contains(&name),
                "{name}"
            );
        }
    }
    #[test]
    fn defaults_trims_and_non_rfc_cast_regex_match_node() {
        let start = validate("host_start", json!({"sessionID":"fixture"})).unwrap();
        assert_eq!(start["mode"], "headless");
        assert_eq!(
            start["presentationURL"],
            "https://nova.ardabot.ai/appliance"
        );
        assert!(validate(
            "connect_screen",
            json!({"screenID":"11111111-2222-F333-A444-555555555555","confirmed":true})
        )
        .is_ok());
        assert!(validate(
            "connect_screen",
            json!({"screenID":SCREEN,"confirmed":true})
        )
        .is_err());
        let args = validate("set_component_data",json!({"screenID":SCREEN,"componentID":"board","operationID":"data","expectedRevision":0,"slot":" chart ","data":{}})).unwrap();
        assert_eq!(args["slot"], "chart");
    }
    #[test]
    fn validation_never_echoes_private_arguments() {
        let err = validate(
            "get_canvas",
            json!({"screenID":SCREEN,"controlToken":"private-sentinel"}),
        )
        .unwrap_err();
        assert!(!err.to_string().contains("private-sentinel"));
        assert!(validate("probe", json!({})).is_err());
        assert!(validate("sink_start", json!({"sessionID":"fixture"})).is_err());
        assert!(validate("host_status", json!({"sessionID":"../fixture"})).is_err());
        assert!(validate("host_start", json!({})).is_err());
        let kitchen = "22222222-3333-9444-a444-555555555555";
        let by_device = validate("host_start", json!({"targetID": kitchen})).unwrap();
        assert_eq!(by_device["targetID"], kitchen);
        assert!(by_device.get("deviceID").is_none());
        assert!(validate("host_status", json!({"targetID": kitchen})).is_ok());
        assert!(validate("sink_status", json!({"targetID": kitchen})).is_ok());
        assert!(contract()["tools"].as_array().unwrap().iter().all(|tool| {
            !tool["inputSchema"]["properties"]
                .as_object()
                .is_some_and(|props| props.contains_key("deviceID"))
        }));
    }
    #[test]
    fn forget_requires_explicit_confirmation_and_accepts_both_screen_kinds() {
        for id in [SCREEN, "00000000-0000-0000-0000-000000000001"] {
            assert!(validate("forget_screen", json!({"screenID":id})).is_err());
            assert!(validate("forget_screen", json!({"screenID":id,"confirmed":false})).is_err());
            assert!(validate("forget_screen", json!({"screenID":id,"confirmed":true})).is_ok());
        }
    }
    #[test]
    fn checks_data_refinements_and_draft_navigation_relationships() {
        let args = json!({"screenID":SCREEN,"operationID":"draft","expectedRevision":0,"title":"Fixture","format":"html","source":"<p>fixture</p>","action":"create"});
        assert!(validate("prepare_draft", args.clone()).is_ok());
        let mut invalid = args.clone();
        invalid["componentID"] = json!("unexpected");
        assert!(validate("prepare_draft", invalid).is_err());
        let mut invalid = args;
        invalid["data"] = json!({"constructor":{}});
        assert!(validate("prepare_draft", invalid).is_err());
        assert!(validate("navigate",json!({"screenID":SCREEN,"operationID":"nav","expectedRevision":0,"componentID":"board","direction":"next"})).is_err());
        let mut nested = json!({});
        for _ in 0..22 {
            nested = json!({"a":nested});
        }
        assert!(validate("set_component_data",json!({"screenID":SCREEN,"operationID":"data","expectedRevision":0,"componentID":"board","data":nested})).is_err());
    }
}
