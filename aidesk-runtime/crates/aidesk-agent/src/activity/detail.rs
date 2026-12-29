//! 生成有界的命令预览和工具摘要，不复制文件正文和工具输出。
use serde_json::Value;

fn filename(value: &Value) -> Option<String> {
    let raw = value.as_str()?;
    if raw.contains("://") {
        return None;
    }
    let name = raw.rsplit(['/', '\\']).next()?;
    (!name.is_empty() && !name.chars().any(char::is_control)).then(|| name.chars().take(120).collect())
}

fn query(value: &Value) -> Option<String> {
    let q = value.as_str()?.trim();
    (!q.is_empty() && !q.contains("://")).then(|| q.chars().take(240).collect())
}

// 仅保存有界的命令预览。疑似凭据、环境赋值、内联脚本和 URL 不进入日志。
fn command(value: &Value) -> Option<String> {
    let raw = super::command::unwrapped(value.as_str()?).trim();
    if raw.is_empty() {
        return None;
    }
    // 目录变量前缀常见于连续检查命令。省略赋值，只展示后续未展开的命令。
    let mut raw = raw;
    while let Some((first, rest)) = raw.split_once(';')
        && let Some((key, value)) = first.split_once('=')
        && !key.is_empty()
        && key.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
        && !value.is_empty()
        && value.bytes().all(|c| c.is_ascii_alphanumeric() || b"_./-".contains(&c))
        && !rest.trim().is_empty()
    {
        raw = rest.trim_start();
    }
    let lower = raw.to_ascii_lowercase();
    let sensitive = [
        "password",
        "passwd",
        "secret",
        "token",
        "authorization",
        "cookie",
        "bearer ",
        "api_key",
        "api-key",
        "apikey",
        "private key",
        "credential",
        "://",
        "ghp_",
        "github_pat_",
        "akia",
        " -u ",
        " --user ",
        " -h ",
        "<<",
        "echo ",
        "printf ",
        "export ",
    ];
    if sensitive.iter().any(|marker| lower.contains(marker))
        || lower.split(|c: char| !c.is_ascii_alphanumeric() && c != '-').any(|part| part.starts_with("sk-"))
        || (lower.contains(" -p ") && !raw.starts_with("cargo "))
        || raw.contains(" -c ")
        || raw.contains(" -e ")
        || raw.split_whitespace().any(|word| word.contains('=') && !word.starts_with("--"))
        || raw.contains(['\n', '\r', '`'])
    {
        return Some("已隐藏可能包含敏感信息的命令".into());
    }
    let mut chars = raw.chars().filter(|ch| !ch.is_control() || *ch == '\t');
    let mut preview: String = chars.by_ref().take(384).collect();
    if chars.next().is_some() {
        preview.push('…')
    }
    Some(preview)
}

pub(crate) fn codex(item: &Value) -> Option<String> {
    let mut lines = Vec::new();
    match item["type"].as_str()? {
        "fileChange" => {
            for file in item["changes"].as_array()?.iter().take(12) {
                if let Some(name) = filename(&file["path"]) {
                    let kind = match file["kind"]["type"].as_str().or(file["kind"].as_str()) {
                        Some("add") => "新增",
                        Some("delete") => "删除",
                        _ => "修改",
                    };
                    lines.push(format!("{kind} {name}"));
                }
            }
        }
        "commandExecution" => {
            return command(&item["command"]);
        }
        _ => {}
    }
    (!lines.is_empty()).then(|| lines.join("\n"))
}

pub(crate) fn claude(name: &str, input: &Value) -> Option<String> {
    match name {
        "Read" | "Edit" | "Write" | "MultiEdit" => filename(&input["file_path"]),
        "Grep" | "Glob" => query(&input["pattern"]),
        "WebSearch" => query(&input["query"]),
        "Bash" => command(&input["command"]),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn summaries_do_not_include_output_or_arbitrary_arguments() {
        assert_eq!(
            codex(&json!({"type":"commandExecution","command":"npm test --token private","exitCode":1,"aggregatedOutput":"secret"})).as_deref(),
            Some("已隐藏可能包含敏感信息的命令")
        );
        assert_eq!(claude("Bash", &json!({"command":"cd src && rg -n main"})).as_deref(), Some("cd src && rg -n main"));
        assert_eq!(codex(&json!({"type":"commandExecution","command":"/bin/zsh -lc 'git status --short'"})).as_deref(), Some("git status --short"));
        for raw in ["curl -H 'Authorization: Bearer abc'", "KEY=abc tool", "git push https://user:abc@host"] {
            assert!(!command(&json!(raw)).unwrap().contains("abc"));
        }
        assert_eq!(command(&json!("cargo test -p aidesk-agent")).as_deref(), Some("cargo test -p aidesk-agent"));
        assert_eq!(command(&json!("D=aidesk-desktop; git status --short")).as_deref(), Some("git status --short"));
        assert_eq!(claude("Read", &json!({"file_path":"C:\\work\\报告.xlsx"})).as_deref(), Some("报告.xlsx"));
        assert_eq!(claude("WebSearch", &json!({"query":"https://user:pass@example.com"})), None);
        assert_eq!(
            codex(&json!({"type":"fileChange","changes":[{"path":"src/foo","kind":{"type":"add"}},{"path":"foo2","kind":"delete"}]})).as_deref(),
            Some("新增 foo\n删除 foo2")
        );
    }
}
