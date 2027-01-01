//! Materialized turn/item summaries and bounded replay. Long bodies are stored in separate chunks.
mod activity;
mod outline;
use super::*;
use aidesk_types::{Activity, AiEvent};
use serde_json::{Value as V, json};
use std::sync::Arc;
use transcript::{Journal, Transcript};

#[derive(Clone)]
pub struct Index(Arc<ProjectStore>);
fn decode(body: String) -> Result<V> {
    serde_json::from_str(&body).map_err(|_| storage_error())
}
fn rows(db: &Connection, sql: &str, args: impl rusqlite::Params) -> Result<Vec<V>> {
    let mut stmt = db.prepare(sql)?;
    stmt.query_map(args, |r| r.get::<_, String>(0))?
        .map(|s| decode(s?))
        .collect()
}
impl Index {
    pub fn new(store: Arc<ProjectStore>) -> Self {
        Self(store)
    }
    pub(super) fn restore(
        &self,
        s: &str,
        len: u64,
        modified: Option<SystemTime>,
    ) -> Result<Option<Journal>> {
        self.0.with_db(|db| {
            let saved: Option<String> = db
                .query_row(
                    "SELECT checkpoint FROM ai_checkpoint WHERE sid=? AND checkpoint IS NOT NULL",
                    [s],
                    |r| r.get(0),
                )
                .optional()?;
            Ok(saved
                .and_then(|v| serde_json::from_str::<Journal>(&v).ok())
                .filter(|j| j.matches(len, modified)))
        })
    }
    pub(super) fn rebuild(&self, s: &str, j: &Journal, f: &mut Transcript) -> Result<()> {
        self.0.with_db(|db| {
            let tx = db.transaction()?;
            for table in ["ai_turn", "ai_item", "ai_content", "ai_change", "ai_origin"] {
                tx.execute(&format!("DELETE FROM {table} WHERE sid=?"), [s])?;
            }
            let mut seq = 0;
            while seq < j.seq() {
                let page = j.page(f, seq, 500)?;
                for event in page.events {
                    apply(&tx, s, &event, false)?;
                }
                seq = page.next_seq;
            }
            tx.execute(
                "INSERT OR REPLACE INTO ai_checkpoint VALUES(?,?,?,?)",
                params![
                    s,
                    id(),
                    seq,
                    serde_json::to_string(j).map_err(|_| storage_error())?
                ],
            )?;
            tx.commit()?;
            Ok(())
        })
    }
    pub(super) fn record(&self, s: &str, j: &Journal, event: &AiEvent) -> Result<()> {
        self.0.with_db(|db| {
            let tx = db.transaction()?;
            apply(&tx, s, event, true)?;
            let saved = if event.terminal() {
                Some(serde_json::to_string(j).map_err(|_| storage_error())?)
            } else {
                None
            };
            tx.execute(
                "UPDATE ai_checkpoint SET seq=?,checkpoint=? WHERE sid=?",
                params![event.seq, saved, s],
            )?;
            tx.commit()?;
            Ok(())
        })
    }
    pub fn read<T>(&self, s: &str, func: impl FnOnce(&View) -> Result<T>) -> Result<T> {
        self.0.with_db(|db| {
            let (generation, seq) = db
                .query_row(
                    "SELECT generation,seq FROM ai_checkpoint WHERE sid=?",
                    [s],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?
                .unwrap_or_else(|| ("empty".to_string(), 0));
            let total = db.query_row(
                "SELECT coalesce(max(no),0) FROM ai_turn WHERE sid=?",
                [s],
                |r| r.get(0),
            )?;
            func(&View {
                db,
                s,
                generation,
                seq,
                total,
            })
        })
    }
}
pub struct View<'a> {
    db: &'a Connection,
    s: &'a str,
    pub generation: String,
    pub seq: u64,
    pub total: u64,
}
impl View<'_> {
    pub fn turn(&self, n: u64) -> Result<V> {
        decode(
            self.db
                .query_row(
                    "SELECT body FROM ai_turn WHERE sid=? AND no=?",
                    params![self.s, n],
                    |r| r.get(0),
                )
                .optional()?
                .ok_or_else(missing)?,
        )
    }
    pub fn number(&self, id: &str) -> Result<u64> {
        self.db
            .query_row(
                "SELECT no FROM ai_turn WHERE sid=? AND id=?",
                params![self.s, id],
                |r| r.get(0),
            )
            .optional()?
            .ok_or_else(missing)
    }
    pub fn item(&self, ord: u64) -> Result<V> {
        decode(
            self.db
                .query_row(
                    "SELECT body FROM ai_item WHERE sid=? AND ord=?",
                    params![self.s, ord],
                    |r| r.get(0),
                )
                .optional()?
                .ok_or_else(missing)?,
        )
    }
    pub fn items(
        &self,
        n: u64,
        after: u64,
        before: u64,
        forward: bool,
        limit: u64,
    ) -> Result<Vec<V>> {
        let dir = if forward { "ASC" } else { "DESC" };
        let mut result = rows(
            self.db,
            &format!(
                "SELECT body FROM ai_item WHERE sid=? AND n=? AND ord>? AND ord<? ORDER BY ord {dir} LIMIT ?"
            ),
            params![self.s, n, after, before, limit],
        )?;
        if !forward {
            result.reverse()
        }
        Ok(result)
    }
    pub fn bounds(&self, n: u64) -> Result<(u64, u64)> {
        Ok(self.db.query_row(
            "SELECT coalesce(min(ord),0),coalesce(max(ord),0) FROM ai_item WHERE sid=? AND n=?",
            params![self.s, n],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?)
    }
    pub fn changes(&self, seq: u64) -> Result<Vec<V>> {
        rows(
            self.db,
            "SELECT body FROM ai_change WHERE sid=? AND seq>? ORDER BY seq LIMIT 32",
            params![self.s, seq],
        )
    }
    pub fn detail(&self, ord: u64, offset: u64, limit: usize) -> Result<(String, u64)> {
        let total = content_len(self.db, self.s, ord)?.ok_or_else(missing)?;
        if offset > total {
            return Err(invalid());
        }
        let mut stmt=self.db.prepare("SELECT pos,data FROM ai_content WHERE sid=?1 AND ord=?2 AND pos>= (SELECT max(pos) FROM ai_content WHERE sid=?1 AND ord=?2 AND pos<=?3) ORDER BY pos")?;
        let mut bytes = Vec::new();
        for row in stmt.query_map(params![self.s, ord, offset], |r| {
            Ok((r.get::<_, u64>(0)?, r.get::<_, Vec<u8>>(1)?))
        })? {
            let (pos, b) = row?;
            bytes.extend_from_slice(&b[offset.saturating_sub(pos) as usize..]);
            if bytes.len() >= limit {
                break;
            }
        }
        let mut text = String::from_utf8(bytes).map_err(|_| invalid())?;
        if text.len() > limit {
            text.truncate(text.floor_char_boundary(limit))
        }
        Ok((text, total))
    }
}
fn content_len(db: &Connection, s: &str, ord: u64) -> Result<Option<u64>> {
    Ok(db.query_row(
        "SELECT pos+length(data) FROM ai_content WHERE sid=? AND ord=? ORDER BY pos DESC LIMIT 1",
        params![s,ord], |r|r.get(0),
    ).optional()?)
}
fn save_item(db: &Connection, s: &str, n: u64, item: &V, changes: &mut Vec<V>) -> Result<()> {
    let ord = item["order"].as_u64().ok_or_else(storage_error)?;
    db.execute(
        "INSERT OR REPLACE INTO ai_item VALUES(?,?,?,?)",
        params![s, n, ord, item.to_string()],
    )?;
    changes.push(
        json!({"op":if item["revision"]==1{"item.created"}else{"item.replaced"},"item":item}),
    );
    Ok(())
}
fn apply(db: &Connection, s: &str, e: &AiEvent, live: bool) -> Result<()> {
    let id = e.turn_id.to_string();
    let ts = e.ts.saturating_mul(1000);
    let mut changes = vec![];
    let accepted = e.kind == "turn.accepted";
    let (no, mut turn) = if accepted {
        let no: u64 = db.query_row(
            "SELECT coalesce(max(no),0)+1 FROM ai_turn WHERE sid=?",
            [s],
            |r| r.get(0),
        )?;
        (
            no,
            json!({"session_id":s,"turn_id":id,"turn_no":no,"state":"starting","model":e.model,"reasoning_effort":e.reasoning_effort,"started_at":null,"finished_at":null,"usage":null,"error_code":null}),
        )
    } else {
        let (n, body): (u64, String) = db.query_row(
            "SELECT no,body FROM ai_turn WHERE sid=? AND id=?",
            params![s, id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        (n, decode(body)?)
    };
    if e.kind == "turn.started" {
        turn["started_at"] = json!(ts);
        turn["state"] = json!("running");
        if e.model.is_some() {
            turn["model"] = json!(e.model)
        }
        if e.reasoning_effort.is_some() {
            turn["reasoning_effort"] = json!(e.reasoning_effort)
        }
    }
    if e.terminal() {
        turn["finished_at"] = json!(ts);
        turn["state"] = json!(&e.kind[5..]);
        turn["error_code"] = json!(e.error_code);
        turn["usage"] = json!(e.usage);
        if turn["usage"]["scope"] == "thread" {
            turn["usage"]["scope"] = json!("session")
        }
    }
    if accepted {
        turn["account"] = json!(e.account);
        turn["auth_generation"] = json!(e.auth_generation);
        turn["accepted_at"] = json!(ts);
        turn["activity"] = activity::new_counts();
    }
    let new_item = |kind: &str, state: &str, content: V| {
        json!({
            "session_id":s, "turn_id":id, "item_id":e.seq.to_string(), "order":e.seq,
            "revision":1, "created_at":ts, "updated_at":ts, "type":kind,
            "state":state, "content":content, "has_detail":false
        })
    };
    let origin = if e.kind.starts_with("tool.") {
        "tool"
    } else {
        "message"
    };
    let previous = if let Some(key) = e.item_key {
        db.execute(
            "INSERT OR IGNORE INTO ai_origin VALUES(?,?,?,?,?)",
            params![s, no, origin, key, e.seq],
        )?;
        rows(
            db,
            "SELECT i.body FROM ai_origin o JOIN ai_item i ON i.sid=o.sid AND i.ord=o.ord
             WHERE o.sid=? AND o.n=? AND o.kind=? AND o.origin=?",
            params![s, no, origin, key],
        )?
        .pop()
    } else {
        None
    };
    if accepted || matches!(e.kind.as_str(), "assistant.delta" | "assistant.replace") {
        let prev = if accepted {
            None
        } else if e.item_key.is_some() {
            previous
        } else {
            rows(
                db,
                "SELECT body FROM ai_item WHERE sid=? AND n=? ORDER BY ord DESC LIMIT 1",
                params![s, no],
            )?
            .pop()
            .filter(|x| x["type"] == "assistant_message" && x["state"] == "streaming")
        };
        let mut item = if let Some(mut it) = prev {
            it["revision"] = json!(it["revision"].as_u64().unwrap_or(0) + 1);
            it["updated_at"] = json!(ts);
            it
        } else {
            new_item(
                if accepted {
                    "user_message"
                } else {
                    "assistant_message"
                },
                if accepted { "completed" } else { "streaming" },
                json!({"format":if accepted{"text"}else{"markdown"},"text":""}),
            )
        };
        match e.activity {
            Some(Activity::FinalAnswer) => item["content"]["phase"] = json!("final_answer"),
            Some(Activity::Commentary) => item["content"]["phase"] = json!("commentary"),
            _ => {}
        }
        let ord = item["order"].as_u64().ok_or_else(storage_error)?;
        if e.kind == "assistant.replace" {
            db.execute(
                "DELETE FROM ai_content WHERE sid=? AND ord=?",
                params![s, ord],
            )?;
            item["has_detail"] = json!(false);
            item["content"]["text"] = json!("")
        }
        let text = e.text.as_deref().unwrap_or_default();
        let pos = content_len(db, s, ord)?.unwrap_or(0);
        if !text.is_empty() {
            db.execute(
                "INSERT INTO ai_content VALUES(?,?,?,?)",
                params![s, ord, pos, text.as_bytes()],
            )?;
        }
        let mut preview = item["content"]["text"]
            .as_str()
            .unwrap_or_default()
            .to_owned();
        preview.push_str(text);
        if preview.len() > 8192 || item["has_detail"] == true {
            preview.truncate(preview.floor_char_boundary(8192.min(preview.len())));
            item["has_detail"] = json!(true)
        }
        item["content"]["text"] = json!(preview);
        save_item(db, s, no, &item, &mut changes)?;
    } else if e.kind.starts_with("tool.") {
        let tool = e.tool.as_deref().unwrap_or("tool");
        let done = e.kind == "tool.finished";
        // Older records have no provider key. Pair those in arrival order.
        let previous = if e.item_key.is_some() || !done {
            previous
        } else {
            rows(
                db,
                "SELECT body FROM ai_item WHERE sid=? AND n=?
                 AND json_extract(body,'$.state')='running'
                 AND json_extract(body,'$.content.name')=? ORDER BY ord LIMIT 1",
                params![s, no, tool],
            )?
            .pop()
        };
        let (action, outcome, exit_code) = match e.activity {
            Some(Activity::Tool { action, outcome, exit_code }) => (action, outcome, exit_code),
            _ => (None, None, None),
        };
        let prior = previous.as_ref().and_then(|item| item["state"].as_str());
        let state = activity::record_tool(&mut turn["activity"], prior, done, outcome).to_owned();
        let mut item = if let Some(mut item) = previous {
            item["state"] = json!(state);
            item["revision"] = json!(item["revision"].as_u64().unwrap_or(0) + 1);
            item["updated_at"] = json!(ts);
            item
        } else {
            let kind = match tool {
                "commandExecution" | "Bash" => "command_execution",
                "fileChange" | "Edit" | "Write" => "file_change",
                "webSearch" | "WebSearch" => "web_search",
                _ => "tool_call",
            };
            new_item(kind, &state, json!({"name":tool,"summary":tool}))
        };
        if !done { item["content"]["started"] = json!(true); }
        if let Some(action) = action {
            item["content"]["action"] = json!(action);
        }
        if item["type"] == "command_execution" {
            activity::update_command(&mut item["content"], e.text.as_deref(), exit_code);
        } else if let Some(text) = &e.text
            && !text.is_empty()
        {
            if item["content"]["label"].is_null() || !text.starts_with("退出码 ") {
                item["content"]["label"] = json!(text.lines().next().unwrap_or_default().chars().take(96).collect::<String>());
            }
            item["has_detail"] = json!(true);
            db.execute(
                "INSERT OR REPLACE INTO ai_content VALUES(?,?,0,?)",
                params![s, item["order"].as_u64(), text.as_bytes()],
            )?;
        }
        save_item(db, s, no, &item, &mut changes)?;
    }
    if e.terminal() {
        for mut it in rows(
            db,
            "SELECT body FROM ai_item WHERE sid=? AND n=? AND json_extract(body,'$.state') IN ('running','streaming')",
            params![s, no],
        )? {
            it["revision"] = json!(it["revision"].as_u64().unwrap_or(0) + 1);
            if it["state"] == "running" {
                it["state"] = json!(activity::finish_running_tool(&mut turn));
            } else {
                it["state"] = turn["state"].clone();
            }
            it["updated_at"] = json!(ts);
            save_item(db, s, no, &it, &mut changes)?;
        }
    }
    if e.kind.starts_with("turn.") || e.kind.starts_with("tool.") {
        db.execute(
            "INSERT OR REPLACE INTO ai_turn VALUES(?,?,?,?)",
            params![s, no, id, turn.to_string()],
        )?;
        changes.push(json!({"op":if accepted{"turn.started"}else if e.terminal(){"turn.completed"}else{"turn.updated"},"turn":turn}));
    }
    if live {
        db.execute(
            "INSERT INTO ai_change VALUES(?,?,?)",
            params![s, e.seq, json!({"seq":e.seq,"changes":changes}).to_string()],
        )?;
        db.execute(
            "DELETE FROM ai_change WHERE sid=? AND seq<=?",
            params![s, e.seq.saturating_sub(512)],
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tool_counts_survive_retries_replay_and_small_pages() {
        for live in [false, true] {
            let db = Connection::open_in_memory().unwrap();
            db.execute_batch(include_str!("schema.sql")).unwrap();
            db.execute_batch(include_str!("history.sql")).unwrap();
            let id = uuid::Uuid::new_v4();
            let events = [
                ("turn.accepted", None, None),
                ("tool.started", Some(1), None),
                ("tool.finished", Some(1), Some("failed")),
                ("tool.finished", Some(1), Some("failed")),
                ("tool.finished", Some(2), Some("completed")),
                ("tool.started", Some(3), None),
                ("turn.failed", None, None),
            ];
            for (i, (kind, key, outcome)) in events.iter().enumerate() {
                let event = serde_json::from_value(json!({
                    "v":1,"ts":1,"seq":i+1,"turn_id":id,"type":kind,"item_key":key,
                    "tool":"Bash","activity":{"kind":"tool","outcome":outcome}
                })).unwrap();
                apply(&db, "s", &event, live).unwrap();
            }
            let view = View { db: &db, s:"s", generation:"g".into(), seq:7, total:1 };
            assert_eq!(view.items(1,0,100,false,1).unwrap().len(),1);
            let counts = view.turn(1).unwrap()["activity"].clone();
            assert_eq!(counts, json!({"total":3,"running":0,"failed":1,"completed":1,"unknown":0,"interrupted":1,"cancelled":0}));
            if live {
                assert_eq!(view.changes(6).unwrap()[0]["changes"].as_array().unwrap().last().unwrap()["turn"]["activity"], counts);
            }
        }
    }

    #[test]
    fn keyed_items_survive_interleaved_tools_and_final_text_corrections() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(include_str!("schema.sql")).unwrap();
        db.execute_batch(include_str!("history.sql")).unwrap();
        let id = uuid::Uuid::new_v4();
        let mut seq = 0;
        let mut emit = |kind: &str, key: Option<u64>, text: Option<&str>| {
            seq += 1;
            let e = serde_json::from_value(json!({
                "v":1,"ts":1,"seq":seq,"turn_id":id,"type":kind,"item_key":key,
                "tool":kind.starts_with("tool.").then_some("Bash"),"text":text
            }))
            .unwrap();
            apply(&db, "s", &e, true).unwrap();
        };
        emit("turn.accepted", None, Some("prompt"));
        emit("assistant.delta", Some(1), Some("partial"));
        emit("tool.started", Some(2), None);
        emit("tool.started", Some(3), None);
        emit("tool.finished", Some(3), None);
        emit("assistant.replace", Some(1), Some("final"));
        emit("turn.cancelled", None, None);
        let view = View {
            db: &db,
            s: "s",
            generation: "g".into(),
            seq,
            total: 1,
        };
        let items = view.items(1, 0, 100, true, 50).unwrap();
        assert_eq!(items.len(), 4);
        assert_eq!(items[1]["content"]["text"], "final");
        assert_eq!(items[2]["type"], "command_execution");
        assert_eq!(items[2]["state"], "cancelled");
        assert_eq!(items[3]["state"], "unknown");
        let turn = view.turn(1).unwrap();
        assert_eq!(turn["activity"]["cancelled"], 1);
        assert_eq!(turn["activity"]["failed"], 0);
        assert_eq!(turn["activity"]["unknown"], 1);
        assert_eq!(view.changes(4).unwrap().len(), 3);
    }
}
