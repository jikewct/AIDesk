//! Host 进程启动、退出和运行状态查询。
use super::{Cli, config, print_json};
use crate::config::{HostArgs, RuntimeConfig, SessionBackend};
use aidesk_device::{DeviceService, FileSessionStore, KeyringSessionStore, SessionStore};
use aidesk_runtime::{Host, HostStartupOptions, RuntimeClient};
use anyhow::Result;
use std::{path::PathBuf, sync::Arc};
use tokio::runtime::Runtime;

/// 解析启动配置，交给当前构建选择主线程和事件循环的运行方式。
pub(super) fn execute_start(runtime: Runtime, cli: &Cli, matches: &clap::ArgMatches, args: &HostArgs) -> Result<()> {
    let runtime_config = config::load_startup_config(cli, matches, args)?;
    run_host_for_platform(move || runtime.block_on(run_runtime_host_process(runtime_config)))
}

/// 桌面构建由 rc 初始化进程环境和主线程事件循环，无桌面构建直接执行。
fn run_host_for_platform(run: impl FnOnce() -> Result<()> + Send + 'static) -> Result<()> {
    #[cfg(feature = "desktop")]
    {
        aidesk_rc::host_process(run)
    }

    #[cfg(not(feature = "desktop"))]
    {
        run()
    }
}

/// status 读取节点、账号和心跳快照。
pub(super) async fn execute_runtime_status(runtime_client: &RuntimeClient) -> Result<()> {
    print_json(runtime_client.status().await?)
}

/// host-status 查询 Host 版本、支持的方法和心跳诊断。
pub(super) async fn execute_host_status(runtime_client: &RuntimeClient) -> Result<()> {
    print_json(runtime_client.info().await?)
}

/// 初始化日志、凭据存储和设备服务，装配 Host 后等待任一退出信号。
async fn run_runtime_host_process(runtime_config: RuntimeConfig) -> Result<()> {
    let startup_config_snapshot = runtime_config.local_snapshot();
    let startup_log_summary = runtime_config.log_snapshot(&startup_config_snapshot);
    let startup_console_message = crate::config::compact(&startup_log_summary);
    let _logging_guard = crate::logging::initialize_runtime_logging(
        &runtime_config.data_dir.value,
        runtime_config.stderr.value,
        &runtime_config.filter.value,
        startup_log_summary,
    );
    tracing::info!(version = env!("CARGO_PKG_VERSION"), ai_protocol = 2, pid = std::process::id(), "host.starting");
    tracing::info!(name: "config.loaded", "{startup_console_message}");
    if !runtime_config.stderr.value && _logging_guard.is_some() {
        eprintln!("{startup_console_message}");
    }
    let mut startup_stage = "identity";
    let host_result = async {
        // 选择凭据存储，再从数据目录加载或创建设备身份。此时还未登录。
        let session_store: Arc<dyn SessionStore> = match runtime_config.session_store.value {
            SessionBackend::File => Arc::new(FileSessionStore::new(&runtime_config.data_dir.value)),
            SessionBackend::Keyring => Arc::new(KeyringSessionStore),
        };
        let device_service =
            DeviceService::initialize_from_data_dir(runtime_config.auth_client.value, session_store, runtime_config.data_dir.value).await?;
        startup_stage = "shutdown_signal";
        let shutdown_signal = register_host_shutdown_signals()?;
        startup_stage = "node";
        // host 命令在此进入监听器装配流程，具体接收循环和处理函数见 Host::start_runtime_host。
        // 返回后才向父进程报告就绪。下面的 select! 只等待退出信号，连接由后台任务接收。
        let host_startup_options = HostStartupOptions {
            relay: Some(runtime_config.relay.value),
            agent: runtime_config.agent,
            startup_config: Some(startup_config_snapshot),
        };
        let runtime_host = Host::start_runtime_host(device_service, host_startup_options).await?;
        let managed_by_parent = runtime_config.managed.value;
        startup_stage = "running";
        let (parent_closed_tx, parent_closed_rx) = tokio::sync::oneshot::channel();
        if managed_by_parent {
            // 用独立线程监听父进程的输入管道，避免阻塞读取拖住 Tokio 退出。
            std::thread::spawn(move || {
                let _ = std::io::copy(&mut std::io::stdin(), &mut std::io::sink());
                let _ = parent_closed_tx.send(());
            });
            use std::io::Write;
            let _ = writeln!(std::io::stdout(), "@host-ready");
        } else {
            eprintln!("AIDesk host ready: {} (Ctrl-C to stop)", runtime_host.endpoint_id());
        }
        // 系统信号、托管父进程关闭输入和本机停止请求共用同一套清理流程。
        let shutdown_result = tokio::select! {
            result = shutdown_signal => result,
            _ = parent_closed_rx, if managed_by_parent => Ok(()),
            _ = runtime_host.wait_for_shutdown_request() => Ok(()),
        };
        runtime_host.shutdown_runtime_host().await;
        shutdown_result
    }
    .await;
    if host_result.is_err() {
        tracing::error!(stage = startup_stage, "host.failed");
    } else {
        tracing::info!("host.stopped");
    }
    host_result
}

/// 没有 IPC 描述文件时直接成功，否则通知对应 Host 并等待身份可重新使用。
pub(super) async fn execute_stop(data_dir: Option<PathBuf>) -> Result<()> {
    let data_dir = aidesk_device::resolve_data_dir(data_dir.as_deref())?;
    let ipc_descriptor_path = data_dir.join("node-ipc.json");
    if !ipc_descriptor_path.try_exists()? {
        return Ok(());
    }
    let runtime_client = RuntimeClient::connect_to_local_host(Some(&data_dir)).await?;
    runtime_client.request_stop().await?;
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(30);
    // IPC 先关闭，节点稍后才释放身份锁。两者都完成后才能立即重启。
    let node_lock_path = data_dir.join("device.key.online");
    while ipc_descriptor_path.try_exists()? || node_locked(&node_lock_path)? {
        anyhow::ensure!(tokio::time::Instant::now() < deadline, "Host shutdown timed out");
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    Ok(())
}

/// 通过尝试加锁判断节点是否仍在运行，遗留的锁文件本身不能说明占用状态。
fn node_locked(path: &std::path::Path) -> Result<bool> {
    let file = match std::fs::OpenOptions::new().write(true).open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        #[cfg(windows)]
        Err(e) if e.raw_os_error() == Some(32) => return Ok(true), // sharing violation
        Err(e) => return Err(e.into()),
    };
    match file.try_lock() {
        Ok(()) => Ok(false),
        Err(std::fs::TryLockError::WouldBlock) => Ok(true),
        Err(std::fs::TryLockError::Error(e)) => Err(e.into()),
    }
}

/// 监听系统退出信号，由 Host 主循环统一执行资源清理。
fn register_host_shutdown_signals() -> Result<impl std::future::Future<Output = Result<()>>> {
    #[cfg(unix)]
    {
        let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
        let mut interrupt = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt())?;
        Ok(async move {
            tokio::select! { _ = interrupt.recv() => {}, _ = terminate.recv() => {} }
            Ok(())
        })
    }
    #[cfg(not(unix))]
    {
        Ok(async { Ok(tokio::signal::ctrl_c().await?) })
    }
}
