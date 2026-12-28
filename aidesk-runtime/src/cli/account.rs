//! 账号命令只使用已核验的 Host 连接。
use super::{RuntimeClient, print_json};
use anyhow::Result;

#[derive(clap::Subcommand)]
pub(super) enum Command {
    RegisterAccount {
        #[arg(long)]
        username: String,
    },
    Login {
        /// Prompt for the username on an interactive terminal if omitted.
        #[arg(long)]
        username: Option<String>,
    },
    Me,
    Logout,
}

/// 连接 Host 后再分派账号命令，只有注册和登录会读取密码。
pub(super) async fn execute_command(client: &RuntimeClient, command: Command) -> Result<()> {
    match command {
        Command::RegisterAccount { username } => execute_register(client, &username).await,
        Command::Login { username } => execute_login(client, username).await,
        Command::Logout => execute_logout(client).await,
        Command::Me => execute_me(client).await,
    }
}

fn prompt_password(client: &RuntimeClient) -> std::io::Result<String> {
    eprintln!("Account server (Host): {}", client.server_origin());
    rpassword::prompt_password("Account password (12-128 characters): ")
}

/// 显示目标服务器后读取密码并注册账号。
async fn execute_register(client: &RuntimeClient, username: &str) -> Result<()> {
    print_json(client.register(username, &prompt_password(client)?).await?)
}

/// 仅在交互终端允许省略用户名，避免把管道数据误读为账号。
async fn execute_login(client: &RuntimeClient, username: Option<String>) -> Result<()> {
    use std::io::{IsTerminal, Write};
    let username = match username {
        Some(name) => name,
        None => {
            let input = std::io::stdin();
            anyhow::ensure!(input.is_terminal(), "provide --username to log in");
            eprint!("Username: ");
            std::io::stderr().flush()?;
            let mut line = String::new();
            input.read_line(&mut line)?;
            line.trim().to_owned()
        }
    };
    anyhow::ensure!(!username.trim().is_empty(), "username is required");
    print_json(client.login(&username, &prompt_password(client)?).await?)
}

/// 退出当前 Host 的账号会话。
async fn execute_logout(client: &RuntimeClient) -> Result<()> {
    client.logout().await
}

/// 验证当前账号并输出用户信息。
async fn execute_me(client: &RuntimeClient) -> Result<()> {
    print_json(client.me().await?)
}
