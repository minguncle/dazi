//! 加急的客户端队列与延后状态机。
//!
//! 职责：
//! - 维护从面板同步进来的未结清加急列表（逐条处理）；
//! - 区分「正中央弹出态」与「防投屏/开会/手动收起至灵动岛态」；
//! - 维护本地延后（10 分钟及旧版的 15 分钟 / 1 小时 / 散会后）、短期已处理抑制防复活及保护态退出后的补弹判定；
//! - 追踪上次下发快照指纹，避免后台 3 秒巡检在无变化时反复重绘弹窗；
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tier: Option<String>,
    #[serde(default)]
    pub ai_proxy: bool,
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

/// 只把展示所需的元数据送到浮窗；正文、备注和 AI 原话留在原会话。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PokeViewItem {
    id: String,
    source_type: String,
    group_name: Option<String>,
    sender_name: String,
    source_sent_at: Option<String>,
    created_at: Option<String>,
    ai_proxy: bool,
    is_preview: bool,
}

impl From<&StrongPokeItem> for PokeViewItem {
    fn from(item: &StrongPokeItem) -> Self {
        Self {
            id: item.id.clone(),
            source_type: item.source_type.clone(),
            group_name: item.group_name.clone(),
            sender_name: item.sender_name.clone(),
            source_sent_at: item.source_sent_at.clone(),
            created_at: item.created_at.clone(),
            ai_proxy: item.ai_proxy,
            is_preview: item.is_preview,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PokeViewSnapshot {
    pub items: Vec<PokeViewItem>,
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
    pub last_visible_items: Vec<PokeViewItem>,
    pub last_window_visible: bool,
    /// 现在弹窗最上面那张卡（含预览）的 ID：系统要求关窗时收起它。
    pub top_visible_id: Option<String>,
    pub seq: u64,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct ReconcileOutcome {
    pub visible_items: Vec<PokeViewItem>,
    pub island_badge: Option<IslandPokeBadge>,
    pub newly_delivered_ids: Vec<String>,
    pub newly_protected_ids: Vec<String>,
    pub should_play_sound: bool,
    /// 可见队列或窗口显示状态是否相较上次发生了实质变化（无变化时不重复 eval/show，避免打断用户输入）。
    pub content_changed: bool,
    pub was_window_visible: bool,
}

impl StrongPokeRuntime {
    pub fn sync_incoming(&mut self, mut items: Vec<StrongPokeItem>) {
        items.retain(|item| matches!(item.tier.as_deref(), None | Some("urgent")));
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

    pub fn trigger_preview(&mut self) {
        self.seq = self.seq.saturating_add(1);
        self.preview_item = Some(StrongPokeItem {
            id: format!("preview-{}", self.seq),
            source_type: "dm".into(),
            message_id: "preview".into(),
            group_id: None,
            group_name: Some(crate::i18n::t("poke.live").into()),
            task_seq: None,
            sender_id: "preview".into(),
            sender_name: crate::i18n::t("poke.example").into(),
            tier: None,
            ai_proxy: false,
            note: String::new(),
            summary: String::new(),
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
        let mut active_items = Vec::new();
        let mut island_count = 0usize;
        let mut resumed = false;

        for item in &self.incoming {
            if self.locally_resolved.contains_key(&item.id) {
                continue;
            }
            let timed_reminder = matches!(self.local_snooze.get(&item.id), Some(LocalSnooze::UntilMs(_)))
                || (item.state == "snoozed" && item.snooze_until.is_some());
            let expanded = !timed_reminder && self.manually_expanded.contains(&item.id);
            let snoozed_locally = match self.local_snooze.get(&item.id) {
                Some(LocalSnooze::UntilMs(until)) => *until > now_ms,
                Some(LocalSnooze::AfterMeeting) => true,
                None => false,
            };
            let server_collapsed = item.state == "snoozed"
                && item.snooze_until.is_none()
                && item.snooze_label.as_deref() == Some(COLLAPSED_LABEL);
            // 只有「散会后」随保护结束释放，重启后仍要等服务端的定时提醒到点。
            let snoozed_server = !expanded && item.state == "snoozed" && match item.snooze_until.as_deref() {
                Some(ts) => parse_iso_ms(ts).is_some_and(|ms| ms > now_ms),
                None => server_collapsed || (!exited_protection && item.snooze_label.as_deref() == Some("散会后")),
            };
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
            resumed |= self.local_snooze.remove(&item.id).is_some() && !protected;
            active_items.push(PokeViewItem::from(item));
        }

        if let Some(preview) = &self.preview_item {
            // 偏好设置里主动点的预览卡片不受保护态阻塞，方便用户切完当场感受。
            // 动效和声音只在点预览那一下由调用方放一次，这里不能标记，否则有未处理催办时每 3 秒巡检都会重播。
            active_items.insert(0, PokeViewItem::from(preview));
        }

        if !out.newly_delivered_ids.is_empty() || resumed || (exited_protection && !active_items.is_empty()) {
            self.seq = self.seq.saturating_add(1);
            if resumed || (exited_protection && !active_items.is_empty()) {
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

        let next_visible = !active_items.is_empty();
        out.content_changed = active_items != self.last_visible_items || next_visible != self.last_window_visible;
        if out.content_changed { self.last_visible_items.clone_from(&active_items); }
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

// ---- 弹在哪块屏上 ----

/// 一块屏，或屏上能用的那一块（去掉菜单栏、任务栏）。左上角为原点，几块屏用同一套坐标。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Area {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

/// Mac 上卡片上方留出空余高度的几分之几：系统自己的「居中」就是这样偏上的（真机量得），单屏的人看到的位置不变。
#[cfg(any(target_os = "macos", test))]
pub const MAC_TOP_SHARE: f64 = 0.25;

/// 鼠标在哪块屏上（下标）。不在任何一块里（几块屏没对齐留出的空当）时取离得最近的。
/// 取不到鼠标位置、或一块屏也没有时不挑（`None`），弹窗照旧居中。
pub fn screen_under_mouse(screens: &[Area], mouse: Option<(f64, f64)>) -> Option<usize> {
    let (x, y) = mouse.filter(|(x, y)| x.is_finite() && y.is_finite())?;
    if let Some(at) = screens.iter().position(|s| x >= s.x && x < s.x + s.w && y >= s.y && y < s.y + s.h) {
        return Some(at);
    }
    let away = |s: &Area| {
        let dx = (s.x - x).max(x - (s.x + s.w)).max(0.);
        let dy = (s.y - y).max(y - (s.y + s.h)).max(0.);
        dx * dx + dy * dy
    };
    (0..screens.len()).min_by(|&a, &b| away(&screens[a]).total_cmp(&away(&screens[b])))
}

/// 放在这块地方中间时窗口的左上角；`top_share` 是空余高度里留在上方的份额（0.5 就是正中）。放不下时从左上角放起。
pub fn centred_in(area: Area, size: (f64, f64), top_share: f64) -> (f64, f64) {
    let spare = |room: f64, need: f64| (room - need).max(0.);
    ((area.x + spare(area.w, size.0) / 2.).round(), (area.y + spare(area.h, size.1) * top_share).round())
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
            tier: None,
            ai_proxy: false,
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
    fn the_card_comes_up_on_the_screen_the_mouse_is_on() {
        // 真机量到的三块屏（逻辑坐标，左上角为原点）：中间主屏，左边是笔记本自己的屏（两倍缩放、低 54），右边一块外接屏。
        let screens = [
            Area { x: 0., y: 0., w: 1920., h: 1080. },
            Area { x: -1512., y: 54., w: 1512., h: 993. },
            Area { x: 1920., y: 0., w: 1920., h: 1080. },
        ];
        let on = |x: f64, y: f64| screen_under_mouse(&screens, Some((x, y)));
        assert_eq!((on(729., 553.), on(-700., 500.), on(2500., 10.)), (Some(0), Some(1), Some(2)));
        // 两块屏挨着的那条线算右边那块的；顶到最边上也还在自己那块。
        assert_eq!((on(-1., 500.), on(0., 500.), on(1919.9, 0.), on(1920., 0.)), (Some(1), Some(0), Some(0), Some(2)));
        assert_eq!((on(-1512., 54.), on(3839., 1079.)), (Some(1), Some(2)));
        // 左屏比主屏低，它上面那一条不属于任何屏：取离得最近的一块。
        assert_eq!((on(-700., 20.), on(3900., 2000.)), (Some(1), Some(2)));
        // 上下摆的两块屏，上面那块纵坐标是负的。
        let stacked = [Area { x: 0., y: 0., w: 1440., h: 900. }, Area { x: -240., y: -1080., w: 1920., h: 1080. }];
        assert_eq!(screen_under_mouse(&stacked, Some((700., -1.))), Some(1));
        assert_eq!(screen_under_mouse(&stacked, Some((700., 0.))), Some(0));
        // 取不到鼠标、或一块屏也没有：不挑，照旧。
        assert_eq!(screen_under_mouse(&screens, None), None);
        assert_eq!(screen_under_mouse(&screens, Some((f64::NAN, 3.))), None);
        assert_eq!(screen_under_mouse(&[], Some((1., 1.))), None);
    }

    #[test]
    fn the_card_is_centred_in_the_part_of_the_screen_that_is_free() {
        // 主屏的可用区（去掉菜单栏 30、程序坞 83）：和系统自己居中量到的落点一样，单屏的人看到的位置不变。
        let main = Area { x: 0., y: 30., w: 1920., h: 967. };
        assert_eq!(centred_in(main, (370., 280.), MAC_TOP_SHARE), (775., 202.));
        let left = Area { x: -1512., y: 99., w: 1512., h: 948. };
        assert_eq!(centred_in(left, (370., 280.), MAC_TOP_SHARE), (-941., 266.));
        assert_eq!(centred_in(left, (370., 280.), 0.5), (-941., 433.));
        // 可用区比卡片还小：从左上角放起，不跑到屏幕外面。
        assert_eq!(centred_in(Area { x: 100., y: 50., w: 300., h: 200. }, (370., 280.), 0.5), (100., 50.));
    }

    #[test]
    fn later_resumes_once_after_ten_minutes_and_after_call() {
        let mut rt = StrongPokeRuntime::default();
        rt.sync_incoming(vec![sample("p1")]);
        assert!(rt.reconcile(false, "", 1_000).should_play_sound);
        rt.snooze("p1", LocalSnooze::UntilMs(601_000));
        assert!(rt.reconcile(false, "", 600_999).visible_items.is_empty());
        rt.reconcile(true, "正在通话", 600_999);
        rt.expand_from_island();

        let waiting = rt.reconcile(true, "正在通话", 601_000);
        assert!(waiting.visible_items.is_empty());
        assert!(!waiting.should_play_sound);
        assert_eq!(waiting.island_badge.unwrap().label, crate::i18n::render("poke.hidden", &[("island_count", &1)]));
        let resumed = rt.reconcile(false, "", 604_000);
        assert_eq!(resumed.visible_items.len(), 1);
        assert!(resumed.should_play_sound);
        assert!(resumed.newly_delivered_ids.is_empty());
        assert!(!rt.reconcile(false, "", 607_000).should_play_sound);
    }

    #[test]
    fn protection_exit_respects_server_timer_after_restart() {
        let mut rt = StrongPokeRuntime::default();
        let mut item = sample("later");
        item.state = "snoozed".into();
        item.snooze_until = Some("1970-01-01T00:10:00.000Z".into());
        rt.sync_incoming(vec![item]);
        rt.reconcile(true, "正在通话", 1_000);
        let early = rt.reconcile(false, "", 2_000);
        assert!(early.visible_items.is_empty() && !early.should_play_sound);
        let due = rt.reconcile(false, "", 600_000);
        assert_eq!(due.visible_items.len(), 1);
        assert!(due.should_play_sound);
        assert!(!rt.reconcile(false, "", 603_000).should_play_sound);
    }

    #[test]
    fn popup_snapshot_keeps_only_metadata_and_never_accepts_normal_nudges() {
        let mut rt = StrongPokeRuntime::default();
        let mut normal = sample("normal");
        normal.tier = Some("normal".into());
        let mut proxy = sample("proxy");
        proxy.tier = Some("urgent".into());
        proxy.ai_proxy = true;
        proxy.note = "备注正文".into();
        rt.sync_incoming(vec![normal, proxy, sample("legacy")]);
        let outcome = rt.reconcile(false, "", 1_000);
        assert_eq!(outcome.visible_items.len(), 2);
        let json = serde_json::to_value(&rt.last_visible_items[0]).unwrap();
        assert_eq!(json["id"], "proxy");
        assert_eq!(json["aiProxy"], true);
        assert!(json.get("summary").is_none());
        assert!(json.get("note").is_none());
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
        assert!(badge.label == crate::i18n::render("poke.hidden", &[("island_count", &2)]));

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

        rt.trigger_preview();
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
