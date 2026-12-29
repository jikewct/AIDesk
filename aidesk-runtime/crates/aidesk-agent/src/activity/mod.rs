//! 将各提供方的工具事件转换为统一活动，保留结构化动作的优先级。
mod command;
pub(super) mod detail;
mod outcome;

use aidesk_types::{Activity, ToolAction};
use command::command_action;
use serde_json::Value;

pub(super) fn codex_tool(item: &Value, finished: bool) -> Activity {
    Activity::Tool {
        exit_code: if finished && item["type"] == "commandExecution" {
            item["exitCode"].as_i64().and_then(|code| i32::try_from(code).ok())
        } else {
            None
        },
        action: codex_action(item),
        outcome: finished.then(|| outcome::codex_outcome(item)),
    }
}

fn codex_action(item: &Value) -> Option<ToolAction> {
    use ToolAction::*;
    match item["type"].as_str()? {
        "fileChange" => Some(Write),
        "webSearch" => Some(WebSearch),
        "commandExecution" => {
            if let Some([action]) = item["commandActions"].as_array().map(Vec::as_slice) {
                match action["type"].as_str() {
                    Some("read") => return Some(Read),
                    Some("listFiles") => return Some(List),
                    Some("search") => return Some(Search),
                    _ => {}
                }
            }
            command_action(item["command"].as_str()?)
        }
        _ => None,
    }
}

pub(super) fn claude_tool_use(name: &str, block: &Value) -> Activity {
    use ToolAction::*;
    let action = match name {
        "Read" => Some(Read),
        "Grep" | "Glob" => Some(Search),
        "Edit" | "Write" | "MultiEdit" => Some(Write),
        "WebSearch" => Some(WebSearch),
        "Bash" => block["input"]["command"].as_str().and_then(command_action),
        _ => None,
    };
    Activity::Tool { action, outcome: None, exit_code: None }
}

pub(super) fn claude_tool_result(block: &Value) -> Activity {
    Activity::Tool { action: None, exit_code: None, outcome: Some(outcome::claude_outcome(block)) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn codex_prefers_structured_action() {
        assert_eq!(
            codex_action(&json!({"type":"commandExecution","command":"cat README",
            "commandActions":[{"type":"search"}]})),
            Some(ToolAction::Search)
        );
    }

    #[test]
    fn both_providers_share_shell_rules() {
        for activity in [
            codex_tool(&json!({"type":"commandExecution","command":"git diff"}), false),
            claude_tool_use("Bash", &json!({"input":{"command":"git diff"}})),
        ] {
            assert!(matches!(activity, Activity::Tool { action: Some(ToolAction::GitDiff), outcome: None, .. }));
        }
    }
}
