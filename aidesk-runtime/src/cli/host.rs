//! Host 进程启动、退出和运行状态查询。
use super::{Cli, config, print_json};
use crate::config::{HostArgs, RuntimeConfig, SessionBackend};
use aidesk_device::{DeviceService, FileSessionStore, KeyringSessionStore, SessionStore};
use aidesk_runtime::{Host, HostStartupOptions, RuntimeClient};
use anyhow::{Context, Result};
use std::fs::File;
use std::io::{self, Write};
use std::{path::PathBuf, sync::Arc};
use tokio::runtime::Runtime;

/// 解析启动配置，交给当前构建选择主线程和事件循环的运行方式。
pub(super) fn execute_start(runtime: Runtime, cli: &Cli, matches: &clap::ArgMatches, args: &HostArgs) -> Result<()> {
    let runtime_config = config::load_startup_config(cli, matches, args)?;
    let ready_pipe = runtime_config.managed.value.then(reserve_host_ready_pipe).transpose().context("reserve Host readiness pipe")?;
    run_host_for_platform(move || {
        let result = runtime.block_on(run_runtime_host_process(runtime_config, ready_pipe));
        // 异常退出时不让残留的阻塞任务无限拖延进程结束。
        runtime.shutdown_timeout(std::time::Duration::from_secs(2));
        result
    })
}

/// 托管 Host 独占进程。RC 在平台初始化时就可能打印日志，必须提前保留父进程管道，
/// 将后续 stdout 诊断转到 stderr，避免断管时 println! 先于就绪通知触发 panic。
fn reserve_host_ready_pipe() -> io::Result<File> {
    #[cfg(unix)]
    {
        use std::os::fd::AsFd;
        let ready_pipe = io::stdout().as_fd().try_clone_to_owned()?;
        rustix::stdio::dup2_stdout(io::stderr())?;
        Ok(ready_pipe.into())
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::{AsHandle, AsRawHandle};
        use windows_sys::Win32::System::Console::{STD_OUTPUT_HANDLE, SetStdHandle};
        let ready_pipe = io::stdout().as_handle().try_clone_to_owned()?;
        // SAFETY: stderr 由进程持有，重定向不转移句柄所有权。
        if unsafe { SetStdHandle(STD_OUTPUT_HANDLE, io::stderr().as_raw_handle()) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(ready_pipe.into())
    }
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
    print_json(runtime_client.get_runtime_status().await?)
}

/// host-info 查询 Host 版本、支持的方法和心跳诊断。
pub(super) async fn execute_host_info(runtime_client: &RuntimeClient) -> Result<()> {
    print_json(runtime_client.get_host_info().await?)
}

/// 日志守卫覆盖启动、运行和关闭，确保最后一条退出日志也能落盘。
async fn run_runtime_host_process(runtime_config: RuntimeConfig, ready_pipe: Option<File>) -> Result<()> {
    let startup_snapshot = runtime_config.local_snapshot();
    let _logging_guard = initialize_host_logging(&runtime_config, &startup_snapshot);
    let host_result = start_and_run_runtime_host(runtime_config, startup_snapshot, ready_pipe).await;
    log_host_exit_result(&host_result);
    host_result
}

fn initialize_host_logging(
    runtime_config: &RuntimeConfig,
    startup_snapshot: &serde_json::Value,
) -> Option<tracing_appender::non_blocking::WorkerGuard> {
    let startup_log_summary = runtime_config.log_snapshot(startup_snapshot);
    let startup_console_message = crate::config::compact(&startup_log_summary);
    let logging_guard = crate::logging::initialize_runtime_logging(
        &runtime_config.data_dir.value,
        runtime_config.stderr.value,
        &runtime_config.filter.value,
        startup_log_summary,
    );
    tracing::info!(version = env!("CARGO_PKG_VERSION"), ai_protocol = aidesk_runtime::AI_PROTOCOL_VERSION, pid = std::process::id(), "host.starting");
    tracing::info!(name: "config.loaded", "{startup_console_message}");
    if !runtime_config.stderr.value && logging_guard.is_some() {
        eprintln!("{startup_console_message}");
    }
    logging_guard
}

/// 日志仅记录固定的操作上下文和错误类别，底层错误可能包含路径、地址或凭据。
fn log_host_exit_result(result: &Result<()>) {
    match result {
        Ok(()) => tracing::info!("host.stopped"),
        Err(error) => {
            let io_kind = error.downcast_ref::<io::Error>().map(io::Error::kind);
            tracing::error!(operation = %error, ?io_kind, "host.failed");
        }
    }
}

/// CLI 拥有进程生命周期。启动成功后，所有运行结果都要经过同一个关闭出口。
async fn start_and_run_runtime_host(runtime_config: RuntimeConfig, startup_snapshot: serde_json::Value, ready_pipe: Option<File>) -> Result<()> {
    // 先注册信号。节点装配期间收到的退出请求在就绪通知前处理，避免中途取消启动留下半成品。
    let shutdown_signal = register_host_shutdown_signals().context("register Host shutdown signals")?;
    let device_service = initialize_device_service(&runtime_config).await.context("initialize Host device identity")?;
    let host_startup_options = build_host_startup_options(runtime_config, startup_snapshot);

    // Host 内部负责启动 RC、注册远端回调、发布本机 IPC 和启动后台任务。
    let runtime_host = Host::start_runtime_host(device_service, host_startup_options).await?;
    let run_result = supervise_runtime_host(&runtime_host, ready_pipe, shutdown_signal).await;

    // 只限制独立进程的退出时间，嵌入方仍可完整等待写入。给父进程的 30 秒期限留出余量。
    let shutdown_result = shutdown_host_with_deadline(runtime_host.shutdown_runtime_host(), std::time::Duration::from_secs(25)).await;
    if run_result.is_err() && shutdown_result.is_err() {
        tracing::error!("host.cleanup_failed");
    }
    run_result.and(shutdown_result)
}

/// 按配置选择凭据存储并加载或创建设备密钥。此处不恢复账号会话。
async fn initialize_device_service(runtime_config: &RuntimeConfig) -> Result<DeviceService> {
    let data_dir = &runtime_config.data_dir.value;
    let session_store: Arc<dyn SessionStore> = match runtime_config.session_store.value {
        SessionBackend::File => Arc::new(FileSessionStore::new(data_dir)),
        SessionBackend::Keyring => Arc::new(KeyringSessionStore),
    };
    Ok(DeviceService::initialize_from_data_dir(runtime_config.auth_client.value.clone(), session_store, data_dir).await?)
}

fn build_host_startup_options(runtime_config: RuntimeConfig, startup_snapshot: serde_json::Value) -> HostStartupOptions {
    HostStartupOptions { relay: Some(runtime_config.relay.value), agent: runtime_config.agent, startup_config: Some(startup_snapshot) }
}

/// 就绪后主任务只负责监督，连接由 Host 后台监听器接收。多个事件同时到达时优先报告内部故障。
async fn supervise_runtime_host(runtime_host: &Host, ready_pipe: Option<File>, shutdown_signal: impl Future<Output = Result<()>>) -> Result<()> {
    let parent_closed = start_parent_process_monitor_if_managed(ready_pipe.is_some())?;
    let shutdown = wait_for_host_shutdown(runtime_host, shutdown_signal, parent_closed);
    tokio::pin!(shutdown);
    // 先检查装配期间已到达的退出事件，避免向父进程报告即将关闭的 Host。
    tokio::select! {
        biased;
        result = &mut shutdown => return result,
        _ = std::future::ready(()) => {}
    }
    notify_host_ready(runtime_host, ready_pipe).context("report Host readiness")?;
    shutdown.await
}

/// 同时监听 Host 内部的停止请求或故障、操作系统信号和父进程管道。
async fn wait_for_host_shutdown(
    runtime_host: &Host,
    shutdown_signal: impl Future<Output = Result<()>>,
    parent_closed: impl Future<Output = Result<()>>,
) -> Result<()> {
    tokio::select! {
        biased;
        result = runtime_host.wait_for_shutdown_or_failure() => result,
        result = shutdown_signal => result.context("receive Host shutdown signal"),
        result = parent_closed => result,
    }
}

/// 托管模式由独立线程阻塞读取 stdin。普通模式无需线程和通道。
fn start_parent_process_monitor_if_managed(managed: bool) -> Result<impl Future<Output = Result<()>>> {
    let parent_closed_rx = if managed {
        let (parent_closed_tx, parent_closed_rx) = tokio::sync::oneshot::channel();
        std::thread::Builder::new()
            .name("host-parent-monitor".into())
            .spawn(move || {
                let result = wait_for_parent_pipe_close(io::stdin());
                let _ = parent_closed_tx.send(result);
            })
            .context("start Host parent monitor")?;
        Some(parent_closed_rx)
    } else {
        None
    };
    Ok(async move {
        match parent_closed_rx {
            Some(receiver) => receiver.await.context("Host parent monitor exited unexpectedly")?.context("read Host parent pipe"),
            None => std::future::pending().await,
        }
    })
}

/// 父进程关闭写端产生 EOF，读取失败则保留错误。
fn wait_for_parent_pipe_close(mut input: impl io::Read) -> io::Result<()> {
    io::copy(&mut input, &mut io::sink()).map(|_| ())
}

fn notify_host_ready(runtime_host: &Host, ready_pipe: Option<File>) -> io::Result<()> {
    if let Some(mut pipe) = ready_pipe {
        writeln!(pipe, "@host-ready")?;
        pipe.flush()
    } else {
        writeln!(io::stderr(), "AIDesk host ready: {} (Ctrl-C to stop)", runtime_host.endpoint_id())
    }
}

async fn shutdown_host_with_deadline(shutdown: impl Future<Output = Result<()>>, deadline: std::time::Duration) -> Result<()> {
    tokio::time::timeout(deadline, shutdown).await.context("Host shutdown timed out")?
}

/// 没有 IPC 描述文件时直接成功，否则通知对应 Host 并等待身份可重新使用。
pub(super) async fn execute_stop(data_dir: Option<PathBuf>) -> Result<()> {
    let data_dir = aidesk_device::resolve_data_dir(data_dir.as_deref())?;
    let ipc_descriptor_path = data_dir.join("node-ipc.json");
    // 托盘退出时 IPC 可能已经删除，仍需等待节点释放设备锁。
    if ipc_descriptor_path.try_exists()? {
        let runtime_client = RuntimeClient::connect_to_local_host(Some(&data_dir)).await?;
        runtime_client.request_stop().await?;
    }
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
    #[cfg(windows)]
    {
        let mut interrupt = tokio::signal::windows::ctrl_c()?;
        let mut terminate = tokio::signal::windows::ctrl_break()?;
        Ok(async move {
            tokio::select! { _ = interrupt.recv() => {}, _ = terminate.recv() => {} }
            Ok(())
        })
    }
    #[cfg(not(any(unix, windows)))]
    {
        Ok(async { Ok(tokio::signal::ctrl_c().await?) })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parent_pipe_distinguishes_eof_from_read_failure() {
        struct FailedPipe;
        impl io::Read for FailedPipe {
            fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
                Err(io::ErrorKind::BrokenPipe.into())
            }
        }
        wait_for_parent_pipe_close(&b"ignored"[..]).unwrap();
        assert_eq!(wait_for_parent_pipe_close(FailedPipe).unwrap_err().kind(), io::ErrorKind::BrokenPipe);
    }

    #[tokio::test]
    async fn standalone_host_has_no_parent_exit_event() {
        let parent_closed = start_parent_process_monitor_if_managed(false).unwrap();
        tokio::select! {
            biased;
            _ = parent_closed => panic!("standalone Host observed a parent event"),
            _ = std::future::ready(()) => {}
        }
    }

    #[tokio::test]
    async fn shutdown_deadline_reports_timeout() {
        let error = shutdown_host_with_deadline(std::future::pending(), std::time::Duration::ZERO).await.unwrap_err();
        assert!(error.is::<tokio::time::error::Elapsed>());
    }
}
