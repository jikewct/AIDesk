use aidesk_agent::provider::Launchers;
use std::{env, path::PathBuf};

pub struct AgentConfig {
    pub launchers: Launchers,
    pub account_codex: Option<bool>,
}

impl AgentConfig {
    /// 兼容原有的配置加载入口。
    pub fn load() -> anyhow::Result<Self> {
        Self::load_from_environment()
    }

    /// 读取 Agent 可执行文件路径和账号访问配置。
    pub fn load_from_environment() -> anyhow::Result<Self> {
        let account_codex = match env::var("AIDESK_ALLOW_ACCOUNT_CODEX").as_deref() {
            Ok("1") => Some(true),
            Ok("0") => Some(false),
            Err(env::VarError::NotPresent) => None,
            _ => anyhow::bail!("AIDESK_ALLOW_ACCOUNT_CODEX must be 0 or 1"),
        };
        let path = |name| env::var_os(name).map(PathBuf::from);
        Ok(Self {
            account_codex,
            launchers: Launchers {
                codex: path("AIDESK_CODEX_BIN"),
                claude: path("AIDESK_CLAUDE_BIN"),
                remote_codex: path("AIDESK_REMOTE_CODEX_BIN"),
                remote_claude: path("AIDESK_REMOTE_CLAUDE_BIN"),
                search: env::split_paths(&env::var_os("PATH").unwrap_or_default())
                    .filter(|p| p.is_absolute())
                    .collect(),
            },
        })
    }
}
