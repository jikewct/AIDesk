use super::*;
use crate::ProviderInfo;
use futures_util::StreamExt;
use std::{
    env,
    path::{Path, PathBuf},
    process::Stdio,
};
use tokio::{
    io::AsyncWriteExt,
    process::{ChildStdin, ChildStdout},
    sync::mpsc::Sender,
    time::timeout,
};
use tokio_util::codec::{FramedRead, LinesCodec};

/// 身份只在子进程环境中选择；租约阻止认证变化与执行交错。
#[derive(Clone, Debug, Default, Hash, Eq, PartialEq)]
pub struct AccountRuntime {
    pub home: Option<PathBuf>,
    pub generation: u64,
}
impl AccountRuntime {
    pub fn configure(&self, cmd: &mut tokio::process::Command) {
        if let Some(home) = &self.home {
            cmd.env("CODEX_HOME", home);
            for key in [
                "CODEX_ACCESS_TOKEN",
                "CODEX_API_KEY",
                "OPENAI_API_KEY",
                "CODEX_SQLITE_HOME",
                "OPENAI_FEDERATION_RULE_ID",
                "OPENAI_IDENTITY_TOKEN_FILE",
            ] {
                cmd.env_remove(key);
            }
        }
    }
}
pub struct AccountLease {
    pub selection: aidesk_types::AccountSelection,
    pub runtime: AccountRuntime,
    pub guard: Option<tokio::sync::OwnedRwLockReadGuard<()>>,
}

pub struct Input {
    pub pool: Arc<codex_pool::Pool>,
    pub account: AccountRuntime,
    pub remote: Peer,
    pub kind: Provider,
    pub executable: PathBuf,
    pub ctx: SessionContext,
    pub text: String,
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
    pub cancel: CancellationToken,
}
pub struct Update {
    pub kind: &'static str,
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
    pub text: Option<String>,
    pub tool: Option<String>,
    pub item_key: Option<u64>,
    pub activity: Option<Activity>,
}

fn executable(path: &Path) -> bool {
    if !path.is_absolute() || !path.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if !path
            .metadata()
            .is_ok_and(|m| m.permissions().mode() & 0o111 != 0)
        {
            return false;
        }
    }
    #[cfg(windows)]
    if !path
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("exe"))
    {
        return false;
    }
    true
}
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Access {
    Local,
    Denied,
    Account { codex: bool, claude: bool },
}

#[test]
fn account_launchers_respect_provider_switches_and_isolation() {
    let exe = env::current_exe().unwrap();
    let mut launchers = Launchers {
        codex: Some(exe.clone()),
        claude: Some(exe.clone()),
        remote_codex: None,
        remote_claude: None,
        search: vec![],
    };
    for kind in [Provider::Codex, Provider::ClaudeCode] {
        for codex in [false, true] {
            for claude in [false, true] {
                let access = Access::Account { codex, claude };
                let enabled = if kind == Provider::Codex { codex } else { claude };
                assert_eq!(launchers.resolve(kind, access).is_ok(), enabled);
            }
        }
    }
    launchers.remote_codex = Some(exe.clone());
    launchers.remote_claude = Some(exe.clone());
    for kind in [Provider::Codex, Provider::ClaudeCode] {
        assert!(launchers.resolve(kind, Access::Denied).is_err());
        assert!(launchers.resolve(kind, Access::Account { codex: false, claude: false }).is_ok());
    }
    launchers.remote_codex = Some(exe.join("missing"));
    launchers.remote_claude = Some(exe.join("missing"));
    for kind in [Provider::Codex, Provider::ClaudeCode] {
        assert!(launchers.resolve(kind, Access::Local).is_ok());
        assert!(launchers.resolve(kind, Access::Account { codex: true, claude: true }).is_err());
    }
}

/// Capture paths once. Executability and live peer permissions are checked on every use.
pub struct Launchers {
    pub codex: Option<PathBuf>,
    pub claude: Option<PathBuf>,
    pub remote_codex: Option<PathBuf>,
    pub remote_claude: Option<PathBuf>,
    pub search: Vec<PathBuf>,
}
impl Launchers {
    pub fn resolve(&self, kind: Provider, access: Access) -> Result<PathBuf> {
        let name = match kind {
            Provider::Codex => "codex",
            Provider::ClaudeCode => "claude",
        };
        let unavailable = || error("provider_unavailable");
        let configured = |path: &PathBuf| {
            executable(path)
                .then(|| path.clone())
                .ok_or_else(unavailable)
        };
        let (local, remote) = match kind {
            Provider::Codex => (&self.codex, &self.remote_codex),
            Provider::ClaudeCode => (&self.claude, &self.remote_claude),
        };
        match access {
            Access::Denied => return Err(error("forbidden")),
            Access::Account { codex, claude } => {
                // 已指定的隔离启动器不可用时，禁止回退到本地身份。
                if let Some(path) = remote {
                    return configured(path);
                }
                let enabled = match kind {
                    Provider::Codex => codex,
                    Provider::ClaudeCode => claude,
                };
                if !enabled {
                    return Err(error("forbidden"));
                }
            }
            Access::Local => {}
        }
        if let Some(path) = local {
            return configured(path);
        }
        for dir in &self.search {
            let path = dir.join(format!("{name}{}", env::consts::EXE_SUFFIX));
            if executable(&path) {
                return Ok(path);
            }
            #[cfg(windows)]
            if kind == Provider::ClaudeCode {
                let arch = if cfg!(target_arch = "aarch64") {
                    "arm64"
                } else {
                    "x64"
                };
                for base in [
                    "node_modules/@anthropic-ai/claude-code/node_modules",
                    "node_modules",
                ] {
                    let native = dir
                        .join(base)
                        .join(format!("@anthropic-ai/claude-code-win32-{arch}/claude.exe"));
                    if executable(&native) {
                        return Ok(native);
                    }
                }
            }
            #[cfg(windows)]
            if kind == Provider::Codex {
                let (arch, package) = if cfg!(target_arch = "aarch64") {
                    ("aarch64", "arm64")
                } else {
                    ("x86_64", "x64")
                };
                for base in ["node_modules/@openai/codex/node_modules", "node_modules"] {
                    let native=dir.join(format!("{base}/@openai/codex-win32-{package}/vendor/{arch}-pc-windows-msvc/bin/codex.exe"));
                    if executable(&native) {
                        return Ok(native);
                    }
                }
            }
        }
        Err(unavailable())
    }
    async fn probe(&self, provider: Provider, access: Access) -> ProviderInfo {
        let start = std::time::Instant::now();
        let path = self.resolve(provider, access).ok();
        let mut info = ProviderInfo {
            provider,
            installed: path.is_some(),
            version: None,
            auth_state: "unknown".into(),
            capabilities: vec![],
        };
        if let Some(path) = path {
            let mut cmd = process::command(&path);
            cmd.arg("--version").stdin(Stdio::null());
            if let Ok(mut child) = cmd.spawn()
                && let Ok(_group) = process::Group::attach(&child)
            {
                let probe = async {
                    use tokio::io::AsyncReadExt;
                    let mut out = String::new();
                    child
                        .stdout
                        .take()?
                        .take(1024)
                        .read_to_string(&mut out)
                        .await
                        .ok()?;
                    if !child.wait().await.ok()?.success() {
                        return None;
                    }
                    let line = out.lines().next()?;
                    line.split_whitespace()
                        .find(|s| s.starts_with(|c: char| c.is_ascii_digit()) && s.len() < 64)
                        .map(str::to_owned)
                };
                info.version = timeout(Duration::from_secs(5), probe).await.ok().flatten();
                if info.version.is_some() {
                    info.capabilities = vec![
                        "stream".into(),
                        "resume".into(),
                        "cancel".into(),
                        "models".into(),
                    ];
                    if provider == Provider::Codex || claude_code::efforts(&path).await.is_some() {
                        info.capabilities.push("reasoning_effort".into());
                    }
                }
            }
        }
        tracing::info!(
            provider = provider.name(),
            installed = info.installed,
            version_detected = info.version.is_some(),
            duration_ms = start.elapsed().as_millis() as u64,
            "provider.probed"
        );
        info
    }
    pub async fn providers(&self, access: Access) -> Vec<ProviderInfo> {
        let (a, b) = tokio::join!(
            self.probe(Provider::Codex, access),
            self.probe(Provider::ClaudeCode, access)
        );
        vec![a, b]
    }
}

pub(super) struct Stream {
    keys: std::collections::HashMap<String, u64>,
    pub usage: Option<crate::TokenUsage>,
    pub lease: Arc<dyn SessionBinding>,
    tx: Sender<Update>,
}
pub(super) struct Wire {
    pub stdin: Option<ChildStdin>,
    lines: FramedRead<ChildStdout, LinesCodec>,
}
impl Wire {
    pub fn new(child: &mut tokio::process::Child) -> Result<Self> {
        Ok(Self {
            stdin: child.stdin.take(),
            lines: FramedRead::new(
                child.stdout.take().ok_or_else(failed)?,
                LinesCodec::new_with_max_length(4 * 1024 * 1024),
            ),
        })
    }
    pub async fn next(&mut self) -> Result<Value> {
        let line = self
            .lines
            .next()
            .await
            .ok_or_else(failed)?
            .map_err(|_| failed())?;
        serde_json::from_str(&line).map_err(|_| failed())
    }
    pub async fn write(&mut self, frame: Value) -> Result<()> {
        let mut bytes = frame.to_string().into_bytes();
        bytes.push(b'\n');
        self.stdin
            .as_mut()
            .ok_or_else(failed)?
            .write_all(&bytes)
            .await
            .map_err(|_| failed())
    }
}
impl Stream {
    pub async fn started(&self, model: &Value, effort: &Value) -> Result<()> {
        self.tx
            .send(Update {
                kind: "turn.started",
                text: None,
                tool: None,
                item_key: None,
                activity: None,
                model: model.as_str().map(str::to_owned),
                reasoning_effort: effort.as_str().map(str::to_owned),
            })
            .await
            .map_err(|_| failed())
    }
    pub async fn bind(&self, id: &str) -> Result<()> {
        if id.is_empty()
            || id.len() > 256
            || !id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
        {
            return Err(failed());
        }
        let lease = self.lease.clone();
        let id = id.to_string();
        tokio::task::spawn_blocking(move || lease.bind(&id))
            .await
            .map_err(|_| failed())?
    }
    // Translate provider-local identifiers to short turn-local keys. Raw
    // identifiers never leave the adapter.
    pub fn key(&mut self, id: &str) -> u64 {
        let next = self.keys.len() as u64 + 1;
        *self.keys.entry(id.to_owned()).or_insert(next)
    }
    pub async fn emit(
        &self,
        kind: &'static str,
        text: Option<&str>,
        tool: Option<&str>,
        item_key: Option<u64>,
        activity: Option<Activity>,
    ) -> Result<()> {
        self.tx
            .send(Update {
                kind,
                text: text.map(str::to_owned),
                tool: tool.map(|s| s.chars().take(128).collect()),
                item_key,
                activity,
                reasoning_effort: None,
                model: None,
            })
            .await
            .map_err(|_| failed())
    }
    pub async fn delta(&self, mut text: &str, key: Option<u64>, mut replace: bool, phase: Option<Activity>) -> Result<()> {
        while !text.is_empty() {
            let n = text.floor_char_boundary(16384.min(text.len()));
            self.emit(
                if replace {
                    "assistant.replace"
                } else {
                    "assistant.delta"
                },
                Some(&text[..n]),
                None,
                key,
                phase,
            )
            .await?;
            replace = false;
            text = &text[n..];
        }
        Ok(())
    }
}

pub(super) fn map_error(value: &Value, resume: bool) -> AgentError {
    // 区分套餐用尽与瞬时限流，不能仅凭 HTTP 429 推断额度耗尽。
    let info = value.get("codexErrorInfo").or_else(|| value.pointer("/data/codexErrorInfo"));
    match info.and_then(Value::as_str) {
        Some("usageLimitExceeded") => return error("usage_limit_exceeded"),
        Some("rateLimitExceeded") => return error("rate_limited"),
        Some("contextWindowExceeded") => return error("context_limit_exceeded"),
        Some("modelNotFound") => return error("model_unavailable"),
        _ => {}
    }
    let msg = value.to_string().to_lowercase();
    if msg.contains("usage_limit_reached") || msg.contains("you've hit your usage limit") {
        return error("usage_limit_exceeded");
    }
    if msg.contains("rate_limit_exceeded") {
        return error("rate_limited");
    }
    if [
        "unauthorized",
        "not logged in",
        "authentication",
        "login required",
        "invalid api key",
        "401",
    ]
    .iter()
    .any(|s| msg.contains(s))
    {
        error("provider_auth_required")
    } else if resume {
        error("resume_unavailable")
    } else {
        failed()
    }
}

pub async fn run(
    input: Input,
    lease: Arc<dyn SessionBinding>,
    tx: Sender<Update>,
) -> Result<Option<crate::TokenUsage>> {
    if input.cancel.is_cancelled() {
        return Ok(None);
    }
    tracing::info!(
        provider = input.kind.name(),
        resume = input.ctx.resume.is_some(),
        "provider.starting"
    );
    let mut stream = Stream {
        keys: Default::default(),
        usage: None,
        lease,
        tx,
    };
    if input.kind == Provider::Codex {
        codex::run(&input, &mut stream).await?;
        return Ok(stream.usage);
    }
    let mut cmd = process::command(&input.executable);
    cmd.current_dir(&input.ctx.root);
    let id = claude_code::configure(&input, &mut cmd)?;
    let mut child = cmd.spawn().map_err(|_| error("provider_unavailable"))?;
    let group = process::Group::attach(&child)?;
    let mut wire = Wire::new(&mut child)?;
    let result = tokio::select! {
        _=input.cancel.cancelled()=>Ok(()),
        result=claude_code::run(&input,&mut stream,&mut wire,&id)=>result,
        _=tokio::time::sleep(Duration::from_secs(1800))=>Err(failed()),
    };
    drop(wire);
    let usage = stream.usage.take();
    drop(stream);
    let mut result = result;
    if input.kind == Provider::ClaudeCode && !input.cancel.is_cancelled() && result.is_ok() {
        match timeout(Duration::from_secs(5), child.wait()).await {
            Ok(Ok(status)) if status.success() => {}
            _ => result = Err(failed()),
        }
    }
    drop(group);
    let _ = child.kill().await;
    result.map(|_| usage)
}
