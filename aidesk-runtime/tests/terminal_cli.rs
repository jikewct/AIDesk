use anyhow::{Result, ensure};
use std::process::Command;

#[test]
fn terminal_commands_report_input_and_missing_host_errors_without_login() -> Result<()> {
    let dir = tempfile::tempdir()?;
    for (arguments, message) in [
        (vec!["exec", "123", "true"], "10 digits"),
        (vec!["shell", "123"], "10 digits"),
        (vec!["exec", "0123456789"], "provide a command"),
        (vec!["exec", "0123456789", "true"], "adrt host"),
        (vec!["shell", "0123456789"], "adrt host"),
        (vec!["cp", "local.txt", "other.txt"], "device_code:path"),
        (vec!["cp", "0123456789:/a", "0123456789:/b"], "different devices"),
        (vec!["cp", "0123456789:/a", "0123456787:/b"], "adrt host"),
        (
            vec!["cp", "C:\\local file.txt", "0123456789:D:\\remote file.txt"],
            "adrt host",
        ),
        (vec!["desktop", "windows", "0123456789"], "adrt host"),
        (
            vec!["desktop", "shot", "0123456789", "--out", "shot.png"],
            "adrt host",
        ),
        (
            vec!["desktop", "ui", "0123456789", "click", "-10", "20"],
            "adrt host",
        ),
    ] {
        let output = Command::new(env!("CARGO_BIN_EXE_aidesk-runtime"))
            .args(["--server", "http://127.0.0.1:9", "--no-proxy", "--data-dir"])
            .arg(dir.path())
            .args(arguments)
            .output()?;
        ensure!(output.status.code() == Some(255));
        ensure!(String::from_utf8_lossy(&output.stderr).contains(message));
        ensure!(output.stdout.is_empty());
    }
    Ok(())
}

#[test]
fn business_commands_require_host_without_initializing_identity_or_prompting_for_password()
-> Result<()> {
    let dir = tempfile::tempdir()?;
    let data_dir = dir.path().join("not-created");
    for arguments in [
        vec!["host-info"],
        vec!["login"],
        vec!["login", "--username", "alice"],
        vec!["register-account", "--username", "alice"],
        vec!["logout"],
        vec!["me"],
        vec!["devices"],
        vec!["show-device", "0123456789"],
        vec!["rename-device", "0123456789", "--name", "New"],
        vec!["unbind-device", "0123456789"],
        vec!["device-code"],
        vec!["bind-device"],
        vec!["heartbeat"],
        vec!["exec", "0123456789", "hostname"],
    ] {
        let output = Command::new(env!("CARGO_BIN_EXE_aidesk-runtime"))
            .arg("--data-dir")
            .arg(&data_dir)
            .args(arguments)
            .output()?;
        ensure!(!output.status.success());
        let error = String::from_utf8_lossy(&output.stderr);
        ensure!(error.contains("adrt host"), "{error}");
        ensure!(!error.contains("Account password"));
        ensure!(
            !data_dir.exists(),
            "business command created a local identity"
        );
    }
    Ok(())
}

#[test]
fn viewer_reports_missing_build_or_host_and_keeps_internal_commands_hidden() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let binary = env!("CARGO_BIN_EXE_aidesk-runtime");
    let output = Command::new(binary)
        .arg("--data-dir")
        .arg(dir.path())
        .args(["view", "0123456789", "--view-only"])
        .output()?;
    ensure!(!output.status.success());
    let message = if cfg!(feature = "desktop") {
        "adrt host"
    } else {
        "requires a desktop build"
    };
    ensure!(String::from_utf8_lossy(&output.stderr).contains(message));
    let help = Command::new(binary).arg("--help").output()?;
    let help = String::from_utf8(help.stdout)?;
    ensure!(
        help.contains("view")
            && !help.contains("__rc-view")
            && !help.contains("__rc-shell")
            && !help.contains("audio-agent")
    );
    #[cfg(feature = "desktop")]
    {
        let output = Command::new(binary)
            .args(["__rc-view", &"01".repeat(32)])
            .output()?;
        ensure!(output.status.code() == Some(255));
        let error = String::from_utf8_lossy(&output.stderr);
        ensure!(error.contains("--key"), "{error}");

        for (options, expected) in [
            (&["--proof-stdin"][..], "unexpected argument"),
            (&["--private-display", "--display", "1"], "reserves stdin"),
            (&["--display", "1", "--parent", "42", "--popout-pipe"], "reserves stdin"),
        ] {
            let output = Command::new(binary)
                .args(["__rc-view", "--managed", &"01".repeat(32)])
                .args(["--key", "device.key"])
                .args(options)
                .output()?;
            let error = String::from_utf8_lossy(&output.stderr);
            ensure!(!output.status.success() && error.contains(expected), "{error}");
        }
    }
    Ok(())
}

#[test]
fn host_rejects_legacy_grants() -> Result<()> {
    let dir = tempfile::tempdir()?;
    for flag in ["--allow", "--allow-projects", "--allow-ai"] {
        let output = Command::new(env!("CARGO_BIN_EXE_aidesk-runtime"))
            .arg("--data-dir")
            .arg(dir.path())
            .args(["host", flag, "invalid"])
            .output()?;
        let message = String::from_utf8_lossy(&output.stderr);
        ensure!(
            !output.status.success()
                && message.contains("unexpected argument")
                && message.contains(flag),
            "{message}"
        );
    }
    Ok(())
}

#[test]
fn config_commands_keep_preview_offline_and_reject_show_overrides_before_connecting() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let data = dir.path().join("missing");
    let run = |args: &[&str]| {
        Command::new(env!("CARGO_BIN_EXE_aidesk-runtime"))
            .arg("--data-dir")
            .arg(&data)
            .arg("config")
            .args(args)
            .output()
    };
    let preview = run(&["preview", "--no-proxy"])?;
    ensure!(preview.status.success(), "{}", String::from_utf8_lossy(&preview.stderr));
    let snapshot: serde_json::Value = serde_json::from_slice(&preview.stdout)?;
    ensure!(snapshot.is_object());
    for args in [&["show", "--no-proxy"][..], &["show", "--server", "http://127.0.0.1:9"]] {
        let show = run(args)?;
        ensure!(!show.status.success());
        ensure!(String::from_utf8_lossy(&show.stderr).contains("Use 'config preview' to inspect startup overrides"));
    }
    let show = run(&["show"])?;
    ensure!(!show.status.success());
    ensure!(String::from_utf8_lossy(&show.stderr).contains("Cannot attach to the running Host"));
    ensure!(!data.exists());
    Ok(())
}
