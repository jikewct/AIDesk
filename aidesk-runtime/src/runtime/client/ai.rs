use crate::RuntimeClient;
use anyhow::Result;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use uuid::Uuid;

pub use aidesk_types::{
    AiConfig, AiStatus, ConfigPatch, ModelInfo, ModelList, Provider, ProviderInfo, ProviderUsage,
    SendOptions, TokenUsage, Turn, UsageLimit, UsageWindow,
};
pub struct AiClient<'a> {
    runtime_client: &'a RuntimeClient,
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
            runtime_client: self,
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
    /// 按目标复用双向连接，通过请求 ID 区分并发调用的响应。
    async fn call<T: DeserializeOwned>(&self, method: &str, params: Value) -> Result<T> {
        let target = crate::runtime::client::subscription::Target::new(self.code, self.expected);
        let connection = self
            .runtime_client
            .connections
            .connect(self.runtime_client, &target)
            .await?;
        Ok(serde_json::from_value(
            connection.call(method, params).await?,
        )?)
    }
    /// 账户管理调用仍经过目标 Host 的能力检查与权限校验。
    pub async fn account_request(&self, action: &str, params: Value) -> Result<Value> {
        let allowed =
            ["list", "get", "default.set", "login.start", "login.get", "login.cancel", "login.confirm", "rename", "logout", "remove", "usage.get"];
        anyhow::ensure!(allowed.contains(&action), "Unsupported account method");
        self.call(&format!("ai.account.{action}"), params).await
    }
    pub async fn models_for_account(&self, provider: Provider, account: &aidesk_types::AccountSelection, refresh: bool) -> Result<ModelList> {
        self.call("ai.model.list", json!({"provider":provider,"account":account,"refresh":refresh})).await
    }
    pub async fn usage(&self, provider: Provider) -> Result<ProviderUsage> {
        self.call("ai.usage.get", json!({"provider":provider})).await
    }
    pub async fn models(&self, provider: Provider, refresh: bool) -> Result<ModelList> {
        self.call(
            "ai.model.list",
            json!({"provider":provider,"refresh":refresh})).await
    }
    pub async fn create_session(
        &self,
        project: &str,
        provider: Provider,
        account: &aidesk_types::AccountSelection,
        config: &AiConfig,
    ) -> Result<Value> {
        self.call("ai.session.create", json!({"project_id":project,"provider":provider,"account":account,"config":config}),
        )
        .await
    }
    pub async fn providers(&self) -> Result<Vec<ProviderInfo>> {
        let page: Value = self.call("ai.provider.list", json!({})).await?;
        Ok(serde_json::from_value(page["providers"].clone())?)
    }
}
impl Chat<'_> {
    pub async fn subscribe(&self, cursor: Option<String>) -> Result<crate::AiSubscription> {
        crate::AiSubscription::subscribe_to_session(
            self.ai.runtime_client.clone(),
            crate::runtime::client::subscription::Target::new(self.ai.code, self.ai.expected),
            self.project,
            self.session,
            cursor,
        )
        .await
    }
    /// 为会话命令统一补齐项目和会话 ID，再复用目标设备的 AI 连接。
    async fn call<T: DeserializeOwned>(&self, method: &str, mut params: Value) -> Result<T> {
        params["project_id"] = json!(self.project);
        params["session_id"] = json!(self.session);
        self.ai.call(method, params).await
    }
    pub async fn configure_account(&self, account: &aidesk_types::AccountSelection) -> Result<Value> {
        self.call("ai.session.update", json!({"patch":{"account":account}})).await
    }
    pub async fn configure(&self, patch: ConfigPatch) -> Result<AiConfig> {
        let session: Value = self
            .call("ai.session.update", json!({"patch":{"config":patch}}))
            .await?;
        Ok(serde_json::from_value(session["config"].clone())?)
    }
    pub async fn send(&self, text: &str, options: SendOptions) -> Result<Turn> {
        let mut params = json!({"turn_id":options.turn_id,"input":{"text":text},"options":{}});
        if let Some(kind) = options.provider {
            params["provider"] = json!(kind)
        }
        if let Some(value) = options.model {
            params["options"]["model"] = json!(value)
        }
        if let Some(value) = options.reasoning_effort {
            params["options"]["reasoning_effort"] = json!(value)
        }
        self.call("ai.session.send", params).await
    }
    pub async fn outline(&self, query: Value) -> Result<Value> {
        anyhow::ensure!(query.is_object(), "expected outline parameters");
        self.call("ai.session.outline", query).await
    }
    pub async fn history(&self, query: Value) -> Result<Value> {
        anyhow::ensure!(query.is_object(), "expected history parameters");
        self.call("ai.session.history", query).await
    }
    pub async fn status(&self) -> Result<AiStatus> {
        let mut session: Value = self.call("ai.session.get", json!({})).await?;
        for k in ["model", "reasoning_effort"] {
            session[k] = session["config"][k].clone();
        }
        Ok(serde_json::from_value(session)?)
    }
    pub async fn cancel(&self, id: &Uuid) -> Result<Turn> {
        self.call("ai.session.cancel", json!({"turn_id":id})).await
    }
}
