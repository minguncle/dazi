use super::*;

#[test]
fn codex_item_checks_tool_arguments() {
    assert_eq!(
        tool_args(&json!({"command":"duty-reply","args":["id","原样参数 ; $()","--note","记录"]})),
        Some(("duty-reply", vec!["id", "原样参数 ; $()", "--note", "记录"]))
    );
    for input in [
        json!({"command":"send","args":[]}),
        json!({"command":"goal","args":[]}),
        json!({"command":"duty","args":[false]}),
        json!({"command":"duty","args":["--config"]}),
        json!({"command":"duty","args":["--config=other.json"]}),
        json!({"command":"duty","args":["a\u{0}b"]}),
        json!({"command":"duty","args":["字".repeat(16001)]}),
        json!({"command":"duty","args":vec!["a"; 25]}),
        json!({"command":"duty","args":[],"extra":true}),
    ] {
        assert!(tool_args(&input).is_none());
    }
}

#[test]
fn codex_item_denies_other_server_requests() {
    for method in [
        "item/commandExecution/requestApproval",
        "item/fileChange/requestApproval",
    ] {
        let result = server_reply(&json!({"id":1,"method":method}), |_| unreachable!());
        assert_eq!(result, json!({"id":1,"result":{"decision":"cancel"}}));
    }
    let result = server_reply(
        &json!({"id":"mcp","method":"mcpServer/elicitation/request"}),
        |_| unreachable!(),
    );
    assert_eq!(
        result,
        json!({"id":"mcp","result":{"action":"decline","content":null}})
    );
    assert_eq!(
        server_reply(&json!({"id":1,"method":"unknown"}), |_| unreachable!())["error"]["code"],
        -32601
    );
    for params in [
        json!({"tool":"bash"}),
        json!({"tool":"dazi","namespace":"other"}),
    ] {
        let result = server_reply(
            &json!({"id":1,"method":"item/tool/call","params":params}),
            |_| unreachable!(),
        );
        assert_eq!(result["result"]["success"], false);
    }
    let result = server_reply(
        &json!({"id":1,"method":"item/tool/call","params":{"tool":"dazi","namespace":""}}),
        |_| tool_result(true, "完成"),
    );
    assert_eq!(result["result"], tool_result(true, "完成"));
}

#[test]
fn codex_item_thread_and_every_turn_carry_restrictions() {
    let cwd = Path::new("duty-items");
    let start = thread_params(cwd, None);
    let resume = thread_params(cwd, Some("session"));
    assert_eq!(start["environments"], json!([]));
    assert_eq!(start["ephemeral"], false);
    assert_eq!(start["threadSource"], "user");
    assert_eq!(start["dynamicTools"].as_array().unwrap().len(), 1);
    assert_eq!(start["dynamicTools"][0]["name"], "dazi");
    assert_eq!(resume["threadId"], "session");
    assert!(resume.get("dynamicTools").is_none());
    for params in [&start, &resume] {
        assert_eq!(params["approvalPolicy"], "never");
        assert_eq!(params["sandbox"], "read-only");
        assert_eq!(params["config"]["mcp_servers"], json!({}));
        assert_eq!(params["config"]["web_search"], "disabled");
        for key in [
            "apps",
            "plugins",
            "browser_use",
            "computer_use",
            "image_generation",
            "memories",
            "goals",
            "multi_agent",
        ] {
            assert_eq!(params["config"][format!("features.{key}")], false);
        }
        assert_eq!(params["config"]["agents.enabled"], false);
    }
    let turn = turn_params("session", "item");
    assert_eq!(turn["approvalPolicy"], "never");
    assert_eq!(turn["environments"], json!([]));
    assert_eq!(
        turn["sandboxPolicy"],
        json!({"type":"readOnly","networkAccess":false})
    );
}

#[test]
fn codex_item_recognizes_busy_writer() {
    assert!(busy("thread already has an active writer"));
    assert!(!busy("no rollout found"));
}

#[test]
fn codex_item_uses_only_the_vault_result_for_settlement() {
    use Settlement::{AlreadyHandled, Done, NeedsUser};
    for (name, state) in [
        ("duty-reply", "replied"),
        ("duty-decline", "declined"),
        ("duty-skip", "skipped"),
    ] {
        let output = serde_json::to_string_pretty(&json!({
            "item": {"state": state, "text": "转给本人\n已经处理过了"},
        }))
        .unwrap();
        assert_eq!(settlement_for(name, &output), Some(Done));
    }
    assert_eq!(
        settlement_for(
            "duty-reply",
            "同事原话：已经处理过了\n到上限了，这件事已自动转给本人\n"
        ),
        Some(NeedsUser)
    );
    assert_eq!(
        settlement_for("duty-escalate", "这件事已经处理过了，不要再回。"),
        Some(AlreadyHandled)
    );
    assert_eq!(
        settlement_for("duty-escalate", r#"{"item":{"state":"escalated"}}"#),
        Some(NeedsUser)
    );
    assert_eq!(
        settlement_for("duty-skip", "已经处理过了\n未知结果\n"),
        Some(NeedsUser)
    );
    assert_eq!(settlement_for("search", "已经处理过了"), None);
}
