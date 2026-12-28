//! AI 握手与双向消息传输。升级后的连接只处理 AI 协议。
use crate::{
    ai_service,
    runtime::api::{ApiError, RuntimeApi},
    runtime::transport::ipc,
};
use anyhow::{Context, Result, ensure};

use serde_json::{Value, json};
use std::{collections::HashMap, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    sync::mpsc,
    task::JoinSet,
    time::timeout,
};
use tokio_util::sync::CancellationToken;
use tracing::Instrument;

pub(crate) async fn read_ai_frame(r: &mut (impl AsyncRead + Unpin), max: usize) -> Result<Value> {
    let n = r.read_u32().await? as usize;
    ensure!(n > 0 && n <= max, "invalid frame length");
    let mut bytes = vec![0; n];
    r.read_exact(&mut bytes).await?;
    Ok(serde_json::from_slice(&bytes)?)
}
pub(crate) async fn write_ai_frame(
    w: &mut (impl AsyncWrite + Unpin),
    value: &Value,
    max: usize,
) -> Result<()> {
    let bytes = serde_json::to_vec(value)?;
    ensure!(bytes.len() <= max, "frame too large");
    timeout(Duration::from_secs(10), async {
        w.write_u32(bytes.len() as u32).await?;
        w.write_all(&bytes).await
    })
    .await??;
    Ok(())
}
fn build_ai_response(id: &str, r: Result<Value, ApiError>) -> Value {
    match r {
        Ok(result) => json!({"type":"response","id":id,"result":result}),
        Err(error) => json!({"type":"response","id":id,"error":wire_error(error)}),
    }
}
fn wire_error(e: ApiError) -> Value {
    json!({"code":e.code,"message":e.message,"retryable":matches!(e.code,"busy"|"network_error")})
}
fn negotiate_ai_features(params: &Value) -> Result<Vec<&'static str>, ApiError> {
    if !params.as_object().is_some_and(|o| {
        o.keys().all(|k| {
            matches!(
                k.as_str(),
                "protocol" | "features" | "device_code" | "expected_endpoint_id"
            )
        })
    }) {
        return Err(ai_service::error("invalid_params"));
    }
    let mut result = vec!["snapshot", "batch", "reset"];
    if let Some(fs) = params.get("features") {
        let fs = fs
            .as_array()
            .ok_or_else(|| ai_service::error("invalid_params"))?;
        if !fs.iter().all(Value::is_string) || !result.iter().all(|f| fs.iter().any(|x| x == *f)) {
            return Err(ai_service::error("unsupported_version"));
        }
        if fs.iter().any(|x| x == "list_watch") {
            result.push("list_watch")
        }
    }
    Ok(result)
}
#[tracing::instrument(name="ai.connect",skip_all,fields(
    connection_id=hello["id"].as_str().map(crate::log_id),
    requested_protocol=hello["params"]["protocol"].as_u64(),
    remote=hello["params"].get("device_code").is_some()
))]
/// 校验本机握手和目标身份。本机请求直接进入消息循环，远端请求在握手成功后双向转发。
pub(crate) async fn handle_local_ai_connection(
    mut ipc_stream: tokio::net::TcpStream,
    runtime_api: Arc<RuntimeApi>,
    hello: Value,
) -> Result<()> {
    ipc_stream.set_nodelay(true)?;
    let id = hello["id"]
        .as_str()
        .filter(|id| !id.is_empty() && id.len() <= 128)
        .context("invalid id")?;
    let started = std::time::Instant::now();
    match resolve_ai_connection_route(&runtime_api, &hello, id).await {
        Err(e) => {
            tracing::warn!(
                error_code = e.code,
                duration_ms = started.elapsed().as_millis() as u64,
                "ai.connect_failed"
            );
            write_ai_frame(&mut ipc_stream, &build_ai_response(id, Err(e)), ipc::LIMIT).await
        }
        Ok(Some((remote_ai_stream, target_endpoint_id))) => {
            forward_ai_stream_to_remote_host(ipc_stream, remote_ai_stream, target_endpoint_id, started).await
        }
        Ok(None) => serve_ai_session(Box::new(ipc_stream), runtime_api, None, id, &hello["params"]).await,
    }
}

/// 无设备码时返回本机路由。远端路由先校验预期身份，只把协商后的功能发给目标节点。
async fn resolve_ai_connection_route(
    runtime_api: &RuntimeApi,
    hello: &Value,
    id: &str,
) -> Result<Option<(aidesk_rc::AiStream, String)>, ApiError> {
    let params = &hello["params"];
    if hello["version"] != 1 || params["protocol"] != 2 {
        return Err(ai_service::error("unsupported_version"));
    }
    let invalid = || ai_service::error("invalid_params");
    let agreed = negotiate_ai_features(params)?;
    let expected = params.get("expected_endpoint_id");
    let Some(code) = params.get("device_code") else {
        if expected.is_some() {
            return Err(invalid());
        }
        return Ok(None);
    };
    let code = code.as_str().ok_or_else(invalid)?;
    crate::runtime::api::device::validate_code(code)?;
    let target_endpoint_id = runtime_api
        .device_manager
        .resolve_endpoint(code.to_owned())
        .await?;
    if expected.is_some_and(|v| v != &target_endpoint_id) {
        return Err(ApiError::new("conflict", "Device identity changed"));
    }
    if target_endpoint_id == runtime_api.device_manager.identity().endpoint_id {
        return Err(invalid());
    }
    let network = || ApiError::new("network_error", "Cannot open remote AI stream");
    let rc_service = runtime_api.weak_rc_service.upgrade().ok_or_else(network)?;
    tracing::debug!(device_id=%crate::log_id(&target_endpoint_id),"ai.dial");
    let mut ai_stream = rc_service
        .open_remote_ai_stream(&target_endpoint_id)
        .await
        .map_err(|_| network())?;
    let remote_hello = json!({
        "version": 1,
        "id": id,
        "method": "ai.connect",
        "params": {"protocol": 2, "features": agreed}
    });
    write_ai_frame(&mut ai_stream, &remote_hello, 65536)
        .await
        .map_err(|_| network())?;
    Ok(Some((ai_stream, target_endpoint_id)))
}

/// 先把远端握手结果交给本地客户端。只有握手通过才开始透传后续帧。
async fn forward_ai_stream_to_remote_host(
    mut ipc_stream: tokio::net::TcpStream,
    mut remote_ai_stream: aidesk_rc::AiStream,
    target_endpoint_id: String,
    started: std::time::Instant,
) -> Result<()> {
    // 在握手结果中返回已认证的端点，供后续重连核对。
    let ack = timeout(
        Duration::from_secs(10),
        read_ai_frame(&mut remote_ai_stream, ipc::LIMIT),
    )
    .await;
    let duration_ms = started.elapsed().as_millis() as u64;
    if !matches!(ack, Ok(Ok(_))) {
        tracing::warn!(duration_ms,device_id=%crate::log_id(&target_endpoint_id),timeout=ack.is_err(),"ai.handshake_failed");
    }
    let mut ack = ack??;
    if let Some(error) = ack.get("error") {
        let error_code = match error["code"].as_str() {
            Some("unsupported_version") => "unsupported_version",
            Some("forbidden") => "forbidden",
            _ => "remote_error",
        };
        tracing::warn!(duration_ms,device_id=%crate::log_id(&target_endpoint_id),error_code,"ai.remote_rejected");
    }
    if ack["result"]["protocol"] == 2 {
        tracing::info!(duration_ms,device_id=%crate::log_id(&target_endpoint_id),protocol=2,"ai.remote_connected");
        ack["result"]["endpoint_id"] = json!(target_endpoint_id);
    }
    write_ai_frame(&mut ipc_stream, &ack, ipc::LIMIT).await?;
    if ack.get("error").is_some() {
        remote_ai_stream.shutdown().await?;
        return Ok(());
    }
    let result = tokio::io::copy_bidirectional(&mut ipc_stream, &mut remote_ai_stream).await;
    tracing::info!(
        success = result.is_ok(),
        duration_ms = started.elapsed().as_millis() as u64,
        "ai.remote_closed"
    );
    result?;
    Ok(())
}

/// 节点回调只在 Host 仍存活时处理远端流，握手或会话异常只结束当前连接。
pub(crate) async fn handle_remote_ai_stream(
    ai_stream: aidesk_rc::AiStream,
    runtime_api: Option<Arc<RuntimeApi>>,
    remote_endpoint_id: String,
) {
    let Some(runtime_api) = runtime_api else {
        return;
    };
    if serve_authenticated_remote_ai_stream(ai_stream, runtime_api, Arc::from(remote_endpoint_id))
        .await
        .is_err()
    {
        tracing::debug!("ai.peer_stream.closed");
    }
}

/// 接收节点交付的远端流，校验协议后将连接认证的对端身份传入消息循环。
async fn serve_authenticated_remote_ai_stream(
    mut ai_stream: aidesk_rc::AiStream,
    runtime_api: Arc<RuntimeApi>,
    peer_endpoint_id: Arc<str>,
) -> Result<()> {
    let hello = timeout(Duration::from_secs(10), read_ai_frame(&mut ai_stream, 65536)).await??;
    let id = hello["id"]
        .as_str()
        .filter(|id| !id.is_empty() && id.len() <= 128)
        .context("invalid id")?;
    if hello["method"] != "ai.connect" || hello["version"] != 1 || hello["params"]["protocol"] != 2
    {
        tracing::warn!(connection_id = %crate::log_id(id), requested_protocol = hello["params"]["protocol"].as_u64(),
            supported_protocol = 2, "ai.invalid_handshake");
        anyhow::bail!("bad handshake");
    }
    let span = tracing::info_span!("ai.peer",connection_id=%crate::log_id(id),device_id=%crate::log_id(&peer_endpoint_id));
    serve_ai_session(ai_stream, runtime_api, Some(peer_endpoint_id), id, &hello["params"])
        .instrument(span)
        .await
}
type OutboundSender = mpsc::Sender<Value>;
async fn push(outbound_tx: &OutboundSender, msg: Value) -> Result<()> {
    outbound_tx.send(msg).await.map_err(|_| anyhow::anyhow!("closed"))
}

/// 在同一连接上分派并发请求，统一写回响应和事件，连接结束时清理订阅。
async fn serve_ai_session(
    mut ai_stream: aidesk_rc::AiStream,
    runtime_api: Arc<RuntimeApi>,
    peer_endpoint_id: ai_service::Peer,
    id: &str,
    params: &Value,
) -> Result<()> {
    use crate::permission_service::{Permission, PermissionRequest, Subject};
    let subject = Subject::from_peer(peer_endpoint_id.as_deref());
    let auth = || {
        runtime_api
            .permission_service
            .check(PermissionRequest::new(&subject, Permission::AiHistory))
    };
    if !auth() {
        tracing::warn!(error_code = "forbidden", "ai.access_denied");
        write_ai_frame(
            &mut ai_stream,
            &build_ai_response(id, Err(ai_service::error("forbidden"))),
            ipc::LIMIT,
        )
        .await?;
        // 等代理收到拒绝响应后再释放 QUIC 连接。
        ai_stream.shutdown().await?;
        let _ = timeout(Duration::from_secs(5), ai_stream.read_u8()).await;
        return Ok(());
    }
    let agreed = match negotiate_ai_features(params) {
        Ok(v) => v,
        Err(e) => {
            tracing::warn!(error_code = e.code, "ai.features_rejected");
            return write_ai_frame(&mut ai_stream, &build_ai_response(id, Err(e)), ipc::LIMIT).await;
        }
    };
    let watch = agreed.contains(&"list_watch");
    tracing::info!(protocol = 2, list_watch = watch, "ai.connected");
    write_ai_frame(
        &mut ai_stream,
        &build_ai_response(
            id,
            Ok(json!({
                "protocol":2, "features":agreed,
                "endpoint_id":runtime_api.device_manager.identity().endpoint_id,
                "methods":crate::runtime::api::ai::METHODS,
                "limits":{
                    "max_request_bytes":65536,"max_frame_bytes":ipc::LIMIT,
                    "max_turns":50,"max_sessions":100,"max_items":100,"max_detail_bytes":262144
                }
            })),
        ),
        ipc::LIMIT,
    )
    .await?;
    let (mut reader, mut writer) = tokio::io::split(ai_stream);
    let (outbound_tx, mut outbound_rx) = mpsc::channel::<Value>(32);
    let authorize = || -> Result<()> {
        if !auth() {
            tracing::warn!(error_code = "forbidden", "ai.access_revoked");
            anyhow::bail!("access revoked")
        }
        Ok(())
    };
    let send = async {
        while let Some(frame) = outbound_rx.recv().await {
            authorize()?;
            write_ai_frame(&mut writer, &frame, ipc::LIMIT).await?;
        }
        Ok(())
    };
    let receive = async {
        let mut tasks = JoinSet::new();
        let mut subs = HashMap::<String, CancellationToken>::new();
        loop {
            let frame =
                timeout(Duration::from_secs(45), read_ai_frame(&mut reader, 65536)).await??;
            authorize()?;
            while tasks.try_join_next().is_some() {}
            subs.retain(|_, token| !token.is_cancelled());
            if frame["type"] == "ping" {
                push(&outbound_tx, json!({"type":"pong"})).await?;
                continue;
            }
            if frame["type"] == "pong" {
                continue;
            }
            ensure!(frame["type"] == "request", "expected request");
            let id = frame["id"]
                .as_str()
                .filter(|s| !s.is_empty() && s.len() <= 128)
                .context("bad id")?
                .to_string();
            let params = &frame["params"];
            let method = frame["method"].as_str().context("bad method")?;
            let invalid = || ai_service::error("invalid_params");
            if method == "ai.session.unsubscribe" {
                if !params.as_object().is_some_and(|o| o.len() == 1) {
                    push(&outbound_tx, build_ai_response(&id, Err(invalid()))).await?;
                    continue;
                }
                let ok = params["subscription_id"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .map(|k| {
                        let removed = subs.remove(k);
                        if let Some(t) = &removed {
                            tracing::debug!(request_id=%crate::log_id(k),"ai.unsubscribed");
                            t.cancel()
                        }
                        json!({"unsubscribed":removed.is_some()})
                    })
                    .ok_or_else(invalid);
                push(&outbound_tx, build_ai_response(&id, ok)).await?;
                continue;
            }
            if tasks.len() >= 64 {
                tracing::warn!(error_code = "busy", "ai.request_limit");
                push(&outbound_tx, build_ai_response(&id, Err(ai_service::error("busy")))).await?;
                continue;
            }
            let list = method == "ai.session.list" && params["watch"] == true;
            if list && !watch {
                push(&outbound_tx, build_ai_response(&id, Err(invalid()))).await?;
                continue;
            }
            let follow = list || method == "ai.session.subscribe";
            let token = CancellationToken::new();
            ensure!(!subs.contains_key(&id), "duplicate subscription");
            if follow {
                subs.insert(id.clone(), token.clone());
            }
            let outbound_tx = outbound_tx.clone();
            let runtime_api = runtime_api.clone();
            let peer_endpoint_id = peer_endpoint_id.clone();
            let method = method.to_owned();
            let params = params.clone();
            let safe_method = crate::runtime::api::ai::METHODS
                .iter()
                .find(|&&m| m == method)
                .copied()
                .unwrap_or("unknown");
            let span = tracing::info_span!("ai.request",request_id=%crate::log_id(&id),method=safe_method,
                project_id=params["project_id"].as_str().map(crate::log_id),session_id=params["session_id"].as_str().map(crate::log_id));
            tasks.spawn(
                async move {
                    let work = dispatch_ai_stream_request(
                        runtime_api,
                        peer_endpoint_id,
                        method,
                        params,
                        id,
                        outbound_tx,
                        list,
                    );
                    tokio::select! {
                        _=token.cancelled()=>{},
                        _=work=>{},
                    }
                    token.cancel();
                }
                .instrument(span),
            );
        }
    };
    let (direction, result) = tokio::select! {
        _=runtime_api.ai_service.wait_for_shutdown_request()=>("shutdown",Ok(())),
        r=send=>("send",r),
        r=receive=>("receive",r),
    };
    tracing::info!(direction, success = result.is_ok(), "ai.stream_closed");
    result
}

/// 各订阅独立维护游标和取消令牌，避免重置或慢速消费影响其他视图。
/// 普通调用只回复一次。订阅先回复初始结果，再更新游标并持续推送变化。
async fn dispatch_ai_stream_request(
    runtime_api: Arc<RuntimeApi>,
    peer_endpoint_id: ai_service::Peer,
    method: String,
    params: Value,
    id: String,
    outbound_tx: OutboundSender,
    list: bool,
) {
    let follow = list || method == "ai.session.subscribe";
    let started = std::time::Instant::now();
    let mut first = true;
    let mut cursor = None;
    let mut last = Value::Null;
    loop {
        let (mut value, session_change_rx) = match runtime_api
            .handle_ai_request(
                method.clone(),
                params.clone(),
                peer_endpoint_id.clone(),
                cursor.clone(),
            )
            .await
        {
            Ok(v) => v,
            Err(e) => {
                tracing::warn!(
                    error_code = e.code,
                    initial = first,
                    duration_ms = started.elapsed().as_millis() as u64,
                    "ai.request_failed"
                );
                if first {
                    let _ = outbound_tx.send(build_ai_response(&id, Err(e))).await;
                } else {
                    let reason = e.code;
                    let _=outbound_tx.send(json!({"type":"event","subscription_id":id,"kind":"error","data":wire_error(e)})).await;
                    let _=outbound_tx.send(json!({"type":"event","subscription_id":id,"kind":"end","data":{"reason":reason}})).await;
                }
                return;
            }
        };
        let value_is_resume = value["mode"] == "resume";
        if first {
            let duration_ms = started.elapsed().as_millis() as u64;
            if follow {
                tracing::info!(
                    duration_ms,
                    list,
                    resumed = value_is_resume,
                    reset = value["mode"] == "reset",
                    "ai.subscribed"
                );
            } else {
                tracing::info!(duration_ms, "ai.request_completed");
            }
        } else if value["kind"] == "reset" {
            tracing::info!("ai.subscription_reset");
        }
        if !value.is_null() && (!list || last != value) {
            if list {
                last = value.clone()
            } else {
                cursor = value["cursor"].as_str().map(String::from)
            }
            let msg = if first {
                if follow {
                    value["subscription_id"] = json!(id)
                }
                build_ai_response(&id, Ok(value))
            } else if list {
                json!({"type":"event","kind":"list.snapshot","subscription_id":id,"data":value})
            } else {
                value["type"] = json!("event");
                value["subscription_id"] = json!(id);
                value
            };
            if outbound_tx.send(msg).await.is_err() {
                return;
            }
        }
        if !follow {
            return;
        }
        if first && value_is_resume {
            first = false;
            continue;
        }
        first = false;
        if let Some(mut session_change_rx) = session_change_rx {
            let _ = timeout(Duration::from_secs(2), session_change_rx.changed()).await;
        } else {
            tokio::time::sleep(Duration::from_secs(1)).await
        }
    }
}
