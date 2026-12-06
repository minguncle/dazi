use std::ffi::OsString;
use std::os::unix::process::CommandExt;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use tauri::{AppHandle, Manager};

/// POSIX sh helper run in its own process group after `offer.install` on macOS: waits until the
/// exiting PID is gone (up to 15 s) plus 300 ms for LaunchServices/Dock to release the pinned slot,
/// then launches the `.app` without `-n` so macOS reuses the existing pinned Dock tile instead of
/// spawning a second icon beside it.
/// Positional arguments:
///   $1 = old PID, $2 = bundle path, $3 = opener binary ("/usr/bin/open" in production),
///   $4 = optional update log path (empty to skip), $5.. = extra app args forwarded via `--args`.
const RELAUNCH_SCRIPT: &str = r#"
pid="$1"
bundle="$2"
opener="$3"
log_file="$4"
shift 4
i=0
while [ "$i" -lt 300 ] && kill -0 "$pid" 2>/dev/null; do
    /bin/sleep 0.05 || break
    i=$((i + 1))
done
if kill -0 "$pid" 2>/dev/null; then
    if [ -n "$log_file" ]; then
        printf '%s Previous process still running after 15 seconds; automatic relaunch cancelled\n' "$(/bin/date +%s 2>/dev/null || echo 0)" >> "$log_file" 2>/dev/null || true
    fi
    exit 0
fi
/bin/sleep 0.3 || true
attempt=0
while [ "$attempt" -lt 3 ]; do
    if [ "$#" -gt 0 ]; then
        "$opener" "$bundle" --args "$@" && exit 0
    else
        "$opener" "$bundle" && exit 0
    fi
    attempt=$((attempt + 1))
    [ "$attempt" -lt 3 ] && /bin/sleep 0.5 || true
done
if [ -n "$log_file" ]; then
    printf '%s Application relaunch failed after 3 attempts\n' "$(/bin/date +%s 2>/dev/null || echo 0)" >> "$log_file" 2>/dev/null || true
fi
exit 1
"#;

/// Returns the enclosing `.app` bundle directory when `exe` sits at `<bundle>.app/Contents/MacOS/<bin>`.
pub fn bundle_root_from_exe(exe: &Path) -> Option<PathBuf> {
    let macos_dir = exe.parent()?;
    if macos_dir.components().next_back() != Some(Component::Normal(std::ffi::OsStr::new("MacOS"))) {
        return None;
    }
    let contents_dir = macos_dir.parent()?;
    if contents_dir.components().next_back() != Some(Component::Normal(std::ffi::OsStr::new("Contents"))) {
        return None;
    }
    let bundle_root = contents_dir.parent()?;
    if bundle_root.extension() != Some(std::ffi::OsStr::new("app")) {
        return None;
    }
    Some(bundle_root.to_path_buf())
}

/// Verifies that `bundle/Contents/Info.plist` exists and declares the expected bundle identifier
/// and main executable name, preventing crafted directories from being treated as the installed app.
fn verify_app_bundle_metadata(bundle: &Path, exe_name: &str, expected_id: &str) -> bool {
    let plist = bundle.join("Contents/Info.plist");
    if !plist.is_file() {
        return false;
    }
    let Ok(output) = Command::new("/usr/bin/plutil")
        .args(["-convert", "json", "-o", "-"])
        .arg(&plist)
        .stdin(Stdio::null())
        .output()
    else {
        return false;
    };
    if !output.status.success() {
        return false;
    }
    let Ok(parsed) = serde_json::from_slice::<serde_json::Value>(&output.stdout) else {
        return false;
    };
    let id_ok = parsed.get("CFBundleIdentifier").and_then(|v| v.as_str()) == Some(expected_id);
    let exe_ok = parsed.get("CFBundleExecutable").and_then(|v| v.as_str()) == Some(exe_name);
    id_ok && exe_ok
}

/// Resolves and verifies the running macOS `.app` bundle path using the same binary source as
/// `tauri::process::current_binary`.
pub fn current_app_bundle(app: &AppHandle) -> Option<PathBuf> {
    let exe = tauri::process::current_binary(&app.env()).ok()?;
    let bundle = bundle_root_from_exe(&exe)?;
    let exe_name = exe.file_name()?.to_str()?;
    if !verify_app_bundle_metadata(&bundle, exe_name, &app.config().identifier) {
        return None;
    }
    Some(bundle)
}

fn relaunch_command_args(
    pid: u32,
    bundle: &Path,
    opener: &Path,
    log_file: Option<&Path>,
    extra_args: &[OsString],
) -> Vec<OsString> {
    let mut args = Vec::with_capacity(7 + extra_args.len());
    args.push(OsString::from("-c"));
    args.push(OsString::from(RELAUNCH_SCRIPT));
    args.push(OsString::from("_"));
    args.push(OsString::from(pid.to_string()));
    args.push(bundle.as_os_str().to_os_string());
    args.push(opener.as_os_str().to_os_string());
    args.push(log_file.map(|p| p.as_os_str().to_os_string()).unwrap_or_default());
    args.extend(extra_args.iter().cloned());
    args
}

/// Restarts the installed macOS `.app` bundle after an update without hitting Tauri 2.12.x's
/// `open -n -g` race (which spawns the new instance while the old PID is still alive and leaves a
/// second unpinned Dock tile). Falls back to `app.restart()` if spawning the detached waiter fails.
pub fn restart_after_update(app: &AppHandle, bundle: &Path, log_file: Option<&Path>) {
    let extra_args: Vec<OsString> = app.env().args_os.iter().skip(1).cloned().collect();
    let args = relaunch_command_args(
        std::process::id(),
        bundle,
        Path::new("/usr/bin/open"),
        log_file,
        &extra_args,
    );
    match Command::new("/bin/sh")
        .args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .process_group(0)
        .spawn()
    {
        Ok(_) => {
            app.exit(0);
        }
        Err(err) => {
            eprintln!("[dazi-desktop] Unable to start update relaunch helper ({err}), using default restart");
            app.restart();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bundle_root_from_exe_only_accepts_macos_app_bundles() {
        assert_eq!(
            bundle_root_from_exe(Path::new("/Applications/搭子.app/Contents/MacOS/dazi-desktop")),
            Some(PathBuf::from("/Applications/搭子.app"))
        );
        assert_eq!(
            bundle_root_from_exe(Path::new("/Applications/My App.app/Contents/MacOS/dazi-desktop")),
            Some(PathBuf::from("/Applications/My App.app"))
        );
        assert_eq!(bundle_root_from_exe(Path::new("/Users/a/target/debug/dazi-desktop")), None);
        assert_eq!(bundle_root_from_exe(Path::new("/Applications/搭子/Contents/MacOS/dazi-desktop")), None);
        assert_eq!(bundle_root_from_exe(Path::new("/Applications/搭子.app/MacOS/dazi-desktop")), None);
        assert_eq!(bundle_root_from_exe(Path::new("/Applications/搭子.app/Contents/Resources/dazi-desktop")), None);
    }

    #[test]
    fn relaunch_command_args_passes_paths_positionally_without_new_instance_flag() {
        let bundle = Path::new("/Applications/搭子 'test'.app");
        let opener = Path::new("/usr/bin/open");
        let log_file = Path::new("/tmp/update-log.txt");
        let no_extra = relaunch_command_args(4242, bundle, opener, Some(log_file), &[]);
        assert_eq!(no_extra.len(), 7);
        assert_eq!(no_extra[0], "-c");
        let script = no_extra[1].to_str().expect("utf8 script");
        assert!(!script.contains("搭子"), "bundle path must be passed as positional arg, not interpolated");
        let opener_lines: Vec<&str> = script.lines().filter(|l| l.contains("$opener")).collect();
        assert_eq!(opener_lines.len(), 2, "expected opener invocation with and without extra args");
        for line in opener_lines {
            assert!(!line.contains(" -n"), "must not pass -n to opener: {line}");
            assert!(!line.contains(" -g"), "must not pass -g to opener: {line}");
        }
        assert!(script.contains("/bin/sleep"), "must use absolute /bin/sleep independent of PATH");
        assert_eq!(no_extra[2], "_");
        assert_eq!(no_extra[3], "4242");
        assert_eq!(no_extra[4], bundle.as_os_str());
        assert_eq!(no_extra[5], opener.as_os_str());
        assert_eq!(no_extra[6], log_file.as_os_str());

        let with_extra = relaunch_command_args(4242, bundle, opener, None, &[OsString::from("--flag"), OsString::from("a b")]);
        assert_eq!(with_extra.len(), 9);
        assert_eq!(with_extra[6], "");
        assert_eq!(with_extra[7], "--flag");
        assert_eq!(with_extra[8], "a b");

        // Verify shell syntax with /bin/sh -n
        let status = Command::new("/bin/sh")
            .args(["-n", "-c", script])
            .status()
            .expect("run /bin/sh -n");
        assert!(status.success(), "relaunch script failed /bin/sh -n syntax check");
    }

    #[test]
    fn verify_app_bundle_metadata_rejects_missing_or_mismatched_plist() {
        let base = std::env::temp_dir().join(format!("dazi-plist-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let bundle = base.join("搭子.app");
        let contents = bundle.join("Contents");
        std::fs::create_dir_all(&contents).expect("create Contents");
        let plist = contents.join("Info.plist");

        // 1. Missing Info.plist
        assert!(!verify_app_bundle_metadata(&bundle, "dazi-desktop", "com.dazi.desktop"));

        // 2. Valid Info.plist
        let valid_xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>com.dazi.desktop</string>
  <key>CFBundleExecutable</key><string>dazi-desktop</string>
</dict></plist>"#;
        std::fs::write(&plist, valid_xml).expect("write valid plist");
        assert!(verify_app_bundle_metadata(&bundle, "dazi-desktop", "com.dazi.desktop"));

        // 3. Mismatched identifier
        assert!(!verify_app_bundle_metadata(&bundle, "dazi-desktop", "com.other.app"));

        // 4. Mismatched executable
        assert!(!verify_app_bundle_metadata(&bundle, "other-bin", "com.dazi.desktop"));

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn relaunch_wait_loop_waits_for_pid_exit_before_firing() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!("dazi-relaunch-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp test dir");
        let stamp = dir.join("fired.txt");
        let fake_opener = dir.join("fake-open.sh");
        std::fs::write(
            &fake_opener,
            format!("#!/bin/sh\nprintf '%s' \"$*\" > \"{}\"\n", stamp.display()),
        )
        .expect("write fake opener");
        std::fs::set_permissions(&fake_opener, std::fs::Permissions::from_mode(0o755)).expect("chmod");

        // Keep the child alive longer than the script's 300ms post-exit delay so removing the
        // PID wait loop would cause the opener to fire prematurely.
        let mut sleeper = Command::new("/bin/sleep")
            .arg("5")
            .spawn()
            .expect("spawn controlled sleeper");
        let target_pid = sleeper.id();

        let bundle = Path::new("/Applications/搭子.app");
        let args = relaunch_command_args(target_pid, bundle, &fake_opener, None, &[OsString::from("--k")]);
        let mut waiter = Command::new("/bin/sh")
            .args(&args)
            .env("PATH", "")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .process_group(0)
            .spawn()
            .expect("spawn production relaunch script");

        std::thread::sleep(std::time::Duration::from_millis(450));
        assert!(
            !stamp.exists(),
            "production script must still be waiting while target PID is alive past the 300ms delay"
        );

        let _ = sleeper.kill();
        let _ = sleeper.wait();
        let status = waiter.wait().expect("wait for production script");
        assert!(status.success(), "production script should exit 0 when opener succeeds");
        assert_eq!(
            std::fs::read_to_string(&stamp).unwrap_or_default(),
            "/Applications/搭子.app --args --k"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn relaunch_retries_opener_and_logs_on_exhaustion() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!("dazi-retry-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp retry dir");

        // Case 1: fails twice, succeeds on 3rd attempt -> exit 0, 3 calls, no failure log
        let count1 = dir.join("count1.txt");
        let log1 = dir.join("log1.txt");
        let opener1 = dir.join("opener1.sh");
        std::fs::write(
            &opener1,
            format!(
                "#!/bin/sh\nprintf 'x' >> \"{}\"\nn=$(/usr/bin/wc -c < \"{}\")\n[ \"$n\" -ge 3 ] && exit 0\nexit 1\n",
                count1.display(),
                count1.display()
            ),
        )
        .expect("write opener1");
        std::fs::set_permissions(&opener1, std::fs::Permissions::from_mode(0o755)).expect("chmod1");

        let mut short1 = Command::new("/bin/sleep").arg("0.05").spawn().expect("spawn short1");
        let args1 = relaunch_command_args(short1.id(), Path::new("/Applications/搭子.app"), &opener1, Some(&log1), &[]);
        let mut waiter1 = Command::new("/bin/sh")
            .args(&args1)
            .env("PATH", "")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .process_group(0)
            .spawn()
            .expect("spawn waiter1");
        let _ = short1.wait();
        let status1 = waiter1.wait().expect("wait1");
        assert!(status1.success(), "should succeed on 3rd attempt");
        assert_eq!(std::fs::read_to_string(&count1).unwrap_or_default().len(), 3);
        assert!(!log1.exists(), "should not write failure log when retry succeeds");

        // Case 2: fails all 3 attempts -> non-zero exit, 3 calls, failure logged
        let count2 = dir.join("count2.txt");
        let log2 = dir.join("log2.txt");
        let opener2 = dir.join("opener2.sh");
        std::fs::write(
            &opener2,
            format!("#!/bin/sh\nprintf 'x' >> \"{}\"\nexit 1\n", count2.display()),
        )
        .expect("write opener2");
        std::fs::set_permissions(&opener2, std::fs::Permissions::from_mode(0o755)).expect("chmod2");

        let mut short2 = Command::new("/bin/sleep").arg("0.05").spawn().expect("spawn short2");
        let args2 = relaunch_command_args(short2.id(), Path::new("/Applications/搭子.app"), &opener2, Some(&log2), &[]);
        let mut waiter2 = Command::new("/bin/sh")
            .args(&args2)
            .env("PATH", "")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .process_group(0)
            .spawn()
            .expect("spawn waiter2");
        let _ = short2.wait();
        let status2 = waiter2.wait().expect("wait2");
        assert!(!status2.success(), "should exit non-zero after 3 failed attempts");
        assert_eq!(std::fs::read_to_string(&count2).unwrap_or_default().len(), 3);
        let log_text = std::fs::read_to_string(&log2).unwrap_or_default();
        assert!(log_text.contains("failed after 3 attempts"), "expected failure log, got: {log_text}");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
