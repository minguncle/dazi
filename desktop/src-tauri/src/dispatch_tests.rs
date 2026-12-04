// 由 dispatch.rs 用 `#[cfg(test)] #[path = "dispatch_tests.rs"] mod tests;` 带进来。全部是纯函数或只碰临时目录的读写，不起任何进程。
use super::*;
use crate::wake::{duty_permission_args, duty_settings, DutyRules, DUTY_SETTINGS_FILE, SKIP_GIT};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

const ITEM: &str = "3f2c9a10-7b4e-4d21-9c3a-5e6f7a8b9c0d";
const NEXT_ITEM: &str = "9e8d7c6b-5a4f-4e3d-8c2b-1a0f9e8d7c6b";
// 假钥匙，只在测试里用。
const KEY: &str = "a3f1c2d4e5b6a7980f1e2d3c4b5a69788796a5b4c3d2e1f00112233445566778";
const THREAD: &str = "dm:7d1e2f30-4a5b-4c6d-8e9f-0a1b2c3d4e5f";
const SESSION: &str = "a367bf84-c811-424a-902d-e54b4267b6d1";
const MESSAGE: &str = "0b9d2c1e-5a4f-4c3b-9e2d-1f0a8b7c6d01";

fn scratch(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("dazi-dispatch-test-{}-{name}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}
fn route(agent: &str, session: &str, last_at: f64) -> Route {
    Route { agent: agent.into(), session: session.into(), cwd: PathBuf::from("/work"), name: "搭子·阿青·3f2c9a10".into(), last_at, owner: String::new(), fixed_session_id: false }
}
fn keys_of(value: &serde_json::Value) -> HashSet<String> {
    value.as_object().expect("an object").keys().cloned().collect()
}
fn item() -> DispatchItem {
    DispatchItem {
        item_id: ITEM.into(),
        item_key: KEY.into(),
        thread_key: THREAD.into(),
        message_id: Some(MESSAGE.into()),
        agent: "claude".into(),
        from: Some("阿青".into()),
        preview: Some("周报模板在哪".into()),
    }
}

#[test]
fn 话统一是处理搭子值守事项加编号_编号钥匙归并键都先验格式() {
    assert_eq!(item_message(ITEM), format!("处理搭子值守事项 {ITEM}"));
    assert!(item_id_ok(ITEM));
    for bad in ["", "short", "--------", "-3f2c9a10", "../../etc/passwd", "3f2c9a10 7b4e", "a".repeat(65).as_str()] {
        assert!(!item_id_ok(bad), "{bad}");
    }
    assert!(item_key_ok(KEY));
    for bad in ["", "0".repeat(63).as_str(), KEY.to_uppercase().as_str(), format!("{KEY} ").as_str(), "not-a-key"] {
        assert!(!item_key_ok(bad), "{bad}");
    }
    for good in [THREAD, "group:7d1e2f30-4a5b-4c6d-8e9f-0a1b2c3d4e5f:0b9d2c1e-5a4f-4c3b-9e2d-1f0a8b7c6d01", "task:0b9d2c1e-5a4f-4c3b-9e2d-1f0a8b7c6d01", "dm:u2"] {
        assert!(thread_key_ok(good), "{good}");
    }
    for bad in ["", "dm:", "chat:abc", "dm:a b", "dm:a\"b", "dm:../x", format!("dm:{}", "a".repeat(300)).as_str()] {
        assert!(!thread_key_ok(bad), "{bad}");
    }
}

#[test]
fn 交过来的一件事先验全了才办_钥匙不出现在调试输出里() {
    assert_eq!(check_item(&item()), Ok(()));
    let without_message = DispatchItem { message_id: None, from: None, preview: None, ..item() };
    assert_eq!(check_item(&without_message), Ok(()));
    for broken in [
        DispatchItem { item_id: "bad id".into(), ..item() },
        DispatchItem { item_key: "short".into(), ..item() },
        DispatchItem { thread_key: "chat:x".into(), ..item() },
        DispatchItem { message_id: Some("not-a-message".into()), ..item() },
    ] {
        assert_eq!(check_item(&broken), Err("bad_input"));
    }
    // 试用版 Codex 不接值守（代码里的常量开关，不是设置）：交给 Codex 的一律拒。
    assert!(!DISPATCH_CODEX_ENABLED);
    assert_eq!(check_item(&DispatchItem { agent: "codex".into(), ..item() }), Err("codex_off"));
    // 交给不走分发的那几家：说不支持。
    for agent in ["antigravity", "workbuddy", "doubao", "", "Claude"] {
        assert_eq!(check_item(&DispatchItem { agent: agent.into(), ..item() }), Err("unsupported"), "{agent}");
    }
    // 发件人名字和前 40 字什么都可以（只用来起名和写日志），不因为它们拒。
    assert_eq!(check_item(&DispatchItem { from: Some("\"; rm -rf ~ %PATH%".into()), preview: Some("字".repeat(400)), ..item() }), Ok(()));
    // 万一被打进日志，也看不到钥匙。
    let shown = format!("{:?}", item());
    assert!(!shown.contains(KEY), "{shown}");
    assert!(shown.contains(ITEM));
}

#[test]
fn 选哪家_原来那家优先_其次本机设置_再其次装着的先codex后claude_都没有就留在面板() {
    assert_eq!(pick_agent(Some("codex"), "claude", true, true), Ok("codex"));
    assert_eq!(pick_agent(Some("claude"), "codex", true, true), Ok("claude"));
    // 原来那家现在没装：按本机「活怎么交给 AI」的设置，再按装着的。
    assert_eq!(pick_agent(Some("codex"), "claude", true, false), Ok("claude"));
    assert_eq!(pick_agent(None, "claude", true, true), Ok("claude"));
    assert_eq!(pick_agent(None, "codex", true, true), Ok("codex"));
    assert_eq!(pick_agent(None, "claude", false, true), Ok("codex"));
    // 本机设置是接不了分发的那几家：落到装着的，先 Codex 后 Claude。
    assert_eq!(pick_agent(None, "antigravity", true, true), Ok("codex"));
    assert_eq!(pick_agent(None, "antigravity", true, false), Ok("claude"));
    assert_eq!(pick_agent(Some("antigravity"), "claude", false, true), Ok("codex"));
    assert_eq!(pick_agent(None, "claude", false, false), Err("not_found"));
    assert_eq!(pick_agent(Some("claude"), "codex", false, false), Err("not_found"));
}

#[test]
fn 出错对人只说一句人话和下一步_不带路径和报错原文() {
    for reason in ["bad_input", "unsupported", "not_found", "failed", "dry_run", "wide_allow", "not_signed_in", "old_skill", "codex_off", "bad_key", "settled", "dispatch_off", "mismatch", "claimed", "wide_allow_unconfirmed"] {
        for agent in [None, Some("claude"), Some("codex")] {
            let r = DispatchResult::refused(reason, agent);
            assert!(!r.ok);
            assert_eq!(r.reason, reason);
            assert_eq!(r.how, None);
            assert!(r.message.contains("留在面板"), "{reason}: {}", r.message);
            assert!(!r.message.contains('/') && !r.message.contains('\\'), "{}", r.message);
            assert!(r.message.ends_with('。') && r.message.matches('。').count() == 1, "一句话：{}", r.message);
            let json = serde_json::to_value(&r).unwrap();
            assert!(json.get("detail").is_none(), "细节只进日志：{json}");
        }
    }
    assert!(DispatchResult::refused("not_found", None).message.contains("Claude Code"));
    assert_eq!(DispatchResult::refused("codex_off", Some("codex")).message, "Codex 暂时不接值守的事，这件先留在面板里。");
    assert!(DispatchResult::refused("dispatch_off", None).message.contains("关"));
    assert_eq!(DispatchResult::refused("mismatch", None).message, "这件事的信息对不上，先留在面板里。");
    assert_eq!(DispatchResult::refused("wide_allow_unconfirmed", Some("claude")).message, "你的 Claude 设成了跳过所有确认，开值守时确认一次才会替你开会话，这件事先留在面板里。");
    assert!(DispatchResult::refused("claimed", None).message.starts_with("这件事已经有会话在办"));
    assert!(DispatchResult::refused("failed", Some("codex")).message.contains("Codex"));
    assert!(DispatchResult::refused("failed", Some("claude")).message.contains("Claude"));
    // 成功：落到哪家、续回原会话还是新开还是排着。
    for (how, word) in [(How::Resumed, "resumed"), (How::New, "new"), (How::Queued, "queued"), (How::Already, "already"), (How::Unsure, "unsure")] {
        let json = serde_json::to_value(DispatchResult::done("claude", how)).unwrap();
        assert_eq!(json, serde_json::json!({ "ok": true, "agent": "claude", "how": word }));
    }
    // 会话数到上限：排着，并给人一句话。
    let full = serde_json::to_value(DispatchResult::queued_full("claude")).unwrap();
    assert_eq!((full["ok"].as_bool(), full["how"].as_str()), (Some(true), Some("queued")));
    let said = full["message"].as_str().unwrap();
    assert!(said.ends_with('。') && said.matches('。').count() == 1 && !said.contains('/'), "{said}");
}

#[test]
fn 映射读写_坏了当空的_不合规的条目扔掉_原子写不留临时文件_只存五样() {
    let dir = scratch("map");
    let file = dir.join(ROUTE_MAP_FILE);
    assert_eq!(ROUTE_MAP_FILE, "route-map.json");
    assert!(read_route_map(&file).is_empty(), "没有文件");
    for bad in ["", "{", "[]", "null", "\"x\"", "{\"dm:a\": 5}", "\u{feff}{"] {
        fs::write(&file, bad).unwrap();
        assert!(read_route_map(&file).is_empty(), "{bad}");
    }
    let entry = |agent: &str, session: &str| serde_json::json!({ "agent": agent, "session": session, "cwd": "/work", "name": "n", "lastAt": 10.0 });
    fs::write(&file, serde_json::json!({
        THREAD: entry("claude", SESSION),
        "dm:u2": entry("antigravity", SESSION),
        "dm:u3": entry("codex", "--resume"),
        "dm:u4": entry("codex", ""),
        "chat:x": entry("codex", SESSION),
        "dm:u5": { "agent": "codex" },
    }).to_string()).unwrap();
    let map = read_route_map(&file);
    assert_eq!(map.keys().map(String::as_str).collect::<Vec<_>>(), [THREAD]);
    assert_eq!(map[THREAD], Route { agent: "claude".into(), session: SESSION.into(), cwd: PathBuf::from("/work"), name: "n".into(), last_at: 10.0, owner: String::new(), fixed_session_id: false });

    let mut map = RouteMap::new();
    assert!(remember(&mut map, THREAD, route("claude", SESSION, 0.0), 1000.0).is_empty());
    assert_eq!(map[THREAD].last_at, 1000.0);
    // 同一个键再记一次是覆盖，不是新条目。
    assert!(remember(&mut map, THREAD, route("codex", SESSION, 0.0), 1001.0).is_empty());
    assert_eq!(map.len(), 1);
    assert_eq!(map[THREAD].agent, "codex");
    let nested = dir.join("not-yet").join(ROUTE_MAP_FILE);
    for target in [&file, &nested] {
        write_route_map(target, &map).unwrap();
        assert_eq!(read_route_map(target), map);
    }
    let left: Vec<String> = fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).filter(|n| n != "not-yet").collect();
    assert_eq!(left, [ROUTE_MAP_FILE], "不留临时文件");
    let saved: serde_json::Value = serde_json::from_str(&fs::read_to_string(&file).unwrap()).unwrap();
    assert_eq!(keys_of(&saved[THREAD]), ["agent", "session", "cwd", "name", "lastAt"].map(String::from).into_iter().collect());
}

#[test]
fn 映射条目多了按最久没用的清_太久没用的也清_清掉的交回去好删设置文件() {
    let mut big = RouteMap::new();
    for n in 0..ROUTE_MAP_MAX {
        assert!(remember(&mut big, &format!("dm:u{n}"), route("codex", SESSION, 0.0), 2000.0 + n as f64).is_empty());
    }
    assert_eq!(big.len(), ROUTE_MAP_MAX);
    // 用一下最老的那条，它就不是最久没用的了。
    remember(&mut big, "dm:u0", route("codex", SESSION, 0.0), 5000.0);
    let dropped = remember(&mut big, "dm:newest", route("codex", SESSION, 0.0), 9000.0);
    assert_eq!(big.len(), ROUTE_MAP_MAX);
    assert_eq!(dropped.iter().map(|(k, _)| k.as_str()).collect::<Vec<_>>(), ["dm:u1"]);
    assert!(big.contains_key("dm:newest") && big.contains_key("dm:u0") && !big.contains_key("dm:u1"));

    let mut old = RouteMap::new();
    remember(&mut old, "dm:old", route("codex", SESSION, 0.0), 100.0);
    remember(&mut old, "dm:recent", route("codex", SESSION, 0.0), 100.0 + ROUTE_IDLE_SECS);
    let dropped = remember(&mut old, THREAD, route("claude", SESSION, 0.0), 100.0 + ROUTE_IDLE_SECS + 1.0);
    assert_eq!(dropped.iter().map(|(k, _)| k.as_str()).collect::<Vec<_>>(), ["dm:old"]);
    assert_eq!(old.keys().map(String::as_str).collect::<Vec<_>>(), [THREAD, "dm:recent"]);
}

#[test]
fn 判定只有三条_续回原会话_新开_排着() {
    let r = route("claude", SESSION, 1.0);
    assert_eq!(decide(Some(&r), "claude", &Liveness::Stopped), Decision::Resume);
    // 还开着、闲着：先停掉再续（开着的会话 Claude 只肯另起副本，12-04 实测）。
    assert_eq!(decide(Some(&r), "claude", &Liveness::Idle { short_id: "a367bf84".into() }), Decision::ResumeAfterStop("a367bf84".into()));
    assert_eq!(decide(Some(&r), "claude", &Liveness::Busy), Decision::Queue);
    // 查不出在不在、忙不忙：认不准就不自动续，新开。
    assert_eq!(decide(Some(&r), "claude", &Liveness::Unknown), Decision::New);
    assert_eq!(decide(None, "claude", &Liveness::Stopped), Decision::New);
    assert_eq!(decide(None, "claude", &Liveness::Busy), Decision::New);
    // 这件事这次记在另一家名下：钥匙只认那一家，新开。
    assert_eq!(decide(Some(&r), "codex", &Liveness::Stopped), Decision::New);
    assert_eq!(decide(Some(&r), "codex", &Liveness::Busy), Decision::New);
    let c = route("codex", SESSION, 1.0);
    assert_eq!(decide(Some(&c), "codex", &Liveness::Busy), Decision::Queue);
    assert_eq!(decide(Some(&c), "codex", &Liveness::Stopped), Decision::Resume);
}

#[test]
fn claude会话在不在_忙不忙_按agents_json里的会话号认() {
    let json = serde_json::json!([
        { "pid": 1, "id": "a367bf84", "cwd": "/w", "kind": "background", "startedAt": 1, "sessionId": SESSION, "name": "搭子·阿青·3f2c9a10", "status": "busy", "state": "working" },
        { "pid": 2, "id": "2d5630c0", "cwd": "/w", "kind": "background", "startedAt": 2, "sessionId": "2d5630c0-2611-4615-bf64-886b0caa57ba", "name": "x", "status": "idle", "state": "done" },
        { "id": "4eb49415", "cwd": "/w", "kind": "background", "startedAt": 3, "sessionId": "4eb49415-0000-4000-8000-000000000000", "name": "y" },
        { "pid": 4, "id": "--all", "cwd": "/w", "kind": "background", "startedAt": 4, "sessionId": "55555555-0000-4000-8000-000000000000", "name": "z", "status": "idle" }
    ]).to_string();
    assert_eq!(claude_liveness(Some(&json), SESSION), Liveness::Busy);
    assert_eq!(claude_liveness(Some(&json), "2d5630c0-2611-4615-bf64-886b0caa57ba"), Liveness::Idle { short_id: "2d5630c0".into() });
    // 停了的（列表里没有 status）和列表里没有的：都按停了，续一下试试。
    assert_eq!(claude_liveness(Some(&json), "4eb49415-0000-4000-8000-000000000000"), Liveness::Stopped);
    assert_eq!(claude_liveness(Some(&json), "ffffffff-0000-4000-8000-000000000000"), Liveness::Stopped);
    // 短号无法确认时按忙处理。
    assert_eq!(claude_liveness(Some(&json), "55555555-0000-4000-8000-000000000000"), Liveness::Busy);
    assert_eq!(claude_liveness(None, SESSION), Liveness::Unknown);
    assert_eq!(claude_liveness(Some("not json"), SESSION), Liveness::Unknown);
}

#[test]
fn 新开的claude会话自己定完整会话号_不靠名字找() {
    let a = new_session_id().unwrap();
    let b = new_session_id().unwrap();
    assert_ne!(a, b);
    for id in [&a, &b] {
        // 小写 UUID v4：8-4-4-4-12，第 13 位是 4，第 17 位是 8、9、a、b 之一。
        assert_eq!(id.len(), 36, "{id}");
        assert!(id.chars().enumerate().all(|(i, c)| if [8, 13, 18, 23].contains(&i) { c == '-' } else { c.is_ascii_digit() || ('a'..='f').contains(&c) }), "{id}");
        assert_eq!(&id[14..15], "4");
        assert!("89ab".contains(&id[19..20]), "{id}");
    }
}

#[test]
fn 会话名带发件人和事项编号前八位_命令行会另作解释的字符一个不留() {
    assert_eq!(claude_item_session_name("阿青", ITEM), "搭子·阿青·3f2c9a10");
    assert_eq!(claude_item_session_name("", ITEM), "搭子·同事·3f2c9a10");
    assert_eq!(claude_item_session_name(" \"%!", ITEM), "搭子·同事·3f2c9a10");
    let wild = claude_item_session_name("a\"b%c!d^e&f|g<h>i(j)k`l$m\n n'o\\p/q;r 张三李四王五赵六钱七孙八", ITEM);
    for c in "\"%!^&|<>()`$\n '\\/;*?".chars() {
        assert!(!wild.contains(c), "{c:?} in {wild}");
    }
    // 名字只取前 12 个字。
    assert_eq!(wild, "搭子·abcdefghijkl·3f2c9a10");
    assert_eq!(claude_item_session_name("张三李四王五赵六钱七孙八周九", ITEM), "搭子·张三李四王五赵六钱七孙八·3f2c9a10");
}

#[test]
fn 事项会话的环境_带事项编号和钥匙_不拉消息_不带客户端自己的登录() {
    let home = Path::new("/Users/someone/.dazi");
    let env = item_session_env(ITEM, KEY, home).unwrap();
    assert_eq!(env["DAZI_DUTY_ITEM"], ITEM);
    assert_eq!(env["DAZI_DUTY_ITEM_KEY"], KEY);
    assert_eq!(env["DAZI_MESSAGES"], "off");
    assert_eq!(env["DAZI_HOME"], "/Users/someone/.dazi");
    for cleared in ["DAZI_TOKEN", "DAZI_URL", "DAZI_PROJECT"] {
        assert_eq!(env[cleared], "", "{cleared}");
    }
    assert_eq!(env["CLAUDE_CODE_DISABLE_CLAUDE_MDS"], "1");
    assert_eq!(env["CLAUDE_CODE_DISABLE_AUTO_MEMORY"], "1");
    // 不是值守首脑：不带值守编号。
    assert!(!env.contains_key("DAZI_DUTY_ID"));
    assert!(item_session_env("bad id", KEY, home).is_none());
    assert!(item_session_env(ITEM, "not-a-key", home).is_none());

    let codex = codex_item_env(ITEM, KEY, home).unwrap();
    let has = |k: &str, v: &str| codex.iter().any(|(key, value)| key == k && value == v);
    assert!(has("DAZI_DUTY_ITEM", ITEM) && has("DAZI_DUTY_ITEM_KEY", KEY) && has("DAZI_MESSAGES", "off") && has("DAZI_HOME", "/Users/someone/.dazi"));
    assert!(has("DAZI_TOKEN", "") && has("DAZI_URL", "") && has("DAZI_PROJECT", ""));
    assert!(!codex.iter().any(|(key, _)| key == "DAZI_DUTY_ID"));
    assert!(codex_item_env(ITEM, "short", home).is_none());
}

#[test]
fn 设置文件按归并键各一份_文件名看不出归并键_沿用值守的命令关卡_只有本人能读_换下一件事就换掉钥匙() {
    let dir = scratch("settings");
    let base = dir.join("wake-log.jsonl");
    let a = item_settings_path(&base, THREAD);
    assert_eq!(a.parent(), Some(dir.as_path()));
    let file = a.file_name().unwrap().to_str().unwrap().to_owned();
    assert!(file.starts_with(ITEM_SETTINGS_PREFIX) && file.ends_with(".json"), "{file}");
    assert!(!file.starts_with(DUTY_SETTINGS_FILE), "和值守首脑的设置文件分开：{file}");
    assert!(!file.contains("dm") && !file.contains("7d1e2f30"), "{file}");
    assert_eq!(item_settings_path(&base, THREAD), a);
    assert_ne!(item_settings_path(&base, "dm:u2"), a);

    let vault = dir.join("dazi.py");
    fs::write(&vault, "").unwrap();
    let python = PathBuf::from("/usr/bin/python3");
    let env = item_session_env(ITEM, KEY, &dir).unwrap();
    write_item_settings(&a, &vault, &python, &env).unwrap();
    let written: serde_json::Value = serde_json::from_str(&fs::read_to_string(&a).unwrap()).unwrap();
    // 和值守首脑同一套：同一个钩子（命令关卡），环境走设置文件的 env。
    assert_eq!(written, { let mut value = duty_settings(&vault, &python); value["env"] = serde_json::json!(env); value });
    assert_eq!(written["env"]["DAZI_DUTY_ITEM_KEY"], KEY);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(fs::metadata(&a).unwrap().permissions().mode() & 0o077, 0, "只有本人能读");
    }
    // 同一个归并键来了下一件事：同一个文件，换成那件事的编号和钥匙，旧钥匙不留。
    let next_key = "b".repeat(64);
    write_item_settings(&a, &vault, &python, &item_session_env(NEXT_ITEM, &next_key, &dir).unwrap()).unwrap();
    let text = fs::read_to_string(&a).unwrap();
    assert!(text.contains(&next_key) && text.contains(NEXT_ITEM) && !text.contains(KEY) && !text.contains(ITEM));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(fs::metadata(&a).unwrap().permissions().mode() & 0o077, 0, "改写后也只有本人能读");
    }
}

#[test]
fn claude新开带值守的放行规则和设置文件_续接什么旗子都不带() {
    let vault = Path::new("/u/.claude/skills/dazi/scripts/dazi.py");
    let settings = Path::new("/data/duty-item-0123456789abcdef.json");
    let name = claude_item_session_name("阿青", ITEM);
    for which in [DutyRules::Both, DutyRules::PowerShellOnly] {
        let start = claude_item_start_args(vault, settings, which, &name, SESSION, ITEM);
        let mut want = vec!["--bg".to_owned()];
        want.extend(duty_permission_args(vault, settings, which));
        want.extend(["--session-id".to_owned(), SESSION.to_owned(), "-n".to_owned(), name.clone(), item_message(ITEM)]);
        assert_eq!(start, want);
        assert!(!start.iter().any(|a| a.contains(KEY)));
    }
    // 续接：只有 --bg --resume <会话号> <那句话>。带任何旗子 Claude 都另起一个副本（12-04 实测 2.1.278），
    // 放行规则和设置文件跟着会话自己存着的那份走：续之前把那份设置文件改成这件事的。
    let message = item_message(ITEM);
    assert_eq!(claude_item_resume_args(SESSION, ITEM), ["--bg", "--resume", SESSION, message.as_str()]);
    assert_eq!(claude_stop_args("a367bf84"), ["stop", "a367bf84"]);
}

#[test]
fn codex新开和续接都在沙箱里_能联网_只放搭子目录可写_环境只放搭子那几样_钥匙不进命令行() {
    let home = Path::new("/Users/someone/.dazi");
    let configs = |args: &[String]| -> Vec<String> { args.windows(2).filter(|w| w[0] == "-c").map(|w| w[1].clone()).collect() };
    let want = [
        "sandbox_mode=\"workspace-write\"",
        "sandbox_workspace_write.network_access=true",
        "sandbox_workspace_write.writable_roots=['/Users/someone/.dazi']",
        "shell_environment_policy.inherit=\"all\"",
        "shell_environment_policy.ignore_default_excludes=true",
    ];
    let new = codex_item_args(home, true, None).unwrap();
    assert_eq!(new[0], "exec");
    assert!(!new.iter().any(|a| a == "resume"));
    assert!(new.iter().any(|a| a == SKIP_GIT) && new.iter().any(|a| a == "--json"));
    assert_eq!(new.last().unwrap(), "-");
    let resume = codex_item_args(home, false, Some(SESSION)).unwrap();
    assert_eq!(&resume[..2], ["exec", "resume"]);
    assert!(!resume.iter().any(|a| a == SKIP_GIT) && resume.iter().any(|a| a == "--json"));
    assert_eq!(&resume[resume.len() - 2..], [SESSION, "-"]);
    for args in [&new, &resume] {
        let given = configs(args);
        for config in want {
            assert!(given.iter().any(|c| c == config), "{config} in {given:?}");
        }
        let only = given.iter().find(|c| c.starts_with("shell_environment_policy.include_only=")).expect("include_only");
        for name in ["\"DAZI_*\"", "\"PATH\"", "\"HOME\"", "\"CODEX_THREAD_ID\""] {
            assert!(only.contains(name), "{name} in {only}");
        }
        assert!(!only.contains("\"*\""), "{only}");
        assert!(!args.iter().any(|a| a.contains(KEY) || a.contains("DAZI_DUTY_ITEM_KEY")), "钥匙只走进程环境：{args:?}");
    }
    // 线程号不像线程号、搭子目录写不进 TOML 字面量的：不起。
    assert!(codex_item_args(home, true, Some("--last")).is_none());
    assert!(codex_item_args(Path::new("/Users/o'neil/.dazi"), true, None).is_none());
    assert!(codex_item_args(Path::new("/Users/a\nb/.dazi"), true, None).is_none());
}

#[test]
fn codex线程号从第一行事件里拿_正忙按报错认() {
    assert_eq!(codex_thread_started(r#"{"type":"thread.started","thread_id":"01a23cac-70a1-7191-861c-b1437d2478ca"}"#), Some("01a23cac-70a1-7191-861c-b1437d2478ca".to_owned()));
    assert_eq!(codex_thread_started(r#"{"type":"turn.started"}"#), None);
    assert_eq!(codex_thread_started(r#"{"type":"thread.started","thread_id":"--last"}"#), None);
    assert_eq!(codex_thread_started("not json"), None);
    // 12-04 实测 codex-cli 0.173：线程正在跑一轮时 exec resume 立刻失败，报这句。
    assert!(codex_busy_error("Error: thread/resume: thread/resume failed: thread 01a23cac-70a1-7191-861c-b1437d2478ca already has an active writer (code -32600)"));
    assert!(!codex_busy_error("Error: thread/resume: thread/resume failed: no rollout found"));
}

#[test]
fn 来源消息记进offered_json_保留一天内的_最多500条_坏文件当空的() {
    let dir = scratch("offered");
    let file = dir.join("offered.json");
    let now = 1_000_000.0;
    assert!(mark_offered(&file, MESSAGE, now).unwrap());
    let saved = |file: &Path| -> serde_json::Value { serde_json::from_str(&fs::read_to_string(file).unwrap()).unwrap() };
    assert_eq!(saved(&file)[MESSAGE].as_f64(), Some(now));
    // 别的会话记的、一天内的留着；超过一天的、不是数字的清掉。
    fs::write(&file, serde_json::json!({ "old": now - 86_401.0, "recent": now - 3600.0, "bad": "x" }).to_string()).unwrap();
    mark_offered(&file, MESSAGE, now).unwrap();
    assert_eq!(keys_of(&saved(&file)), ["recent", MESSAGE].map(String::from).into_iter().collect());
    fs::write(&file, "{").unwrap();
    mark_offered(&file, MESSAGE, now).unwrap();
    assert_eq!(keys_of(&saved(&file)), [MESSAGE].map(String::from).into_iter().collect());
    // 不像消息编号的不记。
    assert!(!mark_offered(&file, "../x", now).unwrap());
    assert_eq!(keys_of(&saved(&file)), [MESSAGE].map(String::from).into_iter().collect());
    // 最多留最近的 500 条。
    let many: serde_json::Map<String, serde_json::Value> = (0..600).map(|n| (format!("m{n}"), serde_json::json!(now - 1000.0 + n as f64))).collect();
    fs::write(&file, serde_json::Value::Object(many).to_string()).unwrap();
    mark_offered(&file, MESSAGE, now).unwrap();
    let kept = saved(&file);
    assert_eq!(kept.as_object().unwrap().len(), 500);
    assert!(kept.get(MESSAGE).is_some() && kept.get("m599").is_some() && kept.get("m0").is_none());
    let left: Vec<String> = fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
    assert_eq!(left, ["offered.json"], "不留临时文件");
}

#[test]
fn 面板桥的两个新入口都登记了_只给面板页() {
    let build = include_str!("../build.rs");
    let remote = include_str!("../panel-capability.json");
    let local = include_str!("../capabilities/island-local.json");
    let lib = include_str!("lib.rs");
    let handler = lib.lines().find(|l| l.contains(concat!("generate_", "handler!["))).expect("the line that registers the commands");
    for (command, permission) in [("panel_duty_pick", "allow-panel-duty-pick"), ("panel_duty_dispatch", "allow-panel-duty-dispatch")] {
        assert!(build.contains(&format!("\"{command}\"")), "{command} in build.rs");
        assert!(remote.contains(&format!("\"{permission}\"")), "{permission} in panel-remote.json");
        assert!(!local.contains(permission), "{permission} not for local views");
        assert!(handler.split([',', '[', ']']).any(|name| name.trim() == command), "{command} registered");
    }
}

#[test]
fn 起会话前先请本机搭子命令行核实_钥匙只走环境() {
    let vault = Path::new("/u/.claude/skills/dazi/scripts/dazi.py");
    let home = Path::new("/Users/someone/.dazi");
    assert_eq!(item_check_args(vault, ITEM), ["/u/.claude/skills/dazi/scripts/dazi.py", "duty-item-check", ITEM]);
    let env = item_check_env(KEY, home).unwrap();
    let has = |k: &str, v: &str| env.iter().any(|(key, value)| key == k && value == v);
    assert!(has("DAZI_DUTY_ITEM_KEY", KEY) && has("DAZI_HOME", "/Users/someone/.dazi"));
    // 不带会话：只读核实，不绑定。
    assert!(!env.iter().any(|(key, _)| key == "DAZI_DUTY_ITEM"));
    assert!(has("DAZI_TOKEN", "") && has("DAZI_URL", "") && has("DAZI_PROJECT", ""));
    assert!(item_check_env("short", home).is_none());
    assert!(!item_check_args(vault, ITEM).iter().any(|a| a.contains(KEY)));
}

#[test]
fn 同一件事凭同一把钥匙不投两次_换了钥匙算重新交_记在本机文件里_定期清() {
    let dir = scratch("delivered");
    let file = dir.join(DELIVERED_FILE);
    let now = 1_000_000.0;
    assert!(!already_delivered(&file, ITEM, KEY, now));
    mark_delivered(&file, ITEM, KEY, now).unwrap();
    assert!(already_delivered(&file, ITEM, KEY, now + 10.0));
    // 服务端改派发了新钥匙：这是重新交办，照投。
    assert!(!already_delivered(&file, ITEM, &"b".repeat(64), now + 10.0));
    assert!(!already_delivered(&file, NEXT_ITEM, KEY, now + 10.0));
    // 文件里没有钥匙原文。
    let text = fs::read_to_string(&file).unwrap();
    assert!(!text.contains(KEY), "{text}");
    // 过了保留期就清掉（再交也照投）。
    mark_delivered(&file, NEXT_ITEM, KEY, now + DELIVERED_KEEP_SECS + 1.0).unwrap();
    assert!(!already_delivered(&file, ITEM, KEY, now + DELIVERED_KEEP_SECS + 1.0));
    assert!(already_delivered(&file, NEXT_ITEM, KEY, now + DELIVERED_KEEP_SECS + 1.0));
    // 坏文件当空的。
    fs::write(&file, "{").unwrap();
    assert!(!already_delivered(&file, ITEM, KEY, now));
    mark_delivered(&file, ITEM, KEY, now).unwrap();
    assert!(already_delivered(&file, ITEM, KEY, now));
    let left: Vec<String> = fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
    assert_eq!(left, [DELIVERED_FILE], "不留临时文件");
}

#[test]
fn 活跃事项会话有上限_空闲久了的回收() {
    assert_eq!(DISPATCH_ACTIVE_MAX, 8);
    assert!(DISPATCH_IDLE_SECS >= 1800.0);
    let mut map = RouteMap::new();
    remember(&mut map, "dm:busy", route("claude", "11111111-0000-4000-8000-000000000000", 0.0), 1000.0);
    remember(&mut map, "dm:fresh", route("claude", "22222222-0000-4000-8000-000000000000", 0.0), 1000.0 + DISPATCH_IDLE_SECS);
    remember(&mut map, "dm:stale", route("claude", "33333333-0000-4000-8000-000000000000", 0.0), 1000.0);
    remember(&mut map, "dm:gone", route("claude", "44444444-0000-4000-8000-000000000000", 0.0), 1000.0);
    let json = serde_json::json!([
        { "id": "11111111", "sessionId": "11111111-0000-4000-8000-000000000000", "status": "busy" },
        { "id": "22222222", "sessionId": "22222222-0000-4000-8000-000000000000", "status": "idle" },
        { "id": "33333333", "sessionId": "33333333-0000-4000-8000-000000000000", "status": "idle" },
        { "id": "99999999", "sessionId": "99999999-0000-4000-8000-000000000000", "status": "busy" }
    ]).to_string();
    // 只数映射里记着的、还开着的会话（别人的会话不算）。
    assert_eq!(active_sessions(&map, &json), Some(3));
    assert_eq!(active_sessions(&map, "not json"), None);
    let now = 1000.0 + DISPATCH_IDLE_SECS + 1.0;
    // 空闲超过时限的：开着的交回短号去停；已经不在跑的也一并清（删设置文件）。忙的、刚用过的不动。
    let mut reclaim = idle_to_reclaim(&map, &json, now);
    reclaim.sort();
    assert_eq!(reclaim, [("dm:gone".to_owned(), None), ("dm:stale".to_owned(), Some("33333333".to_owned()))]);
}

const OTHER: &str = "cccccccc-0000-4000-8000-000000000000";
fn check_line(thread: &str, message: Option<&str>, agent: &str, session: Option<&str>) -> String {
    serde_json::json!({ "ok": true, "threadKey": thread, "messageId": message, "agent": agent, "session": session }).to_string() + "\n"
}
fn checked(session: Option<&str>) -> ItemCheck {
    ItemCheck { thread_key: THREAD.into(), message_id: Some(MESSAGE.into()), agent: "claude".into(), session: session.map(String::from) }
}

#[test]
fn 核实结果怎么判_只有退出码0且ok且带齐服务端四样才算过() {
    let good = check_line(THREAD, Some(MESSAGE), "claude", None);
    assert_eq!(parse_item_check(Some(0), &good, ""), Ok(checked(None)));
    // 前面有别的输出，认最后一行；已绑定会话、没有来源消息（任务）也照认。
    let bound = format!("提示：Skill 有新版本\n{}", check_line(THREAD, None, "claude", Some(SESSION)));
    assert_eq!(parse_item_check(Some(0), &bound, ""), Ok(ItemCheck { message_id: None, ..checked(Some(SESSION)) }));
    for reason in ["bad_key", "settled", "dispatch_off", "not_signed_in", "old_skill"] {
        let out = format!("{{\"ok\":false,\"reason\":\"{reason}\"}}\n");
        assert_eq!(parse_item_check(Some(1), &out, ""), Err(reason));
        assert_eq!(parse_item_check(Some(0), &out, ""), Err(reason));
    }
    // 老命令行只回 {"ok":true}，四样不全：当命令行太旧，不分发。
    assert_eq!(parse_item_check(Some(0), "{\"ok\":true}\n", ""), Err("old_skill"));
    assert_eq!(parse_item_check(Some(0), "{\"ok\":true,\"threadKey\":\"dm:u2\",\"agent\":\"claude\",\"session\":null}\n", ""), Err("old_skill"));
    // 四样在但格式不对：失败。
    assert_eq!(parse_item_check(Some(0), &check_line("chat:x", Some(MESSAGE), "claude", None), ""), Err("failed"));
    assert_eq!(parse_item_check(Some(0), &check_line(THREAD, Some("../x"), "claude", None), ""), Err("failed"));
    assert_eq!(parse_item_check(Some(0), &check_line(THREAD, Some(MESSAGE), "claude", Some("--all")), ""), Err("failed"));
    // 退出码非 0 却说 ok:true、退出码 0 却没有 JSON、ok 不是布尔、不认识的原因、超时：不过。
    assert_eq!(parse_item_check(Some(1), &good, ""), Err("failed"));
    assert_eq!(parse_item_check(Some(0), "", ""), Err("failed"));
    assert_eq!(parse_item_check(Some(0), "{\"ok\":\"true\"}", ""), Err("failed"));
    assert_eq!(parse_item_check(Some(1), "{\"ok\":false,\"reason\":\"rm -rf\"}", ""), Err("failed"));
    assert_eq!(parse_item_check(None, "", ""), Err("failed"));
    assert_eq!(parse_item_check(Some(2), "", "dazi.py: error: argument command: invalid choice: 'duty-item-check' (choose from ...)"), Err("old_skill"));
}

#[test]
fn 只认服务端回来的线索_消息和哪家_面板传的对不上就拒() {
    let check = checked(None);
    assert_eq!(match_check(&item(), &check), Ok(()));
    // 面板没给来源消息：用服务端的，不算对不上。
    assert_eq!(match_check(&DispatchItem { message_id: None, ..item() }, &check), Ok(()));
    for broken in [
        DispatchItem { thread_key: "dm:u9".into(), ..item() },
        DispatchItem { message_id: Some("0b9d2c1e-5a4f-4c3b-9e2d-1f0a8b7c6d99".into()), ..item() },
    ] {
        assert_eq!(match_check(&broken, &check), Err("mismatch"));
    }
    // 服务端说这件事没有来源消息，面板却带了一条：对不上。
    assert_eq!(match_check(&item(), &ItemCheck { message_id: None, ..checked(None) }), Err("mismatch"));
    // 服务端记的是另一家：对不上。
    assert_eq!(match_check(&item(), &ItemCheck { agent: "codex".into(), ..checked(None) }), Err("mismatch"));
}

#[test]
fn 已绑定会话的事只许续那一个会话_对不上不续不停不新开() {
    let mine = Route { fixed_session_id: true, ..route("claude", SESSION, 1.0) };
    assert_eq!(bound_session_allows(&checked(None), None), Ok(()));
    assert_eq!(bound_session_allows(&checked(None), Some(&mine)), Ok(()));
    // 绑定的就是映射里这个完整编号：只许续它。
    assert_eq!(bound_session_allows(&checked(Some(SESSION)), Some(&mine)), Ok(()));
    // 映射里没有、编号差一位、映射记的是别家、映射不是我们自定编号起的、只对上前八位：都回已经有会话在办。
    assert_eq!(bound_session_allows(&checked(Some(SESSION)), None), Err("claimed"));
    assert_eq!(bound_session_allows(&checked(Some("a367bf84-c811-424a-902d-e54b4267b6d2")), Some(&mine)), Err("claimed"));
    assert_eq!(bound_session_allows(&checked(Some(SESSION)), Some(&Route { agent: "codex".into(), ..mine.clone() })), Err("claimed"));
    assert_eq!(bound_session_allows(&checked(Some(SESSION)), Some(&Route { fixed_session_id: false, ..mine.clone() })), Err("claimed"));
    assert_eq!(bound_session_allows(&checked(Some("a367bf84")), Some(&mine)), Err("claimed"));
}

#[test]
fn 续接结果分三种_只有确认没投出去才许新开_比对用完整编号() {
    let listing = |rows: &[(&str, &str, Option<&str>)]| -> String {
        serde_json::Value::Array(rows.iter().map(|(short, full, status)| {
            let mut row = serde_json::json!({ "id": short, "sessionId": full });
            if let Some(status) = status { row["status"] = serde_json::json!(status); }
            row
        }).collect()).to_string()
    };
    let ours_busy = listing(&[("a367bf84", SESSION, Some("busy"))]);
    // 确认续上：退出码 0，没有副本提示，列表里这个完整编号在跑。
    assert_eq!(classify_resume(Some(0), "backgrounded · a367bf84 · 搭子·阿青·3f2c9a10\n", SESSION, Some(&ours_busy)), ResumeOutcome::Same);
    assert_eq!(classify_resume(Some(0), "note: woke session a367bf84 with its saved options (--settings, -n, --model).\nbackgrounded · a367bf84\n", SESSION, Some(&ours_busy)), ResumeOutcome::Same);
    assert_eq!(classify_resume(Some(0), "", SESSION, Some(&ours_busy)), ResumeOutcome::Same);
    // 只对上短号（完整编号是别的）、列表拿不到：可能已投出去。
    let imposter = listing(&[("a367bf84", "a367bf84-0000-4000-8000-000000000000", Some("busy"))]);
    assert_eq!(classify_resume(Some(0), "backgrounded · a367bf84\n", SESSION, Some(&imposter)), ResumeOutcome::Unsure);
    assert_eq!(classify_resume(Some(0), "backgrounded · a367bf84\n", SESSION, None), ResumeOutcome::Unsure);
    // 另起了副本：按副本的完整编号登记（话已经送进副本了）；副本的完整编号查不到：可能已投出去。
    let copy_out = "note: session a367bf84 is already running in the background, so this started a copy as 2d5630c0. `claude attach a367bf84` opens the original.\nbackgrounded · 2d5630c0\n";
    let with_copy = listing(&[("a367bf84", SESSION, Some("idle")), ("2d5630c0", OTHER, Some("busy"))]);
    assert_eq!(classify_resume(Some(0), copy_out, SESSION, Some(&with_copy)), ResumeOutcome::Copy(OTHER.to_owned()));
    assert_eq!(classify_resume(Some(0), copy_out, SESSION, Some(&ours_busy)), ResumeOutcome::Unsure);
    assert_eq!(classify_resume(Some(0), copy_out, SESSION, None), ResumeOutcome::Unsure);
    // 超时：可能已投出去。
    assert_eq!(classify_resume(None, "", SESSION, Some(&ours_busy)), ResumeOutcome::Unsure);
    // 命令明确失败、没打出 backgrounded、列表确认原会话没在跑：确认没投出去。
    let stopped = listing(&[("a367bf84", SESSION, None)]);
    assert_eq!(classify_resume(Some(1), "Error: No conversation found with session ID\n", SESSION, Some(&stopped)), ResumeOutcome::NotDelivered);
    assert_eq!(classify_resume(Some(1), "Error: boom\n", SESSION, Some("[]")), ResumeOutcome::NotDelivered);
    // 失败了但原会话在跑、或打出了 backgrounded、或列表拿不到：可能已投出去。
    assert_eq!(classify_resume(Some(1), "Error: boom\n", SESSION, Some(&ours_busy)), ResumeOutcome::Unsure);
    assert_eq!(classify_resume(Some(1), "backgrounded · a367bf84\n", SESSION, Some(&stopped)), ResumeOutcome::Unsure);
    assert_eq!(classify_resume(Some(1), "Error: boom\n", SESSION, None), ResumeOutcome::Unsure);
}

#[test]
fn 宽放行要本人确认过一次_确认按登录的人和那条设置记_设置变了或过期要重新确认() {
    let dir = scratch("wide");
    let file = dir.join(WIDE_CONFIRM_FILE);
    let now = 1_000_000.0;
    let owner = "owner-a";
    assert!(!wide_confirmed(&file, owner, "bypassPermissions", now), "没确认过");
    mark_wide_confirmed(&file, owner, "bypassPermissions", now).unwrap();
    assert!(wide_confirmed(&file, owner, "bypassPermissions", now + 60.0));
    // 换了登录的人、宽放行换成了另一条：都要重新确认。
    assert!(!wide_confirmed(&file, "owner-b", "bypassPermissions", now + 60.0));
    assert!(!wide_confirmed(&file, owner, "Bash(*)", now + 60.0));
    // 过了有效期：重新确认。
    assert!(!wide_confirmed(&file, owner, "bypassPermissions", now + WIDE_CONFIRM_SECS + 1.0));
    // 文件里不存那条设置的原文（它可能写着本机目录）。
    let text = fs::read_to_string(&file).unwrap();
    assert!(!text.contains("bypassPermissions"), "{text}");
    // 坏文件当没确认。
    fs::write(&file, "{").unwrap();
    assert!(!wide_confirmed(&file, owner, "bypassPermissions", now));
    let left: Vec<String> = fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
    assert_eq!(left, [WIDE_CONFIRM_FILE], "不留临时文件");
}

#[test]
fn 每次分发记一句核实做没做和结果_不带钥匙() {
    assert_eq!(verify_note(None), "核实：没做");
    assert_eq!(verify_note(Some(Ok(()))), "核实：通过");
    for reason in ["bad_key", "settled", "dispatch_off", "not_signed_in", "old_skill", "mismatch", "claimed", "failed"] {
        assert_eq!(verify_note(Some(Err(reason))), format!("核实：不过（{reason}）"));
    }
}
