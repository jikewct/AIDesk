//! 使用轮次索引读取简短预览，不读取 ai_content 中的长正文和工具详情。
use super::*;

impl View<'_> {
    pub fn outline(&self, first: u64, last: u64) -> Result<Vec<V>> {
        let mut stmt = self.db.prepare(
            "SELECT t.body,
                (SELECT substr(json_extract(i.body,'$.content.text'),1,100)
                 FROM ai_item i WHERE i.sid=t.sid AND i.n=t.no ORDER BY i.ord LIMIT 1),
                (SELECT substr(json_extract(i.body,'$.content.text'),1,800)
                 FROM ai_item i WHERE i.sid=t.sid AND i.n=t.no
                   AND json_extract(i.body,'$.type')='assistant_message'
                   AND (json_extract(i.body,'$.content.phase')='final_answer'
                     OR (json_extract(i.body,'$.content.phase') IS NULL
                       AND i.ord=(SELECT max(ord) FROM ai_item WHERE sid=t.sid AND n=t.no)))
                 ORDER BY i.ord DESC LIMIT 1)
             FROM ai_turn t WHERE t.sid=? AND t.no BETWEEN ? AND ? ORDER BY t.no",
        )?;
        let mut rows = stmt.query(params![self.s, first, last])?;
        let mut result = Vec::new();
        while let Some(row) = rows.next()? {
            let turn = decode(row.get(0)?)?;
            let question: String = row.get::<_, Option<String>>(1)?.unwrap_or_default();
            let answer: String = row.get::<_, Option<String>>(2)?.unwrap_or_default();
            result.push(json!({
                "turn_id":turn["turn_id"],"turn_no":turn["turn_no"],"state":turn["state"],
                "question":question,"answer_preview":preview(&answer),
                "failed":turn["activity"]["failed"].as_u64().unwrap_or(0),
                "started_at":turn["started_at"],"finished_at":turn["finished_at"]
            }));
        }
        Ok(result)
    }
}

fn preview(text: &str) -> String {
    let mut fenced = false;
    let mut words = Vec::new();
    for line in text.lines() {
        let line = line.trim_start();
        if line.starts_with("```") || line.starts_with("~~~") {
            fenced = !fenced;
            continue;
        }
        if !fenced && !line.starts_with('|') {
            words.extend(line.trim_start_matches(['#', '>', '-', ' ']).split_whitespace());
        }
    }
    words.join(" ").replace("**", "").replace('`', "").chars().take(200).collect()
}

#[test]
fn excludes_diagrams_and_tables() {
    assert_eq!(preview("# **标题**\n```mermaid\nA-->B\n```\n|a|b|\n结果"), "标题 结果");
}
