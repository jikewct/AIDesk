//! Authenticated AI stream. After upgrade only typed AI operations can cross it.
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

pub(crate) async fn read(r: &mut (impl AsyncRead + Unpin), max: usize) -> Result<Value> {
    let n = r.read_u32().await? as usize;
    ensure!(n > 0 && n <= max, "invalid frame length");
    let mut bytes = vec![0; n];
    r.read_exact(&mut bytes).await?;
    Ok(serde_json::from_slice(&bytes)?)
}
pub(crate) async fn write(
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
fn response(id: &str, r: Result<Value, ApiError>) -> Value {
    match r {
        Ok(result) => json!({"type":"response","id":id,"result":result}),
        Err(error) => json!({"type":"response","id":id,"error":wire_error(error)}),
    }
}
fn wire_error(e: ApiError) -> Value {
    json!({"code":e.code,"message":e.message,"retryable":matches!(e.code,"busy"|"network_error")})
}
fn features(params: &Value) -> Result<Vec<&'static str>, ApiError> {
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
pub(crate) async fn accept(
    mut tcp: tokio::net::TcpStream,
    api: Arc<RuntimeApi>,
    hello: Value,
) -> Result<()> {
    tcp.set_nodelay(true)?;
    let id = hello["id"]
        .as_str()
        .filter(|id| !id.is_empty() && id.len() <= 128)
        .context("invalid id")?;
    let started = std::time::Instant::now();
    let route = async {
        let params = &hello["params"];
        if hello["version"] != 1 || params["protocol"] != 2 {
            return Err(ai_service::error("unsupported_version"));
        }
        let invalid = || ai_service::error("invalid_params");
        let agreed=features(params)?;
        let expected = params.get("expected_endpoint_id");
        let Some(code) = params.get("device_code") else {
            if expected.is_some() {
                return Err(invalid());
            }
            return Ok(None);
        };
        let code = code.as_str().ok_or_else(invalid)?;
        crate::runtime::api::device::validate_code(code)?;
        let target = api.devices.resolve_endpoint(code.to_owned()).await?;
        if expected.is_some_and(|v| v != &target) {
            return Err(ApiError::new("conflict", "Device identity changed"));
        }
        if target == api.devices.identity().endpoint_id {
            return Err(invalid());
        }
        let network = || ApiError::new("network_error", "Cannot open remote AI stream");
        let node = api.node.upgrade().ok_or_else(network)?;
        tracing::debug!(device_id=%crate::log_id(&target),"ai.dial");
        let mut stream = node.open_ai_stream(&target).await.map_err(|_| network())?;
        write(
            &mut stream,
            &json!({"version":1,"id":id,"method":"ai.connect","params":{"protocol":2,"features":agreed}}),
            65536,
        )
        .await
        .map_err(|_| network())?;
        Ok(Some((stream, target)))
    }
    .await;
    match route {
        Err(e) => {
            tracing::warn!(
                error_code = e.code,
                duration_ms = started.elapsed().as_millis() as u64,
                "ai.connect_failed"
            );
            write(&mut tcp, &response(id, Err(e)), ipc::LIMIT).await
        }
        Ok(Some((mut remote, target))) => {
            // Pin the authenticated QUIC destination for subsequent reconnects.
            let ack = timeout(Duration::from_secs(10), read(&mut remote, ipc::LIMIT)).await;
            let duration_ms = started.elapsed().as_millis() as u64;
            if !matches!(ack, Ok(Ok(_))) {
                tracing::warn!(duration_ms,device_id=%crate::log_id(&target),timeout=ack.is_err(),"ai.handshake_failed");
            }
            let mut ack = ack??;
            if let Some(error) = ack.get("error") {
                let error_code = match error["code"].as_str() {
                    Some("unsupported_version") => "unsupported_version",
                    Some("forbidden") => "forbidden",
                    _ => "remote_error",
                };
                tracing::warn!(duration_ms,device_id=%crate::log_id(&target),error_code,"ai.remote_rejected");
            }
            if ack["result"]["protocol"] == 2 {
                tracing::info!(duration_ms,device_id=%crate::log_id(&target),protocol=2,"ai.remote_connected");
                ack["result"]["endpoint_id"] = json!(target);
            }
            write(&mut tcp, &ack, ipc::LIMIT).await?;
            if ack.get("error").is_some() {
                remote.shutdown().await?;
                return Ok(());
            }
            let result = tokio::io::copy_bidirectional(&mut tcp, &mut remote).await;
            tracing::info!(
                success = result.is_ok(),
                duration_ms = started.elapsed().as_millis() as u64,
                "ai.remote_closed"
            );
            result?;
            Ok(())
        }
        Ok(None) => run(Box::new(tcp), api, None, || true, id, &hello["params"]).await,
    }
}
pub(crate) async fn serve(
    mut stream: aidesk_rc::AiStream,
    api: Arc<RuntimeApi>,
    remote: ai_service::Peer,
    auth: impl Fn() -> bool + Send + Sync,
) -> Result<()> {
    let hello = timeout(Duration::from_secs(10), read(&mut stream, 65536)).await??;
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
    let span = tracing::info_span!("ai.peer",connection_id=%crate::log_id(id),device_id=remote.as_deref().map(crate::log_id));
    run(stream, api, remote, auth, id, &hello["params"])
        .instrument(span)
        .await
}
type Out = mpsc::Sender<Value>;
async fn push(out: &Out, msg: Value) -> Result<()> {
    out.send(msg).await.map_err(|_| anyhow::anyhow!("closed"))
}

async fn run(
    mut stream: aidesk_rc::AiStream,
    api: Arc<RuntimeApi>,
    remote: ai_service::Peer,
    auth: impl Fn() -> bool + Send + Sync,
    id: &str,
    params: &Value,
) -> Result<()> {
    if !auth() {
        tracing::warn!(error_code = "forbidden", "ai.access_denied");
        write(
            &mut stream,
            &response(id, Err(ai_service::error("forbidden"))),
            ipc::LIMIT,
        )
        .await?;
        // Keep the QUIC connection alive until the proxy has received the denial.
        stream.shutdown().await?;
        let _ = timeout(Duration::from_secs(5), stream.read_u8()).await;
        return Ok(());
    }
    let agreed = match features(params) {
        Ok(v) => v,
        Err(e) => {
            tracing::warn!(error_code = e.code, "ai.features_rejected");
            return write(&mut stream, &response(id, Err(e)), ipc::LIMIT).await;
        }
    };
    let watch = agreed.contains(&"list_watch");
    tracing::info!(protocol = 2, list_watch = watch, "ai.connected");
    write(
        &mut stream,
        &response(
            id,
            Ok(json!({
                "protocol":2, "features":agreed,
                "endpoint_id":api.devices.identity().endpoint_id,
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
    let (mut reader, mut writer) = tokio::io::split(stream);
    let (out, mut outgoing) = mpsc::channel::<Value>(32);
    let authorize = || -> Result<()> {
        if !auth() {
            tracing::warn!(error_code = "forbidden", "ai.access_revoked");
            anyhow::bail!("access revoked")
        }
        Ok(())
    };
    let send = async {
        while let Some(frame) = outgoing.recv().await {
            authorize()?;
            write(&mut writer, &frame, ipc::LIMIT).await?;
        }
        Ok(())
    };
    let receive = async {
        let mut tasks = JoinSet::new();
        let mut subs = HashMap::<String, CancellationToken>::new();
        loop {
            let frame = timeout(Duration::from_secs(45), read(&mut reader, 65536)).await??;
            authorize()?;
            while tasks.try_join_next().is_some() {}
            subs.retain(|_, token| !token.is_cancelled());
            if frame["type"] == "ping" {
                push(&out, json!({"type":"pong"})).await?;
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
                    push(&out, response(&id, Err(invalid()))).await?;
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
                push(&out, response(&id, ok)).await?;
                continue;
            }
            if tasks.len() >= 64 {
                tracing::warn!(error_code = "busy", "ai.request_limit");
                push(&out, response(&id, Err(ai_service::error("busy")))).await?;
                continue;
            }
            let list = method == "ai.session.list" && params["watch"] == true;
            if list && !watch {
                push(&out, response(&id, Err(invalid()))).await?;
                continue;
            }
            let follow = list || method == "ai.session.subscribe";
            let token = CancellationToken::new();
            ensure!(!subs.contains_key(&id), "duplicate subscription");
            if follow {
                subs.insert(id.clone(), token.clone());
            }
            let out = out.clone();
            let api = api.clone();
            let remote = remote.clone();
            let method = method.to_owned();
            let p = params.clone();
            let safe_method = crate::runtime::api::ai::METHODS
                .iter()
                .find(|&&m| m == method)
                .copied()
                .unwrap_or("unknown");
            let span = tracing::info_span!("ai.request",request_id=%crate::log_id(&id),method=safe_method,
                project_id=p["project_id"].as_str().map(crate::log_id),session_id=p["session_id"].as_str().map(crate::log_id));
            tasks.spawn(
                async move {
                    let work = dispatch(api, remote, method, p, id, out, list);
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
        _=api.ai.stopped()=>("shutdown",Ok(())),
        r=send=>("send",r),
        r=receive=>("receive",r),
    };
    tracing::info!(direction, success = result.is_ok(), "ai.stream_closed");
    result
}

/// Resolve one request. Subscriptions keep their own cursor and cancellation
/// token so a reset or a slow consumer never affects another view.
async fn dispatch(
    api: Arc<RuntimeApi>,
    remote: ai_service::Peer,
    method: String,
    p: Value,
    id: String,
    out: Out,
    list: bool,
) {
    let follow = list || method == "ai.session.subscribe";
    let started = std::time::Instant::now();
    let mut first = true;
    let mut cursor = None;
    let mut last = Value::Null;
    loop {
        let (mut value, rx) = match api
            .ai_request(method.clone(), p.clone(), remote.clone(), cursor.clone())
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
                    let _ = out.send(response(&id, Err(e))).await;
                } else {
                    let reason = e.code;
                    let _=out.send(json!({"type":"event","subscription_id":id,"kind":"error","data":wire_error(e)})).await;
                    let _=out.send(json!({"type":"event","subscription_id":id,"kind":"end","data":{"reason":reason}})).await;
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
                response(&id, Ok(value))
            } else if list {
                json!({"type":"event","kind":"list.snapshot","subscription_id":id,"data":value})
            } else {
                value["type"] = json!("event");
                value["subscription_id"] = json!(id);
                value
            };
            if out.send(msg).await.is_err() {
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
        if let Some(mut rx) = rx {
            let _ = timeout(Duration::from_secs(2), rx.changed()).await;
        } else {
            tokio::time::sleep(Duration::from_secs(1)).await
        }
    }
}
