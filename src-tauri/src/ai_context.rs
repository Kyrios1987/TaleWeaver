//! 写前上下文包（阶段 0 方案的可运行原型）。
//!
//! 动机：前端 `Writer.tsx` 的 `aiContext`（2262 行起）只做了三件事——正文截 3000 字、
//! 角色只取 `bio`、设定只取顶层节点。结果是「角色表格里填的背景/性格全丢、子设定整棵
//! 子树丢、40 个角色平铺稀释预算」。本模块把组装搬到 Rust，按**预算装箱 + 命中筛选**
//! 产出分块上下文包，纯函数、可单测。
//!
//! 与锻炉 briefing 的对应关系：分块标题、优先级、按预算裁剪一一对应；不做的是账本/
//! 伏笔/时点推演——那是另一条线。

use serde::Serialize;
use serde_json::{json, Value};

use crate::store::{self, Error, Project, Result};

/// 装箱参数。默认值照「一章 3000～4000 字 + 十个角色」的口径给。
#[derive(Clone, Debug)]
pub struct Options {
    /// 上下文包总字符预算
    pub budget_chars: usize,
    /// 命中角色最多注入几个
    pub max_characters: usize,
    /// 命中设定最多注入几条
    pub max_settings: usize,
    /// 上一章结尾保留多少字
    pub prev_tail_chars: usize,
    /// 单个角色最多多少字
    pub per_character_cap: usize,
    /// 单条设定最多多少字
    pub per_setting_cap: usize,
    /// 本章章纲最多多少字
    pub chapter_outline_cap: usize,
    /// 总纲/卷纲最多多少字
    pub book_outline_cap: usize,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            budget_chars: 8000,
            max_characters: 8,
            max_settings: 10,
            prev_tail_chars: 800,
            per_character_cap: 600,
            per_setting_cap: 400,
            chapter_outline_cap: 1200,
            book_outline_cap: 600,
        }
    }
}

impl Options {
    /// 把设置页的预算换算成这一轮 Options（1.8.4）。
    ///
    /// 上下各留一道边：低于 2000 连「本章章纲 + 上一章结尾」都装不下，等于给了个空上下文；
    /// 高于 120000 就不是打包而是把整本书灌进去，费用用户自己承担，但得有个上限。
    /// `None`（没设过）直接用默认的 8000。
    pub fn from_budget(budget: Option<i64>) -> Self {
        let mut opts = Self::default();
        if let Some(chars) = budget {
            opts.budget_chars = chars.clamp(2000, 120_000) as usize;
        }
        opts
    }
}

/// 一个角色进上下文时要带的信息（由调用方从 planning 里拼好，**全字段**）。
#[derive(Clone, Debug)]
pub struct CharacterEntry {
    pub name: String,
    pub aliases: Vec<String>,
    /// 已经拼好的档案正文：小传 + 表格字段（背景/性格/外貌/…）
    pub text: String,
}

/// 一条设定。`path` 形如「雾港 › 灯塔区 › 巡夜人小屋」，用于祖先链补全。
#[derive(Clone, Debug)]
pub struct SettingEntry {
    pub path: String,
    pub name: String,
    pub text: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct Block {
    pub id: &'static str,
    pub title: String,
    pub text: String,
    /// 1.8.5：这块里具体装了谁（角色名 / 设定路径），给面板做「引用可追溯」。
    /// 只带名字不带正文——面板要的是「凭什么这么说」，不是再读一遍内容。
    pub items: Vec<String>,
}

impl Block {
    pub fn chars(&self) -> usize {
        self.title.chars().count() + self.text.chars().count()
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct Packet {
    pub blocks: Vec<Block>,
    pub stats: Value,
}

impl Packet {
    /// 渲染成给模型看的 system 文本：分块标题 + 正文。
    pub fn render(&self) -> String {
        self.blocks
            .iter()
            .map(|b| format!("【{}】\n{}", b.title, b.text))
            .collect::<Vec<_>>()
            .join("\n\n")
    }
}

fn count(text: &str) -> usize {
    text.chars().count()
}

fn head(text: &str, n: usize) -> String {
    if count(text) <= n {
        return text.to_owned();
    }
    let mut out: String = text.chars().take(n).collect();
    out.push('…');
    out
}

fn tail(text: &str, n: usize) -> String {
    if count(text) <= n {
        return text.to_owned();
    }
    let take = count(text) - n;
    let out: String = text.chars().skip(take).collect();
    format!("…{out}")
}

/// 头尾拼接：超长正文既保留开场语境，也保留「刚写到哪儿」。
fn head_tail(text: &str, n: usize) -> String {
    if count(text) <= n {
        return text.to_owned();
    }
    let head_len = n * 2 / 5;
    let tail_len = n - head_len;
    let head_part: String = text.chars().take(head_len).collect();
    let tail_part: String = text.chars().skip(count(text) - tail_len).collect();
    format!("{head_part}\n……（中段略）……\n{tail_part}")
}

/// 「上一章结尾」：按段落往回取，最多 `max_paragraphs` 段、总长不超过 `max_chars`。
///
/// 原来直接 `tail(text, 800)`：上一章不足 800 字时**整章原样塞进去**，等于把大半篇幅
/// 花在重读上一章。结尾要的是「上一段收在哪儿」，不是「上一章写了什么」。
pub fn tail_paragraphs(text: &str, max_chars: usize, max_paragraphs: usize) -> String {
    let paragraphs: Vec<&str> = text
        .split('\n')
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    let mut picked: Vec<&str> = Vec::new();
    let mut used = 0usize;
    for paragraph in paragraphs.iter().rev() {
        if picked.len() >= max_paragraphs {
            break;
        }
        let len = count(paragraph);
        if !picked.is_empty() && used + len > max_chars {
            break;
        }
        picked.push(paragraph);
        used += len;
    }
    picked.reverse();
    let joined = picked.join("\n");
    if joined.is_empty() {
        return String::new();
    }
    // 单段就超长：只能截尾
    tail(&joined, max_chars)
}

// ===== 从作品数据装配上下文包（Rust 侧唯一入口）=====

/// 章节 JSON → 纯文本（段落一行一段）
pub fn doc_text(document: &Value) -> String {
    store::paragraphs(document).join("\n")
}

/// 富文本（大纲里存的 `<p>…</p>`）→ 纯文本
pub fn html_text(html: &str) -> String {
    let mut out = String::new();
    let mut in_tag = false;
    let mut tag = String::new();
    for ch in html.chars() {
        match ch {
            '<' => {
                in_tag = true;
                tag.clear();
            }
            '>' if in_tag => {
                in_tag = false;
                // 块级标签换行，行内标签直接吃
                let name = tag.trim_start_matches('/').split_whitespace().next().unwrap_or("");
                if matches!(name, "p" | "div" | "br" | "li" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6" | "tr") {
                    out.push('\n');
                }
            }
            _ if in_tag => tag.push(ch),
            '&' => out.push('&'),
            c => out.push(c),
        }
    }
    let decoded = out
        .replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'");
    decoded
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

/// 角色档案的字段顺序：表格里最常填的三项排前面，其余按名字排在后面。
/// （planning 存的是 JSON 对象，读回来默认是字典序，不额外排一下会变成「外貌/性格/背景」）
const FIELD_ORDER: [&str; 3] = ["背景", "性格", "外貌"];

fn character_entries(characters: &[Value]) -> Vec<CharacterEntry> {
    characters
        .iter()
        .map(|character| {
            let mut parts: Vec<String> = Vec::new();
            if let Some(bio) = character["bio"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
                parts.push(bio.to_owned());
            }
            if let Some(fields) = character["fields"].as_object() {
                let mut keys: Vec<&String> = fields.keys().collect();
                keys.sort_by_key(|key| {
                    FIELD_ORDER
                        .iter()
                        .position(|name| *name == key.as_str())
                        .unwrap_or(FIELD_ORDER.len())
                });
                for key in keys {
                    if let Some(text) = fields[key].as_str().map(str::trim).filter(|s| !s.is_empty()) {
                        parts.push(format!("{key}：{text}"));
                    }
                }
            }
            CharacterEntry {
                name: character["name"].as_str().unwrap_or("").trim().to_owned(),
                aliases: character["aliases"]
                    .as_array()
                    .map(|list| {
                        list.iter()
                            .filter_map(|alias| alias["text"].as_str())
                            .map(str::trim)
                            .filter(|text| !text.is_empty())
                            .map(str::to_owned)
                            .collect()
                    })
                    .unwrap_or_default(),
                text: parts.join("\n"),
            }
        })
        .filter(|entry| !entry.name.is_empty())
        .collect()
}

/// 设定树 → 扁平条目（path 用于祖先链补全）
pub fn flatten_settings(list: &[Value], parent: &str, out: &mut Vec<SettingEntry>) {
    for setting in list {
        let name = setting["name"].as_str().unwrap_or("").trim();
        if name.is_empty() {
            continue;
        }
        let path = if parent.is_empty() { name.to_owned() } else { format!("{parent} › {name}") };
        out.push(SettingEntry {
            path: path.clone(),
            name: name.to_owned(),
            text: setting["content"].as_str().unwrap_or("").trim().to_owned(),
        });
        if let Some(children) = setting["children"].as_array() {
            flatten_settings(children, &path, out);
        }
    }
}

/// 为某一章组装上下文包：上一章正文、当前章、章纲、总纲、角色、设定全部由本函数自己取，
/// 前端只负责把「编辑器里还没落盘的最新稿」传进来（`live`）。
pub fn for_document(
    project: &Project,
    document: &str,
    live: Option<&str>,
    opts: &Options,
) -> Result<Packet> {
    let details = project.details()?;
    let documents = details["documents"].as_array().cloned().unwrap_or_default();
    let index = documents
        .iter()
        .position(|doc| doc["id"].as_str() == Some(document))
        .ok_or(Error::Missing("该章节"))?;

    let prev_text = match index.checked_sub(1).and_then(|i| documents.get(i)) {
        Some(prev) => {
            let id = prev["id"].as_str().unwrap_or_default();
            doc_text(&project.working(id)?.document)
        }
        None => String::new(),
    };

    let chapter_text = match live.map(str::trim).filter(|text| !text.is_empty()) {
        Some(text) => text.to_owned(),
        None => doc_text(&project.working(document)?.document),
    };

    let planning = project.planning()?;
    let content = &planning["content"];
    let empty: Vec<Value> = Vec::new();
    let characters = character_entries(content["characters"].as_array().unwrap_or(&empty));
    let mut settings: Vec<SettingEntry> = Vec::new();
    flatten_settings(content["settings"].as_array().unwrap_or(&empty), "", &mut settings);

    let chapter_outline = html_text(content["outline"]["chapters"][document].as_str().unwrap_or(""));
    let book_outline = html_text(content["outline"]["total"].as_str().unwrap_or(""));

    Ok(build(
        &chapter_text,
        &prev_text,
        &chapter_outline,
        &book_outline,
        &characters,
        &settings,
        opts,
    ))
}

/// 名字是否出现在正文里（名字与全部称谓任一命中即算）。
pub fn mentioned(text: &str, name: &str, aliases: &[String]) -> bool {
    if !name.is_empty() && text.contains(name) {
        return true;
    }
    aliases.iter().any(|a| !a.trim().is_empty() && text.contains(a.as_str()))
}

/// 装箱。
///
/// `chapter_text` 可以是当前章内存稿；`chapter_outline` / `book_outline` 是富文本转出来的纯文本。
pub fn build(
    chapter_text: &str,
    prev_tail: &str,
    chapter_outline: &str,
    book_outline: &str,
    characters: &[CharacterEntry],
    settings: &[SettingEntry],
    opts: &Options,
) -> Packet {
    // 命中判定只在「当前章正文 + 本章章纲」里做：章纲里点名的人，本章一定要出现。
    let probe = format!("{chapter_outline}\n{chapter_text}");

    let mut hit_chars: Vec<&CharacterEntry> = characters
        .iter()
        .filter(|c| mentioned(&probe, &c.name, &c.aliases))
        .collect();
    hit_chars.truncate(opts.max_characters);

    // 设定：命中的节点 + 其祖先链（父设定是子设定的语境，不能只给叶子）。
    let hit_setting_names: Vec<&str> = settings
        .iter()
        .filter(|s| mentioned(&probe, &s.name, &[]))
        .map(|s| s.path.as_str())
        .collect();
    let mut hit_settings: Vec<&SettingEntry> = settings
        .iter()
        .filter(|s| {
            // 自己命中，或自己某条命中设定的路径前缀（= 我是它的祖先）
            mentioned(&probe, &s.name, &[])
                || hit_setting_names
                    .iter()
                    .any(|p| p.starts_with(s.path.as_str()) && *p != s.path.as_str())
        })
        .collect();
    hit_settings.truncate(opts.max_settings);

    // ---- 候选块，按优先级排队 ----
    let mut candidates: Vec<(u8, Block)> = Vec::new();

    if !chapter_outline.trim().is_empty() {
        candidates.push((
            0,
            Block {
                id: "chapter-outline",
                title: "本章章纲".into(),
                items: Vec::new(),
                text: head(chapter_outline.trim(), opts.chapter_outline_cap),
            },
        ));
    }
    if !prev_tail.trim().is_empty() {
        candidates.push((
            1,
            Block {
                id: "prev-tail",
                title: "上一章结尾".into(),
                items: Vec::new(),
                text: tail_paragraphs(prev_tail.trim(), opts.prev_tail_chars, 3),
            },
        ));
    }
    if !hit_chars.is_empty() {
        let text = hit_chars
            .iter()
            .map(|c| {
                let mut one = format!("- {}（本章出场）", c.name);
                let body = if c.aliases.is_empty() {
                    String::new()
                } else {
                    format!("\n  称谓：{}", c.aliases.join("、"))
                };
                one.push_str(&body);
                if !c.text.trim().is_empty() {
                    // 档案是多行（小传 + 背景/性格/外貌…），每行都要跟着缩进，
                    // 否则换行后就跟下一个人物平级了
                    let body = head(c.text.trim(), opts.per_character_cap).replace('\n', "\n  ");
                    one.push_str(&format!("\n  {body}"));
                }
                one
            })
            .collect::<Vec<_>>()
            .join("\n");
        candidates.push((
            2,
            Block {
                id: "characters",
                title: format!("出场角色（命中 {} 人）", hit_chars.len()),
                items: hit_chars.iter().map(|c| c.name.clone()).collect(),
                text,
            },
        ));
    }
    if !hit_settings.is_empty() {
        let text = hit_settings
            .iter()
            .map(|s| {
                if s.text.trim().is_empty() {
                    format!("- {}", s.path)
                } else {
                    format!("- {}：{}", s.path, head(s.text.trim(), opts.per_setting_cap))
                }
            })
            .collect::<Vec<_>>()
            .join("\n");
        candidates.push((
            3,
            Block {
                id: "settings",
                title: format!("相关设定（命中 {} 条）", hit_settings.len()),
                items: hit_settings.iter().map(|s| s.path.clone()).collect(),
                text,
            },
        ));
    }
    if !chapter_text.trim().is_empty() {
        candidates.push((
            4,
            Block {
                id: "chapter-text",
                title: "本章正文（当前稿）".into(),
                items: Vec::new(),
                text: head_tail(chapter_text, opts.budget_chars / 2),
            },
        ));
    }
    if !book_outline.trim().is_empty() {
        candidates.push((
            5,
            Block {
                id: "book-outline",
                title: "总纲".into(),
                items: Vec::new(),
                text: head(book_outline.trim(), opts.book_outline_cap),
            },
        ));
    }

    // ---- 贪心装箱：按优先级吃预算 ----
    candidates.sort_by_key(|(p, _)| *p);
    let mut blocks: Vec<Block> = Vec::new();
    let mut used = 0usize;
    let mut dropped: Vec<&'static str> = Vec::new();
    for (_, block) in candidates {
        let cost = block.chars();
        if used + cost <= opts.budget_chars {
            used += cost;
            blocks.push(block);
        } else {
            dropped.push(block.id);
        }
    }

    let stats = json!({
        "budget": opts.budget_chars,
        "used": used,
        "utilization": if opts.budget_chars == 0 { 0.0 } else { (used as f64 / opts.budget_chars as f64 * 1000.0).round() / 10.0 },
        "charactersTotal": characters.len(),
        "charactersHit": hit_chars.len(),
        "settingsTotal": settings.len(),
        "settingsHit": hit_settings.len(),
        "droppedBlocks": dropped,
    });

    Packet { blocks, stats }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn char_entry(name: &str, aliases: &[&str], text: &str) -> CharacterEntry {
        CharacterEntry {
            name: name.into(),
            aliases: aliases.iter().map(|a| (*a).to_owned()).collect(),
            text: text.into(),
        }
    }

    fn setting(path: &str, name: &str, text: &str) -> SettingEntry {
        SettingEntry { path: path.into(), name: name.into(), text: text.into() }
    }

    #[test]
    fn only_mentioned_characters_are_injected() {
        let chars = vec![
            char_entry("沈砚", &["砚哥".into()], "旧船坞的守夜人"),
            char_entry("顾雪", &[], "夜航会的账房"),
            char_entry("老周", &[], "摆渡的老船夫"),
        ];
        let packet = build("沈砚提着灯走进雾里。", "", "沈砚与老周在码头发难。", "", &chars, &[], &Options::default());
        let text = packet.render();
        assert!(text.contains("沈砚"), "{text}");
        assert!(text.contains("老周"), "章纲点名的人也要算命中：{text}");
        assert!(!text.contains("顾雪"), "没提到的角色不该进上下文：{text}");
        assert_eq!(packet.stats["charactersHit"], 2);
    }

    #[test]
    fn alias_hits_count_as_mention() {
        let chars = vec![char_entry("沈砚", &["砚哥".into()], "守夜人")];
        let packet = build("砚哥没回头。", "", "", "", &chars, &[], &Options::default());
        assert!(packet.render().contains("沈砚"));
    }

    #[test]
    fn hit_setting_pulls_in_its_ancestors() {
        let settings = vec![
            setting("雾港", "雾港", "常年起雾的海港"),
            setting("雾港 › 灯塔区", "灯塔区", "被炸过三次"),
            setting("雾港 › 灯塔区 › 巡夜人小屋", "巡夜人小屋", "沈砚住的地方"),
            setting("烬海", "烬海", "港外那片不结冰的海"),
        ];
        let packet = build("他钻进巡夜人小屋。", "", "", "", &[], &settings, &Options::default());
        let text = packet.render();
        assert!(text.contains("雾港"), "祖先设定必须补上：{text}");
        assert!(text.contains("灯塔区"), "{text}");
        assert!(text.contains("巡夜人小屋"), "{text}");
        assert!(!text.contains("烬海"), "无关设定不该注入：{text}");
    }

    #[test]
    fn all_character_fields_survive_not_just_bio() {
        // 表格模式填的正是这些字段，旧拼装（只取 bio）会把它们全丢掉
        let chars = vec![char_entry("沈砚", &[], "背景：旧船坞守夜人\n性格：寡言")];
        let packet = build("沈砚来了。", "", "", "", &chars, &[], &Options::default());
        let text = packet.render();
        assert!(text.contains("背景"), "{text}");
        assert!(text.contains("性格"), "{text}");
    }

    #[test]
    fn budget_drops_low_priority_blocks() {
        let opts = Options { budget_chars: 60, ..Options::default() };
        let chars = vec![char_entry("沈砚", &[], &"很长的档案".repeat(100))];
        let packet = build(
            &"正文".repeat(2000),
            "上一章结尾……",
            "本章章纲：沈砚登塔",
            "总纲：很长的总纲".repeat(50).as_str(),
            &chars,
            &[],
            &opts,
        );
        assert!(packet.stats["used"].as_u64().unwrap() <= 60);
        let dropped = packet.stats["droppedBlocks"].as_array().unwrap();
        assert!(!dropped.is_empty(), "预算装不下时必须明确丢掉低优先级块");
    }

    #[test]
    fn oversize_chapter_keeps_head_and_tail() {
        let body = format!("{}中间{}", "开场".repeat(100), "结尾".repeat(100));
        let packet = build(&body, "", "", "", &[], &[], &Options { budget_chars: 80, ..Options::default() });
        let text = packet.render();
        assert!(text.contains("中段略"), "超长正文要明确标注省略");
        assert!(text.contains("开场") && text.contains("结尾"), "{text}");
    }

    /// 「上一章结尾」只取末尾几段：上一章再短也不许整章带进来
    #[test]
    fn prev_tail_keeps_only_the_ending() {
        let text = (1..=12).map(|i| format!("第{i}段正文")).collect::<Vec<_>>().join("\n");
        let tail = tail_paragraphs(&text, 800, 3);
        assert!(!tail.contains("第1段"), "整章带进来就是旧行为：{tail}");
        assert!(tail.contains("第12段") && tail.contains("第10段"), "{tail}");
        assert_eq!(tail.lines().count(), 3);
    }

    /// 1.8.4：预算来自设置页，但两边都得有边——太小等于没给上下文，太大就是把整本书灌进去。
    #[test]
    fn budget_from_settings_is_clamped_both_ways() {
        assert_eq!(Options::from_budget(None).budget_chars, 8000, "没设过就用默认 8000");
        assert_eq!(Options::from_budget(Some(10)).budget_chars, 2000, "下限 2000");
        assert_eq!(Options::from_budget(Some(9_999_999)).budget_chars, 120_000, "上限 120000");
        assert_eq!(Options::from_budget(Some(12_000)).budget_chars, 12_000, "区间内原样生效");
    }

    #[test]
    fn prev_tail_respects_char_budget() {
        let text = ["甲".repeat(300), "乙".repeat(300), "丙".repeat(300)].join("\n");
        let tail = tail_paragraphs(&text, 500, 3);
        // 至少保留最后一段；再加一段就超 500 字
        assert_eq!(tail.lines().count(), 1, "{tail}");
        assert!(tail.starts_with('丙'));
    }

    #[test]
    fn html_becomes_text_with_line_breaks() {
        let text = html_text("<p>第一段</p><p>第二段&nbsp;收</p>");
        assert_eq!(text, "第一段\n第二段 收");
    }

    /// 角色表格字段按「背景 / 性格 / 外貌」的常用顺序排，不吃 JSON 字典序
    #[test]
    fn character_fields_keep_readable_order() {
        let characters = vec![json!({
            "name": "沈砚",
            "bio": "",
            "aliases": [{"text": "沈先生"}],
            "fields": {"外貌": "瘦高", "背景": "守夜人", "性格": "寡言"}
        })];
        let entries = character_entries(&characters);
        let lines: Vec<&str> = entries[0].text.lines().collect();
        assert_eq!(lines, vec!["背景：守夜人", "性格：寡言", "外貌：瘦高"]);
        assert_eq!(entries[0].aliases, vec!["沈先生".to_owned()]);
    }
}
