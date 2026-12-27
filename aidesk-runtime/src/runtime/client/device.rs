use super::{AccountDirectory, Login, RestoredSession, RuntimeClient};
use aidesk_device::{Device, User};
use anyhow::Result;
use serde::Deserialize;
use serde_json::json;
impl RuntimeClient {
    pub async fn register(&self, username: &str, password: &str) -> Result<User> {
        self.request(
            "auth.register",
            json!({ "username": username, "password": password }),
        )
        .await
    }

    pub async fn login(&self, username: &str, password: &str) -> Result<Login> {
        self.request(
            "auth.login",
            json!({ "username": username, "password": password }),
        )
        .await
    }

    pub async fn restore(&self) -> Result<RestoredSession> {
        self.request("auth.restore", json!({})).await
    }

    pub async fn me(&self) -> Result<User> {
        self.request("auth.me", json!({})).await
    }

    pub async fn logout(&self) -> Result<()> {
        self.request("auth.logout", json!({})).await
    }

    pub async fn get_device_code(&self) -> Result<String> {
        #[derive(Deserialize)]
        struct Code {
            device_code: String,
        }
        Ok(self
            .request::<Code>("device.code", json!({}))
            .await?
            .device_code)
    }

    pub async fn bind_device(&self) -> Result<Device> {
        self.request("device.bind", json!({})).await
    }

    pub async fn list_devices(&self) -> Result<Vec<Device>> {
        self.request("device.list", json!({})).await
    }

    pub async fn directory(&self) -> Result<AccountDirectory> {
        self.request("device.directory", json!({})).await
    }

    pub async fn device(&self, code: &str) -> Result<Device> {
        self.request("device.get", json!({"device_code": code}))
            .await
    }

    pub async fn rename_device(&self, code: &str, name: &str) -> Result<Device> {
        self.request("device.rename", json!({"device_code": code, "name": name}))
            .await
    }

    pub async fn unbind_device(&self, code: &str) -> Result<()> {
        self.request("device.unbind", json!({"device_code": code}))
            .await
    }

    pub async fn heartbeat(&self) -> Result<Device> {
        self.request("device.heartbeat", json!({})).await
    }

    pub async fn heartbeat_status(&self) -> Result<crate::HeartbeatStatus> {
        self.request("device.heartbeat.status", json!({})).await
    }
}
