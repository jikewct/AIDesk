//! 不同查询范围的游标独立使用，先授权再查找历史记录。
use super::{ApiError, ai::*};
use aidesk_storage::history::View;
use serde_json::{Value as V, json};
use std::{
    collections::VecDeque,
    hash::{DefaultHasher, Hash, Hasher},
    sync::Mutex,
};

pub(super) fn hash(v: impl Hash) -> String {
    let mut h = DefaultHasher::new();
    v.hash(&mut h);
    format!("{:016x}", h.finish())
}
pub(super) fn bad_cursor() -> ApiError {
    ApiError::new("invalid_cursor", "Cursor does not match this query")
}
#[derive(Default)]
pub(crate) struct Cursors(Mutex<VecDeque<(String, V)>>);
impl Cursors {
    pub(super) fn remember(&self, id: &str, session: &V) {
        let mut q = self.0.lock().unwrap();
        if q.back().is_some_and(|x| x.0 == id) {
            return;
        }
        q.push_back((id.into(), session.clone()));
        if q.len() > 2048 {
            q.pop_front();
        }
    }
    pub(super) fn get(&self, id: &str) -> Option<V> {
        self.0
            .lock()
            .unwrap()
            .iter()
            .rev()
            .find(|x| x.0 == id)
            .map(|x| x.1.clone())
    }
}
const END: u64 = i64::MAX as u64;
fn ordinal(v: &V) -> Result<u64> {
    string(v)?
        .parse::<u64>()
        .ok()
        .filter(|x| *x > 0 && *x < END)
        .ok_or_else(invalid)
}
pub(super) fn page(prefix: &str, min: u64, max: u64, first: u64, last: u64) -> V {
    let before = first > min;
    let after = last < max;
    json!({"has_before":before,"has_after":after,"before_cursor":before.then(||format!("{prefix}.before.{first}")),"after_cursor":after.then(||format!("{prefix}.after.{last}"))})
}
pub(super) fn detail(v: &View, p: &V) -> Result<V> {
    let ord = ordinal(&p["item_id"])?;
    let item = v.item(ord)?;
    let offset = num(p, "offset", 0, 0, END)?;
    let limit = num(p, "limit", 65536, 4, 262144)?;
    let include = flag(p, "include_detail")?;
    if !include && (p.get("offset").is_some() || p.get("limit").is_some())
        || offset > 0 && p.get("revision").is_none()
    {
        return Err(invalid());
    }
    if p.get("revision").is_some() && num(p, "revision", 1, 1, END)? != item["revision"] {
        return Err(ApiError::new("conflict", "Item revision changed"));
    }
    let mut detail = V::Null;
    if include && item["has_detail"] == true {
        let (text, total) = v.detail(ord, offset, limit as usize)?;
        let end = offset + text.len() as u64;
        detail = json!({"revision":item["revision"],"format":item["content"]["format"].as_str().unwrap_or("text"),"offset":offset,"text":text,"total_bytes":total,"next_offset":(end<total).then_some(end)});
    }
    Ok(json!({"item":item,"detail":detail}))
}
/// 从已鉴权的会话视图中按查询方向和游标截取历史窗口。
pub(super) fn history(v: &View, p: &V, scope: &str, cursor: &str) -> Result<V> {
    let limit = num(p, "limit", 10, 1, 50)?;
    let il = num(p, "item_limit", 50, 1, 100)?;
    let keys = [
        "before",
        "after",
        "around_turn",
        "around_item",
        "turn_id",
        "turn_no",
        "items_before",
        "items_after",
    ];
    let mut selected = keys.into_iter().filter(|k| p.get(k).is_some());
    let key = selected.next().unwrap_or("");
    if selected.next().is_some()
        || ((key.starts_with("turn_") || key.starts_with("items_")) && p.get("limit").is_some())
    {
        return Err(invalid());
    }
    let prefix = format!("t.{scope}.{}", v.generation);
    let ip = format!("i.{scope}.{}", v.generation);
    let mut lo = 1;
    let mut hi = v.total;
    let mut anchor = 0;
    let mut item_anchor = 0;
    let mut after = 0;
    let mut before = END;
    let mut forward = false;
    match key {
        "before" | "after" | "items_before" | "items_after" => {
            let item = key.starts_with("items");
            let domain = if item { &ip } else { &prefix };
            let value = p[key]
                .as_str()
                .and_then(|s| s.strip_prefix(domain))
                .and_then(|s| s.strip_prefix('.'))
                .ok_or_else(bad_cursor)?;
            let expected = if key.ends_with("after") {
                "after"
            } else {
                "before"
            };
            let mut parts = value.split('.').collect::<Vec<_>>();
            let direction = usize::from(item);
            if parts.len() != direction + 2 || parts.remove(direction) != expected {
                return Err(bad_cursor());
            }
            let mut parts = parts.into_iter();
            let mut part = || {
                parts
                    .next()
                    .and_then(|s| s.parse::<u64>().ok())
                    .filter(|x| *x > 0 && *x < END)
                    .ok_or_else(bad_cursor)
            };
            let n = part()?;
            if n > hi {
                return Err(bad_cursor());
            }
            forward = key.ends_with("after");
            if item {
                lo = n;
                hi = n;
                let ord = part()?;
                let (a, b) = v.bounds(n)?;
                if ord < a || ord > b {
                    return Err(bad_cursor());
                }
                if forward { after = ord } else { before = ord }
            } else if forward {
                lo = n + 1
            } else {
                hi = n - 1
            }
            if parts.next().is_some() {
                return Err(bad_cursor());
            }
        }
        "turn_id" | "turn_no" | "around_item" | "around_turn" => {
            anchor = match key {
                "turn_id" => {
                    let id = string(&p[key])?;
                    let uuid = uuid::Uuid::parse_str(id).map_err(|_| invalid())?;
                    v.number(&uuid.to_string())?
                }
                "around_item" => {
                    item_anchor = ordinal(&p[key])?;
                    v.number(string(&v.item(item_anchor)?["turn_id"])?)?
                }
                _ => num(p, key, 0, 1, END)?,
            };
            if anchor > hi {
                return Err(missing());
            }
            if key.starts_with("turn_") {
                lo = anchor;
                hi = anchor
            } else {
                hi = hi.min(anchor + limit / 2).max(limit.min(hi))
            }
        }
        _ => {}
    }
    if forward {
        hi = hi.min(lo + limit - 1)
    } else {
        lo = lo.max((hi + 1).saturating_sub(limit))
    }
    let mut turns = VecDeque::new();
    let mut bytes = 0;
    let center = if anchor > 0 {
        anchor
    } else if forward {
        lo
    } else {
        hi
    };
    let mut order: Vec<_> = (lo..=hi).collect();
    order.sort_by_key(|n| n.abs_diff(center));
    for n in order {
        let mut turn = v.turn(n)?;
        let (min, max) = v.bounds(n)?;
        let focus = n == anchor && item_anchor > 0;
        let mut items = if focus {
            let mut items = v.items(n, 0, item_anchor + 1, false, (il + 1) / 2)?;
            items.extend(v.items(n, item_anchor, END, true, il - items.len() as u64)?);
            items
        } else {
            v.items(n, after, before, forward, il)?
        };
        let mut size: usize = items.iter().map(|x| x.to_string().len()).sum();
        if !turns.is_empty() && bytes + size > 1_500_000 {
            break;
        }
        while size > 1_500_000 && items.len() > 1 {
            let x = if forward && !focus || focus && items[0]["order"] == item_anchor {
                items.pop().unwrap()
            } else {
                items.remove(0)
            };
            size -= x.to_string().len()
        }
        bytes += size;
        let a = items
            .first()
            .and_then(|x| x["order"].as_u64())
            .unwrap_or(min);
        let b = items
            .last()
            .and_then(|x| x["order"].as_u64())
            .unwrap_or(max);
        // 长轮次的首条请求可能在上一页，仍给折叠栏保留简短上下文。
        if a > min {
            let first = v.item(min)?;
            if first["type"] == "user_message"
                && let Some(text) = first["content"]["text"].as_str()
            {
                turn["prompt_preview"] = json!(text.chars().take(240).collect::<String>());
            }
        }
        turn["items_page"] = page(&format!("{ip}.{n}"), min, max, a, b);
        turn["items"] = V::Array(items);
        if n < center {
            turns.push_front(turn)
        } else {
            turns.push_back(turn)
        }
    }
    let a = turns
        .front()
        .and_then(|x| x["turn_no"].as_u64())
        .unwrap_or(1);
    let b = turns
        .back()
        .and_then(|x| x["turn_no"].as_u64())
        .unwrap_or(v.total);
    Ok(
        json!({"session_id":p["session_id"],"turns":turns,"page":page(&prefix,1,v.total,a,b),"sync_cursor":key.is_empty().then_some(cursor)}),
    )
}
