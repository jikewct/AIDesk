//! 目录游标仅适用于当前设备、会话和索引代次，不与消息分页混用。
use super::{
    ai::{Result, invalid, num},
    history::{bad_cursor, page},
};
use aidesk_storage::history::View;
use serde_json::{Value, json};

pub(super) fn outline(v: &View, p: &Value, scope: &str) -> Result<Value> {
    let limit = num(p, "limit", 100, 1, 100)?;
    let prefix = format!("o.{scope}.{}", v.generation);
    let mut keys = ["before", "after", "around_turn"].into_iter().filter(|k| p.get(k).is_some());
    let key = keys.next();
    if keys.next().is_some() {
        return Err(invalid());
    }
    let (first, last) = match key {
        Some(direction @ ("before" | "after")) => {
            let n = p[direction]
                .as_str()
                .and_then(|s| s.strip_prefix(&format!("{prefix}.{direction}.")))
                .and_then(|s| s.parse::<u64>().ok())
                .filter(|n| *n > 0 && *n <= v.total)
                .ok_or_else(bad_cursor)?;
            if direction == "before" { (n.saturating_sub(limit).max(1), n - 1) } else { (n + 1, (n + limit).min(v.total)) }
        }
        _ => {
            let center = num(p, "around_turn", v.total, 1, v.total)?;
            let last = (center + limit / 2).max(limit).min(v.total);
            ((last + 1).saturating_sub(limit).max(1), last)
        }
    };
    Ok(json!({"session_id":p["session_id"],"total":v.total,"turns":v.outline(first,last)?,
        "page":page(&prefix,1,v.total,first,last)}))
}
