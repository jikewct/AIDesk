use aidesk_device::LocalDeviceInfo;
use anyhow::{Context, Result, ensure};
use rc_ident::conn_code::ConnCode;
use std::{
    fs,
    io::{Read, Write},
    net::{SocketAddr, TcpStream},
    time::Duration,
};
use tokio::time::{sleep, timeout};

// Pair through the authenticated rc wire protocol without exposing Host internals.
pub fn ask(node: &LocalDeviceInfo, request: &str) -> Result<String> {
    #[derive(serde::Deserialize)]
    struct Descriptor {
        address: SocketAddr,
        token: [u8; 32],
        endpoint_id: String,
    }
    let desc: Descriptor =
        serde_json::from_slice(&fs::read(node.key_path.with_file_name("node-ipc.json"))?)?;
    ensure!(desc.address.ip().is_loopback() && desc.endpoint_id == node.endpoint_id);
    let mut socket = TcpStream::connect_timeout(&desc.address, Duration::from_secs(5))?;
    socket.set_read_timeout(Some(Duration::from_secs(10)))?;
    socket.write_all(&desc.token)?;
    socket.write_all(&(request.len() as u32).to_be_bytes())?;
    socket.write_all(request.as_bytes())?;
    let mut size = [0; 4];
    socket.read_exact(&mut size)?;
    let size = u32::from_be_bytes(size) as usize;
    ensure!(size <= 4 * 1024 * 1024);
    let mut response = vec![0; size];
    socket.read_exact(&mut response)?;
    String::from_utf8(response)?
        .strip_prefix("ok\t")
        .map(str::to_owned)
        .context("test node request failed")
}

pub async fn pair(controller: &LocalDeviceInfo, host: &LocalDeviceInfo) -> Result<()> {
    let issued = ask(host, "code")?;
    let (mut code, _) = ConnCode::find(&issued).context("missing connection code")?;
    code.addrs
        .retain(|address| address.is_ipv4() && !address.ip().is_loopback());
    ensure!(
        !code.addrs.is_empty(),
        "test requires a non-loopback IPv4 interface"
    );
    ask(controller, &format!("paste\t{}", code.encode()))?;
    timeout(Duration::from_secs(20), async {
        loop {
            let snapshot = ask(controller, "peek")?;
            if snapshot.lines().any(|line| {
                let fields: Vec<_> = line.split('\t').collect();
                fields.get(1) == Some(&host.endpoint_id.as_str())
                    && fields.get(5) == Some(&"online")
            }) {
                return Ok::<_, anyhow::Error>(());
            }
            sleep(Duration::from_millis(50)).await;
        }
    })
    .await??;
    Ok(())
}

pub const CODE: &str = "0123456789";

// Only the account directory is simulated. Both rc nodes and the command are real.
pub async fn controller_with_target(
    path: &std::path::Path,
    target: &LocalDeviceInfo,
) -> Result<(
    aidesk_device::DeviceService,
    tokio::task::JoinHandle<std::io::Result<()>>,
)> {
    service_with_peers(path, target, None).await
}

pub async fn service_with_peers(
    path: &std::path::Path,
    target: &LocalDeviceInfo,
    other: Option<&LocalDeviceInfo>,
) -> Result<(aidesk_device::DeviceService, tokio::task::JoinHandle<std::io::Result<()>>)> {
    use aidesk_device::{
        AuthClient, ClientConfig, DeviceService, MemorySessionStore, SessionStore,
    };
    use axum::{Json, Router, routing::get};
    use serde_json::json;
    use std::{
        sync::Arc,
        time::{SystemTime, UNIX_EPOCH},
    };
    fs::create_dir_all(path)?;
    fs::write(
        path.join("settings.txt"),
        "public_relays=0\nlan_visible=0\n",
    )?;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let mut config = ClientConfig::new(format!("http://{}", listener.local_addr()?));
    config.use_proxy_env = false;
    let client = AuthClient::new(config)?;
    let store = Arc::new(MemorySessionStore::default());
    let user =
        json!({"id":"1","username":"alice","role":"user","status":"active","created_at":"now"});
    store.save(
        client.server_origin(),
        &serde_json::from_value(json!({
            "user": user, "access_token":"a".repeat(64),
            "expires_at":SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs()+3600
        }))?,
    )?;
    let device = json!({"id":"2","device_code":CODE,"name":"Target","platform":std::env::consts::OS,
        "extends":{"device_online":true,"account_logged_in":true},"endpoint_id":target.endpoint_id,"runtime_version":"1","created_at":"now"});
    let service = DeviceService::initialize_from_data_dir(client, store, path).await?;
    let mut local = device.clone();
    local["endpoint_id"] = json!(service.local_device_info().endpoint_id);
    local["device_code"] = json!("0123456788");
    local["id"] = json!("1");
    let mut page = json!({"devices":[local,device],"next_cursor":null});
    let mut third = device.clone();
    if let Some(other) = other {
        third["id"] = json!("3");
        third["device_code"] = json!("0123456787");
        third["endpoint_id"] = json!(other.endpoint_id);
        page["devices"].as_array_mut().unwrap().push(third.clone());
    }
    let outage = path.join("directory-unavailable");
    let enrollment = if other.is_some() {
        crate::common::enrollment::online_routes(local)
    } else {
        crate::common::enrollment::routes(local)
    };
    let app = Router::new()
        .merge(enrollment)
        .route(
            "/api/v1/auth/logout",
            axum::routing::post(|| async { Json(()) }),
        )
        .route("/api/v1/auth/me", get(move || async move { Json(user) }))
        .route("/api/v1/devices", get(move || async move {
            if outage.exists() {
                return Err(axum::http::StatusCode::SERVICE_UNAVAILABLE);
            }
            Ok(Json(page))
        }))
        .route("/api/v1/devices/0123456787", get(move || async move { Json(third) }))
        .route(
            "/api/v1/devices/0123456789",
            get(move || async move { Json(device) }),
        );
    let http = tokio::spawn(async move { axum::serve(listener, app).await });
    Ok((service, http))
}

pub async fn member_host(
    path: &std::path::Path,
    controller: &LocalDeviceInfo,
) -> Result<(
    aidesk_runtime::Host,
    tokio::task::JoinHandle<std::io::Result<()>>,
)> {
    let (service, http) = controller_with_target(path, controller).await?;
    let host = aidesk_runtime::Host::start_runtime_host(service, aidesk_runtime::HostStartupOptions::load_defaults()?).await?;
    let client = aidesk_runtime::RuntimeClient::connect_to_local_host(Some(path)).await?;
    ensure!(client.list_devices().await?.len() == 2);
    Ok((host, http))
}
