use std::env;
use std::path::{Path, PathBuf};

/// Well-known Chrome / Chromium / Chrome for Testing locations.
/// `os` is `macos`, `linux`, or `windows` so every list is testable on CI.
pub fn chrome_candidates_for(os: &str) -> Vec<PathBuf> {
    match os {
        "macos" => vec![
            PathBuf::from("/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"),
            PathBuf::from("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
            PathBuf::from("/Applications/Chromium.app/Contents/MacOS/Chromium"),
        ],
        "linux" => vec![
            PathBuf::from("/opt/google/chrome/chrome"),
            PathBuf::from("/usr/bin/google-chrome-stable"),
            PathBuf::from("/usr/bin/google-chrome"),
            PathBuf::from("/usr/bin/google-chrome-for-testing"),
            PathBuf::from("/usr/bin/chromium-browser"),
            PathBuf::from("/usr/bin/chromium"),
            PathBuf::from("/snap/bin/chromium"),
        ],
        "windows" => {
            let mut paths = vec![
                PathBuf::from(r"C:\Program Files\Google\Chrome\Application\chrome.exe"),
                PathBuf::from(r"C:\Program Files\Google\Chrome for Testing\chrome.exe"),
                PathBuf::from(r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"),
                PathBuf::from(r"C:\Program Files (x86)\Google\Chrome for Testing\chrome.exe"),
                PathBuf::from(r"C:\Program Files\Chromium\Application\chrome.exe"),
            ];
            for root in [
                env::var_os("PROGRAMFILES"),
                env::var_os("PROGRAMFILES(X86)"),
                env::var_os("LOCALAPPDATA"),
            ]
            .into_iter()
            .flatten()
            {
                let root = PathBuf::from(root);
                paths.push(root.join("Google/Chrome/Application/chrome.exe"));
                paths.push(root.join("Google/Chrome for Testing/chrome.exe"));
                paths.push(root.join("Chromium/Application/chrome.exe"));
            }
            paths
        }
        _ => Vec::new(),
    }
}

pub fn current_os() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else {
        "linux"
    }
}

pub fn find_chrome() -> Option<PathBuf> {
    if let Ok(explicit) = env::var("NOVA_HOST_CHROME") {
        if !explicit.is_empty() && Path::new(&explicit).is_file() {
            return Some(PathBuf::from(explicit));
        }
    }
    find_chrome_auto()
}

/// Well-known locations and PATH only — does not treat a missing
/// `NOVA_HOST_CHROME` as an override.
pub fn find_chrome_auto() -> Option<PathBuf> {
    chrome_candidates_for(current_os())
        .into_iter()
        .find(|path| path.is_file())
        .or_else(find_chrome_on_path)
}

/// Explicit input/env path must exist. Auto-detect only when neither is set.
pub fn resolve_chrome(explicit: Option<&str>) -> Result<String, crate::Error> {
    if let Some(value) = explicit.filter(|value| !value.is_empty()) {
        return if Path::new(value).is_file() {
            Ok(value.to_owned())
        } else {
            Err(crate::Error::message("set_nova_host_chrome"))
        };
    }
    find_chrome()
        .map(|path| path.to_string_lossy().into_owned())
        .ok_or_else(|| crate::Error::message("set_nova_host_chrome"))
}

fn find_chrome_on_path() -> Option<PathBuf> {
    let names: &[&str] = if cfg!(windows) {
        &["chrome.exe", "chrome-headless-shell.exe"]
    } else {
        &[
            "google-chrome-stable",
            "google-chrome",
            "google-chrome-for-testing",
            "chromium-browser",
            "chromium",
        ]
    };
    let path = env::var_os("PATH")?;
    for dir in env::split_paths(&path) {
        for name in names {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn macos_linux_and_windows_chrome_paths_are_known() {
        let mac = chrome_candidates_for("macos");
        assert!(mac
            .iter()
            .any(|p| p.to_string_lossy().contains("Google Chrome.app")));
        assert!(mac
            .iter()
            .any(|p| p.to_string_lossy().contains("Chrome for Testing")));
        let linux = chrome_candidates_for("linux");
        assert!(linux.iter().any(|p| p.ends_with("google-chrome-stable")));
        assert!(linux
            .iter()
            .any(|p| p == Path::new("/opt/google/chrome/chrome")));
        let windows = chrome_candidates_for("windows");
        assert!(windows
            .iter()
            .any(|p| p.to_string_lossy().ends_with("chrome.exe")));
        assert!(windows
            .iter()
            .any(|p| p.to_string_lossy().contains("Chrome for Testing")));
        assert!(chrome_candidates_for("plan9").is_empty());
    }
}
