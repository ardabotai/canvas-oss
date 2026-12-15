//! Host-owned saved source. The existing connector lock serializes read/check/write.
//! Saving never executes source; showing goes through the existing private draft gate.
use crate::{store::Store, Error};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

pub const COMMANDS: &[&str] = &[
    "create_saved_component",
    "list_saved_components",
    "read_saved_component",
    "update_saved_component",
    "delete_saved_component",
    "show_component",
];
fn fail(code: &str) -> Error {
    Error::message(code)
}
fn name(args: &Value, key: &str) -> Result<String, Error> {
    let value = args[key]
        .as_str()
        .ok_or_else(|| fail("component_name_required"))?;
    if value.is_empty()
        || value.len() > 64
        || !value.as_bytes()[0].is_ascii_lowercase()
        || !value
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_' || c == b'-')
    {
        return Err(fail("invalid_component_name"));
    }
    Ok(value.to_owned())
}
fn library(store: &Store, namespace: &str) -> Result<Value, Error> {
    if !store.value.is_object() {
        return Err(fail("invalid_component_library"));
    }
    let root = store.value.get("componentLibraries");
    if root.is_some_and(|v| !v.is_object()) {
        return Err(fail("invalid_component_library"));
    }
    let v = root
        .and_then(|v| v.get(namespace))
        .cloned()
        .unwrap_or(json!({"version":1,"revision":0,"components":{},"operations":[]}));
    if v["version"] != 1
        || !v["revision"].is_u64()
        || !v["components"].is_object()
        || !v["operations"].is_array()
    {
        return Err(fail("invalid_component_library"));
    }
    Ok(v)
}
fn metadata(v: &Value) -> Value {
    json!({"id":v["id"],"name":v["name"],"title":v["title"],"format":v["format"]})
}
pub fn execute(
    store: &mut Store,
    namespace: &str,
    command: &str,
    args: Value,
) -> Result<Value, Error> {
    let mut lib = library(store, namespace)?;
    if command == "list_saved_components" {
        return Ok(
            json!({"ok":true,"revision":lib["revision"],"components":lib["components"].as_object().unwrap().values().map(metadata).collect::<Vec<_>>()}),
        );
    }
    let key = name(&args, "name")?;
    if command == "read_saved_component" {
        let entry = lib["components"]
            .get(&key)
            .ok_or_else(|| fail("component_not_found"))?;
        return Ok(json!({"ok":true,"revision":lib["revision"],"component":entry}));
    }
    if ![
        "create_saved_component",
        "update_saved_component",
        "delete_saved_component",
    ]
    .contains(&command)
    {
        return Err(fail("unsupported_library_command"));
    }
    let op = args["operationID"]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 160)
        .ok_or_else(|| fail("operation_id_required"))?;
    let digest = format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(&json!([command, args]))?)
    );
    if let Some(receipt) = lib["operations"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == op)
    {
        return if receipt["digest"] == digest {
            Ok(receipt["result"].clone())
        } else {
            Err(fail("operation_id_conflict"))
        };
    }
    let revision = lib["revision"].as_u64().unwrap();
    if args["expectedRevision"].as_u64() != Some(revision) {
        return Err(fail("library_revision_conflict"));
    }
    let entries = lib["components"].as_object_mut().unwrap();
    let mut entry = if command == "create_saved_component" {
        if entries.contains_key(&key) {
            return Err(fail("component_name_conflict"));
        }
        if entries.len() >= 256 {
            return Err(fail("component_library_full"));
        }
        json!({"id":crate::host::protocol::uuid(),"name":key,"state":{},"data":{}})
    } else {
        entries
            .get(&key)
            .cloned()
            .ok_or_else(|| fail("component_not_found"))?
    };
    if command == "delete_saved_component" {
        entries.remove(&key);
    } else {
        let new_name = if args.get("newName").is_some() {
            name(&args, "newName")?
        } else {
            key.clone()
        };
        if new_name != key && entries.contains_key(&new_name) {
            return Err(fail("component_name_conflict"));
        }
        for field in ["title", "format", "source", "state", "data"] {
            if let Some(value) = args.get(field) {
                entry[field] = value.clone();
            }
        }
        if !entry["title"]
            .as_str()
            .is_some_and(|s| !s.is_empty() && s.len() <= 400)
            || !entry["source"]
                .as_str()
                .is_some_and(|s| !s.is_empty() && s.encode_utf16().count() <= 240000)
            || !["html", "react"].contains(&entry["format"].as_str().unwrap_or(""))
            || !entry["state"].is_object()
            || !entry["data"].is_object()
        {
            return Err(fail("invalid_saved_component"));
        }
        entry["name"] = json!(new_name);
        entries.remove(&key);
        entries.insert(new_name, entry.clone());
    }
    lib["revision"] = json!(revision
        .checked_add(1)
        .ok_or_else(|| fail("library_revision_overflow"))?);
    let result = json!({"ok":true,"revision":lib["revision"],"component":metadata(&entry),"deleted":command == "delete_saved_component"});
    let receipts = lib["operations"].as_array_mut().unwrap();
    receipts.push(json!({"id":op,"digest":digest,"result":result}));
    if receipts.len() > 128 {
        receipts.remove(0);
    }
    let mut next = store.value.clone();
    if next.get("componentLibraries").is_none() {
        next["componentLibraries"] = json!({});
    }
    next["componentLibraries"][namespace] = lib;
    let encoded = serde_json::to_vec(&next)?;
    if encoded.len() > 32 * 1024 * 1024 {
        return Err(fail("component_store_full"));
    }
    crate::osutil::write_private_durable(&store.path, &encoded)?;
    store.value = next;
    Ok(result)
}

pub fn draft(store: &Store, namespace: &str, args: &Value) -> Result<Value, Error> {
    let key = name(args, "name")?;
    let lib = library(store, namespace)?;
    let entry = lib["components"]
        .get(&key)
        .ok_or_else(|| fail("component_not_found"))?;
    let mut request = json!({"operationID":args["operationID"],"expectedRevision":args["expectedRevision"],"action":if args["componentID"].is_string(){"update"}else{"create"}});
    for field in ["title", "format", "source", "state", "data"] {
        request[field] = entry[field].clone();
    }
    if args["componentID"].is_string() {
        request["componentID"] = args["componentID"].clone();
    }
    Ok(request)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn create(name: &str, rev: u64, op: &str) -> Value {
        json!({"name":name,"title":"Weather","format":"html","source":"<h1>Sunny</h1>","state":{"counter":1},"data":{"temp":20},"expectedRevision":rev,"operationID":op})
    }
    #[test]
    fn durable_crud_names_revision_replay_and_namespace() {
        let dir = tempfile::tempdir().unwrap();
        let (mut store, lock) = Store::open_locked(dir.path()).unwrap();
        let a = create("weather", 0, "create-a");
        let first = execute(&mut store, "screen-a", "create_saved_component", a.clone()).unwrap();
        assert_eq!(
            execute(&mut store, "screen-a", "create_saved_component", a).unwrap(),
            first
        );
        assert!(execute(
            &mut store,
            "screen-a",
            "create_saved_component",
            create("weather", 1, "duplicate")
        )
        .is_err());
        assert!(execute(
            &mut store,
            "screen-a",
            "create_saved_component",
            create("other", 1, "create-a")
        )
        .is_err());
        execute(
            &mut store,
            "screen-b",
            "create_saved_component",
            create("weather", 0, "b"),
        )
        .unwrap();
        let rename = json!({"name":"weather","newName":"boston-weather","operationID":"rename","expectedRevision":1});
        let changed = execute(&mut store, "screen-a", "update_saved_component", rename).unwrap();
        assert_eq!(changed["component"]["id"], first["component"]["id"]);
        assert!(execute(
            &mut store,
            "screen-a",
            "read_saved_component",
            json!({"name":"weather"})
        )
        .is_err());
        drop(lock);
        drop(store);
        let (mut store, _lock) = Store::open_locked(dir.path()).unwrap();
        let draft = draft(
            &store,
            "screen-a",
            &json!({"name":"boston-weather","operationID":"show","expectedRevision":9}),
        )
        .unwrap();
        assert_eq!(draft["source"], "<h1>Sunny</h1>");
        assert_eq!(draft["state"]["counter"], 1);
        assert_eq!(draft["data"]["temp"], 20);
        assert_eq!(draft["expectedRevision"], 9);
        assert!(execute(
            &mut store,
            "screen-a",
            "delete_saved_component",
            json!({"name":"boston-weather","operationID":"delete","expectedRevision":1})
        )
        .is_err());
        execute(
            &mut store,
            "screen-a",
            "delete_saved_component",
            json!({"name":"boston-weather","operationID":"delete","expectedRevision":2}),
        )
        .unwrap();
        assert!(draft_fn_missing(&store));
        assert_eq!(
            execute(&mut store, "screen-b", "list_saved_components", json!({})).unwrap()
                ["components"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
    }
    fn draft_fn_missing(store: &Store) -> bool {
        draft(store, "screen-a", &json!({"name":"boston-weather"})).is_err()
    }
    #[test]
    fn failed_persistence_does_not_change_in_memory_records() {
        let dir = tempfile::tempdir().unwrap();
        let (mut store, _lock) = Store::open_locked(dir.path()).unwrap();
        execute(
            &mut store,
            "a",
            "create_saved_component",
            create("weather", 0, "create"),
        )
        .unwrap();
        let before = store.value.clone();
        let destination = dir.path().join("unwritable-destination");
        std::fs::create_dir(&destination).unwrap();
        store.path = destination;
        assert!(execute(&mut store, "a", "update_saved_component", json!({"name":"weather","newName":"renamed","expectedRevision":1,"operationID":"rename"})).is_err());
        assert_eq!(store.value, before);
        assert_eq!(Store::open(dir.path()).unwrap().value, before);
    }

    #[test]
    fn rejects_missing_invalid_names_corrupt_state_and_concurrent_writer() {
        let dir = tempfile::tempdir().unwrap();
        let (mut store, _lock) = Store::open_locked(dir.path()).unwrap();
        assert!(Store::open_locked(dir.path()).is_err());
        for bad in ["", "Weather", "../escape", "a b"] {
            assert!(execute(
                &mut store,
                "a",
                "create_saved_component",
                create(bad, 0, "op")
            )
            .is_err());
        }
        assert!(execute(&mut store, "a", "create_saved_component", json!({})).is_err());
        store.value = Value::Null;
        assert!(execute(
            &mut store,
            "a",
            "create_saved_component",
            create("valid", 0, "op")
        )
        .is_err());
        store.value = json!({"componentLibraries":{"a":{"version":2}}});
        assert!(execute(&mut store, "a", "list_saved_components", json!({})).is_err());
    }
}
