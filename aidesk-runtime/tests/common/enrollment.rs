use axum::{Json, Router, http::StatusCode, routing::post};
use serde_json::{Value, json};

// 每个测试服务只接收一个本机身份。心跳故意返回临时错误，验证就绪只依赖注册。
pub fn routes(device: Value) -> Router {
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
        .route(
            "/api/v1/devices/{code}/heartbeat/challenges",
            post(|| async { (StatusCode::SERVICE_UNAVAILABLE, Json(json!({"error":{"code":"unavailable"}}))) }),
        )
}
