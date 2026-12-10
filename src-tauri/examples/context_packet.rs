//! 用测试作品对比「旧拼装」与「上下文包」两种上下文，产出可核对的证据。
//!
//! 用法：cargo run --example context_packet -- <数据目录>
//!
//! 旧拼装按 `src/views/Writer.tsx:2262-2282` 逐行复刻：
//!   正文 slice(0,3000)、角色只取 bio、设定只取顶层。
//! 新拼装走**生产路径** `ai_context::for_document`（与 App 调的是同一个函数）。

use std::path::PathBuf;

use serde_json::Value;
use taleweaver::ai_context::{self, Options};
use taleweaver::store::Project;

/// 文档 JSON → 正文纯文本（旧拼装用的是前端的 jsonToText，这里取等价最小实现）
fn doc_to_text(doc: &Value) -> String {
    let mut lines: Vec<String> = Vec::new();
    if let Some(nodes) = doc["nodes"].as_array() {
        for node in nodes {
            let mut line = String::new();
            if let Some(spans) = node["content"].as_array() {
                for span in spans {
                    if let Some(text) = span["text"].as_str() {
                        line.push_str(text);
                    }
                }
            }
            if !line.trim().is_empty() {
                lines.push(line);
            }
        }
    }
    lines.join("\n")
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let root = PathBuf::from(std::env::args().nth(1).expect("用法：context_packet <数据目录>"));
    let list = taleweaver::store::list(&root)?;
    let target = list
        .iter()
        .find(|p| serde_json::to_value(p).map(|v| v["title"].as_str() == Some("雾港灯语")).unwrap_or(false))
        .expect("先跑 seed_fixture 生成测试作品");
    let project = Project::open(&root, &target.id)?;

    let details = project.details()?;
    let documents = details["documents"].as_array().cloned().unwrap_or_default();
    let _first_id = documents[0]["id"].as_str().expect("章一").to_owned();
    let second_id = documents[1]["id"].as_str().expect("章二").to_owned();

    let second_text = doc_to_text(&project.working(&second_id)?.document);

    let planning = project.planning()?;
    let content = &planning["content"];
    let raw_characters = content["characters"].as_array().cloned().unwrap_or_default();
    let raw_settings = content["settings"].as_array().cloned().unwrap_or_default();

    // ---------- 旧拼装：逐行复刻 Writer.tsx:2262-2282 ----------
    let old_doc_text: String = second_text.chars().take(3000).collect();
    let old_chars: String = raw_characters
        .iter()
        .map(|c| format!("- {}：{}", c["name"].as_str().unwrap_or(""), c["bio"].as_str().unwrap_or("")))
        .collect::<Vec<_>>()
        .join("\n");
    let old_settings: String = raw_settings
        .iter()
        .map(|s| format!("- {}：{}", s["name"].as_str().unwrap_or(""), s["content"].as_str().unwrap_or("")))
        .collect::<Vec<_>>()
        .join("\n");
    let old_context = format!(
        "【当前章正文】\n{}\n【角色】\n{}\n【设定】\n{}",
        if old_doc_text.is_empty() { "（暂无正文）".to_owned() } else { old_doc_text },
        if old_chars.is_empty() { "（暂无）".to_owned() } else { old_chars },
        if old_settings.is_empty() { "（暂无）".to_owned() } else { old_settings },
    );

    // ---------- 新拼装：生产路径（App 用的就是这一个）----------
    let opts = Options::default();
    let packet = ai_context::for_document(&project, &second_id, None, &opts)?;
    let new_context = packet.render();

    // ---------- 证据 ----------
    let probes: [(&str, &str); 11] = [
        ("角色表格字段「背景」", "背景："),
        ("角色表格字段「性格」", "性格："),
        ("角色别名（阿鹭）", "阿鹭"),
        ("二级设定「巡夜人小屋」", "巡夜人小屋"),
        ("三级设定「灯塔塔基」", "灯塔塔基"),
        ("四级设定「塔基水道」", "塔基水道"),
        ("三级设定「北堤分会」", "北堤分会"),
        ("本章章纲", "塔基遇到白鹭"),
        // 上一章结尾：取的是结尾几段（3 段 / 800 字），不是整章
        ("上一章结尾（末段）", "他数着自己的呼吸"),
        ("上一章开头不应出现（整章不带入）", "雾是从三点钟开始压过来的"),
        ("无关角色「顾雪」不应出现", "顾雪"),
    ];

    println!("== 字数 ==");
    println!("旧拼装：{} 字", old_context.chars().count());
    println!("新拼装：{} 字（预算 {}，用量 {:?}%）", new_context.chars().count(), opts.budget_chars, packet.stats["utilization"]);
    println!("\n== 块结构 ==");
    for block in &packet.blocks {
        println!("  [{}] {} — {} 字", block.id, block.title, block.chars());
    }
    println!("  stats: {}", serde_json::to_string(&packet.stats)?);

    println!("\n== 命中探测（旧 / 新）==");
    for (label, needle) in probes {
        let old_hit = old_context.contains(needle);
        let new_hit = new_context.contains(needle);
        let mark = if label.contains("不应出现") {
            // 「顾雪」是无关角色：旧拼装平铺全书时会带进来，新拼装应该过滤掉
            let verdict = if !new_hit { "✓ 已过滤" } else { "✗ 仍注入" };
            format!("旧={} 新={} {verdict}", if old_hit { "有" } else { "无" }, if new_hit { "有" } else { "无" })
        } else {
            let verdict = if new_hit { "✓" } else { "✗" };
            format!("旧={} 新={} {verdict}", if old_hit { "有" } else { "无" }, if new_hit { "有" } else { "无" })
        };
        println!("  {label}：{mark}");
    }

    let old_path = root.join("..").join("tw-ctx-old.txt");
    let new_path = root.join("..").join("tw-ctx-new.txt");
    std::fs::write(&old_path, &old_context)?;
    std::fs::write(&new_path, &new_context)?;
    println!("\n旧拼装全文 → {}", old_path.display());
    println!("上下文包全文 → {}", new_path.display());

    Ok(())
}
