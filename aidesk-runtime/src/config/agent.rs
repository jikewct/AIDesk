use aidesk_agent::provider::Launchers;
use std::{env, path::PathBuf};

pub struct AgentConfig {
    pub launchers: Launchers,
    pub account_codex: Option<bool>,
    pub account_claude: Option<bool>,
}

impl AgentConfig {
    /// 读取 Agent 可执行文件路径和账号访问配置。
    pub fn load_from_environment() -> anyhow::Result<Self> {
        let account_flag = |name: &str| match env::var(name).as_deref() {
            Ok("1") => Ok(Some(true)),
            Ok("0") => Ok(Some(false)),
            Err(env::VarError::NotPresent) => Ok(None),
            _ => anyhow::bail!("{name} must be 0 or 1"),
        };
        let mut search: Vec<_> = env::split_paths(&env::var_os("PATH").unwrap_or_default()).filter(|p| p.is_absolute()).collect();
        // Finder 启动的应用通常没有继承终端的 PATH，优先保留已有搜索顺序。
        if cfg!(target_os = "macos") {
            if let Some(home) = env::home_dir().filter(|p| p.is_absolute()) {
                search.push(home.join(".local/bin"));
            }
            search.extend([PathBuf::from("/opt/homebrew/bin"), PathBuf::from("/usr/local/bin")]);
        }
        let path = |name| env::var_os(name).map(PathBuf::from);
        Ok(Self {
            account_codex: account_flag("AIDESK_ALLOW_ACCOUNT_CODEX")?,
            account_claude: account_flag("AIDESK_ALLOW_ACCOUNT_CLAUDE")?,
            launchers: Launchers {
                codex: path("AIDESK_CODEX_BIN"),
                claude: path("AIDESK_CLAUDE_BIN"),
                remote_codex: path("AIDESK_REMOTE_CODEX_BIN"),
                remote_claude: path("AIDESK_REMOTE_CLAUDE_BIN"),
                search,
            },
        })
    }
}
