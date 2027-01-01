//! Data shared by the Agent, journal, and Runtime. No service or I/O dependencies.
use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// Business actions shared by the Runtime policy and its transport adapters.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash)]
pub enum Permission {
    DeviceRead,
    DeviceManage,
    DesktopView,
    DesktopControl,
    TerminalOpen,
    CommandExecute,
    FileRead,
    FileWrite,
    FileDelete,
    ProjectRead,
    ProjectCreate,
    ProjectUpdate,
    ProjectDelete,
    SessionRead,
    SessionCreate,
    SessionUpdate,
    SessionDelete,
    AiAccountRead,
    AiAccountManage,
    AiHistory,
    AiExecute,
    AiCancel,
    AiUseLocalIdentity,
    RuntimeRead,
    RuntimeManage,
    PermissionManage,
}

/// 提供方账户属于执行 Runtime，客户端只传业务引用。
#[derive(Clone, Debug, Default, Eq, PartialEq, Hash, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum AccountSelection {
    #[default]
    System,
    Managed {
        account_id: String,
    },
}

pub struct SessionContext {
    pub account: Option<AccountSelection>,
    pub root: String,
    pub provider: Option<String>,
    pub resume: Option<String>,
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, clap::ValueEnum)]
#[serde(rename_all = "snake_case")]
pub enum Provider {
    Codex,
    #[value(name = "claude_code", alias = "claude-code")]
    ClaudeCode,
}
impl Provider {
    pub fn name(self) -> &'static str {
        match self {
            Self::Codex => "codex",
            Self::ClaudeCode => "claude_code",
        }
    }
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProviderInfo {
    pub provider: Provider,
    pub installed: bool,
    pub version: Option<String>,
    pub auth_state: String,
    pub capabilities: Vec<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelInfo {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    pub is_default: bool,
    pub reasoning_efforts: Vec<String>,
    pub default_reasoning_effort: Option<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelList {
    pub provider: Provider,
    pub models: Vec<ModelInfo>,
    pub source: String,
    pub cached: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AiConfig {
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
}

/// Outer None preserves the field, Some(None) clears it.
#[derive(Debug, Clone, Default, Serialize)]
pub struct ConfigPatch {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<Option<String>>,
}
#[derive(Debug, Clone, Serialize)]
pub struct SendOptions {
    pub turn_id: Uuid,
    pub provider: Option<Provider>,
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
}
impl Default for SendOptions {
    fn default() -> Self {
        Self {
            turn_id: Uuid::new_v4(),
            provider: None,
            model: None,
            reasoning_effort: None,
        }
    }
}
impl SendOptions {
    pub fn new(provider: Provider) -> Self {
        Self {
            provider: Some(provider),
            ..Default::default()
        }
    }
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Turn {
    pub turn_id: Uuid,
    pub state: String,
    pub provider: Provider,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AiStatus {
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
    pub provider: Option<Provider>,
    pub active_turn_id: Option<Uuid>,
    pub last_turn_id: Option<Uuid>,
    pub state: String,
    pub last_seq: u64,
    pub error_code: Option<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TokenUsage {
    pub scope: String,
    pub input_tokens: u64,
    pub output_tokens: u64,
}
/// 只记录规范化动作和明确的结果，不保存命令行、工具参数或原始输出。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ToolOutcome {
    Completed,
    Failed,
    Cancelled,
    Interrupted,
    Unknown,
}
impl ToolOutcome {
    pub fn state(self) -> &'static str {
        match self {
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
            Self::Interrupted => "interrupted",
            Self::Unknown => "unknown",
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ToolAction {
    Read, List, Search, Test, Build, Install, GitStatus, GitDiff, Write, WebSearch,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Activity {
    Commentary,
    FinalAnswer,
    Tool {
        action: Option<ToolAction>,
        outcome: Option<ToolOutcome>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        exit_code: Option<i32>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AiEvent {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<AccountSelection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth_generation: Option<u64>,
    pub v: u8,
    pub seq: u64,
    pub ts: u64,
    pub turn_id: Uuid,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<Provider>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub overrides: Option<AiConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item_key: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub activity: Option<Activity>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<TokenUsage>,
}
impl AiEvent {
    pub fn terminal(&self) -> bool {
        matches!(
            self.kind.as_str(),
            "turn.completed" | "turn.cancelled" | "turn.interrupted" | "turn.failed"
        )
    }
}
#[derive(Debug, Serialize, Deserialize)]
pub struct EventPage {
    pub events: Vec<AiEvent>,
    pub next_seq: u64,
    pub has_more: bool,
}
impl EventPage {
    pub fn finished(&self, id: &Uuid) -> bool {
        self.events.iter().any(|e| e.turn_id == *id && e.terminal())
    }
}

// 只传输展示所需的额度字段，不透传原始账号或服务响应。时间统一使用 Unix 毫秒。
#[derive(Debug, Serialize, Deserialize)]
pub struct ProviderUsage {
    pub provider: Provider,
    pub account: Option<String>,
    pub plan: Option<String>,
    pub limits: Vec<UsageLimit>,
    pub ordinary_usage_allowed: Option<bool>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct UsageLimit {
    pub id: String,
    pub model: Option<String>,
    pub windows: Vec<UsageWindow>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct UsageWindow {
    pub used_percent: u64,
    pub duration_minutes: Option<u64>,
    pub resets_at: Option<u64>,
}
