use super::{AccountDirectory, Login, RestoredSession, RuntimeClient};
use aidesk_device::{Device, User};
use anyhow::Result;
use serde::Deserialize;
use serde_json::json;
impl RuntimeClient {
    pub async fn register(&self, username: &str, password: &str) -> Result<User> {
        self.send_json_request(
            "auth.register",
            json!({ "username": username, "password": password }),
        )
        .await
    }

    /// 使用已连接 Host 的账号服务器登录，调用方可单独检查本机是否绑定成功。
    pub async fn login(&self, username: &str, password: &str) -> Result<Login> {
        self.send_json_request(
            "auth.login",
            json!({ "username": username, "password": password }),
        )
        .await
    }

    pub async fn restore(&self) -> Result<RestoredSession> {
        self.send_json_request("auth.restore", json!({})).await
    }

    pub async fn me(&self) -> Result<User> {
        self.send_json_request("auth.me", json!({})).await
    }

    pub async fn logout(&self) -> Result<()> {
        self.send_json_request("auth.logout", json!({})).await
    }

    pub async fn get_device_code(&self) -> Result<String> {
        #[derive(Deserialize)]
        struct Code {
            device_code: String,
        }
        Ok(self
            .send_json_request::<Code>("device.code", json!({}))
            .await?
            .device_code)
    }

    pub async fn bind_device(&self) -> Result<Device> {
        self.send_json_request("device.bind", json!({})).await
    }

    pub async fn list_devices(&self) -> Result<Vec<Device>> {
        self.send_json_request("device.list", json!({})).await
    }

    /// 一次取得账号与设备列表，供大厅在同一份结果上刷新显示。
    pub async fn directory(&self) -> Result<AccountDirectory> {
        self.send_json_request("device.directory", json!({})).await
    }

    pub async fn device(&self, code: &str) -> Result<Device> {
        self.send_json_request("device.get", json!({"device_code": code}))
            .await
    }

    pub async fn rename_device(&self, code: &str, name: &str) -> Result<Device> {
        self.send_json_request("device.rename", json!({"device_code": code, "name": name}))
            .await
    }

    pub async fn unbind_device(&self, code: &str) -> Result<()> {
        self.send_json_request("device.unbind", json!({"device_code": code}))
            .await
    }

    /// 立即触发本机签名上报，自动心跳仍由 Host 的后台任务调度。
    pub async fn heartbeat(&self) -> Result<Device> {
        self.send_json_request("device.heartbeat", json!({})).await
    }

    pub async fn heartbeat_status(&self) -> Result<crate::HeartbeatStatus> {
        self.send_json_request("device.heartbeat.status", json!({}))
            .await
    }
}
