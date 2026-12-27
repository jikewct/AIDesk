use crate::RuntimeClient;
use anyhow::Result;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use uuid::Uuid;

pub use aidesk_types::{
    AiConfig, AiEvent, AiStatus, ConfigPatch, EventPage, ModelInfo, ModelList, Provider,
    ProviderInfo, SendOptions, TokenUsage, Turn,
};
pub struct AiClient<'a> {
    client: &'a RuntimeClient,
    code: Option<&'a str>,
    expected: Option<&'a str>,
}
pub struct Chat<'a> {
    ai: &'a AiClient<'a>,
    project: &'a str,
    session: &'a str,
}

impl RuntimeClient {
    pub fn ai<'a>(&'a self, code: Option<&'a str>) -> AiClient<'a> {
        AiClient {
            client: self,
            code,
            expected: None,
        }
    }
}
impl<'a> AiClient<'a> {
    pub fn expect_endpoint(mut self, id: &'a str) -> Self {
        self.expected = Some(id);
        self
    }
    pub fn session<'b>(&'b self, project: &'b str, session: &'b str) -> Chat<'b> {
        Chat {
            ai: self,
            project,
            session,
        }
    }
    async fn call<T: DeserializeOwned>(&self, method: &str, mut params: Value) -> Result<T> {
        let target = crate::runtime::client::subscription::Target::new(self.code, self.expected);
        if let Some(connection) = self.client.connections.current(&target).await {
            return Ok(serde_json::from_value(
                connection.call(method, params).await?,
            )?);
        }
        if let Some(code) = self.code {
            params["device_code"] = json!(code);
        }
        if let Some(id) = self.expected {
            params["expected_endpoint_id"] = json!(id);
        }
        self.client.request(method, params).await
    }
    pub async fn models(&self, provider: Provider, refresh: bool) -> Result<ModelList> {
        self.call("ai.models", json!({"provider":provider,"refresh":refresh}))
            .await
    }
    pub async fn providers(&self) -> Result<Vec<ProviderInfo>> {
        self.call("ai.providers", json!({})).await
    }
}
impl Chat<'_> {
    pub async fn subscribe(&self, after_seq: u64) -> Result<crate::AiSubscription> {
        crate::AiSubscription::new(
            self.ai.client.clone(),
            crate::runtime::client::subscription::Target::new(self.ai.code, self.ai.expected),
            self.project,
            self.session,
            after_seq,
        )
        .await
    }
    async fn call<T: DeserializeOwned>(&self, method: &str, mut params: Value) -> Result<T> {
        params["project_id"] = json!(self.project);
        params["session_id"] = json!(self.session);
        self.ai.call(method, params).await
    }
    pub async fn configure(&self, patch: ConfigPatch) -> Result<AiConfig> {
        self.call("ai.configure", json!(patch)).await
    }
    pub async fn send(&self, text: &str, options: SendOptions) -> Result<Turn> {
        let mut params = json!(options);
        params["text"] = json!(text);
        self.call("ai.send", params).await
    }
    pub async fn events(&self, after_seq: u64, wait_ms: u64) -> Result<EventPage> {
        self.events_page(after_seq, wait_ms, 100).await
    }
    pub async fn events_page(
        &self,
        after_seq: u64,
        wait_ms: u64,
        limit: usize,
    ) -> Result<EventPage> {
        self.call(
            "ai.events",
            json!({"after_seq":after_seq,"wait_ms":wait_ms,"limit":limit}),
        )
        .await
    }
    pub async fn status(&self) -> Result<AiStatus> {
        self.call("ai.status", json!({})).await
    }
    pub async fn cancel(&self, id: &Uuid) -> Result<Turn> {
        self.call("ai.cancel", json!({"turn_id":id})).await
    }
}
