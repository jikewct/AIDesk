mod common;

use aidesk_device::{
    AuthClient, ClientConfig, DeviceService, Error, MemorySessionStore, Session, SessionStore,
    StorageError,
};
use aidesk_server::{AppState, migrate, router};
use anyhow::{Context, Result, ensure};
use axum::http::{Method, StatusCode};
use serde_json::json;
use sqlx::MySqlPool;
use std::{sync::Arc, time::Duration};

const PASSWORD: &str = "client-integration-password";

struct UnavailableStore;
impl SessionStore for UnavailableStore {
    fn load(&self, _: &str) -> std::result::Result<Option<Session>, StorageError> {
        Err(StorageError::Unavailable)
    }
    fn save(&self, _: &str, _: &Session) -> std::result::Result<(), StorageError> {
        Err(StorageError::Unavailable)
    }
    fn clear(&self, _: &str) -> std::result::Result<(), StorageError> {
        Err(StorageError::Unavailable)
    }
}

async fn exercise(pool: MySqlPool, _: String) -> Result<()> {
    migrate(&pool).await?;
    let app = router(AppState::new(pool.clone(), common::session_policy()).await?);
    // Verify the fixture is initialized and create a separate account through
    // the server API. Alice below uses the client over a real TCP listener.
    ensure!(
        common::request(&app, Method::GET, "/health", None, None)
            .await?
            .0
            == StatusCode::OK
    );
    ensure!(
        common::post(
            &app,
            "/api/v1/auth/register",
            json!({"username":"bob","password":PASSWORD})
        )
        .await?
        .0 == StatusCode::CREATED
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let origin = format!("http://{}", listener.local_addr()?);
    let (shutdown, wait) = tokio::sync::oneshot::channel();
    let mut task = tokio::spawn(async move {
        axum::serve(listener, app)
            .with_graceful_shutdown(async {
                let _ = wait.await;
            })
            .await
    });
    let result = async {
        let mut config = ClientConfig::new(&origin);
        config.use_proxy_env = false;
        let client = AuthClient::new(config)?;
        let scope = client.server_origin().to_owned();
        let alice_store = Arc::new(MemorySessionStore::default());
        let bob_store = Arc::new(MemorySessionStore::default());
        let dir = tempfile::tempdir()?;
        let first_dir = dir.path().join("first");
        let mut alice = DeviceService::initialize_from_data_dir(client.clone(), alice_store.clone(), &first_dir).await?;
        let mut without_credentials = DeviceService::initialize_from_data_dir(client.clone(), Arc::new(UnavailableStore), &first_dir).await?;
        without_credentials.get_device_code().await?;
        let independent = without_credentials.heartbeat().await?;
        // A fresh device obtains its code and maintains presence without any
        // account or credential-store entry. Enrollment does not bind it.
        alice.get_device_code().await?;
        let anonymous = alice.local_device().unwrap().clone();
        ensure!(anonymous.device_code == independent.device_code);
        ensure!(anonymous.bound_at.is_none());
        ensure!(alice.current_user().is_none() && alice_store.load(&scope)?.is_none());
        ensure!(alice.heartbeat().await?.extends.device_online);
        let bindings: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM user_devices")
            .fetch_one(&pool).await?;
        ensure!(bindings == 0);
        let user = alice.register("alice", PASSWORD).await?;
        let registered = alice.login("alice", PASSWORD).await?.binding?;
        ensure!(alice.current_user() == Some(&user));
        ensure!(registered.account_online());
        let identity = alice.local_device_info();
        let key_path = identity.key_path.clone();
        let key_bytes = std::fs::read(&key_path)?;
        ensure!(registered.device_code == anonymous.device_code && registered.bound_at.is_some());
        let repeated = alice.bind_device().await?;
        ensure!(registered.id == repeated.id && registered.device_code == repeated.device_code);
        ensure!(alice.list_devices().await?.len() == 1);
        let renamed = alice.rename_device(&registered.device_code, "重命名电脑").await?;
        ensure!(renamed.name == "重命名电脑" && alice.list_devices().await?[0].name == renamed.name);
        ensure!(alice.device(&registered.device_code).await? == renamed);

        let mut second = DeviceService::initialize_from_data_dir(client.clone(), alice_store.clone(), dir.path().join("second")).await?;
        ensure!(second.restore_session().await?.is_some());
        let second_device = second.bind_device().await?;
        ensure!(second_device.endpoint_id != identity.endpoint_id);
        ensure!(alice.list_devices().await?.len() == 2);
        // A second device can rename this one while its local name is stale.
        second.rename_device(&registered.device_code, "远程改名").await?;
        ensure!(alice.bind_device().await?.name == "远程改名");
        ensure!(alice.local_device().context("missing local device")?.name == "远程改名");
        ensure!(second.device(&registered.device_code).await?.name == "远程改名");
        // 模拟即将到期的登录，确认服务端和本地一起续期。
        let mut stale = alice_store.load(&scope)?.unwrap();
        stale.expires_at -= 3400;
        alice_store.save(&scope, &stale)?;
        sqlx::query("UPDATE sessions SET expires_at=TIMESTAMPADD(SECOND,200,UTC_TIMESTAMP(6))")
            .execute(&pool).await?;
        let online = alice.heartbeat().await?;
        let renewed = alice_store.load(&scope)?.unwrap();
        ensure!(renewed.expires_at >= stale.expires_at + 3398);
        let expiry = || sqlx::query_scalar::<_, String>("SELECT CAST(expires_at AS CHAR) FROM sessions").fetch_one(&pool);
        let after = expiry().await?;
        // 模拟上次响应丢失。下一次心跳补回本地有效期，服务端不重复写入。
        alice_store.save(&scope, &stale)?;
        alice.heartbeat().await?;
        ensure!(alice_store.load(&scope)?.unwrap().expires_at.abs_diff(renewed.expires_at) <= 2);
        ensure!(expiry().await? == after);
        ensure!(online.extends.device_online && online.last_seen_at.is_some() && online.extends.account_logged_in.is_none());
        ensure!(second.device(&registered.device_code).await?.account_online());
        ensure!(alice.list_devices().await?.iter().find(|d| d.device_code == registered.device_code).context("missing device")?.extends.device_online);
        let mut restored = DeviceService::initialize_from_data_dir(client.clone(), alice_store.clone(), &first_dir).await?;
        ensure!(restored.local_device_info() == identity);
        ensure!(restored.restore_session().await?.is_some());
        ensure!(restored.current_user() == Some(&user));
        ensure!(restored.list_devices().await?.len() == 2);
        restored.logout().await?;
        restored.get_device_code().await?;
        ensure!(restored.heartbeat().await?.device_code == registered.device_code);
        ensure!(restored.current_user().is_none());
        ensure!(alice_store.load(&scope)?.is_none());
        ensure!(alice.list_devices().await.is_err_and(|error| error.is_unauthorized()));
        ensure!(alice.current_user().is_none());
        alice.login("alice", PASSWORD).await?.binding?;
        alice.list_devices().await?;
        ensure!(alice.device(&registered.device_code).await?.extends.device_online, "account logout incorrectly cleared device presence");

        let mut bob = DeviceService::initialize_from_data_dir(client.clone(), bob_store.clone(), &first_dir).await?;
        let login = bob.login("bob", PASSWORD).await?;
        ensure!(matches!(login.binding, Err(Error::Api {status:409,..})));
        let bob_user = login.user;
        ensure!(bob.list_devices().await?.is_empty());
        ensure!(matches!(bob.bind_device().await, Err(Error::Api { status:409,.. })));
        ensure!(matches!(bob.device(&registered.device_code).await, Err(Error::Api { status:404,.. })));
        ensure!(bob.current_user().is_some(), "ordinary API error cleared a valid session");
        bob.get_device_code().await?;
        sqlx::query("UPDATE sessions SET expires_at=TIMESTAMPADD(SECOND,200,UTC_TIMESTAMP(6)) WHERE revoked_at IS NULL")
            .execute(&pool).await?;
        ensure!(bob.heartbeat().await?.extends.device_online);
        let other_account = alice.device(&registered.device_code).await?;
        ensure!(other_account.extends.device_online && !other_account.account_online());
        alice.unbind_device(&registered.device_code).await?;
        ensure!(alice.heartbeat().await?.extends.device_online);
        ensure!(alice.list_devices().await?.len() == 1);
        let renewed_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM sessions WHERE revoked_at IS NULL AND expires_at>TIMESTAMPADD(SECOND,300,UTC_TIMESTAMP(6))")
            .fetch_one(&pool).await?;
        ensure!(renewed_count == 0, "unbound or mismatched device renewed a session");
        let rebound = bob.bind_device().await?;
        ensure!(rebound.id == registered.id && rebound.device_code == registered.device_code);
        sqlx::query("UPDATE users SET status='disabled' WHERE id=?").bind(bob_user.id.parse::<u64>()?).execute(&pool).await?;
        // 已禁用会话收到 401 后仍能以同一设备证明进行匿名报到。
        ensure!(bob.heartbeat().await?.extends.device_online);
        ensure!(bob.list_devices().await.is_err_and(|error| error.is_unauthorized()));
        ensure!(bob.current_user().is_none() && bob_store.load(&scope)?.is_none());
        ensure!(matches!(bob.list_devices().await, Err(Error::NotAuthenticated)));

        sqlx::query("UPDATE sessions SET expires_at=TIMESTAMPADD(SECOND,-1,UTC_TIMESTAMP(6)) WHERE user_id=?")
            .bind(user.id.parse::<u64>()?).execute(&pool).await?;
        let mut expired = DeviceService::initialize_from_data_dir(client, alice_store.clone(), &first_dir).await?;
        ensure!(expired.restore_session().await?.is_none() && alice_store.load(&scope)?.is_none());
        ensure!(alice.list_devices().await.is_err_and(|error| error.is_unauthorized()));
        ensure!(std::fs::read(&key_path)? == key_bytes, "registration changed the Node key");
        Ok::<_,anyhow::Error>(())
    }.await;
    let _ = shutdown.send(());
    let stopped = tokio::time::timeout(Duration::from_secs(5), &mut task).await;
    if stopped.is_err() {
        task.abort();
    }
    result?;
    stopped.context("HTTP server shutdown timed out")???;
    Ok(())
}

#[tokio::test]
#[ignore = "requires AIDESK_TEST_DATABASE_URL with CREATE/DROP DATABASE permissions"]
async fn device_client_round_trip_over_http_and_mysql() -> Result<()> {
    common::with_database(exercise).await
}
