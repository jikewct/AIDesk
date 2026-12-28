pub mod enrollment;
use aidesk_device::{AuthClient, ClientConfig, DeviceService, MemorySessionStore};
use anyhow::Result;
use std::{fs, path::Path, sync::Arc};

pub async fn service(path: &Path) -> Result<DeviceService> {
    fs::create_dir_all(path)?;
    fs::write(
        path.join("settings.txt"),
        "public_relays=0\nlan_visible=0\n",
    )?;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let mut config = ClientConfig::new(format!("http://{}", listener.local_addr()?));
    config.use_proxy_env = false;
    let service = DeviceService::initialize_from_data_dir(
        AuthClient::new(config)?,
        Arc::new(MemorySessionStore::default()),
        path,
    )
    .await?;
    let app = enrollment::routes(serde_json::json!({
        "id":"1","device_code":"0123456789","name":"Local","platform":"linux",
        "endpoint_id":service.local_device_info().endpoint_id,"runtime_version":"1","created_at":"now"
    }));
    tokio::spawn(async move { axum::serve(listener, app).await });
    Ok(service)
}
