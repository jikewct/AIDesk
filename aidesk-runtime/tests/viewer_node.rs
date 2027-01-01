#![cfg(all(feature = "desktop", target_os = "macos", debug_assertions))]
mod common;
#[path = "common/pair.rs"]
mod pairing;

use aidesk_runtime::{Host, HostStartupOptions};
use anyhow::{Context, Result, ensure};
use iroh::{
    Endpoint,
    endpoint::{Connection, RelayMode, SendStream, presets},
};
use objc2_app_kit::{NSPasteboard, NSPasteboardTypeString};
use objc2_foundation::NSString;
use rc_ident::proof::{DeviceProof, unix_now};
use rc_proto::proto::{ALPN, CLOSE_DENIED, FrameHeader, Msg, Streaming};
use rc_proto::proto::{CAN_DETACHED_DISPLAY, CAN_RELATIVE_MOUSE, MonitorDesc, STREAM_AUDIO, STREAM_CLIPBOARD};
use rc_proto::proto::{CLOSE_HANDOFF, CLOSE_PRIVACY_REBIND, CLOSE_USER_EXIT};
use rc_proto::proto::{KeyframeStreamHeader, STREAM_KEYFRAME};
use std::{process::Stdio, time::Duration};
use tokio::{
    io::AsyncWriteExt,
    process::{ChildStdin, Command},
    time::timeout,
};

// 使用独立 Host 和仅监听回环的桌面端。拒绝路径不创建 macOS 窗口。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn viewer_node_rejected_hello() -> Result<()> {
    run_viewer(Session::Rejected).await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires a second physical display and a visible AppKit session"]
async fn viewer_node_session_capabilities() -> Result<()> {
    run_viewer(Session::ReadOnly).await?;
    run_viewer(Session::Managed).await?;
    run_viewer(Session::Detached).await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn viewer_node_cancel_before_window() -> Result<()> {
    run_viewer(Session::CancelDial).await?;
    run_viewer(Session::Cancel).await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires a second physical display and a visible AppKit session"]
async fn viewer_node_recovery() -> Result<()> {
    run_viewer(Session::Recovery).await?;
    run_viewer(Session::Privacy).await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires a second physical display and a visible AppKit session"]
async fn viewer_node_route_fallback() -> Result<()> {
    run_viewer(Session::Route).await
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Session {
    Rejected,
    CancelDial,
    Cancel,
    Recovery,
    Route,
    Privacy,
    ReadOnly,
    Managed,
    Detached,
}

async fn run_viewer(session: Session) -> Result<()> {
    let show = session != Session::Rejected;
    let managed = session == Session::Managed;
    let detached = session == Session::Detached;
    let dir = tempfile::tempdir()?;
    let server = Endpoint::builder(presets::Minimal)
        .relay_mode(RelayMode::Disabled)
        .clear_ip_transports()
        .bind_addr("127.0.0.1:0")?
        .alpns(vec![ALPN.to_vec()])
        .transport_config(rc_net::net::transport_config())
        .bind()
        .await?;
    let addr = server.bound_sockets().into_iter().find(|a| a.ip().is_loopback()).context("missing loopback")?;
    let mut target = common::service(&dir.path().join("target")).await?.local_device_info();
    target.endpoint_id = server.id().to_string();
    let (controller, account) = pairing::controller_with_target(&dir.path().join("controller"), &target).await?;
    let identity = controller.local_device_info();
    // 本地只监听不响应的端口用于验证中转不可用时恢复自动线路，全程不访问外部中转。
    let _relay = if session == Session::Route {
        let listener = std::net::TcpListener::bind("127.0.0.1:0")?;
        std::fs::write(
            identity.key_path.with_file_name("settings.txt"),
            format!("public_relays=0\nlan_visible=0\nrelay=https://{}\n", listener.local_addr()?),
        )?;
        Some(listener)
    } else {
        None
    };
    let host = Host::start_runtime_host(controller, HostStartupOptions::load_defaults()?).await?;
    let board = format!("aidesk-test-{}", server.id());
    let script = dir.path().join("controls.txt");
    let monitor = if detached { 1 } else { 2 };
    std::fs::write(&script, format!("keys 64\nmove 0.25 0.75\npicture fps 24\naudio off\nmonitor {monitor}\n"))?;
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_aidesk-runtime"));
    cmd.arg("--data-dir")
        .arg(identity.key_path.parent().unwrap())
        .env("AIDESK_TEST_VIEWER_SECOND_SCREEN", "1")
        .env("AIDESK_TEST_VIEWER_PASTEBOARD", &board)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let recovery = matches!(session, Session::CancelDial | Session::Cancel | Session::Recovery | Session::Privacy | Session::Route);
    if recovery {
        cmd.arg("__rc-view");
        if session != Session::Privacy {
            cmd.arg("--managed");
        }
        cmd.arg(&target.endpoint_id).arg("--key").arg(&identity.key_path).arg("--view-only").stdin(Stdio::piped());
        if session == Session::Route {
            std::fs::write(&script, "picture route relay\n")?;
            cmd.arg("--script").arg(&script);
        }
        if session == Session::Privacy {
            cmd.args(["--display=screen-b", "--parent=0", "--popout-pipe", "--seconds=6"]);
        }
    } else if managed {
        cmd.args(["__rc-view", "--managed", &target.endpoint_id, "--key"])
            .arg(&identity.key_path)
            .arg("--name=Viewer Node Test")
            .arg("--desktop-resolution=1920x1080")
            .stdin(Stdio::piped());
    } else {
        cmd.args(["view", pairing::CODE]);
        if detached {
            cmd.arg("--display=screen-b");
        } else {
            cmd.arg("--view-only");
        }
    }
    cmd.arg("--viewer-log=debug");
    if !recovery {
        cmd.args(["--seconds", "3", "--script"]).arg(script);
    }
    let mut child = cmd.args(["--addr", &addr.to_string(), "--no-public"]).spawn()?;
    let mut parent = child.stdin.take();
    let exchange = async {
        if recovery {
            return exercise_recovery(&server, session, parent.take().unwrap()).await;
        }
        let conn = server.accept().await.context("accept")?.await?;
        let (send, mut recv) = conn.accept_bi().await?;
        let (proof, caps, vdisplay) = match rc_net::read_msg(&mut recv).await? {
            Msg::Hello { proof, caps, vdisplay, .. } | Msg::HelloWithVdisplayMemory { proof, caps, vdisplay, .. } => {
                (proof, caps, vdisplay)
            }
            _ => anyhow::bail!("unexpected Hello"),
        };
        ensure!((caps & CAN_RELATIVE_MOUSE != 0) == (managed || detached));
        ensure!((caps & CAN_DETACHED_DISPLAY != 0) == detached);
        if detached {
            ensure!(vdisplay.last_display_id == "screen-b");
        }
        let device =
            DeviceProof::check(&proof, &conn.remote_id(), unix_now()).map_err(|_| anyhow::anyhow!("invalid viewer proof"))?;
        ensure!(device.device.to_string() == identity.endpoint_id);
        if !show {
            conn.close(CLOSE_DENIED.into(), b"denied");
            return Ok::<_, anyhow::Error>(());
        }
        exercise_session(&conn, send, recv, session, &board).await?;
        Ok(())
    };
    let limit = if matches!(session, Session::CancelDial | Session::Cancel) { 6 } else { 30 };
    let (result, output) = tokio::join!(
        timeout(Duration::from_secs(limit), exchange),
        timeout(Duration::from_secs(limit + 2), child.wait_with_output())
    );
    server.close().await;
    host.shutdown_runtime_host().await?;
    account.abort();
    let output = output??;
    let status = String::from_utf8_lossy(&output.stdout);
    let diagnostic = String::from_utf8_lossy(&output.stderr);
    ensure!(status.lines().all(|line| line.starts_with("@status ")), "{status}");
    ensure!(status.contains("@status connecting"), "{status} {diagnostic}");
    result
        .with_context(|| format!("timeout {session:?} {status} {diagnostic}"))?
        .with_context(|| format!("{session:?} {status} {diagnostic}"))?;
    if recovery {
        ensure!(output.status.success() && !status.contains("@status failed"), "{status} {diagnostic}");
        let log = read_session_log(&identity.key_path)?;
        ensure!(log.contains("Session ended"), "{log}");
        if matches!(session, Session::Cancel | Session::CancelDial) {
            ensure!(status.contains("@status closed") && !status.contains("@status connected"), "{status}");
        } else {
            let count = if session == Session::Recovery { 3 } else { 2 };
            ensure!(status.matches("@status connected").count() == count, "{status} {diagnostic}");
            ensure!(status.matches("@status first_frame").count() == 1, "{status}");
            ensure!(log.matches("Connection restored").count() == count - 1, "{log}");
            ensure!(log.contains("Rendering and playback stopped"), "{log}");
            if session == Session::Route {
                ensure!(
                    log.contains("User requested route change") && log.contains("Retrying with automatic route selection"),
                    "{log}"
                );
            }
            if session == Session::Recovery {
                for event in ["Initial dial failed", "Host handoff in progress", "Host silent", "retried=true"] {
                    ensure!(log.contains(event), "missing {event}: {log}");
                }
            }
        }
        return Ok(());
    }
    if show {
        objc2::rc::autoreleasepool(|_| {
            let pb = NSPasteboard::pasteboardWithName(&NSString::from_str(&board));
            let text = pb.stringForType(unsafe { NSPasteboardTypeString });
            pb.clearContents();
            ensure!(managed || text.is_none(), "unexpected clipboard write");
            Ok::<_, anyhow::Error>(())
        })?;
    }
    ensure!(output.status.success() == show, "{status} {diagnostic}");
    if show {
        ensure!(diagnostic.contains("2 ch (F32, default output)") != detached, "{session:?} {status} {diagnostic}");
        ensure!(!diagnostic.contains("keys 64") && !status.contains("keys 64"));
        for state in ["waiting", "connected", "paused", "resumed"] {
            ensure!(status.matches(&format!("@status {state}")).count() == 1, "{session:?} {status} {diagnostic}");
        }
        let log = read_session_log(&identity.key_path)?;
        for event in ["Host displays updated", "First frame timing breakdown", "Rendering and playback stopped", "Session ended"] {
            ensure!(log.contains(event), "missing {event}");
        }
        ensure!(log.contains("Audio player stopped") != detached);
        ensure!(log.contains("Display selection request") != detached);
        ensure!(log.contains("Desktop resolution request") == managed);
        ensure!(!log.contains("keys 64") && !log.contains("from-viewer") && !log.contains("from-host"));
        let connected = status.find("@status connected").context("missing connected status")?;
        let first = status.find("@status first_frame").context("missing first frame")?;
        ensure!(first > connected && status.matches("@status first_frame").count() == 1, "{status} {diagnostic}");
        ensure!(!status.contains("@status failed"), "{status} {diagnostic}");
    } else {
        ensure!(status.contains("@status failed") && !status.contains("@status first_frame"), "{status} {diagnostic}");
    }
    Ok(())
}

// 只操作子进程专用的命名粘贴板，观察到远端写入后再模拟本地复制。
async fn reply_on_pasteboard(board: &str) -> Result<()> {
    for _ in 0..80 {
        let replied = objc2::rc::autoreleasepool(|_| {
            let pb = NSPasteboard::pasteboardWithName(&NSString::from_str(board));
            let kind = unsafe { NSPasteboardTypeString };
            if pb.stringForType(kind).is_some_and(|text| text.to_string() == "from-host") {
                pb.clearContents();
                return pb.setString_forType(&NSString::from_str("from-viewer"), kind);
            }
            false
        });
        if replied {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    anyhow::bail!("no remote clipboard text")
}

async fn send_keyframe(conn: &Connection, epoch: u32) -> Result<()> {
    // 使用当前代次的蓝色 H.264 关键帧，不采集本机画面。
    let body = include_bytes!("common/blue-320x180.h264");
    let header = FrameHeader { width: 320, height: 180, key: true, hevc: false, yuv444: false, host_us: 1 }.to_bytes();
    let mut video = conn.open_uni().await?;
    let keyframe = KeyframeStreamHeader { epoch, codec: 0, frame: 1, len: (header.len() + body.len()) as u32 };
    video.write_all(&[STREAM_KEYFRAME]).await?;
    video.write_all(&keyframe.to_bytes()).await?;
    video.write_all(&header).await?;
    video.write_all(body).await?;
    video.finish()?;
    Ok(())
}

async fn send_clipboard(conn: &Connection, send: &mut SendStream) -> Result<()> {
    // 可靠流可先于剪贴板工作线程到达，只有可控主窗口应接收内容。
    let text = b"from-host";
    send.write_all(&Msg::ClipOffer { seq: 1, seen: 0, format: 1, bytes: text.len() as u32 }.encode()).await?;
    let mut clip = conn.open_uni().await?;
    clip.write_all(&rc_proto::clipboard::encode_stream_header(1, 0, 1, text.len() as u32)).await?;
    clip.write_all(text).await?;
    clip.finish()?;
    Ok(())
}

async fn send_silence(conn: &Connection) -> Result<()> {
    // 每帧 10ms、48kHz、双声道 PCM24 静音，不读取麦克风或系统音频。
    let mut stream = conn.open_uni().await?;
    stream.write_all(&[STREAM_AUDIO]).await?;
    let silence = [0u8; 480 * 2 * 3];
    for seq in 0..10u16 {
        stream.write_all(&(8 + silence.len() as u32).to_be_bytes()).await?;
        stream.write_all(&[1]).await?; // CODEC_PCM24
        stream.write_all(&seq.to_be_bytes()).await?;
        stream.write_all(&[2]).await?;
        stream.write_all(&48000u32.to_be_bytes()).await?;
        stream.write_all(&silence).await?;
    }
    stream.finish()?;
    Ok(())
}

async fn exercise_session(
    conn: &Connection,
    mut send: SendStream,
    mut recv: iroh::endpoint::RecvStream,
    session: Session,
    board: &str,
) -> Result<()> {
    let managed = session == Session::Managed;
    let detached = session == Session::Detached;
    let info = Msg::Info {
        width: 320,
        height: 180,
        encoder: "H.264".into(),
        streaming: Streaming {
            fps: 30,
            desktop_resolution_supported: true,
            detached_display_supported: true,
            ..Default::default()
        },
    };
    let list = ["screen-a", "screen-b"]
        .into_iter()
        .enumerate()
        .map(|(index, id)| MonitorDesc {
            id: id.into(),
            name: id.into(),
            width: 320,
            height: 180,
            x: index as i32 * 320,
            primary: index == 0,
            hz: 60,
            ..Default::default()
        })
        .collect();
    for message in [Msg::Waiting, Msg::Waiting, Msg::Monitors { list, current: detached as u8 }, info.clone()] {
        send.write_all(&message.encode()).await?;
    }
    send_clipboard(conn, &mut send).await?;
    if !detached {
        send_silence(conn).await?;
    }
    let mut audio = Vec::new();
    // 用 F13 区分脚本输入与本机常用按键。
    let mut keys = Vec::new();
    let mut resolutions = Vec::new();
    let (mut moved, mut selected, mut quality, mut clipboard, mut sent_frame) = (false, false, false, false, false);
    while let Ok(message) = rc_net::read_msg(&mut recv).await {
        match message {
            Msg::NeedKey { epoch } if !sent_frame => {
                sent_frame = true;
                send_keyframe(conn, epoch).await?;
                send.write_all(&info.encode()).await?;
                if managed {
                    reply_on_pasteboard(board).await?;
                }
            }
            Msg::Key { scan: 0x64, down } => keys.push(down),
            Msg::MouseMove { x: 16384, y: 49151 } => moved = true,
            Msg::SetDesktopResolution { width, height } => resolutions.push((width, height)),
            Msg::SelectMonitor { index } => {
                ensure!(!detached && index == 1);
                selected = true;
            }
            Msg::Audio(cfg) => audio.push(cfg.enabled),
            Msg::Quality(q) if q.fps == 24 && !quality => {
                quality = true;
                for on in [false, true, true, false, false] {
                    send.write_all(&Msg::Paused { on }.encode()).await?;
                }
            }
            Msg::ClipOffer { seq, seen, format, bytes } => {
                ensure!(managed && !clipboard && seen == 1 && format == 1);
                let mut stream = conn.accept_uni().await?;
                let data = stream.read_to_end(256).await?;
                ensure!(data.starts_with(&rc_proto::clipboard::encode_stream_header(seq, seen, format, bytes)));
                ensure!(data[0] == STREAM_CLIPBOARD && &data[14..] == b"from-viewer");
                clipboard = true;
            }
            _ => {}
        }
    }
    ensure!(sent_frame && quality && selected != detached, "{session:?} frame={sent_frame} quality={quality} selected={selected}");
    ensure!(
        if detached { audio.is_empty() } else { audio.starts_with(&[true]) && audio.last() == Some(&false) },
        "{session:?} {audio:?}"
    );
    ensure!(if managed || detached { keys == [true, false] } else { keys.is_empty() }, "unexpected key sequence {keys:?}");
    ensure!(moved == (managed || detached) && clipboard == managed, "{session:?} moved={moved} clipboard={clipboard}");
    ensure!(if managed { resolutions == [(1920, 1080)] } else { resolutions.is_empty() }, "{resolutions:?}");
    Ok(())
}

fn read_session_log(key: &std::path::Path) -> Result<String> {
    let path = std::fs::read_dir(key.with_file_name("logs").join("viewer"))?
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .find(|p| p.extension().is_some_and(|e| e == "log"))
        .context("session log")?;
    Ok(std::fs::read_to_string(path)?)
}

// 仅让首个 QUIC 请求失败，协议层明确拒绝的用例另行验证。
async fn exercise_recovery(server: &Endpoint, session: Session, mut parent: ChildStdin) -> Result<()> {
    if session == Session::CancelDial {
        // 保持首个请求未确认，父进程关管道应直接取消拨号。
        let _pending = server.accept().await.context("dial before cancellation")?;
        drop(parent);
        ensure!(timeout(Duration::from_millis(400), server.accept()).await.is_err());
        return Ok(());
    }
    let privacy = session == Session::Privacy;
    if session == Session::Recovery {
        server.accept().await.context("initial dial")?.refuse();
    }
    let mut first_id = None;
    let mut round = 0;
    loop {
        let conn = server.accept().await.context("redial")?.await?;
        ensure!(*first_id.get_or_insert(conn.remote_id()) == conn.remote_id());
        let (mut send, mut recv) = conn.accept_bi().await?;
        let hello = rc_net::read_msg(&mut recv).await?;
        let display = match hello {
            Msg::Hello { vdisplay, .. } if !privacy || round != 1 => vdisplay,
            Msg::PrivateHello { vdisplay, grant, .. } if privacy && round == 1 => {
                ensure!(grant == server.id().to_string());
                vdisplay
            }
            _ => anyhow::bail!("wrong Hello on round {round}"),
        };
        ensure!(display.rejoin == (round > 0));
        if privacy {
            ensure!(display.last_display_id == "screen-b");
        }
        if session == Session::Cancel || (session == Session::Recovery && round == 4) {
            drop(parent);
            return expect_user_close(&conn).await;
        }
        if session == Session::Recovery && round == 0 {
            // 首次握手尚未返回 Info，服务发生交接。
            conn.close(CLOSE_HANDOFF.into(), b"handoff");
            round += 1;
            continue;
        }
        if privacy && round == 1 {
            // 私有 Hello 已发出，但授权在返回 Info 前变更。旧连接不得恢复显示。
            publish_scope(&mut parent, 3, "screen-b", None).await?;
            timeout(Duration::from_secs(2), conn.closed()).await?;
            round += 1;
            continue;
        }
        let info = Msg::Info { width: 320, height: 180, encoder: "H.264".into(), streaming: Streaming::default() };
        send.write_all(&info.encode()).await?;
        loop {
            if let Msg::NeedKey { epoch } = rc_net::read_msg(&mut recv).await? {
                send_keyframe(&conn, epoch).await?;
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(650)).await;
        if session == Session::Route {
            if round == 0 {
                timeout(Duration::from_secs(3), conn.closed()).await?;
                round += 1;
                continue;
            }
            drop(parent);
            return expect_user_close(&conn).await;
        }
        match (privacy, round) {
            (true, 0) => {
                conn.close(CLOSE_PRIVACY_REBIND.into(), b"rebind");
                publish_scope(&mut parent, 1, "screen-a", None).await?;
                ensure!(timeout(Duration::from_millis(450), server.accept()).await.is_err());
                publish_scope(&mut parent, 2, "screen-b", Some(server.id().to_string())).await?;
            }
            (true, 2) => {
                conn.closed().await;
                return Ok(());
            }
            (false, 1) => {
                // 模拟主机失联，等待看门狗关闭旧连接。
                timeout(Duration::from_secs(9), conn.closed()).await?;
            }
            // 最后一次交接在等待 Info 时关窗，验证尚未激活的连接也收到主动退出。
            (false, 2 | 3) => conn.close(CLOSE_HANDOFF.into(), b"handoff"),
            _ => anyhow::bail!("unexpected recovery round {round}"),
        }
        round += 1;
    }
}

async fn expect_user_close(conn: &Connection) -> Result<()> {
    let reason = timeout(Duration::from_secs(4), conn.closed()).await?;
    ensure!(
        matches!(&reason, iroh::endpoint::ConnectionError::ApplicationClosed(c)
        if c.error_code.into_inner() == u64::from(CLOSE_USER_EXIT)),
        "{reason:?}"
    );
    Ok(())
}

async fn publish_scope(parent: &mut ChildStdin, revision: u64, target: &str, grant: Option<String>) -> Result<()> {
    let mode = grant.map_or_else(|| serde_json::json!("Ordinary"), |grant| serde_json::json!({"Private": grant}));
    let update = serde_json::json!({"revision":revision,"scope":{"mode":mode,"targets":[target]}});
    parent.write_all(format!("{update}\n").as_bytes()).await?;
    Ok(())
}
