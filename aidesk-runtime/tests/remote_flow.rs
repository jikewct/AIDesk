mod common;
#[path = "common/pair.rs"]
mod pairing;
use aidesk_runtime::{CopyOptions, ExecOptions, Host, HostStartupOptions, RuntimeClient, ScreenshotOptions, UiAction};
use anyhow::{Result, ensure};
use pairing::{CODE, ask, controller_with_target, pair};
use std::{fs, io::Write, time::Duration};
use tokio::time::{sleep, timeout};

// Independent pairs use the same process-wide embedded rc state.
static PAIR_TEST: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn remote_projects_and_ai_require_verified_membership() -> Result<()> {
    let _pair = PAIR_TEST.lock().await;
    for member in [false, true] {
        let dir = tempfile::tempdir()?;
        let target = common::service(&dir.path().join("target")).await?;
        let target_id = target.local_device_info();
        let (service, http) =
            controller_with_target(&dir.path().join("controller"), &target_id).await?;
        let id = service.local_device_info();
        let controller = Host::start_runtime_host(service, HostStartupOptions::load_defaults()?).await?;
        let (host, account) = if member {
            let (host, http) = pairing::member_host(&dir.path().join("target"), &id).await?;
            (host, Some(http))
        } else {
            (Host::start_runtime_host(target, HostStartupOptions::load_defaults()?).await?, None)
        };
        pair(&id, &target_id).await?;
        let client = RuntimeClient::connect_to_local_host(id.key_path.parent()).await?;
        let remote = client
            .projects(Some(CODE))
            .expect_endpoint(&target_id.endpoint_id);
        let wrong = client
            .projects(Some(CODE))
            .expect_endpoint(&id.endpoint_id)
            .list()
            .await
            .unwrap_err();
        assert_eq!(
            wrong.downcast::<aidesk_runtime::RemoteError>()?.code,
            "conflict"
        );
        let result = remote.open(dir.path().to_str().unwrap()).await;
        if member {
            let p = result?;
            let s = remote.create_session(&p.id, Some("remote")).await?;
            client
                .ai(Some(CODE))
                .session(&p.id, &s.id)
                .history(serde_json::json!({}))
                .await?;
            assert!(dir.path().join("target/projects.db").is_file());
            assert!(!dir.path().join("controller/projects.db").exists());
            assert!(
                dir.path()
                    .join(format!(".ai/sessions/{}.jsonl", s.id))
                    .is_file()
            );
            assert_eq!(remote.list_sessions(&p.id).await?, vec![s.clone()]);
            let local = RuntimeClient::connect_to_local_host(target_id.key_path.parent()).await?;
            assert_eq!(local.projects(None).get(&p.id).await?, p);
            local.logout().await?;
            assert_eq!(
                remote
                    .list()
                    .await
                    .unwrap_err()
                    .downcast::<aidesk_runtime::RemoteError>()?
                    .code,
                "forbidden"
            );
            assert_eq!(
                client
                    .ai(Some(CODE))
                    .session(&p.id, &s.id)
                    .history(serde_json::json!({}))
                    .await
                    .unwrap_err()
                    .downcast::<aidesk_runtime::RemoteError>()?
                    .code,
                "forbidden"
            );
        } else {
            assert_eq!(
                result
                    .unwrap_err()
                    .downcast::<aidesk_runtime::RemoteError>()?
                    .code,
                "forbidden"
            );
            assert!(!dir.path().join("target/projects.db").exists());
            assert!(!dir.path().join(".ai").exists());
        }
        assert!(client.projects(None).list().await?.is_empty());
        controller.shutdown_runtime_host().await?;
        host.shutdown_runtime_host().await?;
        http.abort();
        if let Some(account) = account {
            account.abort();
        }
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn account_outage_preserves_running_command_and_denies_new_commands() -> Result<()> {
    let _pair = PAIR_TEST.lock().await;
    let dir = tempfile::tempdir()?;
    let host_service = common::service(&dir.path().join("host")).await?;
    let host_id = host_service.local_device_info();
    let (controller_service, http) =
        controller_with_target(&dir.path().join("controller"), &host_id).await?;
    let controller_id = controller_service.local_device_info();
    let controller = Host::start_runtime_host(controller_service, HostStartupOptions::load_defaults()?).await?;
    let (host, account) = pairing::member_host(&dir.path().join("host"), &controller_id).await?;
    let connect = || RuntimeClient::connect_to_local_host(controller_id.key_path.parent());
    let checks = async {
        pair(&controller_id, &host_id).await?;
        let client = connect().await?;
        let remote = client.remote();
        // 通过文件屏障确认命令已在目标端执行，再使目录返回 503。
        let local = RuntimeClient::connect_to_local_host(host_id.key_path.parent()).await?;
        let outage = dir.path().join("host/directory-unavailable");
        let marker = outage.to_str().unwrap();
        let script = if cfg!(windows) {
            let marker = marker.replace('\'', "''");
            format!("New-Item -ItemType File -Path '{marker}' | Out-Null; while (Test-Path '{marker}') {{ Start-Sleep -Milliseconds 50 }}; echo continued")
        } else {
            let marker = marker.replace('\'', "'\\''");
            format!("touch '{marker}'; while test -f '{marker}'; do sleep 0.05; done; echo continued")
        };
        let interrupt = async {
            while !outage.exists() {
                sleep(Duration::from_millis(20)).await;
            }
            ensure!(local.list_devices().await.is_err());
            ensure!(remote.exec(CODE, "echo denied", Default::default()).await.is_err());
            fs::remove_file(&outage)?;
            Ok::<_, anyhow::Error>(())
        };
        let (continued, ()) = timeout(Duration::from_secs(20), async {
            tokio::try_join!(remote.exec(CODE, &script, Default::default()), interrupt)
        }).await??;
        ensure!(continued.stdout.trim() == "continued");
        local.list_devices().await?;
        ensure!(remote.exec(CODE, "echo restored", Default::default()).await?.stdout.trim() == "restored");
        Ok::<_, anyhow::Error>(())
    }.await;
    controller.shutdown_runtime_host().await?;
    host.shutdown_runtime_host().await?;
    account.abort();
    http.abort();
    checks
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn terminal_commands_use_local_ipc_and_enforce_host_authorization() -> Result<()> {
    let _pair = PAIR_TEST.lock().await;
    let dir = tempfile::tempdir()?;
    let host_service = common::service(&dir.path().join("host")).await?;
    let host_id = host_service.local_device_info();
    let (controller_service, http) =
        controller_with_target(&dir.path().join("controller"), &host_id).await?;
    let controller_id = controller_service.local_device_info();
    let controller = Host::start_runtime_host(controller_service, HostStartupOptions::load_defaults()?).await?;
    let (host, account) = pairing::member_host(&dir.path().join("host"), &controller_id).await?;
    let connect = || RuntimeClient::connect_to_local_host(controller_id.key_path.parent());
    let checks = async {
        pair(&controller_id, &host_id).await?;
        let client = connect().await?;
        let remote = client.remote();
        let target = remote.resolve(CODE).await?;
        ensure!(target.endpoint_id == host.endpoint_id() && target.name == "Target");
        let command = if cfg!(windows) {
            "Write-Output aidesk-stdout; [Console]::Error.WriteLine('aidesk-stderr'); exit 7"
        } else {
            "echo aidesk-stdout; echo aidesk-stderr >&2; exit 7"
        };
        let result = timeout(
            Duration::from_secs(20),
            remote.exec(CODE, command, Default::default()),
        )
        .await??;
        ensure!(result.exit_code == 7 && !result.timed_out && !result.truncated);
        ensure!(result.stdout.trim() == "aidesk-stdout" && result.stderr.trim() == "aidesk-stderr");
        let cli = std::process::Command::new(env!("CARGO_BIN_EXE_aidesk-runtime"))
            .arg("--data-dir")
            .arg(controller_id.key_path.parent().unwrap())
            .args(["exec", CODE, "--json", command])
            .output()?;
        ensure!(
            cli.status.code() == Some(7),
            "{}",
            String::from_utf8_lossy(&cli.stderr)
        );
        let json: serde_json::Value = serde_json::from_slice(&cli.stdout)?;
        ensure!(
            json["exit_code"] == 7
                && json["stdout"] == result.stdout
                && json["stderr"] == result.stderr
        );
        // The CLI still accepts a script on stdin and streams raw output without JSON.
        let mut child = std::process::Command::new(env!("CARGO_BIN_EXE_aidesk-runtime"))
            .arg("--data-dir")
            .arg(controller_id.key_path.parent().unwrap())
            .args(["exec", CODE, "--stdin"])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()?;
        child.stdin.take().unwrap().write_all(command.as_bytes())?;
        let streamed = child.wait_with_output()?;
        ensure!(
            streamed.status.code() == Some(7),
            "{}",
            String::from_utf8_lossy(&streamed.stderr)
        );
        ensure!(streamed.stdout == result.stdout.as_bytes());
        ensure!(String::from_utf8_lossy(&streamed.stderr).contains("aidesk-stderr"));

        let limited = remote
            .exec(
                CODE,
                "echo abcdefghijklmnopqrstuvwxyz; exit 124",
                ExecOptions {
                    max_output: 10,
                    ..Default::default()
                },
            )
            .await?;
        ensure!(limited.exit_code == 124 && !limited.timed_out && limited.truncated);
        ensure!(
            limited.stdout.starts_with("abcd")
                && limited.stdout.contains("truncated")
                && limited.stdout.trim().ends_with("xyz")
        );
        let command = if cfg!(windows) {
            "Start-Sleep -Seconds 5"
        } else {
            "sleep 5"
        };
        let result = timeout(
            Duration::from_secs(10),
            remote.exec(
                CODE,
                command,
                ExecOptions {
                    timeout_secs: 1,
                    ..Default::default()
                },
            ),
        )
        .await??;
        ensure!(result.exit_code == 124 && result.timed_out);
        timeout(
            Duration::from_secs(30),
            structured_operations(&client, dir.path()),
        )
        .await??;
        // A persisted rc auto-accept grant must not survive account logout as authorization.
        ask(&host_id, &format!("auto\t{}\t1", controller.endpoint_id()))?;
        RuntimeClient::connect_to_local_host(host_id.key_path.parent())
            .await?
            .logout()
            .await?;
        let denied = timeout(
            Duration::from_secs(20),
            remote.exec(CODE, "echo must-not-run", Default::default()),
        )
        .await?;
        ensure!(
            denied.is_err(),
            "host accepted a command after account logout"
        );
        Ok::<_, anyhow::Error>(())
    }
    .await;
    let (controller_stop, host_stop) = tokio::join!(controller.shutdown_runtime_host(), host.shutdown_runtime_host());
    controller_stop?;
    host_stop?;
    account.abort();
    http.abort();
    checks?;
    ensure!(
        !controller_id
            .key_path
            .with_file_name("node-ipc.json")
            .exists()
    );
    ensure!(connect().await.is_err());
    // rc's terminal handlers are process-wide, so keep the node scenarios sequential.
    copy_round_trips_nested_binary_files_and_reports_failures().await?;
    Ok(())
}

async fn copy_round_trips_nested_binary_files_and_reports_failures() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let controller_service = common::service(&dir.path().join("controller")).await?;
    let host_service = common::service(&dir.path().join("host")).await?;
    let controller_id = controller_service.local_device_info();
    let host_id = host_service.local_device_info();
    let controller = Host::start_runtime_host(controller_service, HostStartupOptions::load_defaults()?).await?;
    let (host, account) = pairing::member_host(&dir.path().join("host"), &controller_id).await?;
    let connect = || RuntimeClient::connect_to_local_host(controller_id.key_path.parent());
    let checks = async {
        pair(&controller_id, &host_id).await?;
        let source = dir.path().join("资料 with spaces");
        let remote = dir.path().join("remote");
        let download = dir.path().join("download");
        fs::create_dir_all(source.join("nested"))?;
        fs::create_dir(&remote)?;
        let binary: Vec<u8> = (0..=255).cycle().take(8192).collect();
        fs::write(source.join("nested/data.bin"), &binary)?;
        fs::write(source.join("skip.tmp"), b"excluded")?;
        let client = connect().await?;
        let from = source.to_string_lossy().into_owned();
        let to = format!("{}:{}", host.endpoint_id(), remote.display());
        timeout(
            Duration::from_secs(20),
            tokio::task::spawn_blocking(move || {
                client.copy(
                    &from,
                    &to,
                    CopyOptions {
                        excludes: vec!["*.tmp".into()],
                        ..Default::default()
                    },
                )
            }),
        )
        .await???;
        let uploaded = remote.join("资料 with spaces");
        ensure!(fs::read(uploaded.join("nested/data.bin"))? == binary);
        ensure!(!uploaded.join("skip.tmp").exists());
        let client = connect().await?;
        let from = format!("{}:{}", host.endpoint_id(), uploaded.display());
        let to = download.to_string_lossy().into_owned();
        timeout(
            Duration::from_secs(20),
            tokio::task::spawn_blocking(move || client.copy(&from, &to, CopyOptions::default())),
        )
        .await???;
        ensure!(fs::read(download.join("nested/data.bin"))? == binary);

        let client = connect().await?;
        let from = format!("{}:{}/missing.txt", host.endpoint_id(), remote.display());
        let to = dir
            .path()
            .join("missing-download")
            .to_string_lossy()
            .into_owned();
        let result = timeout(
            Duration::from_secs(20),
            tokio::task::spawn_blocking(move || client.copy(&from, &to, CopyOptions::default())),
        )
        .await??;
        ensure!(result.is_err(), "nonexistent remote source was accepted");

        #[cfg(not(feature = "desktop"))]
        {
            let client = connect().await?;
            let target = host.endpoint_id();
            let result = timeout(
                Duration::from_secs(20),
                tokio::task::spawn_blocking(move || client.windows(&target, None, 0.0, true)),
            )
            .await??;
            ensure!(result.is_err_and(|error| {
                error
                    .to_string()
                    .contains("unavailable on this headless host")
            }));
        }
        Ok::<_, anyhow::Error>(())
    }
    .await;
    let (controller_stop, host_stop) = tokio::join!(controller.shutdown_runtime_host(), host.shutdown_runtime_host());
    controller_stop?;
    host_stop?;
    account.abort();
    checks
}

async fn structured_operations(client: &RuntimeClient, root: &std::path::Path) -> Result<()> {
    let remote = client.remote();
    let source = root.join("source");
    let uploaded = root.join("uploaded");
    let dest = root.join("downloaded");
    fs::create_dir_all(source.join("nested"))?;
    let data: Vec<u8> = (0..=255).cycle().take(8192).collect();
    fs::write(source.join("nested/data.bin"), &data)?;
    fs::write(source.join("skip.tmp"), b"excluded")?;
    let path = uploaded.to_str().unwrap();
    let small = CopyOptions {
        max_bytes: 8191,
        ..Default::default()
    };
    ensure!(
        remote
            .upload(CODE, &source, "relative", Default::default())
            .await
            .is_err()
    );
    ensure!(
        remote
            .download(CODE, path, "relative", Default::default())
            .await
            .is_err()
    );
    let foreign = if cfg!(windows) {
        "/root/test"
    } else {
        "C:/test"
    };
    ensure!(
        remote
            .download(CODE, foreign, &dest, Default::default())
            .await
            .unwrap_err()
            .to_string()
            .contains("absolute path")
    );
    let result = remote
        .upload(
            CODE,
            &source,
            path,
            CopyOptions {
                max_bytes: 8192,
                excludes: vec!["*.tmp".into()],
                admin: false,
            },
        )
        .await?;
    ensure!((result.files, result.bytes) == (1, 8192));
    ensure!(!uploaded.join("skip.tmp").exists());
    ensure!(
        remote
            .download(CODE, path, root.join("limited"), small.clone())
            .await
            .is_err()
    );
    let result = remote
        .download(CODE, path, &dest, Default::default())
        .await?;
    ensure!((result.files, result.bytes) == (1, 8192));
    ensure!(fs::read(dest.join("nested/data.bin"))? == data);
    ensure!(
        remote
            .upload(CODE, source.join("nested/data.bin"), path, small)
            .await
            .is_err()
    );
    ensure!(
        remote
            .download(
                CODE,
                root.join("missing").to_str().unwrap(),
                &dest,
                Default::default()
            )
            .await
            .is_err()
    );
    let windows = remote
        .windows(CODE, Some("aidesk-test-no-such-window"), 0.0)
        .await;
    let options = ScreenshotOptions {
        region: Some([0, 0, 8, 8]),
        format: Some("png".into()),
        ..Default::default()
    };
    #[cfg(not(feature = "desktop"))]
    {
        ensure!(
            windows
                .unwrap_err()
                .to_string()
                .contains("unavailable on this headless host")
        );
        ensure!(remote.screenshot(CODE, options).await.is_err());
        ensure!(remote.ui_action(CODE, UiAction::tree(None)).await.is_err());
    }
    #[cfg(feature = "desktop")]
    {
        let list = windows?;
        ensure!(list.windows.is_empty());
        if cfg!(windows) && !list.monitors.is_empty() {
            let shot = remote.screenshot(CODE, options).await?;
            ensure!(
                shot.bytes.starts_with(b"\x89PNG\r\n\x1a\n")
                    && shot.format == "png"
                    && shot.width == 8
                    && shot.height == 8
            );
        }
        ensure!(
            remote
                .ui_action(CODE, UiAction::tree(Some(u64::MAX - 1)))
                .await
                .is_err()
        );
        use aidesk_runtime::{SessionPhase, ViewOptions};
        let options = || ViewOptions {
            executable: Some(env!("CARGO_BIN_EXE_aidesk-runtime").into()),
            view_only: true,
            no_public: true,
            seconds: Some(2),
            ..Default::default()
        };
        let mut handle = remote.open_view(CODE, options()).await?;
        ensure!(handle.next_event().await.unwrap().phase == SessionPhase::Connecting);
        ensure!(remote.open_view(CODE, options()).await.is_err());
        handle.close();
        handle.close();
        let mut last = None;
        while let Some(event) = handle.next_event().await {
            ensure!(event.target == handle.target && event.local_id == handle.local_id);
            last = Some(event.phase);
        }
        ensure!(
            last == Some(SessionPhase::Cancelled),
            "unexpected viewer state {last:?}"
        );
        let mut missing = options();
        missing.executable = Some(root.join("missing-viewer"));
        let mut retry = remote.open_view(CODE, missing).await?;
        ensure!(retry.next_event().await.unwrap().phase == SessionPhase::Connecting);
        ensure!(retry.next_event().await.unwrap().phase == SessionPhase::Failed);
        ensure!(retry.next_event().await.is_none());
        ensure!(client.get_runtime_status().await.is_ok());
    }
    Ok(())
}

/// Run inside a terminal. Enter "exit 7" in the first shell. The second
/// connection is interrupted by stopping the test host.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires an interactive terminal"]
async fn shell_restores_terminal_after_exit_and_disconnect() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let target = common::service(&dir.path().join("host")).await?;
    let host_id = target.local_device_info();
    let (service, http) = controller_with_target(&dir.path().join("controller"), &host_id).await?;
    let controller_id = service.local_device_info();
    let controller = Host::start_runtime_host(service, HostStartupOptions::load_defaults()?).await?;
    let (host, account) = pairing::member_host(&dir.path().join("host"), &controller_id).await?;
    pair(&controller_id, &host_id).await?;
    let client = RuntimeClient::connect_to_local_host(controller_id.key_path.parent()).await?;
    let remote = client.remote();
    ensure!(remote.shell(CODE).await? == 7);
    println!("Starting disconnect test");
    let (result, host_stop) = tokio::join!(remote.shell(CODE), async {
        sleep(Duration::from_secs(4)).await;
        host.shutdown_runtime_host().await
    });
    host_stop?;
    controller.shutdown_runtime_host().await?;
    http.abort();
    account.abort();
    ensure!(result.is_err());
    println!("Enter restored to verify terminal input");
    let mut line = String::new();
    std::io::stdin().read_line(&mut line)?;
    ensure!(line.trim() == "restored");
    Ok(())
}

#[path = "remote_flow/file_sessions.rs"]
mod file_sessions;

// 三个独立节点仅模拟账号目录，控制流和文件流均走真实 QUIC 连接。
#[tokio::test(flavor = "multi_thread", worker_threads = 6)]
async fn remote_to_remote_copy() -> Result<()> {
    let _pair = PAIR_TEST.lock().await;
    let root = tempfile::tempdir()?;
    let [c, a, b] = ["controller", "source", "target"].map(|name| root.path().join(name));
    let aid = common::service(&a).await?.local_device_info();
    let bid = common::service(&b).await?.local_device_info();
    let (controller, http) = pairing::service_with_peers(&c, &aid, Some(&bid)).await?;
    let cid = controller.local_device_info();
    let (source, source_http) = pairing::service_with_peers(&a, &cid, Some(&bid)).await?;
    let (target, target_http) = pairing::service_with_peers(&b, &aid, Some(&cid)).await?;
    let mut hosts = Vec::new();
    for service in [controller, source, target] {
        let id = service.local_device_info();
        hosts.push(Host::start_runtime_host(service, HostStartupOptions::load_defaults()?).await?);
        let client = RuntimeClient::connect_to_local_host(id.key_path.parent()).await?;
        assert_eq!(client.list_devices().await?.len(), 3);
    }
    pair(&cid, &aid).await?;
    pair(&aid, &bid).await?;
    let client = RuntimeClient::connect_to_local_host(Some(&c)).await?;
    let src = a.join("资料");
    fs::create_dir_all(src.join("子目录"))?;
    fs::write(src.join("子目录/data"), [42; 65536])?;
    fs::write(src.join("skip.log"), "exclude")?;
    let dst = b.join("payload");
    let id = uuid::Uuid::new_v4();
    let start = || {
        client.start_transfer(
            id,
            CODE,
            src.to_str().unwrap(),
            "0123456787",
            dst.to_str().unwrap(),
            aidesk_runtime::TransferOptions { excludes: vec!["*.log".into()], max_bytes: 65536 },
        )
    };
    start().await?;
    start().await?;
    let status = timeout(Duration::from_secs(30), async {
        loop {
            let status = client.get_transfer(CODE, id).await?;
            if matches!(status.state.as_str(), "completed" | "failed" | "cancelled") {
                return Ok::<_, anyhow::Error>(status);
            }
            sleep(Duration::from_millis(100)).await;
        }
    })
    .await??;
    assert_eq!(status.state, "completed", "{status:?}");
    assert_eq!((status.transferred_bytes, status.completed_files), (65536, 1));
    assert_eq!(fs::read(dst.join("子目录/data"))?, [42; 65536]);
    assert!(!dst.join("skip.log").exists());
    assert_eq!(client.cancel_transfer(CODE, id).await?, status);
    assert!(client.start_transfer(id, CODE, src.to_str().unwrap(), "0123456787", "/other", Default::default()).await.is_err());
    assert_eq!(status.connection, "direct");
    assert_eq!((status.total_files, status.total_bytes), (Some(1), Some(65536)));
    assert!(status.finished_at.is_some());
    let other = RuntimeClient::connect_to_local_host(Some(&b)).await?;
    let denied = other.cancel_transfer(CODE, id).await.unwrap_err().downcast::<aidesk_runtime::RemoteError>()?;
    assert_eq!(denied.code, "not_found");
    if std::env::var_os("AIDESK_TEST_DESKTOP_TRANSFER").is_some() {
        pair(&cid, &bid).await?;
        let target = b.join("desktop");
        fs::create_dir(&target)?;
        let result = tokio::process::Command::new("node")
            .current_dir(env!("CARGO_MANIFEST_DIR"))
            .args(["--import", "tsx", "../tests/aidesk-desktop/remote-transfer.ts"])
            .arg(&c).arg(env!("CARGO_BIN_EXE_aidesk-runtime"))
            .arg(&a).arg(&target).arg(&aid.endpoint_id).arg(&bid.endpoint_id)
            .output().await?;
        ensure!(result.status.success(), "{}", String::from_utf8_lossy(&result.stderr));
    }
    let cli = tokio::process::Command::new(env!("CARGO_BIN_EXE_aidesk-runtime"))
        .arg("--data-dir")
        .arg(&c)
        .arg("cp")
        .arg(format!("{CODE}:{}", src.join("skip.log").display()))
        .arg(format!("0123456787:{}", b.join("via-cli").display()))
        .output()
        .await?;
    ensure!(cli.status.success(), "{}", String::from_utf8_lossy(&cli.stderr));
    assert_eq!(fs::read(b.join("via-cli"))?, b"exclude");
    let limited = uuid::Uuid::new_v4();
    let refused = b.join("over-limit");
    client.start_transfer(limited, CODE, src.to_str().unwrap(), "0123456787", refused.to_str().unwrap(),
        aidesk_runtime::TransferOptions { excludes: vec![], max_bytes: 1 }).await?;
    timeout(Duration::from_secs(5), async {
        loop {
            let status = client.get_transfer(CODE, limited).await?;
            if status.state == "failed" {
                assert!(status.error.unwrap().contains("大小限制"));
                return Ok::<_,anyhow::Error>(());
            }
            sleep(Duration::from_millis(20)).await;
        }
    }).await??;
    assert!(!refused.exists());
    let large = a.join("large");
    fs::File::create(&large)?.set_len(256 * 1024 * 1024)?;
    let partial = b.join("partial");
    let id = uuid::Uuid::new_v4();
    client.start_transfer(id, CODE, large.to_str().unwrap(), "0123456787", partial.to_str().unwrap(), Default::default()).await?;
    timeout(Duration::from_secs(12), async {
        loop {
            let status = client.get_transfer(CODE, id).await?;
            ensure!(!matches!(status.state.as_str(), "failed" | "completed"), "{status:?}");
            if status.transferred_bytes > 0 {
                break;
            }
            sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(client.cancel_transfer(CODE, id).await?.state, "cancelling");
        while client.get_transfer(CODE, id).await?.state != "cancelled" {
            sleep(Duration::from_millis(20)).await;
        }
        Ok::<_, anyhow::Error>(())
    })
    .await??;
    let size = fs::metadata(&partial)?.len();
    assert!(size < 256 * 1024 * 1024);
    sleep(Duration::from_millis(150)).await;
    assert_eq!(fs::metadata(&partial)?.len(), size);
    for host in hosts {
        host.shutdown_runtime_host().await?;
    }
    for task in [http, source_http, target_http] {
        task.abort();
    }
    Ok(())
}
