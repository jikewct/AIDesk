//! 官方 CLI 登录只在指定暂存目录中运行，认证输出不进入日志。
use super::*;
use futures_util::StreamExt;
use std::{path::Path, process::Stdio};
use tokio_util::codec::{FramedRead, LinesCodec};
#[derive(Clone, Debug)]
pub struct LoginPrompt {
    pub auth_url: Option<String>,
    pub user_code: Option<String>,
}
fn parse_prompt(line: &str) -> LoginPrompt {
    let mut plain = String::new();
    let mut chars = line.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            if chars.next() == Some('[') {
                for part in chars.by_ref() {
                    if ('@'..='~').contains(&part) {
                        break;
                    }
                }
            }
        } else if !c.is_control() {
            plain.push(c);
        }
    }
    let auth_url = plain
        .split_whitespace()
        .find(|s| s.starts_with("https://auth.openai.com/") || s.starts_with("https://chatgpt.com/"))
        .map(|s| s.trim_matches(['\'', '"']).to_string());
    let user_code = plain
        .split_whitespace()
        .find(|s| (7..=16).contains(&s.len()) && s.contains('-') && s.bytes().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'-'))
        .map(str::to_owned);
    LoginPrompt { auth_url, user_code }
}
pub async fn login(
    exe: &Path,
    home: &Path,
    device_code: bool,
    cancel: CancellationToken,
    prompts: tokio::sync::mpsc::Sender<LoginPrompt>,
) -> Result<()> {
    let mut cmd = process::command(exe);
    provider::AccountRuntime { home: Some(home.into()), generation: 0 }.configure(&mut cmd);
    cmd.args(["-c", "cli_auth_credentials_store=\"file\"", "login"]);
    if device_code {
        cmd.arg("--device-auth");
    }
    cmd.current_dir(home).stderr(Stdio::piped()).stdin(Stdio::null());
    let mut child = cmd.spawn().map_err(|_| error("provider_unavailable"))?;
    let group = process::Group::attach(&child)?;
    let stdout = child.stdout.take().ok_or_else(failed)?;
    let stderr = child.stderr.take().ok_or_else(failed)?;
    let mut out = FramedRead::new(stdout, LinesCodec::new_with_max_length(16384));
    let mut err = FramedRead::new(stderr, LinesCodec::new_with_max_length(16384));
    let deadline = tokio::time::sleep(Duration::from_secs(600));
    tokio::pin!(deadline);
    let mut out_open = true;
    let mut err_open = true;
    let result = loop {
        let line = tokio::select! {
            _=cancel.cancelled()=>break Err(error("account_login_cancelled")),
            _=&mut deadline=>break Err(error("account_login_timeout")),
            status=child.wait()=>break match status {
                Ok(s) if s.success()=>Ok(()), _=>Err(error("account_login_failed"))
            },
            line=out.next(), if out_open=>{ if line.is_none(){out_open=false;} line },
            line=err.next(), if err_open=>{ if line.is_none(){err_open=false;} line },
        };
        if let Some(line) = line {
            let prompt = parse_prompt(&line.map_err(|_| error("account_login_failed"))?);
            if prompt.auth_url.is_some() || prompt.user_code.is_some() {
                prompts.try_send(prompt).map_err(|_| error("account_login_failed"))?;
            }
        }
    };
    drop(group);
    let _ = child.kill().await;
    let _ = child.wait().await;
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn login_prompt_strips_console_colors_and_rejects_similar_domains() {
        let prompt = parse_prompt("\u{1b}[1mABCD-1234\u{1b}[0m https://auth.openai.com/codex/device");
        assert_eq!(prompt.user_code.as_deref(), Some("ABCD-1234"));
        assert_eq!(prompt.auth_url.as_deref(), Some("https://auth.openai.com/codex/device"));
        assert!(parse_prompt("https://auth.openai.com.evil.example/login").auth_url.is_none());
    }
}
