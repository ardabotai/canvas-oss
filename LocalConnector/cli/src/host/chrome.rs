use crate::{osutil, Error};
use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::process::Command;

#[cfg(unix)]
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
#[cfg(unix)]
use std::os::unix::process::CommandExt;
#[cfg(unix)]
use std::process::{Child, Stdio};

pub struct ChromeProcess {
    #[cfg(unix)]
    child: Child,
    #[cfg(windows)]
    process: win::OwnedProcess,
    #[cfg(windows)]
    job: Option<std::os::windows::io::OwnedHandle>,
    profile: PathBuf,
    extension: PathBuf,
    pub read: Option<File>,
    pub write: Option<File>,
}

impl ChromeProcess {
    pub fn spawn(
        executable: &Path,
        profile: PathBuf,
        extension: PathBuf,
        hidden: bool,
        url: &str,
    ) -> Result<Self, Error> {
        #[cfg(unix)]
        {
            spawn_unix(executable, profile, extension, hidden, url)
        }
        #[cfg(windows)]
        {
            win::spawn(executable, profile, extension, hidden, url)
        }
    }

    #[allow(dead_code)]
    pub fn launch_args(hidden: bool) -> Vec<&'static str> {
        let mut args = vec![
            "--remote-debugging-pipe",
            "--enable-unsafe-extension-debugging",
            "--auto-accept-this-tab-capture",
            "--window-size=1920,1080",
        ];
        if hidden {
            args.push("--window-position=-3000,-3000");
        } else {
            args.push("--headless=new");
        }
        args
    }

    pub fn close(mut self) {
        let exited = self.try_reap();
        if osutil::should_signal_owned_tree(exited) {
            self.signal_owned_tree(false);
        }
        let mut exited = exited;
        if !exited {
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
            while std::time::Instant::now() < deadline {
                if self.try_reap() {
                    exited = true;
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
        }
        // Never SIGKILL a PGID after the child has exited: setsid makes
        // PGID == PID, and a reused PGID can be another Cast host.
        // Windows Job Objects are not reused that way; still only terminate
        // while the owned Chrome process is alive.
        if osutil::should_signal_owned_tree(exited) {
            self.signal_owned_tree(true);
        }
        if !exited {
            #[cfg(unix)]
            {
                let _ = self.wait_exit();
            }
            #[cfg(windows)]
            {
                if !self.wait_exit() {
                    self.terminate_owned_process();
                    let _ = self.wait_exit();
                }
            }
        }
        self.drop_job();
        let _ = fs::remove_dir_all(&self.profile);
        let _ = fs::remove_dir_all(&self.extension);
    }

    fn try_reap(&mut self) -> bool {
        #[cfg(unix)]
        {
            self.child.try_wait().ok().flatten().is_some()
        }
        #[cfg(windows)]
        {
            self.process.try_wait().ok().flatten().is_some()
        }
    }

    fn wait_exit(&mut self) -> bool {
        #[cfg(unix)]
        {
            self.child.wait().is_ok()
        }
        #[cfg(windows)]
        {
            self.process
                .wait_ms(WINDOWS_WAIT_EXIT_MS)
                .ok()
                .flatten()
                .is_some()
        }
    }

    #[cfg(windows)]
    fn terminate_owned_process(&self) {
        self.process.terminate();
    }

    fn signal_owned_tree(&self, kill: bool) {
        #[cfg(unix)]
        {
            let pid = self.child.id() as i32;
            if pid > 1 {
                unsafe {
                    libc::kill(-pid, if kill { libc::SIGKILL } else { libc::SIGTERM });
                }
            }
        }
        #[cfg(windows)]
        {
            match windows_owned_kill(self.job.is_some(), false, kill) {
                WindowsOwnedKill::Job => win::signal_job(self.job.as_ref(), true),
                WindowsOwnedKill::Process => self.process.terminate(),
                WindowsOwnedKill::None => {}
            }
        }
    }

    fn drop_job(&mut self) {
        #[cfg(windows)]
        {
            self.job.take();
        }
    }
}

#[cfg(unix)]
fn spawn_unix(
    executable: &Path,
    profile: PathBuf,
    extension: PathBuf,
    hidden: bool,
    url: &str,
) -> Result<ChromeProcess, Error> {
    let mut from_chrome = [0; 2];
    let mut to_chrome = [0; 2];
    if unsafe { libc::pipe(from_chrome.as_mut_ptr()) } != 0
        || unsafe { libc::pipe(to_chrome.as_mut_ptr()) } != 0
    {
        return Err(Error::message("host_start_failed"));
    }
    // Keep child source descriptors away from Chrome's fixed fd 3/4. A
    // fresh process often allocates the first pipe at 3/4; closing that source
    // after dup2(4,4) used to close Chrome's output pipe itself.
    let from_read = unsafe { OwnedFd::from_raw_fd(from_chrome[0]) };
    let from_write = unsafe { OwnedFd::from_raw_fd(from_chrome[1]) };
    let to_read = unsafe { OwnedFd::from_raw_fd(to_chrome[0]) };
    let to_write = unsafe { OwnedFd::from_raw_fd(to_chrome[1]) };
    for fd in [
        from_read.as_raw_fd(),
        from_write.as_raw_fd(),
        to_read.as_raw_fd(),
        to_write.as_raw_fd(),
    ] {
        unsafe {
            libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC);
        }
    }
    let duplicate = |fd| -> Result<OwnedFd, Error> {
        let raw = unsafe { libc::fcntl(fd, libc::F_DUPFD_CLOEXEC, 10) };
        if raw < 0 {
            return Err(std::io::Error::last_os_error().into());
        }
        Ok(unsafe { OwnedFd::from_raw_fd(raw) })
    };
    let child_read = duplicate(to_read.as_raw_fd())?;
    let child_write = duplicate(from_write.as_raw_fd())?;
    let mut command = Command::new(executable);
    apply_chrome_args(&mut command, &profile, &extension, hidden, url);
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let read_for_child = child_read.as_raw_fd();
    let write_for_child = child_write.as_raw_fd();
    unsafe {
        command.pre_exec(move || {
            if libc::setsid() < 0 {
                return Err(std::io::Error::last_os_error());
            }
            if libc::dup2(read_for_child, 3) < 0 || libc::dup2(write_for_child, 4) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            libc::close(read_for_child);
            libc::close(write_for_child);
            Ok(())
        });
    }
    let child = command
        .spawn()
        .map_err(|_| Error::message("host_start_failed"))?;
    Ok(ChromeProcess {
        child,
        profile,
        extension,
        read: Some(File::from(from_read)),
        write: Some(File::from(to_write)),
    })
}

fn apply_chrome_args(
    command: &mut Command,
    profile: &Path,
    extension: &Path,
    hidden: bool,
    url: &str,
) {
    command
        .arg(format!("--user-data-dir={}", profile.display()))
        .arg("--remote-debugging-pipe")
        .arg("--enable-unsafe-extension-debugging")
        .arg("--disable-features=DisableLoadExtensionCommandLineSwitch")
        .arg(format!("--load-extension={}", extension.display()))
        .arg(format!(
            "--disable-extensions-except={}",
            extension.display()
        ))
        .arg("--autoplay-policy=no-user-gesture-required")
        .arg("--auto-accept-this-tab-capture")
        .arg("--disable-background-timer-throttling")
        .arg("--disable-backgrounding-occluded-windows")
        .arg("--disable-renderer-backgrounding")
        .arg("--window-size=1920,1080")
        .arg("--no-first-run")
        .arg("--no-default-browser-check")
        .arg("--disable-sync");
    if hidden {
        command.arg("--window-position=-3000,-3000");
    } else {
        command.arg("--headless=new");
    }
    if !url.is_empty() {
        command.arg(url);
    }
}

#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn should_signal_group(child_exited: bool) -> bool {
    osutil::should_signal_owned_tree(child_exited)
}

/// Windows Chrome kill. Job Object is preferred; the owned process handle
/// is the fallback when assignment failed or no job exists.
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum WindowsOwnedKill {
    None,
    Job,
    Process,
}

#[cfg_attr(not(any(windows, test)), allow(dead_code))]
pub(crate) fn windows_owned_kill(
    job_assigned: bool,
    child_exited: bool,
    kill: bool,
) -> WindowsOwnedKill {
    if child_exited || !kill {
        return WindowsOwnedKill::None;
    }
    if job_assigned {
        WindowsOwnedKill::Job
    } else {
        WindowsOwnedKill::Process
    }
}

/// `WaitForSingleObject` budget after a kill. Never `INFINITE`: a
/// restricted nested-job host can fail `TerminateJobObject` and leave Chrome.
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
pub(crate) const WINDOWS_WAIT_EXIT_MS: u32 = 5_000;

pub fn extract_extension() -> Result<PathBuf, Error> {
    let dir = tempfile_dir("nova-host-ext-")?;
    fs::write(
        dir.join("manifest.json"),
        include_str!("../../../host/extension/manifest.json"),
    )?;
    fs::write(
        dir.join("rtc.js"),
        include_str!("../../../host/extension/rtc.js"),
    )?;
    fs::write(
        dir.join("capture.js"),
        include_str!("../../../host/extension/capture.js"),
    )?;
    fs::write(
        dir.join("capture.html"),
        include_str!("../../../host/extension/capture.html"),
    )?;
    Ok(dir)
}

pub fn temp_profile() -> Result<PathBuf, Error> {
    tempfile_dir("nova-host-")
}

fn tempfile_dir(prefix: &str) -> Result<PathBuf, Error> {
    let base = std::env::temp_dir().join(format!("{prefix}{}", std::process::id()));
    let mut n = 0u32;
    loop {
        let path = base
            .parent()
            .unwrap()
            .join(format!("{}{}-{}", prefix, std::process::id(), n));
        match fs::create_dir(&path) {
            Ok(()) => return Ok(path),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists && n < 32 => n += 1,
            Err(_) => return Err(Error::message("host_start_failed")),
        }
    }
}

#[cfg(windows)]
mod win {
    use super::*;
    use crate::Error;
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::{FromRawHandle, OwnedHandle, RawHandle};
    use std::ptr;
    use windows_sys::Win32::Foundation::{
        CloseHandle, HANDLE, INVALID_HANDLE_VALUE, WAIT_OBJECT_0, WAIT_TIMEOUT,
    };
    use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Pipes::CreatePipe;
    use windows_sys::Win32::System::Threading::{
        CreateProcessW, GetExitCodeProcess, ResumeThread, TerminateProcess, WaitForSingleObject,
        CREATE_NEW_PROCESS_GROUP, CREATE_NO_WINDOW, CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT,
        PROCESS_INFORMATION, STARTF_USESTDHANDLES, STARTUPINFOW,
    };

    pub struct OwnedProcess {
        handle: OwnedHandle,
        thread: Option<OwnedHandle>,
    }

    impl OwnedProcess {
        pub fn try_wait(&mut self) -> std::io::Result<Option<u32>> {
            match unsafe { WaitForSingleObject(self.handle.as_raw() as HANDLE, 0) } {
                WAIT_OBJECT_0 => {
                    let mut code = 0u32;
                    if unsafe { GetExitCodeProcess(self.handle.as_raw() as HANDLE, &mut code) } == 0
                    {
                        return Err(std::io::Error::last_os_error());
                    }
                    Ok(Some(code))
                }
                WAIT_TIMEOUT => Ok(None),
                _ => Err(std::io::Error::last_os_error()),
            }
        }

        pub fn wait(&mut self) -> std::io::Result<u32> {
            self.wait_ms(super::WINDOWS_WAIT_EXIT_MS)?.ok_or_else(|| {
                std::io::Error::new(std::io::ErrorKind::TimedOut, "chrome_wait_timeout")
            })
        }

        pub fn wait_ms(&mut self, timeout_ms: u32) -> std::io::Result<Option<u32>> {
            match unsafe { WaitForSingleObject(self.handle.as_raw() as HANDLE, timeout_ms) } {
                WAIT_OBJECT_0 => {
                    let mut code = 0u32;
                    if unsafe { GetExitCodeProcess(self.handle.as_raw() as HANDLE, &mut code) } == 0
                    {
                        return Err(std::io::Error::last_os_error());
                    }
                    Ok(Some(code))
                }
                WAIT_TIMEOUT => Ok(None),
                _ => Err(std::io::Error::last_os_error()),
            }
        }

        pub fn terminate(&self) {
            unsafe {
                TerminateProcess(self.handle.as_raw() as HANDLE, 1);
            }
        }
    }

    trait RawOf {
        fn as_raw(&self) -> RawHandle;
    }
    impl RawOf for OwnedHandle {
        fn as_raw(&self) -> RawHandle {
            std::os::windows::io::AsRawHandle::as_raw_handle(self)
        }
    }

    pub fn spawn(
        executable: &Path,
        profile: PathBuf,
        extension: PathBuf,
        hidden: bool,
        url: &str,
    ) -> Result<ChromeProcess, Error> {
        let mut sa = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: ptr::null_mut(),
            bInheritHandle: 1,
        };
        let mut from_rd = INVALID_HANDLE_VALUE;
        let mut from_wr = INVALID_HANDLE_VALUE;
        let mut to_rd = INVALID_HANDLE_VALUE;
        let mut to_wr = INVALID_HANDLE_VALUE;
        if unsafe { CreatePipe(&mut from_rd, &mut from_wr, &mut sa, 0) } == 0
            || unsafe { CreatePipe(&mut to_rd, &mut to_wr, &mut sa, 0) } == 0
        {
            return Err(Error::message("host_start_failed"));
        }
        // Parent ends must not be inherited; child CRT fds 3/4 are the others.
        clear_inherit(from_rd);
        clear_inherit(to_wr);

        let mut args = Command::new(executable);
        apply_chrome_args(&mut args, &profile, &extension, hidden, url);
        let cmdline = command_line(executable, args.get_args());
        let mut cmdline_wide = wide(&cmdline);
        let exe_wide = wide(executable.as_os_str());

        let mut reserved2 = crt_reserved2(to_rd, from_wr);
        let mut si: STARTUPINFOW = unsafe { std::mem::zeroed() };
        si.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
        si.dwFlags = STARTF_USESTDHANDLES;
        si.cbReserved2 = reserved2.len() as u16;
        si.lpReserved2 = reserved2.as_mut_ptr();

        let mut pi: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
        let flags = CREATE_SUSPENDED
            | CREATE_UNICODE_ENVIRONMENT
            | CREATE_NEW_PROCESS_GROUP
            | CREATE_NO_WINDOW;
        let created = unsafe {
            CreateProcessW(
                exe_wide.as_ptr(),
                cmdline_wide.as_mut_ptr(),
                ptr::null_mut(),
                ptr::null_mut(),
                1,
                flags,
                ptr::null_mut(),
                ptr::null(),
                &mut si,
                &mut pi,
            )
        };
        // Child-only pipe ends are now owned by Chrome (or failed spawn).
        unsafe {
            CloseHandle(to_rd);
            CloseHandle(from_wr);
        }
        if created == 0 {
            unsafe {
                CloseHandle(from_rd);
                CloseHandle(to_wr);
            }
            return Err(Error::message("host_start_failed"));
        }

        let mut job = create_job();
        if let Some(ref job_handle) = job {
            let assigned =
                unsafe { AssignProcessToJobObject(job_handle.as_raw() as HANDLE, pi.hProcess) };
            if assigned == 0 {
                // Nested-job hosts (some CI) may refuse assignment. Drop the
                // unused job so close() uses TerminateProcess + a bounded wait.
                job = None;
            }
        }
        unsafe {
            ResumeThread(pi.hThread);
        }
        let process = OwnedProcess {
            handle: unsafe { OwnedHandle::from_raw_handle(pi.hProcess as RawHandle) },
            thread: Some(unsafe { OwnedHandle::from_raw_handle(pi.hThread as RawHandle) }),
        };
        let _ = process.thread.as_ref();
        Ok(ChromeProcess {
            process,
            job,
            profile,
            extension,
            read: Some(unsafe { File::from(OwnedHandle::from_raw_handle(from_rd as RawHandle)) }),
            write: Some(unsafe { File::from(OwnedHandle::from_raw_handle(to_wr as RawHandle)) }),
        })
    }

    fn create_job() -> Option<OwnedHandle> {
        let handle = unsafe { CreateJobObjectW(ptr::null(), ptr::null()) };
        if handle.is_null() || handle == INVALID_HANDLE_VALUE {
            return None;
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let ok = unsafe {
            SetInformationJobObject(
                handle,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const _,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        };
        if ok == 0 {
            unsafe {
                CloseHandle(handle);
            }
            return None;
        }
        Some(unsafe { OwnedHandle::from_raw_handle(handle as RawHandle) })
    }

    pub fn signal_job(job: Option<&OwnedHandle>, kill: bool) {
        let Some(job) = job else {
            return;
        };
        if kill {
            unsafe {
                TerminateJobObject(job.as_raw() as HANDLE, 1);
            }
        }
    }

    fn clear_inherit(handle: HANDLE) {
        use windows_sys::Win32::Foundation::{SetHandleInformation, HANDLE_FLAG_INHERIT};
        unsafe {
            SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0);
        }
    }

    fn wide(value: impl AsRef<OsStr>) -> Vec<u16> {
        value
            .as_ref()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    fn command_line(exe: &Path, args: std::process::CommandArgs<'_>) -> String {
        let mut line = win_quote(&exe.to_string_lossy());
        for arg in args {
            line.push(' ');
            line.push_str(&win_quote(&arg.to_string_lossy()));
        }
        line
    }

    fn win_quote(arg: &str) -> String {
        if arg.is_empty() {
            return "\"\"".into();
        }
        if !arg.bytes().any(|b| matches!(b, b' ' | b'\t' | b'"')) {
            return arg.to_owned();
        }
        let mut out = String::from("\"");
        let mut slashes = 0usize;
        for c in arg.chars() {
            match c {
                '\\' => slashes += 1,
                '"' => {
                    out.push_str(&"\\".repeat(slashes * 2 + 1));
                    out.push('"');
                    slashes = 0;
                }
                _ => {
                    out.push_str(&"\\".repeat(slashes));
                    out.push(c);
                    slashes = 0;
                }
            }
        }
        out.push_str(&"\\".repeat(slashes));
        out.push('"');
        out
    }

    /// MSVCRT startup blob so Chrome `_get_osfhandle(3/4)` sees the CDP pipes.
    fn crt_reserved2(child_read: HANDLE, child_write: HANDLE) -> Vec<u8> {
        const FOPEN: u8 = 0x01;
        const FPIPE: u8 = 0x08;
        let count: i32 = 5;
        let mut buf = Vec::new();
        buf.extend_from_slice(&count.to_ne_bytes());
        buf.extend_from_slice(&[0u8, 0, 0, FOPEN | FPIPE, FOPEN | FPIPE]);
        for handle in [
            INVALID_HANDLE_VALUE,
            INVALID_HANDLE_VALUE,
            INVALID_HANDLE_VALUE,
            child_read,
            child_write,
        ] {
            buf.extend_from_slice(&(handle as usize).to_ne_bytes());
        }
        buf
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;
    use std::process::Command;

    #[test]
    fn chrome_launch_keeps_pipe_debugging_and_tab_capture() {
        let headed = ChromeProcess::launch_args(false);
        assert!(headed.contains(&"--remote-debugging-pipe"));
        assert!(headed.contains(&"--auto-accept-this-tab-capture"));
        assert!(headed.contains(&"--headless=new"));
        assert!(!headed.contains(&"--remote-debugging-port=0"));
        let hidden = ChromeProcess::launch_args(true);
        assert!(hidden.contains(&"--window-position=-3000,-3000"));
    }

    #[test]
    fn chrome_launch_opens_the_appliance_url() {
        let mut command = Command::new("chrome");
        apply_chrome_args(
            &mut command,
            Path::new("/tmp/profile"),
            Path::new("/tmp/ext"),
            false,
            "https://nova.ardabot.ai/appliance",
        );
        let args: Vec<String> = command
            .get_args()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect();
        assert!(
            args.iter()
                .any(|arg| arg == "https://nova.ardabot.ai/appliance"),
            "Kitchen launched Chrome with no URL; the appliance page never committed: {args:?}"
        );
        assert!(
            !args.iter().any(|arg| arg.contains("about:blank")),
            "{args:?}"
        );
        assert_eq!(
            args.last().map(String::as_str),
            Some("https://nova.ardabot.ai/appliance")
        );
    }

    #[test]
    fn extension_is_embedded_in_the_binary() {
        let dir = extract_extension().unwrap();
        let manifest = fs::read_to_string(dir.join("manifest.json")).unwrap();
        assert!(manifest.contains("tabCapture"));
        assert!(
            manifest.contains("\"tabs\""),
            "tab query by appliance URL needs the tabs permission"
        );
        assert!(dir.join("capture.js").is_file());
        assert!(dir.join("rtc.js").is_file());
        let html = fs::read_to_string(dir.join("capture.html")).unwrap();
        assert!(html.find("rtc.js").unwrap() < html.find("capture.js").unwrap());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn cleanup_does_not_signal_a_reused_process_group_after_exit() {
        assert!(should_signal_group(false));
        assert!(!should_signal_group(true));
    }

    #[test]
    fn windows_job_failure_uses_process_handle_and_bounded_wait() {
        assert_eq!(
            windows_owned_kill(false, false, true),
            WindowsOwnedKill::Process
        );
        assert_eq!(windows_owned_kill(true, false, true), WindowsOwnedKill::Job);
        assert_eq!(
            windows_owned_kill(false, true, true),
            WindowsOwnedKill::None
        );
        assert_eq!(
            windows_owned_kill(false, false, false),
            WindowsOwnedKill::None
        );
        assert_eq!(windows_owned_kill(true, true, true), WindowsOwnedKill::None);
        assert_ne!(
            WINDOWS_WAIT_EXIT_MS,
            u32::MAX,
            "close() must not WaitForSingleObject(INFINITE) after a missing job"
        );
    }
}
