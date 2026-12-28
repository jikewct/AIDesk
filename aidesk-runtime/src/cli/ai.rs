use super::{RuntimeClient, print_json};
use aidesk_runtime::{AiClient, ConfigPatch, Provider, SendOptions};
use anyhow::{Context, Result};
use uuid::Uuid;

#[derive(clap::Args)]
pub struct Args {
    #[arg(long)]
    device: Option<String>,
    #[arg(long, requires = "device")]
    expected_endpoint_id: Option<String>,
    #[command(subcommand)]
    command: Command,
}
#[derive(clap::Args)]
struct Target {
    project_id: String,
    session_id: String,
}
#[derive(clap::Subcommand)]
enum Command {
    Providers,
    Models {
        #[arg(long)]
        provider: Provider,
        #[arg(long)]
        refresh: bool,
    },
    Configure(ConfigureArgs),
    Send(SendArgs),
    History {
        #[command(flatten)]
        target: Target,
        #[arg(long, default_value_t = 10)]
        limit: u64,
        #[arg(long)]
        before: Option<String>,
    },
    Status(Target),
    Cancel {
        #[command(flatten)]
        target: Target,
        turn_id: Uuid,
    },
}

#[derive(clap::Args)]
struct ConfigureArgs {
    #[command(flatten)]
    target: Target,
    #[arg(long, conflicts_with = "clear_model")]
    model: Option<String>,
    #[arg(long)]
    clear_model: bool,
    #[arg(long, conflicts_with = "clear_reasoning_effort")]
    reasoning_effort: Option<String>,
    #[arg(long)]
    clear_reasoning_effort: bool,
}

#[derive(clap::Args)]
struct SendArgs {
    #[command(flatten)]
    target: Target,
    #[arg(long)]
    provider: Option<Provider>,
    #[arg(long)]
    model: Option<String>,
    #[arg(long)]
    reasoning_effort: Option<String>,
    #[arg(long)]
    turn_id: Option<Uuid>,
    /// Prompt text. Omit to read from standard input.
    text: Option<String>,
}

/// 先选定目标设备，再通过 AI 双向连接查询提供方或操作指定的项目会话。
pub(super) async fn execute_command(runtime_client: &RuntimeClient, args: Args) -> Result<()> {
    let mut ai_client = runtime_client.ai(args.device.as_deref());
    if let Some(id) = &args.expected_endpoint_id {
        ai_client = ai_client.expect_endpoint(id);
    }
    match args.command {
        Command::Providers => execute_providers(&ai_client).await,
        Command::Models { provider, refresh } => execute_models(&ai_client, provider, refresh).await,
        Command::Configure(args) => execute_configure(&ai_client, args).await,
        Command::Send(args) => execute_send(&ai_client, args).await,
        Command::History { target, limit, before } => execute_history(&ai_client, target, limit, before).await,
        Command::Status(target) => execute_status(&ai_client, target).await,
        Command::Cancel { target, turn_id } => execute_cancel(&ai_client, target, turn_id).await,
    }
}

/// 查询目标 Host 上可见的提供方及其能力。
async fn execute_providers(ai_client: &AiClient<'_>) -> Result<()> {
    print_json(ai_client.providers().await?)
}

/// 查询指定提供方的模型，按需刷新缓存。
async fn execute_models(ai_client: &AiClient<'_>, provider: Provider, refresh: bool) -> Result<()> {
    print_json(ai_client.models(provider, refresh).await?)
}

/// 配置补丁区分省略、显式清空和设置新值，省略的字段保留原值。
async fn execute_configure(ai_client: &AiClient<'_>, args: ConfigureArgs) -> Result<()> {
    let patch = ConfigPatch {
        model: args.model.map(Some).or(args.clear_model.then_some(None)),
        reasoning_effort: args.reasoning_effort.map(Some).or(args.clear_reasoning_effort.then_some(None)),
    };
    let chat = ai_client.session(&args.target.project_id, &args.target.session_id);
    print_json(chat.configure(patch).await?)
}

/// 提交前确定轮次 ID，响应丢失时可用同一 ID 和原参数重试。返回值表示受理结果。
async fn execute_send(ai_client: &AiClient<'_>, args: SendArgs) -> Result<()> {
    let text = match args.text {
        Some(text) => text,
        None => read_piped_prompt()?,
    };
    let turn_id = args.turn_id.unwrap_or_else(Uuid::new_v4);
    let options = SendOptions { turn_id, provider: args.provider, model: args.model, reasoning_effort: args.reasoning_effort };
    let chat = ai_client.session(&args.target.project_id, &args.target.session_id);
    let turn = chat.send(&text, options).await.with_context(|| format!("AI turn {turn_id}"))?;
    print_json(turn)
}

/// 未传文本时只接受管道输入，多读一个字节用于识别超限，避免静默截断。
fn read_piped_prompt() -> Result<String> {
    use std::io::{IsTerminal, Read};
    anyhow::ensure!(!std::io::stdin().is_terminal(), "Provide text or pipe a prompt to stdin");
    let mut buf = String::new();
    std::io::stdin().take(65537).read_to_string(&mut buf)?;
    anyhow::ensure!(buf.len() <= 65536, "Prompt exceeds IPC limit");
    Ok(buf)
}

/// 将上一页返回的 before 游标原样交给目标 Host，向前读取更早的记录。
async fn execute_history(ai_client: &AiClient<'_>, target: Target, limit: u64, before: Option<String>) -> Result<()> {
    let mut query = serde_json::json!({"limit":limit});
    if let Some(cursor) = before {
        query["before"] = serde_json::json!(cursor);
    }
    print_json(ai_client.session(&target.project_id, &target.session_id).history(query).await?)
}

/// 查询目标会话的当前状态。
async fn execute_status(ai_client: &AiClient<'_>, target: Target) -> Result<()> {
    print_json(ai_client.session(&target.project_id, &target.session_id).status().await?)
}

/// 按轮次 ID 请求取消，避免误停同一会话中新启动的轮次。
async fn execute_cancel(ai_client: &AiClient<'_>, target: Target, turn_id: Uuid) -> Result<()> {
    print_json(ai_client.session(&target.project_id, &target.session_id).cancel(&turn_id).await?)
}
