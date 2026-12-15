use super::protocol;
use super::surface::HostSurface;
use crate::connector::CANVAS_COMMANDS;
use crate::http::HttpClient;
use crate::osutil;
use crate::Error;
use serde_json::{json, Value};
use std::fs;
use std::path::PathBuf;

const STREAM_SCREEN: &str = "stream-";

pub struct HostSeat {
    session_id: String,
    host_generation: String,
    origin: String,
    file: PathBuf,
    active: bool,
    record: Option<Value>,
    surface: HostSurface,
}

impl HostSeat {
    pub fn new(
        session_id: &str,
        host_generation: &str,
        origin: &str,
        directory: PathBuf,
        surface: HostSurface,
    ) -> Self {
        Self {
            file: directory.join(format!("seat-{host_generation}.json")),
            session_id: session_id.to_owned(),
            host_generation: host_generation.to_owned(),
            origin: origin.to_owned(),
            active: true,
            record: None,
            surface,
        }
    }

    pub fn health(&self) -> Result<Value, Error> {
        self.check(None)?;
        self.surface.health()
    }

    pub fn invalidate(&mut self) {
        self.active = false;
        self.surface.invalidate();
    }

    fn check(&self, args: Option<&Value>) -> Result<(), Error> {
        if !self.active {
            return Err(Error::message("stale_host_generation"));
        }
        if let Some(args) = args {
            let record = self
                .record
                .as_ref()
                .ok_or_else(|| Error::message("wrong_host_binding"))?;
            if args["sessionID"] != self.session_id
                || args["hostGeneration"] != self.host_generation
                || args["screenID"] != record["screenID"]
                || args["capability"] != record["capability"]
            {
                return Err(Error::message("wrong_host_binding"));
            }
        }
        Ok(())
    }

    fn save(&self) -> Result<(), Error> {
        let Some(record) = &self.record else {
            return Ok(());
        };
        osutil::write_private(&self.file, record.to_string().as_bytes())
            .map_err(|_| Error::message("host_operation_failed"))
    }

    fn http(&self, name: &str, args: Value, token: Option<&str>) -> Result<Value, Error> {
        crate::http::ReqwestHttp::new()?.post_json(
            &format!("{}/control/{name}", self.origin),
            args,
            token,
        )
    }

    pub fn bind(&mut self, preferred: Option<&str>) -> Result<Value, Error> {
        self.check(None)?;
        if self.record.is_none() {
            let pair = self.surface.pairing()?;
            let link = pair["link"]
                .as_str()
                .ok_or_else(|| Error::message("invalid_host_pairing"))?;
            let url = url::Url::parse(link).map_err(|_| Error::message("invalid_host_pairing"))?;
            if !pair["canvasID"].is_string()
                || url.origin().ascii_serialization() != self.origin
                || url.path() != "/agent"
                || !url.fragment().is_some_and(|code| {
                    (32..=64).contains(&code.len())
                        && code
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
                })
            {
                return Err(Error::message("invalid_host_pairing"));
            }
            let screen_id = match preferred {
                Some(id) if crate::schema::is_stream_screen_id(id) => id.to_owned(),
                Some(_) => return Err(Error::message("invalid_stream_screen_id")),
                None => format!("{STREAM_SCREEN}{}", protocol::uuid()),
            };
            self.record = Some(json!({
                "sessionID": self.session_id,
                "hostGeneration": self.host_generation,
                "canvasID": pair["canvasID"],
                "screenID": screen_id,
                "capability": protocol::random_capability(),
                "code": url.fragment().unwrap(),
                "claimKey": protocol::random_capability(),
            }));
            self.save()?;
        }
        if self
            .record
            .as_ref()
            .and_then(|r| r["token"].as_str())
            .is_none()
        {
            self.save()?;
            let record = self.record.as_ref().unwrap();
            let claim = self.http(
                "claim_canvas",
                json!({"code":record["code"],"claimKey":record["claimKey"]}),
                None,
            )?;
            if claim["ok"] != true || !claim["result"]["controlToken"].is_string() {
                return Err(Error::message("host_claim_failed"));
            }
            self.record.as_mut().unwrap()["token"] = claim["result"]["controlToken"].clone();
            self.save()?;
        }
        self.save()?;
        self.verify()?;
        let mut descriptor = self.descriptor();
        descriptor["capability"] = self.record.as_ref().unwrap()["capability"].clone();
        Ok(descriptor)
    }

    fn descriptor(&self) -> Value {
        let Some(record) = &self.record else {
            return Value::Null;
        };
        json!({
            "sessionID": self.session_id,
            "hostGeneration": self.host_generation,
            "screenID": record["screenID"],
            "canvasID": record["canvasID"],
            "receiver": record.get("receiver").cloned().unwrap_or(Value::Null),
        })
    }

    pub fn verify(&self) -> Result<Value, Error> {
        self.check(None)?;
        let record = self
            .record
            .as_ref()
            .ok_or_else(|| Error::message("host_canvas_unbound"))?;
        let token = record["token"]
            .as_str()
            .ok_or_else(|| Error::message("host_canvas_unbound"))?;
        let canvas = self.http("get_canvas", json!({}), Some(token))?;
        let current = self.surface.identity()?;
        self.check(None)?;
        if canvas["ok"] != true
            || canvas["result"]["canvasID"] != record["canvasID"]
            || current["canvasID"] != record["canvasID"]
        {
            return Err(Error::message("host_canvas_unbound"));
        }
        Ok(canvas)
    }

    pub fn command(&mut self, args: Value) -> Result<Value, Error> {
        self.check(Some(&args))?;
        let name = args["name"].as_str().unwrap_or("");
        if !CANVAS_COMMANDS.contains(&name) || matches!(name, "claim_canvas" | "pairing_status") {
            return Err(Error::message("invalid_canvas_command"));
        }
        self.verify()?;
        let token = self.record.as_ref().unwrap()["token"]
            .as_str()
            .unwrap()
            .to_owned();
        let result = self.http(name, args["args"].clone(), Some(&token))?;
        if !self.active {
            return Ok(json!({
                "ok": false,
                "error": {
                    "code": "unknown_outcome",
                    "message": "Host retired during canvas command; inspect before continuing."
                }
            }));
        }
        if name == "disconnect_canvas" && result["ok"] == true {
            self.active = false;
        }
        Ok(result)
    }

    pub fn receiver(&mut self, args: Value) -> Result<Value, Error> {
        self.check(Some(&args))?;
        self.verify()?;
        if args["receiver"]["dryRun"] == true {
            return Ok(self.descriptor());
        }
        if let Some(existing) = self.record.as_ref().and_then(|r| r.get("receiver")) {
            if !existing.is_null() && existing != &args["receiver"] {
                return Err(Error::message("receiver_binding_conflict"));
            }
        }
        self.record.as_mut().unwrap()["receiver"] = args["receiver"].clone();
        self.save()?;
        Ok(self.descriptor())
    }

    pub fn browser(&mut self, args: Value) -> Result<Value, Error> {
        self.check(None)?;
        let result = self.surface.browser(&args)?;
        if args["action"] == "canvas" && result["ok"] == true && self.record.is_some() {
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
            while std::time::Instant::now() < deadline {
                if let Ok(identity) = self.surface.identity() {
                    if let Some(token) = self.record.as_ref().and_then(|r| r["token"].as_str()) {
                        if let Ok(canvas) = self.http("get_canvas", json!({}), Some(token)) {
                            if canvas["ok"] == true
                                && canvas["result"]["canvasID"] == identity["canvasID"]
                            {
                                self.record.as_mut().unwrap()["canvasID"] =
                                    identity["canvasID"].clone();
                                self.save()?;
                                return Ok(result);
                            }
                        }
                    }
                }
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
            return Err(Error::message("canvas_return_not_ready"));
        }
        Ok(result)
    }

    pub fn observe(&mut self, args: Value) -> Result<Value, Error> {
        self.check(Some(&args))?;
        self.verify()?;
        if args["canvasID"] != self.record.as_ref().unwrap()["canvasID"] {
            return Err(Error::message("wrong_host_binding"));
        }
        self.surface.observe(&args)
    }

    pub fn input(&mut self, args: Value) -> Result<Value, Error> {
        self.check(Some(&args))?;
        self.verify()?;
        if args["canvasID"] != self.record.as_ref().unwrap()["canvasID"] {
            return Err(Error::message("wrong_host_binding"));
        }
        self.surface.input(&args)
    }

    pub fn close(&mut self) {
        self.invalidate();
        let Some(token) = self
            .record
            .as_ref()
            .and_then(|r| r["token"].as_str())
            .map(str::to_owned)
        else {
            return;
        };
        if let Ok(result) = self.http("disconnect_canvas", json!({}), Some(&token)) {
            if result["ok"] == true {
                let _ = fs::remove_file(&self.file);
            }
        }
    }
}
