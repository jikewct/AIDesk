use aidesk_types::ToolOutcome;
use serde_json::Value;

pub(super) fn codex_outcome(item: &Value) -> ToolOutcome {
    use ToolOutcome::*;
    match item["status"].as_str() {
        Some("cancelled" | "canceled") => return Cancelled,
        Some("interrupted" | "aborted") => return Interrupted,
        Some("failed" | "declined" | "error") => return Failed,
        _ => {}
    }
    if !item["error"].is_null()
        || item["success"] == false
        || item["result"]["isError"] == true
        || item["exitCode"].as_i64().is_some_and(|code| code != 0)
    {
        return Failed;
    }
    if item["status"] == "completed" || item["success"] == true || item["exitCode"] == 0 || item["result"]["isError"] == false {
        return Completed;
    }
    Unknown
}

// Claude 的 tool_result 未设置 is_error 时表示正常返回。
pub(super) fn claude_outcome(block: &Value) -> ToolOutcome {
    if block["is_error"] == true { ToolOutcome::Failed } else { ToolOutcome::Completed }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn explicit_tool_results_take_priority_over_completion() {
        use ToolOutcome::*;
        assert_eq!(codex_outcome(&json!({"status":"completed","exitCode":1})), Failed);
        assert_eq!(codex_outcome(&json!({"result":{"isError":true}})), Failed);
        assert_eq!(codex_outcome(&json!({"status":"cancelled","exitCode":130})), Cancelled);
        assert_eq!(codex_outcome(&json!({"success":true})), Completed);
        assert_eq!(codex_outcome(&json!({"type":"webSearch"})), Unknown);
    }

    #[test]
    fn claude_defaults_to_success_unless_marked_as_error() {
        assert_eq!(claude_outcome(&json!({})), ToolOutcome::Completed);
        assert_eq!(claude_outcome(&json!({"is_error":true})), ToolOutcome::Failed);
    }
}
