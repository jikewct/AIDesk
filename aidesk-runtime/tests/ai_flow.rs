mod common;
#[path = "common/pair.rs"]
mod pairing;
use aidesk_runtime::{Chat, ConfigPatch, Host, HostStartupOptions, Provider, RemoteError, RuntimeClient, SendOptions};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{env, fs, io::Read, process::Command, time::Duration};

// This integration executable doubles as a deterministic provider. The test process
// receives its own environment, so tests never change the user's provider configuration.
fn main() -> Result<()> {
    let args: Vec<_> = env::args().collect();
    match args.get(1).map(String::as_str) {
        Some("app-server") => fake_codex(),
        Some("-c") if args.iter().any(|a| a == "login") => fake_login(),
        Some("-p") => fake_claude(&args),
        Some("--help") => {
            println!("--effort <level> low high");
            Ok(())
        }
        Some("--version") => {
            println!("fixture 1.0");
            Ok(())
        }
        Some("--exercise") => {
            let rt = tokio::runtime::Runtime::new()?;
            rt.block_on(async { tokio::time::timeout(Duration::from_secs(90), exercise()).await? })
        }
        _ => {
            let exe = env::current_exe()?;
            let status = Command::new(&exe)
                .arg("--exercise")
                .env("AIDESK_CODEX_BIN", &exe)
                .env("AIDESK_CLAUDE_BIN", &exe)
                .env_remove("AIDESK_ALLOW_ACCOUNT_CODEX")
                .env_remove("AIDESK_ALLOW_ACCOUNT_CLAUDE")
                .env_remove("AIDESK_REMOTE_CODEX_BIN")
                .env_remove("AIDESK_REMOTE_CLAUDE_BIN")
                .status()?;
            ensure!(status.success(), "AI integration failed");
            Ok(())
        }
    }
}
fn receive() -> Result<Value> {
    let mut line = String::new();
    std::io::stdin().read_line(&mut line)?;
    Ok(serde_json::from_str(&line)?)
}
fn send(v: Value) {
    println!("{v}")
}
fn fixture_account_id() -> Option<String> {
    let home = std::path::PathBuf::from(env::var_os("CODEX_HOME")?);
    let owned = home.parent().is_some_and(|p| p.join(".aidesk-managed-account").is_file())
        || home.ancestors().nth(2).is_some_and(|p| p.join(".aidesk-managed-account").is_file());
    if !owned {
        return None;
    }
    let auth: Value = serde_json::from_slice(&fs::read(home.join("auth.json")).ok()?).ok()?;
    auth["tokens"]["account_id"].as_str().map(str::to_owned)
}
fn fake_login() -> Result<()> {
    use std::io::Write;
    let home = std::path::PathBuf::from(env::var_os("CODEX_HOME").unwrap());
    let account_dir = home.ancestors().nth(2).unwrap();
    ensure!(account_dir.join(".aidesk-managed-account").is_file());
    let mode = fs::read_to_string(account_dir.join("fixture-login-mode")).unwrap_or_default();
    if mode == "fail" {
        anyhow::bail!("fixture login failure");
    }
    if mode == "wait" {
        eprintln!("https://auth.openai.com/codex/device");
        println!("ABCD-1234");
        std::thread::sleep(Duration::from_secs(60));
    }
    let identity = if mode == "mismatch" { "wrong-workspace" } else { account_dir.file_name().unwrap().to_str().unwrap() };
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(home.join("auth.json"))?;
    write!(file, "{}", json!({"tokens":{"account_id":identity,"access_token":"account-fixture-secret"}}))?;
    Ok(())
}
fn fake_codex() -> Result<()> {
    ensure!(receive()?["method"] == "initialize");
    send(json!({"id":1,"result":{}}));
    ensure!(receive()?["method"] == "initialized");
    let mut threads = std::collections::HashMap::<String, (String, bool)>::new();
    loop {
        let req = receive()?;
        let id = &req["id"];
        let params = &req["params"];
        match req["method"].as_str().unwrap() {
            "account/read" => {
                let email = fixture_account_id().map(|id| format!("{id}@fixture.example")).unwrap_or_else(|| "tester@example.org".into());
                send(json!({"id":id,"result":{"account":{"email":email,"planType":"plus"}}}));
            }
            "account/rateLimits/read" => send(json!({"id":id,"result":{"rateLimits":{"primary":{"usedPercent":100,"windowDurationMins":300,"resetsAt":1900000000},"secondary":{"usedPercent":16,"windowDurationMins":10080}},"ordinaryUsageAllowed":false}})),
            "model/list" if params["cursor"].is_null() => send(
                json!({"id":id,"result":{"data":[{"id":"one","model":"fixture","displayName":"Fixture","isDefault":true,"supportedReasoningEfforts":[{"reasoningEffort":"low"},{"reasoningEffort":"high"}],"defaultReasoningEffort":"low"}],"nextCursor":"more"}}),
            ),
            "model/list" => {
                ensure!(params["cursor"] == "more");
                send(json!({"id":id,"result":{"data":[{"id":"two"}]}}));
            }
            "thread/start" | "thread/resume" => {
                let root = params["cwd"].as_str().unwrap();
                ensure!(std::path::Path::new(root).join(".ai/sessions").is_dir());
                ensure!(params["sandbox"] == "read-only");
                let resume = req["method"] == "thread/resume";
                let tid = params["threadId"]
                    .as_str()
                    .map(String::from)
                    .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
                ensure!(
                    threads.insert(tid.clone(), (root.into(), resume)).is_none(),
                    "redundant resume"
                );
                send(json!({"id":id,"result":{"thread":{"id":tid},"model":"fixture"}}));
            }
            "turn/start" | "turn/interrupt" => {
                let tid = params["threadId"].as_str().unwrap();
                let (root, continued) = threads.get_mut(tid).unwrap();
                let turn = params["turnId"]
                    .as_str()
                    .map(String::from)
                    .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
                if req["method"] == "turn/interrupt" {
                    fs::write(std::path::Path::new(root).join("interrupted"), "ok")?;
                    send(json!({"id":id,"result":{}}));
                } else {
                    ensure!(params["cwd"] == root.as_str());
                    let text = params["input"][0]["text"].as_str().unwrap();
                    if text == "quota" {
                        send(json!({"id":id,"result":{"turn":{"id":turn}}}));
                        send(json!({"method":"turn/completed","params":{"threadId":tid,"turn":{
                            "id":turn,"status":"failed","error":{"codexErrorInfo":"usageLimitExceeded","message":"usage reached"}
                        }}}));
                        continue;
                    }
                    if text == "crash" {
                        return Ok(());
                    }
                    if text == "hello" || text == "again" {
                        ensure!(params["model"] == "fixture");
                        ensure!(params["effort"] == if text == "hello" { "high" } else { "low" });
                    }
                    let answer = if text == "account" {
                        fixture_account_id().unwrap_or_else(|| "system".into())
                    } else if text == "pid" {
                        std::process::id().to_string()
                    } else if *continued {
                        "continued".into()
                    } else {
                        "first".into()
                    };
                    *continued = true;
                    if text == "override" {
                        for method in ["item/started", "item/completed"] {
                            send(json!({"method":method, "params":{"threadId":tid, "turnId":turn,
                                "item":{"id":"check","type":"commandExecution","command":if method=="item/started" {Some("npm test -- --runInBand")} else {None}, "aggregatedOutput":"private",
                                    "status":"completed","exitCode":1}}}));
                        }
                    }
                    if text != "wait" {
                        // A legal early notification must survive RPC response routing.
                        send(
                            json!({"method":"item/agentMessage/delta","params":{"threadId":tid,"turnId":turn,"itemId":"one","delta":answer}}),
                        );
                    }
                    send(json!({"id":id,"result":{"turn":{"id":turn}}}));
                    if text == "override" {
                        send(json!({"method":"item/completed","params":{"threadId":tid,"turnId":turn,
                            "item":{"id":"one","type":"agentMessage","phase":"final_answer","text":answer}}}));
                    }
                    if text == "wait" {
                        continue;
                    }
                }
                send(
                    json!({"method":"turn/completed","params":{"threadId":tid,"turn":{"id":turn,"status":"completed"}}}),
                );
            }
            _ => anyhow::bail!("unexpected RPC"),
        }
    }
}
fn fake_claude(args: &[String]) -> Result<()> {
    ensure!(args.windows(2).any(|a| a == ["--permission-mode", "dontAsk"]));
    ensure!(args.windows(2).any(|a| a == ["--tools", "Read,Glob,Grep"]));
    if args.iter().any(|a| a == "--input-format") {
        ensure!(receive()?["request"]["subtype"] == "initialize");
        send(
            json!({"type":"control_response","response":{"request_id":"models","response":{"models":[{"value":"fixture","supportedEffortLevels":["low","high"]}]}}}),
        );
        return Ok(());
    }
    let mut text = String::new();
    std::io::stdin().read_to_string(&mut text)?;
    if text == "hello" || text == "again" {
        ensure!(args.windows(2).any(|a| a == ["--model", "fixture"]));
        ensure!(
            args.windows(2)
                .any(|a| a == ["--effort", if text == "hello" { "high" } else { "low" }])
        );
    }
    let i = args
        .iter()
        .position(|v| v == "--session-id" || v == "--resume")
        .unwrap();
    let id = &args[i + 1];
    let answer = if args[i] == "--resume" {
        "continued"
    } else {
        "first"
    };
    send(json!({"type":"system","subtype":"init","session_id":id,"model":"fixture"}));
    if text == "override" {
        send(json!({"type":"assistant","message":{"content":[
            {"type":"tool_use","id":"check","name":"Read","input":{"file_path":"/private/报告.xlsx"}}]}}));
        send(json!({"type":"user","message":{"content":[
            {"type":"tool_result","tool_use_id":"check","is_error":true,"content":"private"}]}}));
    }
    if text == "wait" {
        std::thread::sleep(Duration::from_secs(60));
    }
    send(
        json!({"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":answer}}}),
    );
    send(
        json!({"type":"assistant","message":{"content":[{"type":"text","text":answer},{"type":"thinking","thinking":"private"}]}}),
    );
    send(json!({"type":"result","session_id":id,"subtype":"success","result":answer}));
    Ok(())
}
fn code(e: anyhow::Error) -> String {
    e.downcast::<RemoteError>().unwrap().code
}
async fn consume(chat: &Chat<'_>, id: uuid::Uuid, after: u64, expected: &str) -> Result<String> {
    let mut feed = chat.subscribe(None).await?;
    let result = stream_body(&mut feed, id, expected).await?;
    assert!(chat.status().await?.last_seq > after);
    Ok(result)
}
async fn stream_body(
    stream: &mut aidesk_runtime::AiSubscription,
    id: uuid::Uuid,
    end: &str,
) -> Result<String> {
    let mut body = std::collections::BTreeMap::new();
    loop {
        let msg = tokio::time::timeout(Duration::from_secs(8), stream.next()).await??;
        if msg.reset {
            body.clear()
        }
        for x in msg.items {
            if x["turn_id"] == id.to_string() && x["type"] == "assistant_message" {
                body.insert(
                    x["order"].as_u64().unwrap(),
                    x["content"]["text"].as_str().unwrap().to_owned(),
                );
            }
        }
        for t in msg.turns {
            if t["turn_id"] == id.to_string()
                && !matches!(
                    t["state"].as_str(),
                    Some("starting" | "running" | "cancelling")
                )
            {
                assert_eq!(t["state"], &end[5..]);
                return Ok(body.into_values().collect());
            }
        }
    }
}
async fn exercise() -> Result<()> {
    let dir = tempfile::tempdir()?;
    // Both isolated Hosts run in this process. Capture structured events from
    // their independent tasks, including the forwarding and serving sides.
    let log = tempfile::NamedTempFile::new()?;
    tracing_subscriber::fmt()
        .json()
        .with_env_filter("off,aidesk_runtime=info,aidesk_agent=info")
        .with_writer(std::sync::Mutex::new(log.reopen()?))
        .init();
    let target = dir.path().join("host");
    let root = dir.path().join("普通 目录");
    fs::create_dir(&root)?;
    let host = Host::start_runtime_host(common::service(&target).await?, HostStartupOptions::load_defaults()?).await?;
    let client = RuntimeClient::connect_to_local_host(Some(&target)).await?;
    let projects = client.projects(None);
    let p = projects.open(root.to_str().unwrap()).await?;
    let ai = client.ai(None);
    assert!(
        ai.providers()
            .await?
            .iter()
            .all(|p| p.version.as_deref() == Some("1.0"))
    );
    let second_root = dir.path().join("second");
    fs::create_dir(&second_root)?;
    let p2 = projects.open(second_root.to_str().unwrap()).await?;
    let sa = projects.create_session(&p.id, None).await?;
    let sb = projects.create_session(&p2.id, None).await?;
    let a = ai.session(&p.id, &sa.id);
    let b = ai.session(&p2.id, &sb.id);
    let mut first = a.subscribe(None).await?;
    let mut second = b.subscribe(None).await?;
    let viewer = RuntimeClient::connect_to_local_host(Some(&target)).await?;
    let mut mirror = viewer
        .ai(None)
        .session(&p.id, &sa.id)
        .subscribe(None)
        .await?;
    let (ra, rb) = tokio::join!(
        a.send("pid", SendOptions::new(Provider::Codex)),
        b.send("pid", SendOptions::new(Provider::Codex))
    );
    let (ta, tb) = (ra?, rb?);
    let pid = stream_body(&mut first, ta.turn_id, "turn.completed").await?;
    assert!(!pid.is_empty());
    assert_eq!(
        pid,
        stream_body(&mut second, tb.turn_id, "turn.completed").await?
    );
    assert_eq!(
        pid,
        stream_body(&mut mirror, ta.turn_id, "turn.completed").await?
    );
    mirror.unsubscribe().await?;
    assert_eq!(
        code(a.subscribe(Some("bad".into())).await.err().unwrap()),
        "invalid_cursor"
    );
    b.configure(ConfigPatch {
        model: Some(Some("fixture".into())),
        reasoning_effort: None,
    })
    .await?;
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if second.next().await?.status.model.as_deref() == Some("fixture") {
                return Ok::<(), anyhow::Error>(());
            }
        }
    })
    .await??;
    // A slow subscriber receives coalesced items even for a long journal.
    let slow_session = projects.create_session(&p.id, None).await?;
    let slow_chat = ai.session(&p.id, &slow_session.id);
    let slow_turn = uuid::Uuid::new_v4();
    let mut history = String::new();
    for seq in 1..=320 {
        let kind = match seq {
            1 => "turn.accepted",
            320 => "turn.completed",
            _ => "assistant.delta",
        };
        let event = json!({"seq":seq,"turn_id":slow_turn,"ts":5,"v":1,"type":kind,"text":"x"});
        history.push_str(&format!("{event}\n"));
    }
    fs::write(
        root.join(format!(".ai/sessions/{}.jsonl", slow_session.id)),
        history,
    )?;
    let mut slow = slow_chat.subscribe(None).await?;
    let hold = a.send("wait", SendOptions::default()).await?;
    while first.next().await?.status.state != "running" {}
    for _ in 0..10 {
        let t = b.send("pid", SendOptions::default()).await?;
        assert_eq!(
            pid,
            stream_body(&mut second, t.turn_id, "turn.completed").await?
        );
    }
    assert_eq!(
        stream_body(&mut slow, slow_turn, "turn.completed").await?,
        "x".repeat(318)
    );
    drop(slow);
    let other_hold = b.send("wait", SendOptions::default()).await?;
    while second.next().await?.status.state != "running" {}
    a.cancel(&hold.turn_id).await?;
    stream_body(&mut first, hold.turn_id, "turn.cancelled").await?;
    assert_eq!(b.status().await?.active_turn_id, Some(other_hold.turn_id));
    b.cancel(&other_hold.turn_id).await?;
    stream_body(&mut second, other_hold.turn_id, "turn.cancelled").await?;
    let cursor = b.history(json!({})).await?["sync_cursor"]
        .as_str()
        .map(String::from);
    drop(second);
    let crash = b.send("crash", SendOptions::default()).await?;
    let mut replay = b.subscribe(cursor).await?;
    stream_body(&mut replay, crash.turn_id, "turn.failed").await?;
    let recovered = b.send("pid", SendOptions::default()).await?;
    assert_ne!(
        pid,
        stream_body(&mut replay, recovered.turn_id, "turn.completed").await?
    );
    let quota = b.send("quota", SendOptions::default()).await?;
    stream_body(&mut replay, quota.turn_id, "turn.failed").await?;
    let detail = b.history(json!({"turn_id":quota.turn_id})).await?;
    assert_eq!(detail["turns"][0]["error_code"], "usage_limit_exceeded");
    // Keep this subscription alive across a Host restart and IPC token change.
    drop(first);
    let mut sessions = Vec::new();
    for kind in [Provider::Codex, Provider::ClaudeCode] {
        let s = projects.create_session(&p.id, None).await?;
        let chat = ai.session(&p.id, &s.id);
        assert_eq!(chat.status().await?.state, "idle");
        let list = ai.models(kind, false).await?;
        assert_eq!(list.source, "provider");
        assert!(!list.cached);
        assert_eq!(list.models[0].reasoning_efforts, ["low", "high"]);
        if kind == Provider::Codex {
            assert_eq!(list.models.len(), 2);
        }
        assert!(ai.models(kind, false).await?.cached);
        assert!(!ai.models(kind, true).await?.cached);
        chat.configure(ConfigPatch {
            model: Some(Some("fixture".into())),
            reasoning_effort: Some(Some("high".into())),
        })
        .await?;
        let opts = SendOptions::new(kind);
        let first = chat.send("hello", opts.clone()).await?;
        chat.configure(ConfigPatch {
            model: None,
            reasoning_effort: Some(Some("low".into())),
        })
        .await?;
        assert_eq!(
            projects.get_session(&p.id, &s.id).await?.model.as_deref(),
            Some("fixture")
        );
        let mut conflict = opts.clone();
        conflict.reasoning_effort = Some("low".into());
        assert_eq!(
            code(chat.send("hello", conflict).await.unwrap_err()),
            "conflict"
        );
        assert_eq!(
            chat.send("hello", opts.clone()).await?.turn_id,
            first.turn_id
        );
        assert_eq!(
            code(chat.send("conflict", opts).await.unwrap_err()),
            "conflict"
        );
        assert_eq!(
            consume(&chat, first.turn_id, 0, "turn.completed").await?,
            "first"
        );
        assert_eq!(chat.status().await?.provider, Some(kind));
        assert_eq!(
            code(chat.history(json!({"limit":51})).await.unwrap_err()),
            "invalid_params"
        );
        let invalid = ConfigPatch {
            model: None,
            reasoning_effort: Some(Some("bogus".into())),
        };
        assert_eq!(
            code(chat.configure(invalid).await.unwrap_err()),
            "invalid_params"
        );
        let cursor = chat.status().await?.last_seq;
        let temporary = SendOptions {
            reasoning_effort: Some("high".into()),
            ..Default::default()
        };
        let turn = chat.send("override", temporary).await?;
        consume(&chat, turn.turn_id, cursor, "turn.completed").await?;
        let page = chat.history(json!({"turn_id":turn.turn_id})).await?;
        assert_eq!(page["turns"][0]["reasoning_effort"], "high");
        let completed = &page["turns"][0];
        assert_eq!(completed["state"], "completed");
        assert_eq!(completed["activity"]["failed"], 1);
        assert_eq!(completed["activity"]["total"], 1);
        assert_eq!(completed["items"][1]["state"], "failed");
        if kind == Provider::Codex {
            assert_eq!(completed["items"][1]["content"]["command"], "npm test -- --runInBand");
            assert_eq!(completed["items"][1]["content"]["exit_code"], 1);
            assert_eq!(completed["items"][1]["content"]["action"], "test");
            assert_eq!(completed["items"][2]["content"]["phase"], "final_answer");
        } else {
            assert_eq!(completed["items"][1]["content"]["action"], "read");
            assert_eq!(completed["items"][1]["content"]["label"], "报告.xlsx");
        }
        let outline = chat.outline(json!({"limit":1})).await?;
        let entry = &outline["turns"][0];
        assert_eq!(entry["question"], "override");
        assert_eq!(entry["failed"], 1);
        assert_eq!(entry["turn_id"], completed["turn_id"]);
        assert!(entry["answer_preview"].as_str().is_some_and(|v| !v.is_empty()));
        assert!(entry.get("items").is_none());
        let before = &outline["page"]["before_cursor"];
        let previous = chat.outline(json!({"limit":1,"before":before})).await?;
        assert_eq!(previous["turns"][0]["turn_no"].as_u64().unwrap()+1,outline["total"]);
        let next=chat.outline(json!({"after":previous["page"]["after_cursor"]})).await?;
        assert_eq!(next["turns"][0],*entry);
        assert!(chat.history(json!({"before":before})).await.is_err());
        assert!(chat.outline(json!({"before":before,"after":before})).await.is_err());
        let partial = chat.history(json!({"turn_id":turn.turn_id,"item_limit":1})).await?;
        assert_eq!(partial["turns"][0]["activity"], completed["activity"]);
        assert_eq!(partial["turns"][0]["prompt_preview"], "override");
        assert_eq!(
            chat.status().await?.reasoning_effort.as_deref(),
            Some("low")
        );
        let other = if kind == Provider::Codex {
            Provider::ClaudeCode
        } else {
            Provider::Codex
        };
        assert_eq!(
            code(
                chat.send("wrong", SendOptions::new(other))
                    .await
                    .unwrap_err()
            ),
            "provider_mismatch"
        );
        let file = root.join(format!(".ai/sessions/{}.jsonl", s.id));
        let history = fs::read_to_string(&file)?;
        assert!(!history.contains("private") && !history.contains("native"));
        sessions.push((s.id, kind));
    }
    host.shutdown_runtime_host().await?;
    let host = Host::start_runtime_host(common::service(&target).await?, HostStartupOptions::load_defaults()?).await?;
    let client = RuntimeClient::connect_to_local_host(Some(&target)).await?;
    let ai = client.ai(None);
    let after_restart = ai
        .session(&p2.id, &sb.id)
        .send("pid", SendOptions::default())
        .await?;
    let body = stream_body(&mut replay, after_restart.turn_id, "turn.completed").await?;
    assert!(!body.is_empty());
    drop(replay);
    for (id, kind) in &sessions {
        let chat = ai.session(&p.id, id);
        let cursor = chat.status().await?.last_seq;
        assert_eq!(
            chat.status().await?.reasoning_effort.as_deref(),
            Some("low")
        );
        let next = chat.send("again", SendOptions::default()).await?;
        assert_eq!(
            consume(&chat, next.turn_id, cursor, "turn.completed").await?,
            "continued"
        );
        let cursor = chat.status().await?.last_seq;
        let waiting = chat.send("wait", SendOptions::default()).await?;
        while chat.status().await?.state == "starting" {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(
            code(chat.send("busy", SendOptions::default()).await.unwrap_err()),
            "busy"
        );
        assert_eq!(
            code(client.projects(None).remove(&p.id).await.unwrap_err()),
            "busy"
        );
        assert_eq!(
            code(
                client
                    .projects(None)
                    .remove_session(&p.id, id)
                    .await
                    .unwrap_err()
            ),
            "busy"
        );
        assert_eq!(chat.cancel(&next.turn_id).await?.state, "completed");
        chat.cancel(&waiting.turn_id).await?;
        consume(&chat, waiting.turn_id, cursor, "turn.cancelled").await?;
        if *kind == Provider::Codex {
            assert!(root.join("interrupted").exists());
        }
    }
    let cli = Command::new(env!("CARGO_BIN_EXE_aidesk-runtime"))
        .arg("--data-dir")
        .arg(&target)
        .args(["ai", "status", &p.id, &sessions[0].0])
        .output()?;
    assert!(cli.status.success(), "{:?}", cli.stderr);
    assert_eq!(
        serde_json::from_slice::<Value>(&cli.stdout)?["state"],
        "cancelled"
    );
    let output = Command::new(env!("CARGO_BIN_EXE_aidesk-runtime"))
        .arg("--data-dir")
        .arg(&target)
        .args(["ai", "models", "--provider", "codex", "--refresh"])
        .output()?;
    assert!(output.status.success());
    assert_eq!(
        serde_json::from_slice::<Value>(&output.stdout)?["models"][0]["id"],
        "fixture"
    );
    let projects = client.projects(None);
    let extra = projects.create_session(&p.id, None).await?;
    let output = Command::new(env!("CARGO_BIN_EXE_aidesk-runtime"))
        .arg("--data-dir")
        .arg(&target)
        .args([
            "ai",
            "configure",
            &p.id,
            &extra.id,
            "--model",
            "fixture",
            "--reasoning-effort",
            "high",
        ])
        .output()?;
    assert!(output.status.success());
    let extra_chat = ai.session(&p.id, &extra.id);
    assert_eq!(
        extra_chat.status().await?.reasoning_effort.as_deref(),
        Some("high")
    );
    let switched = extra_chat
        .configure(ConfigPatch {
            model: Some(Some("other".into())),
            reasoning_effort: None,
        })
        .await?;
    assert_eq!(switched.reasoning_effort, None);
    let broken = projects.create_session(&p.id, None).await?;
    let path = root.join(format!(".ai/sessions/{}.jsonl", broken.id));
    fs::write(&path, b"not-json\n")?;
    assert_eq!(
        code(ai.session(&p.id, &broken.id).status().await.unwrap_err()),
        "transcript_error"
    );
    assert_eq!(fs::read(&path)?, b"not-json\n");
    let repair = projects.create_session(&p.id, None).await?;
    let path = root.join(format!(".ai/sessions/{}.jsonl", repair.id));
    let lost = uuid::Uuid::new_v4();
    let accepted = json!({"v":1,"ts":42,"type":"turn.accepted","seq":1,"turn_id":lost,"provider":"codex","text":"before crash"});
    fs::write(&path, format!("{accepted}\n{{\"incomplete\""))?;
    let repair_chat = ai.session(&p.id, &repair.id);
    let status = repair_chat.status().await?;
    assert_eq!(status.state, "interrupted");
    assert_eq!(status.last_seq, 2);
    assert_eq!(
        repair_chat.history(json!({"turn_id":lost})).await?["turns"][0]["state"],
        "interrupted"
    );
    assert!(
        fs::read_dir(path.parent().unwrap())?
            .flatten()
            .any(|e| e.path().extension().is_some_and(|x| x == "partial"))
    );
    exercise_accounts(&client, &p.id, &target).await.context("multi-account exercise")?;
    let waiting = ai
        .session(&p.id, &sessions[1].0)
        .send("wait", SendOptions::default())
        .await?;
    host.shutdown_runtime_host().await?;
    let service = common::service(&target).await?;
    let identity = service.local_device_info();
    let (controller, http) =
        pairing::controller_with_target(&dir.path().join("controller"), &identity).await?;
    let cid = controller.local_device_info();
    let controller = Host::start_runtime_host(controller, HostStartupOptions::load_defaults()?).await?;
    let remote = RuntimeClient::connect_to_local_host(cid.key_path.parent()).await?;
    let (host, account) = pairing::member_host(&target, &cid).await?;
    let local = RuntimeClient::connect_to_local_host(Some(&target)).await?;
    let stopped = local
        .ai(None)
        .session(&p.id, &sessions[1].0)
        .status()
        .await?;
    assert_eq!(stopped.last_turn_id, Some(waiting.turn_id));
    assert_eq!(stopped.state, "cancelled");
    pairing::pair(&cid, &identity).await?;
    let ai = remote
        .ai(Some(pairing::CODE))
        .expect_endpoint(&identity.endpoint_id);
    let chat = ai.session(&p.id, &sessions[0].0);
    let cursor = chat.status().await?.last_seq;
    assert!(!ai.models(Provider::Codex, false).await?.cached);
    let usage = ai.usage(Provider::Codex).await?;
    assert_eq!(usage.account.as_deref(), Some("t***@example.org"));
    assert_eq!(usage.limits[0].windows[1].duration_minutes, Some(10080));
    assert_eq!(usage.limits[0].windows[0].resets_at, Some(1_900_000_000_000));
    assert_eq!(usage.ordinary_usage_allowed, Some(false));
    assert_eq!(code(ai.usage(Provider::ClaudeCode).await.unwrap_err()), "usage_unsupported");
    assert!(!ai.models(Provider::ClaudeCode, false).await?.cached);
    let config = chat
        .configure(ConfigPatch {
            model: None,
            reasoning_effort: Some(None),
        })
        .await?;
    assert_eq!(config.model.as_deref(), Some("fixture"));
    assert_eq!(config.reasoning_effort, None);
    let mut remote_feed = chat.subscribe(None).await?;
    let wrong = remote
        .ai(Some(pairing::CODE))
        .expect_endpoint(&cid.endpoint_id);
    assert_eq!(
        code(
            wrong
                .session(&p.id, &sessions[0].0)
                .subscribe(None)
                .await
                .err()
                .unwrap()
        ),
        "conflict"
    );
    let turn = chat.send("remote", SendOptions::default()).await?;
    assert_eq!(
        stream_body(&mut remote_feed, turn.turn_id, "turn.completed").await?,
        "continued"
    );
    assert_eq!(
        consume(&chat, turn.turn_id, cursor, "turn.completed").await?,
        "continued"
    );
    let claude = ai.session(&p.id, &sessions[1].0);
    let cursor = claude.status().await?.last_seq;
    let turn = claude.send("remote", SendOptions::default()).await?;
    assert_eq!(
        consume(&claude, turn.turn_id, cursor, "turn.completed").await?,
        "continued"
    );
    // 同一个真实 QUIC 流中，目录故障保留原订阅，但不允许提交新请求。
    let mut live = chat.subscribe(None).await?;
    live.next().await?;
    let outage = target.join("directory-unavailable");
    fs::write(&outage, "")?;
    assert!(local.list_devices().await.is_err());
    assert_eq!(code(chat.status().await.unwrap_err()), "forbidden");
    local.ai(None).session(&p.id, &sessions[0].0).configure(ConfigPatch {
        model: Some(Some("during-outage".into())),
        reasoning_effort: None,
    }).await?;
    let event = tokio::time::timeout(Duration::from_secs(5), live.next()).await??;
    assert_eq!(event.status.model.as_deref(), Some("during-outage"));
    fs::remove_file(outage)?;
    local.list_devices().await?;
    assert_eq!(chat.status().await?.model.as_deref(), Some("during-outage"));
    drop(live);
    // A subscription opened before logout must not deliver later local changes.
    let mut feed = chat.subscribe(None).await?;
    feed.next().await?;
    local.logout().await?;
    local
        .ai(None)
        .session(&p.id, &sessions[0].0)
        .configure(ConfigPatch {
            model: Some(Some("after-logout".into())),
            reasoning_effort: None,
        })
        .await?;
    let err = tokio::time::timeout(Duration::from_secs(8), feed.next())
        .await?
        .err()
        .expect("revoked stream received an event");
    assert_eq!(code(err), "forbidden");
    host.shutdown_runtime_host().await?;
    controller.shutdown_runtime_host().await?;
    account.abort();
    http.abort();
    let text = fs::read_to_string(log.path())?;
    for private in [
        &identity.endpoint_id,
        &cid.endpoint_id,
        &p.id,
        &sessions[0].0,
    ] {
        assert!(!text.contains(private.as_str()));
    }
    assert!(!text.contains("continued"));
    let events = text
        .lines()
        .map(serde_json::from_str::<Value>)
        .collect::<Result<Vec<_>, _>>()?;
    let replies: Vec<_> = events
        .iter()
        .filter(|e| {
            e["fields"]["message"] == "turn.first_response"
                && e["span"]["turn_id"] == json!(turn.turn_id)
        })
        .collect();
    assert_eq!(replies.len(), 1);
    let spans = &replies[0]["spans"];
    assert_eq!(spans[0]["name"], "ai.peer");
    assert!(spans[1]["request_id"].is_string());
    let connection = spans[0]["connection_id"].as_str().unwrap();
    assert!(
        events
            .iter()
            .any(|e| e["fields"]["message"] == "ai.remote_connected"
                && e["span"]["connection_id"] == connection)
    );
    Ok(())
}
async fn wait_login(ai: &aidesk_runtime::AiClient<'_>, id: &str, expected: &str) -> Result<Value> {
    tokio::time::timeout(Duration::from_secs(8), async {
        loop {
            let state = ai.account_request("login.get", json!({"login_id":id})).await?;
            if state["state"] == expected {
                return Ok(state);
            }
            if state["state"] == "failed" && expected != "failed" {
                anyhow::bail!("login failed: {state}");
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await?
}
async fn exercise_accounts(client: &RuntimeClient, project: &str, data_dir: &std::path::Path) -> Result<()> {
    use aidesk_types::{AccountSelection, AiConfig};
    let ai = client.ai(None);
    let mut accounts = Vec::new();
    for auto_add in [true, false] {
        let op = uuid::Uuid::new_v4();
        let params = json!({"operation_id":op,"device_code":!auto_add,"auto_add":auto_add});
        let task = ai.account_request("login.start", params.clone()).await?;
        assert_eq!(ai.account_request("login.start", params).await?["login_id"], task["login_id"]);
        let id = task["login_id"].as_str().unwrap();
        if !auto_add {
            wait_login(&ai, id, "waiting_confirmation").await?;
            ai.account_request("login.confirm", json!({"login_id":id})).await?;
        }
        wait_login(&ai, id, "completed").await?;
        accounts.push(task["account_id"].as_str().unwrap().to_owned());
    }
    let selections: Vec<_> = accounts.iter().map(|id| AccountSelection::Managed { account_id: id.clone() }).collect();
    let config = AiConfig { model: None, reasoning_effort: None };
    let one = ai.create_session(project, Provider::Codex, &selections[0], &config).await?;
    let two = ai.create_session(project, Provider::Codex, &selections[1], &config).await?;
    let sid1 = one["session_id"].as_str().unwrap();
    let sid2 = two["session_id"].as_str().unwrap();
    let a = ai.session(project, sid1);
    let b = ai.session(project, sid2);
    let (x, y) = tokio::try_join!(a.send("account", SendOptions::default()), b.send("account", SendOptions::default()))?;
    let (answer_a, answer_b) = tokio::try_join!(consume(&a, x.turn_id, 0, "turn.completed"), consume(&b, y.turn_id, 0, "turn.completed"))?;
    assert_eq!(answer_a, accounts[0]);
    assert_eq!(answer_b, accounts[1]);
    assert_eq!(a.history(json!({"turn_id":x.turn_id})).await?["turns"][0]["account"], json!(selections[0]));
    assert_eq!(code(a.configure_account(&selections[1]).await.unwrap_err()), "account_locked");
    ai.account_request("default.set", json!({"account":selections[1]})).await?;
    let next = a.send("account", SendOptions::default()).await?;
    assert_eq!(consume(&a, next.turn_id, 0, "turn.completed").await?, accounts[0]);
    let hold = b.send("wait", SendOptions::default()).await?;
    assert_eq!(code(ai.account_request("logout", json!({"account_id":accounts[1]})).await.unwrap_err()), "busy");
    b.cancel(&hold.turn_id).await?;
    consume(&b, hold.turn_id, 0, "turn.cancelled").await?;
    let dir = data_dir.join("provider-accounts/codex").join(&accounts[0]);
    let auth = fs::read(dir.join("home/auth.json"))?;
    fs::write(dir.join("fixture-login-mode"), "mismatch")?;
    let reauth = ai.account_request("login.start", json!({"operation_id":uuid::Uuid::new_v4(),"account_id":accounts[0]})).await?;
    let failed = wait_login(&ai, reauth["login_id"].as_str().unwrap(), "failed").await?;
    assert_eq!(failed["error_code"], "account_identity_mismatch");
    assert_eq!(fs::read(dir.join("home/auth.json"))?, auth);
    fs::write(dir.join("fixture-login-mode"), "wait")?;
    let task = ai.account_request("login.start", json!({"operation_id":uuid::Uuid::new_v4(),"account_id":accounts[0],"device_code":true})).await?;
    let login_id = task["login_id"].as_str().unwrap();
    wait_login(&ai, login_id, "waiting_authorization").await?;
    ai.account_request("login.cancel", json!({"login_id":login_id})).await?;
    wait_login(&ai, login_id, "cancelled").await?;
    assert_eq!(fs::read(dir.join("home/auth.json"))?, auth);
    for id in accounts {
        ai.account_request("remove", json!({"account_id":id})).await?;
    }
    assert_eq!(code(a.send("account", SendOptions::default()).await.unwrap_err()), "account_deleted");
    assert_eq!(ai.account_request("list", json!({})).await?["default_account"], json!({"kind":"system"}));
    Ok(())
}
