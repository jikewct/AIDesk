use super::{RuntimeClient, print_json};
use aidesk_runtime::ProjectClient;
use anyhow::Result;

#[derive(clap::Args)]
pub struct Args {
    /// Target device code (default: this Host).
    #[arg(long)]
    device: Option<String>,
    #[command(subcommand)]
    command: Command,
}
#[derive(clap::Subcommand)]
enum Command {
    Open {
        path: String,
    },
    List,
    Get {
        project_id: String,
    },
    Rename {
        project_id: String,
        name: String,
    },
    Remove {
        project_id: String,
    },

    #[command(subcommand)]
    Session(Session),
}
#[derive(clap::Subcommand)]
enum Session {
    Create {
        project_id: String,
        #[arg(long)]
        title: Option<String>,
    },
    List {
        project_id: String,
    },
    Get {
        project_id: String,
        session_id: String,
    },
    Rename {
        project_id: String,
        session_id: String,
        title: String,
    },
    Remove {
        project_id: String,
        session_id: String,
    },
}

/// 选定目标 Host 后分派项目命令，路径始终由目标设备解释。
pub(super) async fn execute_command(runtime_client: &RuntimeClient, args: Args) -> Result<()> {
    let project_client = runtime_client.projects(args.device.as_deref());
    match args.command {
        Command::Open { path } => execute_open(&project_client, &path).await,
        Command::List => execute_list(&project_client).await,
        Command::Get { project_id } => execute_get(&project_client, &project_id).await,
        Command::Rename { project_id, name } => execute_rename(&project_client, &project_id, &name).await,
        Command::Remove { project_id } => execute_remove(&project_client, &project_id).await,
        Command::Session(command) => execute_session_command(&project_client, command).await,
    }
}

/// 打开目标设备上的目录，已有项目会复用原记录。
async fn execute_open(project_client: &ProjectClient<'_>, path: &str) -> Result<()> {
    print_json(project_client.open(path).await?)
}

/// 列出目标设备的项目。
async fn execute_list(project_client: &ProjectClient<'_>) -> Result<()> {
    print_json(project_client.list().await?)
}

/// 按项目 ID 查询记录。
async fn execute_get(project_client: &ProjectClient<'_>, project_id: &str) -> Result<()> {
    print_json(project_client.get(project_id).await?)
}

/// 修改项目显示名称。
async fn execute_rename(project_client: &ProjectClient<'_>, project_id: &str, name: &str) -> Result<()> {
    print_json(project_client.rename(project_id, name).await?)
}

/// 从目标 Host 的项目列表移除记录，保留目录内容。
async fn execute_remove(project_client: &ProjectClient<'_>, project_id: &str) -> Result<()> {
    print_json(project_client.remove(project_id).await?)
}

/// 这里只管理项目下的会话记录，发送消息和取消轮次走独立的 AI 通道。
async fn execute_session_command(project_client: &ProjectClient<'_>, command: Session) -> Result<()> {
    match command {
        Session::Create { project_id, title } => execute_create_session(project_client, &project_id, title.as_deref()).await,
        Session::List { project_id } => execute_list_sessions(project_client, &project_id).await,
        Session::Get { project_id, session_id } => execute_get_session(project_client, &project_id, &session_id).await,
        Session::Rename { project_id, session_id, title } => execute_rename_session(project_client, &project_id, &session_id, &title).await,
        Session::Remove { project_id, session_id } => execute_remove_session(project_client, &project_id, &session_id).await,
    }
}

/// 创建会话，未指定标题时使用服务端默认值。
async fn execute_create_session(project_client: &ProjectClient<'_>, project_id: &str, title: Option<&str>) -> Result<()> {
    print_json(project_client.create_session(project_id, title).await?)
}

/// 列出指定项目的会话。
async fn execute_list_sessions(project_client: &ProjectClient<'_>, project_id: &str) -> Result<()> {
    print_json(project_client.list_sessions(project_id).await?)
}

/// 按项目和会话 ID 查询会话记录。
async fn execute_get_session(project_client: &ProjectClient<'_>, project_id: &str, session_id: &str) -> Result<()> {
    print_json(project_client.get_session(project_id, session_id).await?)
}

/// 更新指定会话的标题。
async fn execute_rename_session(project_client: &ProjectClient<'_>, project_id: &str, session_id: &str, title: &str) -> Result<()> {
    print_json(project_client.rename_session(project_id, session_id, title).await?)
}

/// 从所属项目移除会话记录。
async fn execute_remove_session(project_client: &ProjectClient<'_>, project_id: &str, session_id: &str) -> Result<()> {
    print_json(project_client.remove_session(project_id, session_id).await?)
}
