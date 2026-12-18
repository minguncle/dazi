//! 强力拍一拍（催他干活）客户端队列、叠卡与延后状态机。
//!
//! 职责：
//! - 维护从面板同步进来的未结清强拍列表（多条并发合为一叠 `1 / N`）；
//! - 区分「正中央弹出态」与「防投屏/开会/手动收起至灵动岛态」；
//! - 维护本地延后（15 分钟 / 1 小时 / 散会后）、短期已处理抑制防复活及保护态退出后的补弹判定；
//! - 追踪上次下发快照指纹，避免后台 3 秒巡检在无变化时反复重绘弹窗、清空用户输入；
//! - 支持偏好设置中切完动效后当场预览一次（不污染真实催办队列）。

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

pub const POKE_STYLE_WIGGLE: &str = "wiggle";
pub const POKE_STYLE_SHAKE: &str = "shake";
pub const COLLAPSED_LABEL: &str = "已暂时收起";
/// 点击快捷回复 / 交给 AI / 进原对话后，本地抑制同一条催办 30 秒，防止服务端落库前轮询把旧记录重新弹出。
pub const LOCAL_RESOLVE_TTL_MS: u64 = 30_000;

pub fn poke_style_or_default(raw: &str) -> &'static str {
    match raw {
        POKE_STYLE_SHAKE => POKE_STYLE_SHAKE,
        _ => POKE_STYLE_WIGGLE,
    }
}

pub fn is_valid_poke_style(raw: &str) -> bool {
    matches!(raw, POKE_STYLE_WIGGLE | POKE_STYLE_SHAKE)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StrongPokeItem {
    pub id: String,
    pub source_type: String,
    pub message_id: String,
    #[serde(default)]
    pub group_id: Option<String>,
    #[serde(default)]
    pub group_name: Option<String>,
    #[serde(default)]
    pub task_seq: Option<i64>,
    pub sender_id: String,
    pub sender_name: String,
    #[serde(default)]
    pub note: String,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub source_sent_at: Option<String>,
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub snooze_until: Option<String>,
    #[serde(default)]
    pub snooze_label: Option<String>,
    #[serde(default)]
    pub created_at: Option<String>,
    #[serde(default)]
    pub is_preview: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LocalSnooze {
    UntilMs(u64),
    AfterMeeting,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PokeViewSnapshot {
    pub items: Vec<StrongPokeItem>,
    pub enter_style: String,
    pub sound_enabled: bool,
    pub theme: String,
    pub accent: String,
    pub seq: u64,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct IslandPokeBadge {
    pub count: usize,
    pub protected: bool,
    pub reason: String,
    pub label: String,
}

#[derive(Debug, Default)]
pub struct StrongPokeRuntime {
    pub incoming: Vec<StrongPokeItem>,
    pub collapsed_to_island: HashSet<String>,
    /// 从灵动岛手动重新展开过的催办 ID（即使服务端标记为「已暂时收起」也允许再次弹出）。
    pub manually_expanded: HashSet<String>,
    pub local_snooze: HashMap<String, LocalSnooze>,
    /// 本地已结清（回复 / 交给 AI / 进原对话）的短期抑制表：id -> 过期时间戳（毫秒）。
    pub locally_resolved: HashMap<String, u64>,
    pub reported_delivered: HashSet<String>,
    pub reported_protected: HashSet<String>,
    pub preview_item: Option<StrongPokeItem>,
    pub last_protected: bool,
    /// 上次的保护原因：换了原因（比如勿扰中又开始投屏）就要重新收起已点开的卡。
    pub last_protect_reason: String,
    pub last_badge: Option<IslandPokeBadge>,
    /// 上一次渲染给弹窗的可见项指纹，供 reconcile 判断是否真有变化。
    pub last_visible_fingerprint: String,
    pub last_window_visible: bool,
    /// 现在弹窗最上面那张卡（含预览）的 ID：系统要求关窗时收起它。
    pub top_visible_id: Option<String>,
    pub seq: u64,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct ReconcileOutcome {
    pub visible_items: Vec<StrongPokeItem>,
    pub island_badge: Option<IslandPokeBadge>,
    pub newly_delivered_ids: Vec<String>,
    pub newly_protected_ids: Vec<String>,
    pub should_play_sound: bool,
    /// 可见队列或窗口显示状态是否相较上次发生了实质变化（无变化时不重复 eval/show，避免打断用户输入）。
    pub content_changed: bool,
    pub was_window_visible: bool,
}

fn visible_fingerprint(items: &[StrongPokeItem]) -> String {
    let mut out = String::new();
    for item in items {
        out.push_str(&item.id);
        out.push('|');
        out.push_str(&item.state);
        out.push('|');
        out.push_str(&item.note);
        out.push('|');
        out.push_str(&item.summary);
        out.push('\n');
    }
    out
}

impl StrongPokeRuntime {
    pub fn sync_incoming(&mut self, items: Vec<StrongPokeItem>) {
        let live_ids: HashSet<&str> = items.iter().map(|i| i.id.as_str()).collect();
        self.collapsed_to_island.retain(|id| live_ids.contains(id.as_str()));
        self.manually_expanded.retain(|id| live_ids.contains(id.as_str()));
        self.local_snooze.retain(|id, _| live_ids.contains(id.as_str()));
        self.locally_resolved.retain(|id, _| live_ids.contains(id.as_str()));
        self.reported_delivered.retain(|id| live_ids.contains(id.as_str()));
        self.reported_protected.retain(|id| live_ids.contains(id.as_str()));
        self.incoming = items;
    }

    pub fn collapse_to_island(&mut self, id: &str) {
        if self.preview_item.as_ref().is_some_and(|p| p.id == id) {
            self.preview_item = None;
            return;
        }
        self.manually_expanded.remove(id);
        self.collapsed_to_island.insert(id.to_string());
    }

    pub fn expand_from_island(&mut self) {
        self.collapsed_to_island.clear();
        self.local_snooze.retain(|_, v| !matches!(v, LocalSnooze::AfterMeeting));
        for item in &self.incoming {
            if !self.locally_resolved.contains_key(&item.id) {
                self.manually_expanded.insert(item.id.clone());
            }
        }
    }

    pub fn snooze(&mut self, id: &str, mode: LocalSnooze) {
        if self.preview_item.as_ref().is_some_and(|p| p.id == id) {
            self.preview_item = None;
            return;
        }
        self.collapsed_to_island.remove(id);
        self.manually_expanded.remove(id);
        self.local_snooze.insert(id.to_string(), mode);
    }

    pub fn resolve_local(&mut self, id: &str, now_ms: u64) {
        if self.preview_item.as_ref().is_some_and(|p| p.id == id) {
            self.preview_item = None;
            return;
        }
        self.incoming.retain(|item| item.id != id);
        self.collapsed_to_island.remove(id);
        self.manually_expanded.remove(id);
        self.local_snooze.remove(id);
        self.reported_delivered.remove(id);
        self.reported_protected.remove(id);
        self.locally_resolved
            .insert(id.to_string(), now_ms.saturating_add(LOCAL_RESOLVE_TTL_MS));
    }

    pub fn trigger_preview(&mut self, enter_style: &str) {
        self.seq = self.seq.saturating_add(1);
        let style_name = if enter_style == POKE_STYLE_SHAKE {
            crate::i18n::t("poke.shake")
        } else {
            crate::i18n::t("poke.wiggle")
        };
        self.preview_item = Some(StrongPokeItem {
            id: format!("preview-{}", self.seq),
            source_type: "dm".into(),
            message_id: "preview".into(),
            group_id: None,
            group_name: Some(crate::i18n::t("poke.live").into()),
            task_seq: None,
            sender_id: "preview".into(),
            sender_name: crate::i18n::t("poke.example").into(),
            note: crate::i18n::render("poke.style", &[("style_name", &style_name)]),
            summary: crate::i18n::t("poke.summary").into(),
            source_sent_at: None,
            state: "delivered".into(),
            snooze_until: None,
            snooze_label: None,
            created_at: None,
            is_preview: true,
        });
    }

    /// 综合当前系统保护态与时间戳，算出此刻应该弹出正中央的叠卡、灵动岛挂起角标、以及需要回执服务端的 ID。
    pub fn reconcile(&mut self, protected: bool, reason: &str, now_ms: u64) -> ReconcileOutcome {
        let mut out = ReconcileOutcome {
            was_window_visible: self.last_window_visible,
            ..ReconcileOutcome::default()
        };

        // 退出保护态时，释放因保护态暂缓和「散会后」延后的强拍（不释放用户主动点 × 收起的项）。
        let exited_protection = self.last_protected && !protected;
        if exited_protection {
            self.local_snooze.retain(|_, mode| !matches!(mode, LocalSnooze::AfterMeeting));
        }
        // 刚进保护态或原因变了：之前点开的不算数，先收起，免得卡片开着就投了出去；要看再点一次。
        if protected && (!self.last_protected || self.last_protect_reason != reason) {
            self.manually_expanded.clear();
        }
        self.last_protected = protected;
        self.last_protect_reason = reason.to_string();

        // 清理已过期的本地已处理抑制与定时延后项
        self.locally_resolved.retain(|_, until| *until > now_ms);
        self.local_snooze.retain(|_, mode| match mode {
            LocalSnooze::UntilMs(until) => *until > now_ms,
            LocalSnooze::AfterMeeting => true,
        });

        let mut active_items: Vec<StrongPokeItem> = Vec::new();
        let mut island_count = 0usize;

        for item in &self.incoming {
            if self.locally_resolved.contains_key(&item.id) {
                continue;
            }
            let expanded = self.manually_expanded.contains(&item.id);
            let snoozed_locally = self.local_snooze.contains_key(&item.id);
            let server_collapsed = item.state == "snoozed"
                && item.snooze_until.is_none()
                && item.snooze_label.as_deref() == Some(COLLAPSED_LABEL);
            let snoozed_server = !expanded && item.state == "snoozed" && (server_collapsed || (!exited_protection && match item.snooze_until.as_deref() {
                Some(ts) => parse_iso_ms(ts).is_some_and(|ms| ms > now_ms),
                None => item.snooze_label.as_deref() == Some("散会后"),
            }));
            if snoozed_locally || snoozed_server {
                island_count += 1;
                continue;
            }
            // 用户自己点了灵动岛那条红条，就照他的意思打开，保护态只拦自动弹出。
            if protected && !expanded {
                island_count += 1;
                if self.reported_protected.insert(item.id.clone()) {
                    out.newly_protected_ids.push(item.id.clone());
                }
                continue;
            }
            if self.collapsed_to_island.contains(&item.id) {
                island_count += 1;
                continue;
            }
            if self.reported_delivered.insert(item.id.clone()) {
                out.newly_delivered_ids.push(item.id.clone());
                out.should_play_sound = !protected;
            }
            active_items.push(item.clone());
        }

        if let Some(preview) = self.preview_item.clone() {
            // 偏好设置里主动点的预览卡片不受保护态阻塞，方便用户切完当场感受。
            // 动效和声音只在点预览那一下由调用方放一次，这里不能标记，否则有未处理催办时每 3 秒巡检都会重播。
            active_items.insert(0, preview);
        }

        if !out.newly_delivered_ids.is_empty() || (exited_protection && !active_items.is_empty()) {
            self.seq = self.seq.saturating_add(1);
            if exited_protection && !active_items.is_empty() {
                out.should_play_sound = true;
            }
        }

        if island_count > 0 {
            let label = if protected {
                crate::i18n::render("poke.hidden", &[("island_count", &island_count)])
            } else {
                crate::i18n::render("poke.count", &[("n", &island_count)])
            };
            out.island_badge = Some(IslandPokeBadge {
                count: island_count,
                protected,
                reason: reason.to_string(),
                label,
            });
        }

        let fp = visible_fingerprint(&active_items);
        let next_visible = !active_items.is_empty();
        out.content_changed = fp != self.last_visible_fingerprint || next_visible != self.last_window_visible;
        self.last_visible_fingerprint = fp;
        self.last_window_visible = next_visible;
        self.top_visible_id = active_items.first().map(|i| i.id.clone());
        self.last_badge = out.island_badge.clone();
        out.visible_items = active_items;
        out
    }
}

/// 解析基础 ISO-8601 UTC 时间戳 `YYYY-MM-DDTHH:MM:SS.sssZ` 为 Unix 毫秒（零外部日期库依赖）。
pub fn parse_iso_ms(s: &str) -> Option<u64> {
    let s = s.trim();
    let bytes = s.as_bytes();
    if bytes.len() < 19 || bytes[4] != b'-' || bytes[7] != b'-' || (bytes[10] != b'T' && bytes[10] != b' ') {
        return None;
    }
    let y: i64 = s[0..4].parse().ok()?;
    let m: i64 = s[5..7].parse().ok()?;
    let d: i64 = s[8..10].parse().ok()?;
    let hh: i64 = s[11..13].parse().ok()?;
    let mm: i64 = s[14..16].parse().ok()?;
    let ss: i64 = s[17..19].parse().ok()?;
    let mut ms: i64 = 0;
    if let Some(dot) = s.get(19..).and_then(|rest| rest.strip_prefix('.')) {
        let digits: String = dot.chars().take_while(|c| c.is_ascii_digit()).collect();
        if !digits.is_empty() {
            let padded = format!("{digits:0<3}");
            ms = padded[..3].parse().ok()?;
        }
    }
    // Howard Hinnant civil-from-days 逆算法，支持所有公历日期
    let y_adj = y - if m <= 2 { 1 } else { 0 };
    let era = if y_adj >= 0 { y_adj } else { y_adj - 399 } / 400;
    let yoe = y_adj - era * 400;
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + doe - 719468;
    let total_secs = days * 86400 + hh * 3600 + mm * 60 + ss;
    u64::try_from(total_secs * 1000 + ms).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(id: &str) -> StrongPokeItem {
        StrongPokeItem {
            id: id.into(),
            source_type: "dm".into(),
            message_id: format!("msg-{id}"),
            group_id: None,
            group_name: None,
            task_seq: None,
            sender_id: "anson".into(),
            sender_name: "李小明".into(),
            note: String::new(),
            summary: "测试强催内容".into(),
            source_sent_at: None,
            state: "pending".into(),
            snooze_until: None,
            snooze_label: None,
            created_at: None,
            is_preview: false,
        }
    }

    #[test]
    fn protected_mode_routes_to_island_then_re_pops_on_exit() {
        let mut rt = StrongPokeRuntime::default();
        rt.sync_incoming(vec![sample("p1"), sample("p2")]);

        // 投屏中：拦截弹窗，收进灵动岛，上报 protected
        let out1 = rt.reconcile(true, "正在共享屏幕或录屏", 10_000);
        assert!(out1.visible_items.is_empty());
        assert!(!out1.should_play_sound);
        assert_eq!(out1.newly_protected_ids, vec!["p1", "p2"]);
        let badge = out1.island_badge.expect("island badge");
        assert_eq!(badge.count, 2);
        assert!(badge.protected);
        assert!(badge.label.contains("已防投屏隐藏"));

        // 退出投屏：立刻补弹两张叠卡并触发提示音
        let out2 = rt.reconcile(false, "", 20_000);
        assert_eq!(out2.visible_items.len(), 2);
        assert!(out2.should_play_sound);
        assert!(out2.content_changed);
        assert!(out2.island_badge.is_none());
        assert_eq!(out2.newly_delivered_ids, vec!["p1", "p2"]);

        // 连续无变化巡检：不再标记 content_changed，防止清空用户输入
        let out3 = rt.reconcile(false, "", 23_000);
        assert_eq!(out3.visible_items.len(), 2);
        assert!(!out3.content_changed);
        assert!(!out3.should_play_sound);
        assert!(out3.was_window_visible);
    }

    #[test]
    fn clicking_island_opens_poke_even_while_protected() {
        let mut rt = StrongPokeRuntime::default();
        rt.sync_incoming(vec![sample("p1")]);
        assert!(rt.reconcile(true, "搭子勿扰模式已开启", 10_000).visible_items.is_empty());

        // 点红条：打开，但不外放咳嗽声
        rt.expand_from_island();
        let out = rt.reconcile(true, "搭子勿扰模式已开启", 11_000);
        assert_eq!(out.visible_items.len(), 1);
        assert!(!out.should_play_sound);
        assert!(out.island_badge.is_none());

        // 打开期间新来的一条照旧拦下
        rt.sync_incoming(vec![sample("p1"), sample("p2")]);
        let out = rt.reconcile(true, "搭子勿扰模式已开启", 12_000);
        assert_eq!(out.visible_items.len(), 1);
        assert_eq!(out.island_badge.map(|b| b.count), Some(1));

        // 再点 × 收回灵动岛
        rt.collapse_to_island("p1");
        assert!(rt.reconcile(true, "搭子勿扰模式已开启", 13_000).visible_items.is_empty());
    }

    #[test]
    fn opened_poke_is_hidden_again_when_sharing_starts() {
        let sharing = "正在共享屏幕或录屏";
        // 平时点开、勿扰时点开，之后开始投屏都要收起；投屏中再点才打开
        for before in [(false, ""), (true, "搭子勿扰模式已开启")] {
            let mut rt = StrongPokeRuntime::default();
            rt.sync_incoming(vec![sample("p1")]);
            let _ = rt.reconcile(before.0, before.1, 10_000);
            rt.expand_from_island();
            assert_eq!(rt.reconcile(before.0, before.1, 11_000).visible_items.len(), 1);
            assert!(rt.reconcile(true, sharing, 12_000).visible_items.is_empty());
            rt.expand_from_island();
            assert_eq!(rt.reconcile(true, sharing, 13_000).visible_items.len(), 1);
        }
    }

    #[test]
    fn preview_does_not_replay_on_every_check_while_a_poke_is_pending() {
        let mut rt = StrongPokeRuntime::default();
        rt.sync_incoming(vec![sample("p1")]);
        let _ = rt.reconcile(false, "", 1_000);
        rt.collapse_to_island("p1");
        let _ = rt.reconcile(false, "", 2_000);
        assert_eq!(rt.top_visible_id, None);

        rt.trigger_preview(POKE_STYLE_WIGGLE);
        assert!(rt.reconcile(false, "", 3_000).content_changed);
        assert!(rt.top_visible_id.as_deref().is_some_and(|id| id.starts_with("preview-")));
        for now in [6_000, 9_000] {
            let out = rt.reconcile(false, "", now);
            assert!(!out.should_play_sound && !out.content_changed);
        }
    }

    #[test]
    fn snooze_timed_and_after_meeting() {
        let mut rt = StrongPokeRuntime::default();
        rt.sync_incoming(vec![sample("p1")]);
        let _ = rt.reconcile(false, "", 1_000);

        rt.snooze("p1", LocalSnooze::UntilMs(1_000 + 900_000));
        let out1 = rt.reconcile(false, "", 500_000);
        assert!(out1.visible_items.is_empty());
        assert_eq!(out1.island_badge.as_ref().map(|b| b.count), Some(1));

        // 到点重新弹出
        let out2 = rt.reconcile(false, "", 1_000 + 900_001);
        assert_eq!(out2.visible_items.len(), 1);
    }

    #[test]
    fn local_resolve_suppresses_stale_poll_resurrection() {
        let mut rt = StrongPokeRuntime::default();
        rt.sync_incoming(vec![sample("p1")]);
        let _ = rt.reconcile(false, "", 10_000);

        // 用户快捷回复 -> 本地立即结清
        rt.resolve_local("p1", 12_000);
        let out1 = rt.reconcile(false, "", 12_000);
        assert!(out1.visible_items.is_empty());

        // 1 秒后面板旧轮询把 p1 又同步进来 -> 30 秒内必须被抑制，不复活弹窗
        rt.sync_incoming(vec![sample("p1")]);
        let out2 = rt.reconcile(false, "", 13_000);
        assert!(out2.visible_items.is_empty());
        assert!(out2.island_badge.is_none());

        // 超过 30 秒抑制期仍未结清（如接口失败）才会恢复展示
        let out3 = rt.reconcile(false, "", 12_000 + LOCAL_RESOLVE_TTL_MS + 1);
        assert_eq!(out3.visible_items.len(), 1);
    }

    #[test]
    fn collapsed_item_stays_in_island_across_protection_exit_until_manually_expanded() {
        let mut rt = StrongPokeRuntime::default();
        let mut collapsed_item = sample("p1");
        collapsed_item.state = "snoozed".into();
        collapsed_item.snooze_label = Some(COLLAPSED_LABEL.into());
        rt.sync_incoming(vec![collapsed_item]);

        // 进入再退出保护态，主动点 × 收起的条目不应自动重弹
        let _ = rt.reconcile(true, "开会中", 10_000);
        let out1 = rt.reconcile(false, "", 20_000);
        assert!(out1.visible_items.is_empty());
        assert_eq!(out1.island_badge.as_ref().map(|b| b.count), Some(1));

        // 用户点击灵动岛手动展开 -> 重新弹出正中央
        rt.expand_from_island();
        let out2 = rt.reconcile(false, "", 25_000);
        assert_eq!(out2.visible_items.len(), 1);
        assert!(out2.content_changed);
    }

    #[test]
    fn parses_iso_timestamp() {
        assert_eq!(parse_iso_ms("1970-01-01T00:00:00.000Z"), Some(0));
        assert_eq!(parse_iso_ms("2026-12-11T08:00:00.500Z"), Some(1796976000500));
    }
}
