use axum::{Json, Router, http::StatusCode, routing::post};
use serde_json::{Value, json};

// 每个测试服务只接收一个本机身份。心跳故意返回临时错误，验证就绪只依赖注册。
pub fn routes(device: Value) -> Router {
    registration(device).route(
        "/api/v1/devices/{code}/heartbeat/challenges",
        post(|| async { (StatusCode::SERVICE_UNAVAILABLE, Json(json!({"error":{"code":"unavailable"}}))) }),
    )
}

// 三节点测试可能超过心跳重试周期，持续提供有效心跳，避免计时影响成员准入。
#[allow(dead_code)]
pub fn online_routes(device: Value) -> Router {
    let endpoint = device["endpoint_id"].clone();
    registration(device.clone())
        .route(
            "/api/v1/devices/{code}/heartbeat/challenges",
            post(move |axum::extract::Path(code): axum::extract::Path<String>| async move {
                let id = "c".repeat(64);
                let message = format!("aidesk/device-heartbeat/v2\n{id}\n{code}\n{}", endpoint.as_str().unwrap());
                Json(json!({"challenge_id":id,"message":message,"expires_in":30}))
            }),
        )
        .route("/api/v1/devices/{code}/heartbeat", post(move || async move { Json(device) }))
}

fn registration(device: Value) -> Router {
    let endpoint = device["endpoint_id"].clone();
    Router::new()
        .route(
            "/api/v1/devices/challenges",
            post(move || async move {
                let id = "c".repeat(64);
                let message = format!("aidesk/device-registration/v2\n{id}\n{}", endpoint.as_str().unwrap());
                Json(json!({"challenge_id":id,"message":message,"expires_in":30}))
            }),
        )
        .route("/api/v1/devices/register", post(move || async move { Json(device) }))
}
