//! 命令行配置入口。配置的合并与校验由 crate::config 负责。
use super::{Cli, RuntimeClient, print_json};
use crate::config::{HostArgs, RuntimeConfig};
use anyhow::{Context, Result, ensure};
use clap::{ArgMatches, parser::ValueSource};

/// host 与 config preview 共用配置解析规则。
pub(super) fn load_startup_config(cli: &Cli, matches: &ArgMatches, args: &HostArgs) -> Result<RuntimeConfig> {
    RuntimeConfig::resolve_startup_config(matches, &cli.server, cli.data_dir.as_deref(), cli.no_proxy, args)
}

/// 离线预览下一次启动的配置，无需连接 Host。
pub(super) fn execute_preview(cli: &Cli, matches: &ArgMatches, args: &HostArgs) -> Result<()> {
    print_json(load_startup_config(cli, matches, args)?.local_snapshot())
}

/// 查询已运行 Host 的启动快照。先拒绝显式覆盖参数，避免混淆当前与下次启动配置。
pub(super) async fn execute_show(cli: &Cli, matches: &ArgMatches) -> Result<()> {
    ensure!(!cli.no_proxy && matches.value_source("server") != Some(ValueSource::CommandLine), "Use 'config preview' to inspect startup overrides");
    let runtime_client = RuntimeClient::connect_to_local_host(cli.data_dir.as_deref())
        .await
        .context("Cannot attach to the running Host. Use 'config preview' to inspect startup settings")?;
    let startup_config_snapshot = runtime_client.config().await.map_err(handle_config_query_error)?;
    print_json(startup_config_snapshot)
}

/// 旧版 Host 缺少配置查询方法时给出升级提示，其他错误保留原始上下文。
fn handle_config_query_error(error: anyhow::Error) -> anyhow::Error {
    if error.downcast_ref::<aidesk_runtime::RemoteError>().is_some_and(|e| e.code == "method_not_found") {
        error.context("Host does not expose runtime.config. Restart with an updated Runtime Host")
    } else {
        error
    }
}
