//! The CLI owns the startup snapshot. Subsystems receive only their portion of it.
mod relay;
use ConfigSource::*;
use serde::Serialize;
use serde_json::{Value, json};

use aidesk_device::{AuthClient, ClientConfig};
use aidesk_rc::embedded::{EndpointId, RelayOptions};
use aidesk_runtime::AgentConfig;
use anyhow::{Result, anyhow, ensure};
use clap::{ArgMatches, parser::ValueSource};
use sha2::{Digest, Sha256};
use std::{
    env,
    path::{Path, PathBuf},
};

pub const DEFAULT_SERVER: &str = "http://127.0.0.1:8080";
pub const SEGMENT: u64 = 25 * 1024 * 1024;
pub const ARCHIVES: usize = 7;
pub const RETENTION_DAYS: i64 = 7;

#[derive(Clone, Copy, clap::ValueEnum)]
pub enum SessionBackend {
    File,
    Keyring,
}

#[derive(clap::Args)]
pub struct HostArgs {
    /// HTTPS relay for this run (overrides AIDESK_RELAY_URL, saved relays and the built-in relay).
    #[arg(long, value_name = "URL")]
    relay: Option<String>,
    #[arg(long, hide = true)]
    managed: bool,
    /// Store sessions under data-dir (file, default) or in the OS keyring.
    #[arg(long, value_enum)]
    session_store: Option<SessionBackend>,
    /// Persistently authorize this controller endpoint ID (repeatable).
    #[arg(long)]
    allow: Vec<EndpointId>,
    /// Grant access to projects and session summaries for this run (repeatable).
    #[arg(long)]
    allow_projects: Vec<EndpointId>,
    /// Grant access to transcripts and turns (also requires --allow-projects).
    #[arg(long)]
    allow_ai: Vec<EndpointId>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum ConfigSource {
    Cli,
    Env,
    Local,
    Builtin,
}

#[derive(Serialize)]
pub struct ConfigValue<T> {
    pub value: T,
    from: ConfigSource,
}
impl<T> ConfigValue<T> {
    fn display<U>(&self, value: U) -> ConfigValue<U> {
        setting(value, self.from)
    }
}
fn setting<T>(value: T, from: ConfigSource) -> ConfigValue<T> {
    ConfigValue { value, from }
}
fn specified(is_set: bool, from: ConfigSource) -> ConfigSource {
    if is_set { from } else { Builtin }
}

// Only serialize the redacted view below, never the live handles or raw paths.
pub struct RuntimeConfig {
    pub dir: ConfigValue<PathBuf>,
    pub client: ConfigValue<AuthClient>,
    pub agent: AgentConfig,
    pub relay: ConfigValue<RelayOptions>,
    pub managed: ConfigValue<bool>,
    pub session_store: ConfigValue<SessionBackend>,
    pub allow: Vec<String>,
    pub allow_projects: Vec<String>,
    pub allow_ai: Vec<String>,
    pub stderr: ConfigValue<bool>,
    pub filter: ConfigValue<String>,
    timeout_secs: u64,
    proxy: ConfigValue<bool>,
}

fn source(matches: &ArgMatches, key: &str) -> ConfigSource {
    match matches.value_source(key) {
        Some(ValueSource::CommandLine) => Cli,
        Some(ValueSource::EnvVariable) => Env,
        _ => Builtin,
    }
}
fn flag(name: &str) -> Result<ConfigValue<bool>> {
    match env::var(name).as_deref() {
        Ok("1") => Ok(setting(true, Env)),
        Ok("0") => Ok(setting(false, Env)),
        Err(env::VarError::NotPresent) => Ok(setting(false, Builtin)),
        _ => Err(anyhow!("{name} must be 0 or 1")),
    }
}
fn path_id(path: &Path) -> String {
    format!(
        "{:016x}",
        u64::from_be_bytes(
            Sha256::digest(path.to_string_lossy().as_bytes())[..8]
                .try_into()
                .unwrap()
        )
    )
}

impl RuntimeConfig {
    pub fn load(
        matches: &ArgMatches,
        server: &str,
        data: Option<&Path>,
        no_proxy: bool,
        args: &HostArgs,
    ) -> Result<Self> {
        ensure!(
            args.allow_ai
                .iter()
                .all(|id| args.allow_projects.contains(id)),
            "--allow-ai also requires --allow-projects for the same endpoint"
        );
        let dir = std::path::absolute(aidesk_device::resolve_data_dir(data)?)?;
        let mut http = ClientConfig::new(server.to_owned());
        http.use_proxy_env = !no_proxy;
        let timeout_secs = http.request_timeout.as_secs();
        let client = AuthClient::new(http)?;
        let stderr = flag("AIDESK_LOG_STDERR")?;
        let agent = AgentConfig::load()?;
        let (filter, filter_source) = match env::var("RUST_LOG") {
            Ok(value) => (value, Env),
            Err(env::VarError::NotPresent) => ("info".to_owned(), Builtin),
            _ => return Err(anyhow!("invalid RUST_LOG")),
        };
        tracing_subscriber::EnvFilter::try_new(&filter)
            .map_err(|_| anyhow!("invalid RUST_LOG filter"))?;
        let (relay, relay_source) = relay::load(&dir, args.relay.clone())?;
        let ids = |v: &[EndpointId]| v.iter().map(ToString::to_string).collect();
        Ok(Self {
            dir: setting(dir, source(matches, "data_dir")),
            client: setting(client, source(matches, "server")),
            relay: setting(relay, relay_source),
            agent,
            managed: setting(args.managed, specified(args.managed, Cli)),
            session_store: setting(
                args.session_store.unwrap_or(SessionBackend::File),
                specified(args.session_store.is_some(), Cli),
            ),
            allow: ids(&args.allow),
            allow_projects: ids(&args.allow_projects),
            allow_ai: ids(&args.allow_ai),
            proxy: setting(!no_proxy, specified(no_proxy, Cli)),
            timeout_secs,
            stderr,
            filter: setting(filter, filter_source),
        })
    }

    /// Keep the absolute data directory local to authenticated diagnostics.
    pub fn log_snapshot(&self, snapshot: &Value) -> Value {
        let mut log = snapshot.clone();
        let host = log["host"].as_object_mut().unwrap();
        host.remove("data_dir");
        host.insert(
            "data_dir_id".into(),
            json!(self.dir.display(path_id(&self.dir.value))),
        );
        log
    }

    pub fn local_snapshot(&self) -> Value {
        let bin = |path: &Option<PathBuf>, fallback: &str| {
            setting(
                path.as_ref()
                    .map(|p| path_id(p))
                    .unwrap_or_else(|| fallback.to_owned()),
                specified(path.is_some(), Env),
            )
        };
        let count = |ids: &[String]| setting(ids.len(), specified(!ids.is_empty(), Cli));
        let a = &self.agent.launchers;
        let network = &self.relay.value;
        let urls: Vec<_> = network
            .groups()
            .iter()
            .flatten()
            .map(relay::display_url)
            .collect();
        // Field matchers can contain arbitrary private text.
        let filter = if self.filter.value.split(',').all(|directive| {
            let (target, level) = directive
                .trim()
                .split_once('=')
                .unwrap_or(("", directive.trim()));
            target
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || "_:-".contains(c))
                && level.parse::<tracing::level_filters::LevelFilter>().is_ok()
        }) {
            self.filter.value.as_str()
        } else {
            "custom"
        };
        json!({
            "host": {
                "data_dir": self.dir.display(self.dir.value.to_string_lossy()),
                "managed": self.managed,
                "session_store": self.session_store.display(match self.session_store.value {
                    SessionBackend::File => "file", SessionBackend::Keyring => "keyring"
                }),
            },
            "server": {
                "url": self.client.display(self.client.value.server_origin()),
                "timeout_secs": setting(self.timeout_secs,Builtin),
                "proxy_env": self.proxy,
            },
            "network": {
                "relay_urls": self.relay.display(urls),
                "relay_primary": setting(network.primary(),specified(network.primary_configured,Local)),
                "public_fallback": setting(network.public(),specified(network.public_configured,Local)),
                "lan_discovery": setting(false,Builtin),
            },
            "logging": {
                "level": self.filter.display(filter),
                "stderr": self.stderr,
                "max_file_bytes": setting(SEGMENT,Builtin),
                "retention_days": setting(RETENTION_DAYS,Builtin),
                "archives": setting(ARCHIVES,Builtin),
            },
            "agent": {
                "codex_bin": bin(&a.codex,"auto"),
                "claude_bin": bin(&a.claude,"auto"),
                "remote_codex_bin": bin(&a.remote_codex,"unset"),
                "remote_claude_bin": bin(&a.remote_claude,"unset"),
            },
            "security": {
                "account_codex": setting(self.agent.account_codex.unwrap_or(false),specified(self.agent.account_codex.is_some(),Env)),
                "allow_count": count(&self.allow),
                "allow_projects_count": count(&self.allow_projects),
                "allow_ai_count": count(&self.allow_ai),
            },
        })
    }
}

pub fn compact(summary: &Value) -> String {
    use std::fmt::Write;
    let mut text = String::from("Runtime configuration");
    for (group, entries) in summary.as_object().unwrap() {
        let _ = write!(text, "\n[{group}]");
        for (key, item) in entries.as_object().unwrap() {
            let from = item["from"].as_str().unwrap();
            let value = &item["value"];
            let _ = write!(text, "\n  {key:<20}");
            if let Some(urls) = value.as_array() {
                let _ = write!(text, "[{from}]");
                for url in urls {
                    let _ = write!(text, "\n    {}", url.as_str().unwrap());
                }
            } else {
                let _ = write!(
                    text,
                    "{}  [{from}]",
                    value
                        .as_str()
                        .map(str::to_owned)
                        .unwrap_or_else(|| value.to_string())
                );
            }
        }
    }
    text
}
