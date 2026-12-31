use crate::remote_service::{DeviceLookup, DeviceResolver};
use crate::{RemoteService, RuntimeClient};
impl DeviceResolver for RuntimeClient {
    fn lookup<'a>(&'a self, code: &'a str) -> DeviceLookup<'a> {
        Box::pin(self.device(code))
    }
}
impl RuntimeClient {
    pub fn remote(&self) -> RemoteService<'_> {
        RemoteService {
            resolver: self,
            key: &self.identity().key_path,
            request: self.create_rc_node_request_callback(),
        }
    }
}

impl RuntimeClient {
    pub async fn start_transfer(
        &self,
        task_id: uuid::Uuid,
        source_code: &str,
        source_path: &str,
        target_code: &str,
        target_path: &str,
        options: crate::TransferOptions,
    ) -> anyhow::Result<crate::TransferStatus> {
        self.send_json_request(
            "file.transfer.start",
            serde_json::json!({
                "taskId":task_id,"source":{"deviceCode":source_code,"path":source_path},
                "target":{"deviceCode":target_code,"path":target_path},"options":options
            }),
        )
        .await
    }
    pub async fn get_transfer(&self, source_code: &str, task_id: uuid::Uuid) -> anyhow::Result<crate::TransferStatus> {
        self.send_json_request("file.transfer.get", serde_json::json!({"taskId":task_id,"sourceDeviceCode":source_code})).await
    }
    pub async fn cancel_transfer(&self, source_code: &str, task_id: uuid::Uuid) -> anyhow::Result<crate::TransferStatus> {
        self.send_json_request("file.transfer.cancel", serde_json::json!({"taskId":task_id,"sourceDeviceCode":source_code})).await
    }
}
