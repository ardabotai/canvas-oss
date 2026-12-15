//! Portable private dirs, pid liveness, detached spawn and exclusive locks.
//! Unix keeps mode/owner checks; Windows uses the same lock/dir shapes without chmod.
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::Path;
use std::process::Command;

#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};

pub fn pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(unix)]
    {
        let raw = pid as i32;
        if raw <= 0 {
            return false;
        }
        let rc = unsafe { libc::kill(raw, 0) };
        rc == 0 || std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
    }
    #[cfg(windows)]
    {
        win::pid_alive(pid)
    }
}

pub fn create_private_dir(path: &Path) -> io::Result<()> {
    #[cfg(unix)]
    {
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(path)?;
        let meta = fs::symlink_metadata(path)?;
        if !meta.is_dir()
            || meta.file_type().is_symlink()
            || meta.uid() != unsafe { libc::geteuid() }
        {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "unsafe private directory",
            ));
        }
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
        Ok(())
    }
    #[cfg(not(unix))]
    {
        fs::create_dir_all(path)?;
        let meta = fs::symlink_metadata(path)?;
        if !meta.is_dir() || meta.file_type().is_symlink() {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "unsafe private directory",
            ));
        }
        Ok(())
    }
}

pub fn open_private_write(path: &Path, create_new: bool) -> io::Result<File> {
    let mut opts = OpenOptions::new();
    opts.write(true).truncate(true);
    if create_new {
        opts.create_new(true);
    } else {
        opts.create(true);
    }
    #[cfg(unix)]
    {
        opts.mode(0o600);
    }
    opts.open(path)
}

pub fn write_private(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let tmp = path.with_extension(format!("{}.tmp", std::process::id()));
    {
        let mut file = open_private_write(&tmp, true)?;
        file.write_all(bytes)?;
        file.sync_all()?;
    }
    #[cfg(unix)]
    {
        fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600))?;
    }
    fs::rename(&tmp, path)?;
    Ok(())
}

/// Checkpoint publication: persist file contents and the replacement directory
/// entry before acknowledging. Keep ordinary write_private callers unchanged.
pub fn write_private_durable(path: &Path, bytes: &[u8]) -> io::Result<()> {
    write_private_finishing(path, bytes, durable_replace)
}

fn write_private_finishing(
    path: &Path,
    bytes: &[u8],
    finish: impl FnOnce(&Path, &Path) -> io::Result<()>,
) -> io::Result<()> {
    let tmp = path.with_extension(format!("{}.tmp", std::process::id()));
    {
        let mut file = open_private_write(&tmp, true)?;
        file.write_all(bytes)?;
        file.sync_all()?;
    }
    finish(&tmp, path)
}

#[cfg(unix)]
fn durable_replace(tmp: &Path, path: &Path) -> io::Result<()> {
    fs::rename(tmp, path)?;
    // fsync(file) alone does not persist the rename across OS/power loss.
    // Errors (including unsupported directory syncing) must reach the caller.
    File::open(
        path.parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(Path::new(".")),
    )?
    .sync_all()
}

#[cfg(windows)]
fn durable_replace(tmp: &Path, path: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
    };
    // Windows does not expose Unix directory fsync semantics. Its write-through
    // replacement waits for the move to reach disk; never fall back to rename.
    let from: Vec<u16> = tmp.as_os_str().encode_wide().chain(Some(0)).collect();
    let to: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    if unsafe {
        MoveFileExW(
            from.as_ptr(),
            to.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

pub fn set_private_file_mode(path: &Path) -> io::Result<()> {
    #[cfg(unix)]
    {
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    }
    let _ = path;
    Ok(())
}

#[cfg(unix)]
pub fn unix_mode(meta: &fs::Metadata) -> u32 {
    meta.permissions().mode()
}

/// Detach a long-lived child so CLI/MCP exit does not reap it with the parent tty group.
/// Unix: new session (setsid). Windows: new process group, no console window.
pub fn detach_command(command: &mut Command) {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        unsafe {
            command.pre_exec(|| {
                if libc::setsid() < 0 {
                    Err(io::Error::last_os_error())
                } else {
                    Ok(())
                }
            });
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(win::DETACH_FLAGS);
    }
}

pub fn try_exclusive_lock(file: &File) -> bool {
    #[cfg(unix)]
    {
        use std::os::fd::AsRawFd;
        unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) == 0 }
    }
    #[cfg(windows)]
    {
        win::try_exclusive_lock(file)
    }
}

pub fn stdin_is_tty() -> bool {
    #[cfg(unix)]
    {
        unsafe { libc::isatty(libc::STDIN_FILENO) == 1 }
    }
    #[cfg(windows)]
    {
        win::stdin_is_tty()
    }
}

/// Signal or terminate only the owned Chrome tree, and only while that child is still alive.
/// After exit, Unix PGID == PID can be reused by another Cast host; Windows Job Objects
/// are not reused that way, but we still refuse to terminate after wait() observes exit.
pub fn should_signal_owned_tree(child_exited: bool) -> bool {
    !child_exited
}

/// `GetExitCodeProcess` writes a `DWORD` (`u32`). windows-sys 0.59 `STILL_ACTIVE`
/// is `NTSTATUS` (`i32`). Compare through `i64` so the Windows MSVC job type-checks.
pub fn exit_code_is_still_active(code: u32, still_active: i32) -> bool {
    i64::from(code) == i64::from(still_active)
}

/// STATUS_PENDING / STILL_ACTIVE. The windows-sys constant is this value.
pub const WINDOWS_STILL_ACTIVE: i32 = 259;

const _: fn(u32, i32) -> bool = exit_code_is_still_active;

#[cfg(windows)]
mod win {
    use super::*;
    use std::os::windows::io::{AsRawHandle, RawHandle};
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, HANDLE, INVALID_HANDLE_VALUE, STILL_ACTIVE, WAIT_OBJECT_0,
        WAIT_TIMEOUT,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        LockFileEx, LOCKFILE_EXCLUSIVE_LOCK, LOCKFILE_FAIL_IMMEDIATELY,
    };
    use windows_sys::Win32::System::Console::{GetConsoleMode, GetStdHandle, STD_INPUT_HANDLE};
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, CREATE_NEW_PROCESS_GROUP, CREATE_NO_WINDOW,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows_sys::Win32::System::IO::OVERLAPPED;

    pub const DETACH_FLAGS: u32 = CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW;

    pub fn pid_alive(pid: u32) -> bool {
        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if handle.is_null() || handle == INVALID_HANDLE_VALUE {
            return false;
        }
        let mut code = 0u32;
        let ok = unsafe { GetExitCodeProcess(handle, &mut code) };
        unsafe { CloseHandle(handle) };
        ok != 0 && super::exit_code_is_still_active(code, STILL_ACTIVE)
    }

    pub fn try_exclusive_lock(file: &File) -> bool {
        let mut overlapped: OVERLAPPED = unsafe { std::mem::zeroed() };
        let handle = file.as_raw_handle() as HANDLE;
        let ok = unsafe {
            LockFileEx(
                handle,
                LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY,
                0,
                1,
                0,
                &mut overlapped,
            )
        };
        ok != 0 || unsafe { GetLastError() } == 0
    }

    pub fn stdin_is_tty() -> bool {
        let handle = unsafe { GetStdHandle(STD_INPUT_HANDLE) };
        if handle.is_null() || handle == INVALID_HANDLE_VALUE {
            return false;
        }
        let mut mode = 0u32;
        unsafe { GetConsoleMode(handle, &mut mode) != 0 }
    }

    #[allow(dead_code)]
    pub fn wait_timeout_zero(handle: RawHandle) -> io::Result<Option<u32>> {
        use windows_sys::Win32::System::Threading::WaitForSingleObject;
        match unsafe { WaitForSingleObject(handle as HANDLE, 0) } {
            WAIT_OBJECT_0 => {
                let mut code = 0u32;
                if unsafe { GetExitCodeProcess(handle as HANDLE, &mut code) } == 0 {
                    return Err(io::Error::last_os_error());
                }
                Ok(Some(code))
            }
            WAIT_TIMEOUT => Ok(None),
            _ => Err(io::Error::last_os_error()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn durable_replacement_preserves_old_file_until_finalization_and_propagates_failure() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("checkpoint.json");
        fs::write(&path, b"old").unwrap();
        let error = write_private_finishing(&path, b"approved", |tmp, destination| {
            assert_eq!(fs::read(destination)?, b"old");
            assert_eq!(fs::read(tmp)?, b"approved");
            durable_replace(tmp, destination)?;
            assert_eq!(fs::read(destination)?, b"approved");
            Err(io::Error::other("injected publication failure"))
        })
        .unwrap_err();
        assert_eq!(error.to_string(), "injected publication failure");
        write_private_durable(&path, b"retry").unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"retry");
        #[cfg(unix)]
        assert_eq!(unix_mode(&fs::metadata(&path).unwrap()) & 0o777, 0o600);
    }

    #[test]
    fn owned_tree_is_never_signaled_after_the_child_exits() {
        assert!(should_signal_owned_tree(false));
        assert!(!should_signal_owned_tree(true));
    }

    #[test]
    fn current_process_is_alive_and_a_bogus_pid_is_not() {
        assert!(pid_alive(std::process::id()));
        assert!(!pid_alive(0));
        assert!(!pid_alive(4_294_967_290));
    }

    #[test]
    fn windows_exit_code_still_active_compares_u32_to_i32_ntstatus() {
        let code: u32 = 259;
        let still_active: i32 = WINDOWS_STILL_ACTIVE;
        assert!(exit_code_is_still_active(code, still_active));
        assert!(!exit_code_is_still_active(0u32, still_active));
        assert!(!exit_code_is_still_active(1u32, still_active));
        assert_eq!(WINDOWS_STILL_ACTIVE, 259);
    }

    #[cfg(windows)]
    #[test]
    fn windows_sys_still_active_is_i32_and_matches_known_ntstatus() {
        use windows_sys::Win32::Foundation::STILL_ACTIVE;
        let still_active: i32 = STILL_ACTIVE;
        assert!(exit_code_is_still_active(259u32, still_active));
        assert_eq!(still_active, WINDOWS_STILL_ACTIVE);
    }
}
