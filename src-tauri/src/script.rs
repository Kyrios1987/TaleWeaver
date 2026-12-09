// 剧本格式渲染：把「剧本卡片」文档树渲染成剧本排版行。
//
// 预览（前端弹窗）与导出（txt / md / docx / pdf）共用这一份渲染结果，
// 保证「预览看到什么样，导出就是什么样」。
//
// 卡片结构（与前端 src/scriptcard.ts 对应）：
//   { id:"meta", type:"script_meta", attrs:{ 内外景 / 地点 / 时间 / 布景 / 冲突 … } }
//   { id:"i1",   type:"script_item", attrs:{ kind, who }, content:[{ text }] }

use serde::Serialize;
use serde_json::Value;

use crate::store::ProjectType;

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    /// 场次标题（第 N 场　内景　客厅　夜）
    Heading,
    /// 结构字段行（布景：… / 冲突：…）
    Meta,
    /// 动作 / 舞台指示
    Action,
    /// 人物名行（对白 / 画外音 / 独白 / 旁白）
    Character,
    /// 台词正文
    Dialogue,
    /// 转场
    Transition,
    /// 提示 / 拍摄备注
    Note,
}

#[derive(Clone, Serialize)]
pub struct Line {
    pub role: Role,
    pub text: String,
}

pub fn is_script(kind: ProjectType) -> bool {
    matches!(kind, ProjectType::Film | ProjectType::Stage | ProjectType::Short)
}

fn text_of(node: &Value) -> String {
    node["content"].as_array().into_iter().flatten()
        .filter_map(|run| run["text"].as_str())
        .collect::<String>()
        .trim()
        .to_owned()
}

fn attr<'a>(node: &'a Value, key: &str) -> &'a str {
    node["attrs"][key].as_str().unwrap_or("")
}

/// 各类型的结构字段（顺序即导出顺序）：(attrs 键, 中文标签)
fn meta_fields(kind: ProjectType) -> &'static [(&'static str, &'static str)] {
    match kind {
        ProjectType::Film => &[
            ("intExt", "内外景"),
            ("location", "地点"),
            ("time", "时间"),
            ("note", "拍摄备注"),
        ],
        ProjectType::Stage => &[
            ("set", "布景"),
            ("props", "道具"),
            ("lighting", "灯光"),
            ("music", "音乐"),
            ("sound", "音效"),
        ],
        ProjectType::Short => &[
            ("conflict", "冲突"),
            ("reversal", "反转 / 爆点"),
            ("emotion", "情绪节点"),
            ("hook", "集尾悬念"),
        ],
        _ => &[],
    }
}

/// 影视的内外景 / 地点 / 时间拼进场次标题行，其余字段单独成行
fn heading_fields(kind: ProjectType) -> &'static [&'static str] {
    match kind {
        ProjectType::Film => &["intExt", "location", "time"],
        _ => &[],
    }
}

/// 一张卡片 → 剧本排版行
pub fn render(kind: ProjectType, title: &str, document: &Value) -> Vec<Line> {
    let mut lines: Vec<Line> = Vec::new();
    let nodes = document["nodes"].as_array().cloned().unwrap_or_default();

    let meta = nodes.iter().find(|n| n["type"].as_str() == Some("script_meta")).cloned();

    // 场次标题：标题 + 影视的内外景 / 地点 / 时间
    let mut head = title.trim().to_owned();
    if let Some(meta) = &meta {
        for key in heading_fields(kind) {
            let value = attr(meta, key).trim();
            if !value.is_empty() {
                head.push_str("\u{3000}");
                head.push_str(value);
            }
        }
    }
    if !head.is_empty() {
        lines.push(Line { role: Role::Heading, text: head });
    }

    // 其余结构字段
    if let Some(meta) = &meta {
        for (key, label) in meta_fields(kind) {
            if heading_fields(kind).contains(key) {
                continue;
            }
            let value = attr(meta, key).trim();
            if value.is_empty() {
                continue;
            }
            let role = if *key == "note" { Role::Note } else { Role::Meta };
            lines.push(Line { role, text: format!("{label}：{value}") });
        }
    }

    // 条目
    for node in nodes.iter().filter(|n| n["type"].as_str() == Some("script_item")) {
        let item_kind = attr(node, "kind");
        let who = attr(node, "who").trim();
        let text = text_of(node);
        match item_kind {
            "dialogue" => {
                if who.is_empty() && text.is_empty() { continue; }
                lines.push(Line { role: Role::Character, text: who.to_owned() });
                if !text.is_empty() {
                    lines.push(Line { role: Role::Dialogue, text });
                }
            }
            "vo" => {
                if who.is_empty() && text.is_empty() { continue; }
                lines.push(Line { role: Role::Character, text: format!("{who}（画外音）") });
                if !text.is_empty() {
                    lines.push(Line { role: Role::Dialogue, text });
                }
            }
            "monologue" => {
                if who.is_empty() && text.is_empty() { continue; }
                lines.push(Line { role: Role::Character, text: format!("{who}（独白）") });
                if !text.is_empty() {
                    lines.push(Line { role: Role::Dialogue, text });
                }
            }
            "narration" => {
                if text.is_empty() { continue; }
                lines.push(Line { role: Role::Character, text: "旁白".to_owned() });
                lines.push(Line { role: Role::Dialogue, text });
            }
            "transition" => {
                if text.is_empty() { continue; }
                lines.push(Line { role: Role::Transition, text });
            }
            "note" => {
                if text.is_empty() { continue; }
                lines.push(Line { role: Role::Note, text });
            }
            "enter" => {
                let joined = [who, text.as_str()].iter().filter(|s| !s.is_empty()).cloned().collect::<Vec<_>>().join(" ");
                if joined.is_empty() { continue; }
                lines.push(Line { role: Role::Action, text: joined });
            }
            // action / direction / 未知类型一律按动作处理
            _ => {
                if text.is_empty() { continue; }
                lines.push(Line { role: Role::Action, text });
            }
        }
    }

    lines
}

// ===== 纯文本 / Markdown =====

pub fn to_txt(sections: &[(Option<String>, String, Vec<Line>)]) -> String {
    let mut out = String::new();
    for (group, title, lines) in sections {
        if let Some(g) = group {
            out.push_str(g);
            out.push_str("\n\n");
        }
        let _ = title;
        for line in lines {
            match line.role {
                Role::Heading => {
                    out.push_str(&line.text);
                    out.push_str("\n\n");
                }
                Role::Meta => {
                    out.push_str(&line.text);
                    out.push('\n');
                }
                Role::Action => {
                    out.push_str("\u{3000}\u{3000}");
                    out.push_str(&line.text);
                    out.push_str("\n\n");
                }
                Role::Character => {
                    out.push_str("\u{3000}\u{3000}\u{3000}\u{3000}");
                    out.push_str(&line.text);
                    out.push('\n');
                }
                Role::Dialogue => {
                    out.push_str("\u{3000}\u{3000}");
                    out.push_str(&line.text);
                    out.push_str("\n\n");
                }
                Role::Transition => {
                    out.push_str(&line.text);
                    out.push_str("\n\n");
                }
                Role::Note => {
                    out.push_str("（");
                    out.push_str(&line.text);
                    out.push_str("）\n");
                }
            }
        }
        out.push('\n');
    }
    out
}

pub fn to_md(sections: &[(Option<String>, String, Vec<Line>)]) -> String {
    let mut out = String::new();
    for (group, title, lines) in sections {
        if let Some(g) = group {
            out.push_str("# ");
            out.push_str(g);
            out.push_str("\n\n");
        }
        let _ = title;
        for line in lines {
            match line.role {
                Role::Heading => {
                    out.push_str("## ");
                    out.push_str(&line.text);
                    out.push_str("\n\n");
                }
                Role::Meta => {
                    out.push_str("**");
                    out.push_str(&line.text);
                    out.push_str("**\n\n");
                }
                Role::Action => {
                    out.push_str(&line.text);
                    out.push_str("\n\n");
                }
                Role::Character => {
                    out.push_str("**");
                    out.push_str(&line.text);
                    out.push_str("**\n\n");
                }
                Role::Dialogue => {
                    out.push_str("> ");
                    out.push_str(&line.text);
                    out.push_str("\n\n");
                }
                Role::Transition => {
                    out.push_str("*");
                    out.push_str(&line.text);
                    out.push_str("*\n\n");
                }
                Role::Note => {
                    out.push_str("*（");
                    out.push_str(&line.text);
                    out.push_str("）*\n\n");
                }
            }
        }
    }
    out
}

/// 供前端预览：只给行，不做排版决策
pub fn preview(sections: &[(Option<String>, String, Vec<Line>)]) -> Value {
    serde_json::json!({
        "sections": sections.iter().map(|(group, title, lines)| serde_json::json!({
            "group": group,
            "title": title,
            "lines": lines.iter().map(|l| serde_json::json!({
                "role": l.role,
                "text": l.text,
            })).collect::<Vec<_>>(),
        })).collect::<Vec<_>>(),
    })
}
