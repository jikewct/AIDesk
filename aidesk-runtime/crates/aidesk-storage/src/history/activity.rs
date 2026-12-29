//! 轮次统计只依赖工具状态变化，实时写入和历史重放共用同一套规则。
use aidesk_types::ToolOutcome;
use serde_json::{Value, json};

pub(super) fn new_counts() -> Value {
    json!({"total":0,"running":0,"completed":0,"failed":0,"cancelled":0,"interrupted":0,"unknown":0})
}

pub(super) fn record_tool<'a>(counts: &mut Value, prior: Option<&'a str>, finished: bool, outcome: Option<ToolOutcome>) -> &'a str {
    let state = if finished { outcome.unwrap_or(ToolOutcome::Unknown).state() } else { prior.unwrap_or("running") };
    replace_state(counts, prior, state);
    state
}

pub(super) fn finish_running_tool(turn: &mut Value) -> &'static str {
    // 整轮失败不能证明每个在途工具都失败了。
    let outcome = match turn["state"].as_str() {
        Some("cancelled") => ToolOutcome::Cancelled,
        Some("completed") => ToolOutcome::Unknown,
        _ => ToolOutcome::Interrupted,
    };
    replace_state(&mut turn["activity"], Some("running"), outcome.state());
    outcome.state()
}

// 同一调用只统计最新状态，避免重复结束和重放造成重复计数。
fn replace_state(counts: &mut Value, prior: Option<&str>, state: &str) {
    if let Some(prior) = prior {
        counts[prior] = json!(counts[prior].as_u64().unwrap_or_default().saturating_sub(1));
    } else {
        counts["total"] = json!(counts["total"].as_u64().unwrap_or_default() + 1);
    }
    counts[state] = json!(counts[state].as_u64().unwrap_or_default() + 1);
}

// 结束事件可能仅有退出码，不能覆盖开始时保存的命令。旧版日志可能把退出码写在正文中。
pub(super) fn update_command(content: &mut Value, text: Option<&str>, exit_code: Option<i32>) {
    let mut lines = text.unwrap_or_default().lines();
    let first = lines.next().unwrap_or_default();
    let legacy_code = |line: &str| line.strip_prefix("退出码 ")?.parse::<i32>().ok();
    let first_code = legacy_code(first);
    if let Some(code) = exit_code.or(first_code).or_else(|| lines.next().and_then(legacy_code)) {
        content["exit_code"] = json!(code);
    }
    if !first.is_empty() && first_code.is_none() {
        content["command"] = json!(first.chars().take(385).collect::<String>());
    }
}

#[test]
fn legacy_exit_code_preserves_command() {
    let mut content = json!({});
    update_command(&mut content, Some("git status"), None);
    update_command(&mut content, Some("退出码 0"), None);
    assert_eq!(content, json!({"command":"git status","exit_code":0}));
}
