//! Pinned upstream agent-browser owns automation; Canvas owns capture and scope.
use super::{agent_bridge::Bridge, cdp::CdpSession};
use crate::{osutil, Error};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{Read, Write},
    path::PathBuf,
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};
pub const VERSION: &str = "0.39.2";

fn artifact() -> Result<(&'static str, &'static str), Error> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("linux", "x86_64") if cfg!(target_env = "musl") => Ok((
            "linux-musl-x64",
            "60914f5e3e064e54e9d07da2fa235589e7fcf84efe278cd94fc320746b2b81d7",
        )),
        ("linux", "aarch64") if cfg!(target_env = "musl") => Ok((
            "linux-musl-arm64",
            "1b2650c25c5dc1aadec3d3caa7d8fb435791e2ba30ee7dd9940f6e87b7f2974a",
        )),
        ("linux", "x86_64") => Ok((
            "linux-x64",
            "0f68e74e792bf7d0814c58ee4b86dbcacfd3997c27805cd12c2d15e0ca38638e",
        )),
        ("linux", "aarch64") => Ok((
            "linux-arm64",
            "72be7bfed76bb03142d9fba9f3b0e5e9ae535ff1789f6be6bdfc26f8daa136e5",
        )),
        ("macos", "aarch64") => Ok((
            "darwin-arm64",
            "6ae802a41130e49d0515d85db296bc170de4314b4560ca446b6c51091117b7b8",
        )),
        ("macos", "x86_64") => Ok((
            "darwin-x64",
            "c851f2eaf1a9b42567c53b4e287b62afbffa8cfef5ff2d7e3e51b36db51e3ad7",
        )),
        ("windows", "x86_64") => Ok((
            "win32-x64.exe",
            "8b0ddbdc51c0b876038e101476077746202d9858dddc4ce7e9c5093cf969f294",
        )),
        _ => Err(Error::message("agent_browser_platform_not_supported")),
    }
}
fn sha(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|v| format!("{v:02x}"))
        .collect()
}
pub fn install() -> Result<PathBuf, Error> {
    let (platform, expected) = artifact()?;
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .ok_or_else(|| Error::message("home_directory_unavailable"))?;
    let directory = PathBuf::from(home)
        .join(".cache/nova-cast/agent-browser")
        .join(VERSION);
    osutil::create_private_dir(&directory)?;
    let path = directory.join(format!("agent-browser-{platform}"));
    if fs::read(&path).is_ok_and(|bytes| sha(&bytes) == expected) {
        verify_version(&path)?;
        return Ok(path);
    }
    let url=format!("https://github.com/vercel-labs/agent-browser/releases/download/v{VERSION}/agent-browser-{platform}");
    let mut response = reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(120))
        .redirect(reqwest::redirect::Policy::limited(5))
        .build()
        .map_err(|_| Error::message("agent_browser_install_failed"))?
        .get(url)
        .send()
        .and_then(|r| r.error_for_status())
        .map_err(|_| Error::message("agent_browser_download_failed"))?;
    let mut bytes = Vec::new();
    response.by_ref().take(50_000_001).read_to_end(&mut bytes)?;
    if bytes.len() > 50_000_000 || sha(&bytes) != expected {
        return Err(Error::message("agent_browser_checksum_mismatch"));
    }
    let temporary = directory.join(format!("download-{}", super::protocol::uuid()));
    osutil::write_private(&temporary, &bytes)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&temporary, fs::Permissions::from_mode(0o700))?;
    }
    fs::rename(temporary, &path)?;
    verify_version(&path)?;
    Ok(path)
}

fn verify_version(path: &std::path::Path) -> Result<(), Error> {
    let output = Command::new(path)
        .arg("--version")
        .output()
        .map_err(|_| Error::message("agent_browser_binary_cannot_run_on_this_host"))?;
    if !output.status.success()
        || String::from_utf8_lossy(&output.stdout).trim() != format!("agent-browser {VERSION}")
    {
        return Err(Error::message(
            "agent_browser_binary_cannot_run_on_this_host",
        ));
    }
    Ok(())
}

pub struct AgentBrowser {
    bridge: Bridge,
    directory: PathBuf,
    binary: PathBuf,
    started: bool,
    pinned: bool,
    target: String,
}
impl AgentBrowser {
    pub fn attach(page: &CdpSession, target: &str, presentation: &str) -> Result<Self, Error> {
        let binary = install()?;
        let bridge = Bridge::start(page, target, presentation)?;
        // Short private IPC path; a fresh capture never reuses another daemon.
        let directory = std::env::temp_dir().join(format!("nova-ab-{}", super::protocol::uuid()));
        osutil::create_private_dir(&directory)?;
        osutil::write_private(&directory.join("config.json"), b"{}")?;
        Ok(Self {
            bridge,
            directory,
            binary,
            started: false,
            pinned: false,
            target: target.to_owned(),
        })
    }
    fn ensure_attached(&mut self) -> Result<(), Error> {
        if !self.pinned {
            self.started = true;
            // Bind the existing captured page before upstream strict pinning.
            let attached = self.run(&["tab".into(), "list".into()], Duration::from_secs(25))?;
            if attached["ok"] != true {
                return Err(Error::message("agent_browser_attach_failed"));
            }
            self.pinned = true;
        }
        Ok(())
    }
    pub fn access(&mut self) -> Result<Value, Error> {
        self.ensure_attached()?;
        let env = json!({
            "AGENT_BROWSER_CDP": self.bridge.endpoint(),
            "AGENT_BROWSER_SOCKET_DIR": self.directory,
            "AGENT_BROWSER_CONFIG": self.directory.join("config.json"),
            "AGENT_BROWSER_SESSION": "nova",
            "AGENT_BROWSER_PIN_TAB": "1",
            "AGENT_BROWSER_DEFAULT_TIMEOUT": "15000",
            "AGENT_BROWSER_IDLE_TIMEOUT_MS": "300000"
        });
        let config = self.directory.join("access.json");
        osutil::write_private(
            &config,
            json!({"binary":self.binary,"env":env,"capturedTargetId":self.target})
                .to_string()
                .as_bytes(),
        )?;
        let mut result = json!({"configPath":config,"binary":self.binary,"capturedTargetId":self.target,"scope":"owned-screen-browser"});
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let launcher = self.directory.join("agent-browser");
            let mut script = "#!/bin/sh\n# Private connection to this Canvas screen; invalid after its source retires.\numask 077\nexec env".to_owned();
            for (key, value) in env.as_object().unwrap() {
                script.push(' ');
                script.push_str(&shell_quote(&format!("{key}={}", value.as_str().unwrap())));
            }
            script.push(' ');
            script.push_str(&shell_quote(&self.binary.to_string_lossy()));
            script.push_str(" \"$@\"\n");
            osutil::write_private(&launcher, script.as_bytes())?;
            fs::set_permissions(&launcher, fs::Permissions::from_mode(0o700))?;
            result["launcherPath"] = json!(launcher);
        }
        Ok(json!({"ok":true,"backend":"agent-browser","backendVersion":VERSION,"result":result}))
    }
    pub fn command(&mut self, args: &Value, presentation: &str) -> Result<Value, Error> {
        if args["action"] == "access" {
            return self.access();
        }
        let mut command = command_args(args, presentation)?;
        let screenshot = args["action"] == "screenshot";
        let image = self
            .directory
            .join(format!("{}.jpg", super::protocol::uuid()));
        if screenshot {
            command = vec!["screenshot".into(), image.to_string_lossy().into_owned()];
        }
        self.ensure_attached()?;
        if args["action"] == "canvas" {
            let tabs = self.run(&["tab".into(), "list".into()], Duration::from_secs(25))?;
            let tab = tabs["result"]["tabs"]
                .as_array()
                .and_then(|tabs| tabs.iter().find(|t| t["targetId"] == self.target))
                .and_then(|t| t["tabId"].as_str())
                .ok_or_else(|| Error::message("captured_tab_closed_restart_display"))?;
            let selected = self.run(&["tab".into(), tab.into()], Duration::from_secs(25))?;
            if selected["ok"] != true {
                return Ok(selected);
            }
        }
        let mut result = self.run(&command, Duration::from_secs(35))?;
        if screenshot && result["ok"] == true {
            use base64::Engine;
            let bytes = fs::read(&image)?;
            let _ = fs::remove_file(&image);
            if bytes.len() > 4_000_000 {
                return Err(Error::message("agent_browser_screenshot_too_large"));
            }
            result["result"] = json!({"mimeType":"image/jpeg","image":base64::engine::general_purpose::STANDARD.encode(bytes)});
        }
        Ok(result)
    }
    fn run(&self, args: &[String], timeout: Duration) -> Result<Value, Error> {
        let mut command = Command::new(&self.binary);
        for (key, _) in std::env::vars_os() {
            if key.to_string_lossy().starts_with("AGENT_BROWSER_") {
                command.env_remove(key);
            }
        }
        command
            .env("AGENT_BROWSER_CDP", self.bridge.endpoint())
            .env("AGENT_BROWSER_SOCKET_DIR", &self.directory)
            .env("AGENT_BROWSER_CONFIG", self.directory.join("config.json"))
            .env("AGENT_BROWSER_DEFAULT_TIMEOUT", "15000")
            .env("AGENT_BROWSER_IDLE_TIMEOUT_MS", "300000")
            .env("AGENT_BROWSER_SCREENSHOT_FORMAT", "jpeg")
            .env("AGENT_BROWSER_SCREENSHOT_QUALITY", "65");
        command.args(["--session", "nova", "--json"]);
        if self.pinned {
            command.arg("--pin-tab");
        }
        command
            .args(["batch", "--bail"])
            .current_dir(&self.directory)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = command
            .spawn()
            .map_err(|_| Error::message("agent_browser_start_failed"))?;
        let stdout = child.stdout.take().unwrap();
        let stderr = child.stderr.take().unwrap();
        let out = thread::spawn(move || crate::process::bounded_read(stdout, 2_200_000));
        let err = thread::spawn(move || crate::process::bounded_read(stderr, 200_000));
        let input = json!([args]).to_string();
        if child
            .stdin
            .take()
            .unwrap()
            .write_all(input.as_bytes())
            .is_err()
        {
            let _ = child.kill();
            let _ = child.wait();
            return Err(Error::message("agent_browser_input_failed"));
        }
        let deadline = Instant::now() + timeout;
        loop {
            if child.try_wait()?.is_some() {
                break;
            }
            if Instant::now() >= deadline {
                let _ = child.kill();
                let _ = child.wait();
                return Err(Error::message("agent_browser_unknown_outcome"));
            }
            thread::sleep(Duration::from_millis(20));
        }
        let stdout = out
            .join()
            .map_err(|_| Error::message("agent_browser_output_failed"))??;
        let stderr = err
            .join()
            .map_err(|_| Error::message("agent_browser_output_failed"))??;
        let values: Value = serde_json::from_slice(&stdout).unwrap_or(Value::Null);
        if values[0]["success"] != true {
            let path = self.directory.join("last-error.json");
            osutil::write_private(
                &path,
                json!({"reply":values,"stderr":String::from_utf8_lossy(&stderr)})
                    .to_string()
                    .as_bytes(),
            )?;
            return Ok(
                json!({"ok":false,"backend":"agent-browser","backendVersion":VERSION,"error":{"code":"agent_browser_action_failed","diagnosticPath":path,"message":"Inspect the private diagnostic and actual page state before retrying."}}),
            );
        }
        Ok(
            json!({"ok":true,"backend":"agent-browser","backendVersion":VERSION,"result":values[0]["result"]}),
        )
    }
    pub fn close(&mut self) {
        if self.started {
            let _ = self.run(&["close".into()], Duration::from_secs(5));
            self.started = false;
        }
        self.bridge.close();
    }
}
impl Drop for AgentBrowser {
    fn drop(&mut self) {
        self.close();
        let _ = fs::remove_dir_all(&self.directory);
    }
}

fn required<'a>(args: &'a Value, name: &str) -> Result<&'a str, Error> {
    args[name]
        .as_str()
        .ok_or_else(|| Error::message("agent_browser_argument_required"))
}
#[cfg(unix)]
fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

pub fn command_args(args: &Value, presentation: &str) -> Result<Vec<String>, Error> {
    let argv = if let Some(argv) = args["argv"].as_array() {
        argv.iter()
            .map(|v| {
                v.as_str()
                    .map(str::to_owned)
                    .ok_or_else(|| Error::message("agent_browser_argv_requires_strings"))
            })
            .collect::<Result<Vec<_>, _>>()?
    } else {
        match required(args, "action")? {
            "navigate" => vec!["open".into(), required(args, "url")?.into()],
            "canvas" => return Ok(vec!["open".into(), presentation.to_owned()]),
            "inspect" | "snapshot" => vec!["snapshot".into(), "-i".into()],
            "screenshot" => vec!["screenshot".into()],
            "click" => vec!["click".into(), required(args, "selector")?.into()],
            "fill" => vec![
                "fill".into(),
                required(args, "selector")?.into(),
                required(args, "text")?.into(),
            ],
            "key" => vec!["press".into(), required(args, "key")?.into()],
            "script" => vec![
                "eval".into(),
                format!("(async()=>{{{}}})()", required(args, "script")?),
            ],
            "reload" => vec!["reload".into()],
            _ => return Err(Error::message("unsupported_agent_browser_action")),
        }
    };
    if argv.is_empty()
        || argv.len() > 4096
        || argv.iter().map(String::len).sum::<usize>() > 300_000
        || argv.iter().any(|s| s.contains('\0'))
    {
        return Err(Error::message("invalid_agent_browser_argv"));
    }
    Ok(argv)
}

#[cfg(test)]
mod tests {
    use super::*;
    const URL: &str = "https://nova.ardabot.ai/appliance";
    #[test]
    fn translates_aliases_to_upstream_commands_and_keeps_sensitive_text_in_stdin() {
        assert_eq!(
            command_args(
                &json!({"action":"fill","selector":"@e2","text":"private value"}),
                URL
            )
            .unwrap(),
            vec!["fill", "@e2", "private value"]
        );
        assert_eq!(
            command_args(&json!({"argv":["snapshot","-i"]}), URL).unwrap(),
            vec!["snapshot", "-i"]
        );
    }
    #[test]
    fn upstream_commands_options_and_paths_pass_through_without_an_allowlist() {
        for argv in [
            json!(["tab", "new", "about:blank"]),
            json!(["snapshot", "--whatever-upstream-adds"]),
            json!(["screenshot", "/private/full.png", "--full", "--annotate"]),
            json!(["upload", "#file", "/private/image.jpg"]),
            json!(["network", "requests"]),
            json!(["cookies", "get"]),
            json!(["pdf", "/private/page.pdf"]),
            json!(["fill", "@e2", "--literal-text"]),
        ] {
            assert_eq!(
                command_args(&json!({"argv":argv}), URL).unwrap(),
                serde_json::from_value::<Vec<String>>(argv).unwrap()
            );
        }
        assert!(command_args(&json!({"argv":[]}), URL).is_err());
        assert!(command_args(&json!({"argv":["eval","bad\0argument"]}), URL).is_err());
        assert_eq!(
            command_args(&json!({"action":"canvas"}), URL).unwrap(),
            vec!["open", URL]
        );
    }
    #[cfg(unix)]
    #[test]
    fn private_launcher_quotes_shell_metacharacters_as_literal_values() {
        let value = "private ' $HOME `uname` $(id)\nvalue";
        let output = Command::new("sh")
            .args(["-c", &format!("printf %s {}", shell_quote(value))])
            .output()
            .unwrap();
        assert_eq!(String::from_utf8(output.stdout).unwrap(), value);
    }
}
