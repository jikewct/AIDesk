use aidesk_types::ToolAction;

// 仅剥离已知 Shell 的单层完整引号，不展开变量或执行任何内容。
pub(super) fn unwrapped(command: &str) -> &str {
    let raw = command.trim();
    for shell in ["/bin/zsh", "/bin/bash", "/bin/sh", "bash", "sh", "zsh"] {
        if let Some(args) = raw.strip_prefix(shell)
            && let Some(script) = args.strip_prefix(" -lc ").or_else(|| args.strip_prefix(" -c "))
            && let Some(quote @ ('\'' | '"')) = script.chars().next()
            && let Some(inner) = script[1..].strip_suffix(quote)
            && !inner.contains(quote)
        {
            return inner;
        }
    }
    raw
}

// 仅识别单一、目标明确的命令。复合脚本和未知参数不猜测业务目的。
pub(super) fn command_action(command: &str) -> Option<ToolAction> {
    use ToolAction::*;
    let command = unwrapped(command);
    if command.contains([';', '&', '|', '\n', '`', '$', '<', '>']) {
        return None;
    }
    let mut words = command.split_whitespace();
    match (words.next()?, words.next()) {
        ("git", Some("status")) => Some(GitStatus),
        ("git", Some("diff")) => Some(GitDiff),
        ("npm" | "pnpm" | "yarn", Some("install" | "ci")) => Some(Install),
        ("npm" | "pnpm" | "yarn" | "cargo", Some("test")) => Some(Test),
        ("cargo", Some("build")) => Some(Build),
        ("npm" | "pnpm" | "yarn", Some("run")) if words.next() == Some("build") => Some(Build),
        ("ls" | "dir", _) => Some(List),
        ("cat" | "Get-Content", _) => Some(Read),
        ("rg" | "grep", _) => Some(Search),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_only_simple_commands() {
        assert_eq!(command_action("git status --short"), Some(ToolAction::GitStatus));
        assert_eq!(command_action("npm test && npm run build"), None);
        assert_eq!(command_action("python generate.py"), None);
        assert_eq!(command_action("/bin/zsh -lc 'git diff --stat'"), Some(ToolAction::GitDiff));
        assert_eq!(command_action("/bin/bash -lc 'git diff && cat file'"), None);
    }
}
