mod common;

use aidesk_server::{AppState, migrate, router};
use anyhow::{Context, Result, ensure};
use axum::http::{Method, StatusCode};
use common::{post, request};
use serde_json::json;
use sqlx::MySqlPool;

const PASSWORD: &str = "admin-integration-password";

async fn exercise(pool: MySqlPool, _: String) -> Result<()> {
    migrate(&pool).await?;
    let state = AppState::new(pool.clone(), common::session_policy()).await?;
    let admin = state
        .create_admin("operator".into(), PASSWORD.into())
        .await?;
    let app = router(state);
    let credentials = json!({"username":"alice", "password":PASSWORD});
    let (status, alice) = post(&app, "/api/v1/auth/register", credentials.clone()).await?;
    ensure!(status == StatusCode::CREATED);
    let alice_id: u64 = alice["id"].as_str().context("missing id")?.parse()?;
    ensure!(
        post(&app, "/api/v1/admin/login", credentials.clone())
            .await?
            .0
            == StatusCode::FORBIDDEN
    );
    let sessions: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM sessions WHERE user_id=?")
        .bind(alice_id)
        .fetch_one(&pool)
        .await?;
    ensure!(sessions == 0, "non-admin login created a session");
    let (_, login) = post(&app, "/api/v1/auth/login", credentials).await?;
    let alice_token = login["access_token"].as_str().context("missing token")?;
    for path in ["/api/v1/admin/users", "/api/v1/admin/devices"] {
        ensure!(request(&app, Method::GET, path, None, None).await?.0 == StatusCode::UNAUTHORIZED);
        ensure!(
            request(&app, Method::GET, path, None, Some(alice_token))
                .await?
                .0
                == StatusCode::FORBIDDEN
        );
    }
    ensure!(
        post(
            &app,
            "/api/v1/admin/login",
            json!({"username":"operator","password":"incorrect-password"})
        )
        .await?
        .0 == StatusCode::UNAUTHORIZED
    );
    let (status, login) = post(
        &app,
        "/api/v1/admin/login",
        json!({"username":"operator","password":PASSWORD}),
    )
    .await?;
    ensure!(status == StatusCode::OK);
    let token = login["access_token"]
        .as_str()
        .context("missing admin token")?;
    let mut device_ids = Vec::new();
    for i in 1u8..=3 {
        let result = sqlx::query("INSERT INTO devices (device_code, endpoint_id, name, platform, runtime_version) VALUES (?, ?, ?, 'linux', '0.1.0')")
            .bind(format!("{i:010}")).bind(vec![i;32]).bind(if i == 1 { "<img src=x onerror=alert(1)>" } else { "Test device" }).execute(&pool).await?;
        device_ids.push(result.last_insert_id());
    }
    for id in &device_ids[..2] {
        sqlx::query("INSERT INTO user_devices (device_id,user_id) VALUES (?,?)")
            .bind(id)
            .bind(alice_id)
            .execute(&pool)
            .await?;
    }
    let (status, first) = request(
        &app,
        Method::GET,
        "/api/v1/admin/users?limit=1",
        None,
        Some(token),
    )
    .await?;
    ensure!(
        status == StatusCode::OK && first["users"].as_array().context("users missing")?.len() == 1
    );
    ensure!(first["users"][0]["id"] == admin.id && first["users"][0]["device_count"] == 0);
    let cursor = first["next_cursor"].as_str().context("missing cursor")?;
    let (_, second) = request(
        &app,
        Method::GET,
        &format!("/api/v1/admin/users?limit=1&after_id={cursor}"),
        None,
        Some(token),
    )
    .await?;
    ensure!(
        second["users"][0]["id"] == alice["id"]
            && second["users"][0]["device_count"] == 2
            && second["next_cursor"].is_null()
    );
    for field in ["password", "password_hash", "token_hash", "access_token"] {
        ensure!(
            !second.to_string().contains(field),
            "admin list leaked {field}"
        );
    }
    let (status, devices) = request(
        &app,
        Method::GET,
        "/api/v1/admin/devices?limit=2",
        None,
        Some(token),
    )
    .await?;
    ensure!(
        status == StatusCode::OK
            && devices["devices"]
                .as_array()
                .context("devices missing")?
                .len()
                == 2
    );
    ensure!(devices["devices"][0]["extends"]["device_online"].is_boolean());
    ensure!(devices["devices"][0]["extends"].get("account_logged_in").is_none());
    ensure!(devices["devices"][0]["device_code"] == "0000000001");
    ensure!(devices["devices"][0]["endpoint_id"] == "01".repeat(32));
    ensure!(devices["devices"][0]["name"] == "<img src=x onerror=alert(1)>");
    ensure!(
        devices["devices"][0]["owner_id"] == alice["id"]
            && devices["devices"][0]["owner_username"] == "alice"
    );
    let cursor = devices["next_cursor"]
        .as_str()
        .context("missing device cursor")?;
    let (_, last) = request(
        &app,
        Method::GET,
        &format!("/api/v1/admin/devices?after_id={cursor}"),
        None,
        Some(token),
    )
    .await?;
    ensure!(
        last["devices"].as_array().context("missing devices")?.len() == 1
            && last["next_cursor"].is_null()
    );
    ensure!(
        last["devices"][0]["owner_id"].is_null()
            && last["devices"][0]["owner_username"].is_null()
            && last["devices"][0]["bound_at"].is_null()
    );
    let (_, filtered) = request(
        &app,
        Method::GET,
        &format!("/api/v1/admin/devices?user_id={alice_id}"),
        None,
        Some(token),
    )
    .await?;
    ensure!(
        filtered["devices"]
            .as_array()
            .context("missing filtered devices")?
            .len()
            == 2
    );
    let (_, filtered) = request(
        &app,
        Method::GET,
        &format!("/api/v1/admin/devices?user_id={}", admin.id),
        None,
        Some(token),
    )
    .await?;
    ensure!(filtered["devices"] == json!([]));
    for path in [
        "/api/v1/admin/users?limit=0",
        "/api/v1/admin/users?limit=101",
        "/api/v1/admin/users?after_id=-1",
        "/api/v1/admin/devices?user_id=0",
        "/api/v1/admin/devices?user_id=invalid",
        "/api/v1/admin/devices?limit=101",
        "/api/v1/admin/devices?unknown=1",
    ] {
        ensure!(
            request(&app, Method::GET, path, None, Some(token)).await?.0 == StatusCode::BAD_REQUEST,
            "accepted invalid query {path}"
        );
    }
    sqlx::query("UPDATE users SET role='user' WHERE id=?")
        .bind(admin.id.parse::<u64>()?)
        .execute(&pool)
        .await?;
    ensure!(
        request(&app, Method::GET, "/api/v1/admin/users", None, Some(token))
            .await?
            .0
            == StatusCode::FORBIDDEN
    );
    sqlx::query("UPDATE users SET role='admin', status='disabled' WHERE id=?")
        .bind(admin.id.parse::<u64>()?)
        .execute(&pool)
        .await?;
    ensure!(
        request(
            &app,
            Method::GET,
            "/api/v1/admin/devices",
            None,
            Some(token)
        )
        .await?
        .0 == StatusCode::UNAUTHORIZED
    );
    sqlx::query("UPDATE users SET status='active' WHERE id=?")
        .bind(admin.id.parse::<u64>()?)
        .execute(&pool)
        .await?;
    ensure!(
        request(&app, Method::POST, "/api/v1/auth/logout", None, Some(token))
            .await?
            .0
            == StatusCode::NO_CONTENT
    );
    ensure!(
        request(&app, Method::GET, "/api/v1/admin/users", None, Some(token))
            .await?
            .0
            == StatusCode::UNAUTHORIZED
    );
    Ok(())
}

#[tokio::test]
#[ignore = "requires AIDESK_TEST_DATABASE_URL with CREATE/DROP DATABASE permissions"]
async fn admin_lists_enforce_roles_and_paginate_without_exposing_secrets() -> Result<()> {
    common::with_database(exercise).await
}

async fn web_session_flow(pool: MySqlPool, _: String) -> Result<()> {
    use axum::{body::{Body, to_bytes}, http::Request};
    use tower::ServiceExt;
    migrate(&pool).await?;
    let state = AppState::new(pool.clone(), common::session_policy()).await?;
    state.create_admin("operator".into(), PASSWORD.into()).await?;
    let app = router(state);
    let session = "/api/v1/admin/session";
    let web = |path: &str, cookie: &str| {
        let req = Request::builder()
            .method(if path.starts_with(session) { "POST" } else { "GET" })
            .uri(path)
            .header("x-aidesk-admin", "1")
            .header("cookie", cookie);
        app.clone().oneshot(req.body(Body::empty()).unwrap())
    };
    let login = Request::post("/api/v1/admin/session/login")
        .header("content-type", "application/json")
        .header("x-aidesk-admin", "1")
        .body(Body::from(json!({"username":"operator","password":PASSWORD}).to_string()))?;
    let response = app.clone().oneshot(login).await?;
    ensure!(response.status() == StatusCode::OK);
    let set_cookie = response.headers()["set-cookie"].to_str()?.to_owned();
    for attr in ["__Host-aidesk-admin=", "HttpOnly", "Secure", "SameSite=Strict", "Path=/", "Max-Age=600"] {
        ensure!(set_cookie.contains(attr));
    }
    let cookie = set_cookie.split(';').next().unwrap();
    let token = cookie.split_once('=').unwrap().1;
    let body = String::from_utf8(to_bytes(response.into_body(), 4096).await?.to_vec())?;
    ensure!(body.contains("operator") && !body.contains(token) && !body.contains("access_token"));
    ensure!(request(&app, Method::GET, "/api/v1/auth/me", None, Some(token)).await?.0 == StatusCode::UNAUTHORIZED);
    ensure!(web(session, cookie).await?.status() == StatusCode::OK);
    sqlx::query("UPDATE sessions SET expires_at=TIMESTAMPADD(SECOND, 90, UTC_TIMESTAMP(6))").execute(&pool).await?;
    let expiry = || sqlx::query_scalar::<_, String>("SELECT CAST(expires_at AS CHAR) FROM sessions").fetch_one(&pool);
    let before = expiry().await?;
    let poll = web("/api/v1/admin/devices", cookie).await?;
    ensure!(poll.status() == StatusCode::OK && !poll.headers().contains_key("set-cookie"));
    ensure!(expiry().await? == before);
    let renewed = web(session, cookie).await?;
    ensure!(renewed.headers()["set-cookie"].to_str()?.contains("Max-Age=600"));
    let after = expiry().await?;
    ensure!(after > before);
    ensure!(web(session, cookie).await?.status() == StatusCode::OK && expiry().await? == after);
    let logout = web("/api/v1/admin/session/logout", cookie).await?;
    ensure!(logout.status() == StatusCode::NO_CONTENT && logout.headers()["set-cookie"].to_str()?.contains("Max-Age=0"));
    ensure!(web(session, cookie).await?.status() == StatusCode::UNAUTHORIZED);
    Ok(())
}

#[tokio::test]
#[ignore = "requires AIDESK_TEST_DATABASE_URL with CREATE/DROP DATABASE permissions"]
async fn admin_cookie_restores_renews_only_on_activity_and_revokes() -> Result<()> {
    common::with_database(web_session_flow).await
}
