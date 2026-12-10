// docx 导出：手写最小 OOXML + zip（stored 模式），零第三方 XML 依赖。
// 保留：标题层级、加粗、斜体、首行缩进、段间空行、中文字体（声明不嵌入）。
// 剔除：高亮 / 伏笔 / 角色 / 设定 / 批注 / 状态等写作辅助标记。
use std::path::Path;

use serde::Deserialize;
use serde_json::Value;

use crate::store::{Error, Result};

// ===== 沿用正文排版（作品级 typography，来自 planning_state.typography）=====
// 只有导出弹窗选「沿用正文排版」时才传；不传（None）时输出与标准版式逐字节一致。
// 缺字段一律用产品默认值兜底：宋体 / 16px / 1.9 倍行距 / 首行缩进 / 段间空行。
#[derive(Debug, Clone, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Typography {
    /// 字体名（前端已把字体 id 解析成 family 名，如「宋体」/「微软雅黑」）
    pub font: String,
    /// 正文字号 px（12–100）
    pub font_size_px: f32,
    /// 行高倍数（1.4–3）
    pub line_height: f32,
    /// 首行缩进两字符
    pub text_indent: bool,
    /// 段间空一行
    pub empty_line: bool,
    /// 正文色 #RRGGBB；空串 = 默认黑
    pub font_color: String,
}

impl Default for Typography {
    fn default() -> Self {
        Self {
            font: "宋体".to_owned(),
            font_size_px: 16.0,
            line_height: 1.9,
            text_indent: true,
            empty_line: true,
            font_color: String::new(),
        }
    }
}

impl Typography {
    /// 字体名（去首尾空白；空串回退宋体）
    fn font_name(&self) -> &str {
        let name = self.font.trim();
        if name.is_empty() { "宋体" } else { name }
    }

    /// 字号：px → 半磅（1px = 0.75pt，1pt = 2 半磅）
    fn half_points(&self) -> i64 {
        (self.font_size_px * 1.5).round().max(2.0) as i64
    }

    /// 行距：倍数 → w:line 的 auto 单位（240 = 单倍行距）
    fn line_units(&self) -> i64 {
        (self.line_height * 240.0).round().max(1.0) as i64
    }

    /// 段间空一行 = 整整一行高，单位 twips（w:after 用）。
    /// 推导：行高(px) = fontSizePx × lineHeight；1px = 0.75pt = 15 twips。
    /// 默认 16px / 1.9 → 16 × 1.9 × 15 = 456 twips，与 w:line="456" 等值（正好一整行）。
    fn empty_line_twips(&self) -> i64 {
        (self.font_size_px * self.line_height * 15.0).round().max(0.0) as i64
    }

    /// 正文色：只接受 #RRGGBB
    fn hex_color(&self) -> Option<String> {
        let raw = self.font_color.trim().trim_start_matches('#');
        if raw.len() == 6 && raw.chars().all(|c| c.is_ascii_hexdigit()) {
            Some(raw.to_ascii_uppercase())
        } else {
            None
        }
    }

    /// 正文色 RGB（0–255）；字色为空或不可解析时为 None（pdf 导出用）
    pub fn rgb(&self) -> Option<(u8, u8, u8)> {
        let hex = self.hex_color()?;
        let r = u8::from_str_radix(&hex[0..2], 16).ok()?;
        let g = u8::from_str_radix(&hex[2..4], 16).ok()?;
        let b = u8::from_str_radix(&hex[4..6], 16).ok()?;
        Some((r, g, b))
    }

    /// 正文 run 的 <w:rPr>：字体 → 粗/斜 → 字色 → 字号（顺序按 OOXML schema）
    fn body_rpr(&self, bold: bool, italic: bool) -> String {
        let name = xml_escape(self.font_name());
        let mut out = format!(
            "<w:rPr><w:rFonts w:ascii=\"{name}\" w:eastAsia=\"{name}\" w:hAnsi=\"{name}\"/>"
        );
        if bold {
            out.push_str("<w:b/>");
        }
        if italic {
            out.push_str("<w:i/>");
        }
        if let Some(color) = self.hex_color() {
            out.push_str(&format!("<w:color w:val=\"{color}\"/>"));
        }
        out.push_str(&format!("<w:sz w:val=\"{}\"/></w:rPr>", self.half_points()));
        out
    }

    /// 正文段落的 <w:pPr>：行距 → 首行缩进 → 段后间距
    fn body_ppr(&self) -> String {
        // 段间空一行 = 一整行高（跟随字号 × 行距）；关掉时是 0
        let after = if self.empty_line { self.empty_line_twips() } else { 0 };
        let indent = if self.text_indent { 200 } else { 0 };
        format!(
            "<w:pPr><w:spacing w:after=\"{after}\" w:line=\"{}\" w:lineRule=\"auto\"/><w:ind w:firstLineChars=\"{indent}\"/></w:pPr>",
            self.line_units()
        )
    }
}

// 导出正文的一个结构块（卷名可选 + 章名 + 文档）
pub struct Section {
    pub group: Option<String>,
    pub title: String,
    pub document: Value,
}

enum BlockKind {
    Paragraph,
    Heading(usize),
    ListItem,
    /// 分镜图节点（1.3.0 T04）：attrs.asset 文件名，可能为空串（未设置）
    Image(String),
    /// 分镜时长节点（1.3.0 T04）：文案「时长：入点 X · 出点 Y」已放入 runs
    Duration,
}

struct Run {
    text: String,
    bold: bool,
    italic: bool,
}

struct Block {
    kind: BlockKind,
    runs: Vec<Run>,
}

/// 转义成 XML 文本/属性可用的串。
///
/// 顺手剔除 XML 1.0 的 Char 产生式不允许的字符：正文是用户粘贴进来的，
/// 从 Word / PDF / 网页复制常带 U+000B（软换行）、U+000C（分页），偶尔还有
/// U+0001–U+0008 这类旧编码残留。它们写进 document.xml 会让整份 docx
/// **不是 well-formed XML** —— Word 只会报「文件已损坏，无法打开」，而不是丢一段字。
/// 放在这个唯一出口上，正文、剧本、标题、属性名一律覆盖到。
/// （`\t` / `\n` / `\r` 合法，不在剔除范围内。）
fn xml_escape(s: &str) -> String {
    let clean: String = s.chars().filter(|c| !is_xml_illegal(*c)).collect();
    clean
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

/// XML 1.0 不允许的控制字符（不含 `\t` `\n` `\r`）。
fn is_xml_illegal(c: char) -> bool {
    matches!(c, '\u{0}'..='\u{8}' | '\u{b}' | '\u{c}' | '\u{e}'..='\u{1f}' | '\u{fffe}' | '\u{ffff}')
}

/// 把一段文字写成 `<w:t>` 序列。
///
/// 换行必须转 `<w:br/>`：`<w:t>` 里的 `\n` 会被 Word 当空白吞掉。
/// U+000B（Word 的软换行）按换行处理，`\r\n` 归一成一个换行。
fn write_text(out: &mut String, text: &str) {
    let normalized = text.replace("\r\n", "\n").replace('\r', "\n").replace('\u{b}', "\n");
    for (i, segment) in normalized.split('\n').enumerate() {
        if i > 0 {
            out.push_str("<w:br/>");
        }
        if segment.is_empty() {
            continue;
        }
        out.push_str(&format!("<w:t xml:space=\"preserve\">{}</w:t>", xml_escape(segment)));
    }
}

// 从后端 nodes 解析出正文块；写作辅助 marks 一律丢弃
fn parse_blocks(value: &Value) -> Vec<Block> {
    let mut blocks = Vec::new();
    let Some(nodes) = value["nodes"].as_array() else { return blocks };
    for node in nodes {
        let ty = node["type"].as_str().unwrap_or("paragraph");
        let kind = match ty {
            "heading" => {
                let level = node["attrs"]["level"].as_i64().unwrap_or(1).clamp(1, 3) as usize;
                BlockKind::Heading(level)
            }
            "listItem" => BlockKind::ListItem,
            "orderedList" | "bulletList" => {
                // 列表容器节点本身无文本，其子 listItem 会被顶层继续遍历（扁平结构）
                continue;
            }
            // 分镜图 / 时长节点 content 恒为空，1.3.0 之前被下面的空 runs 跳过 → 丢图丢时长
            "storyboard_picture" => {
                let asset = node["attrs"]["asset"].as_str().unwrap_or("").to_owned();
                blocks.push(Block { kind: BlockKind::Image(asset), runs: Vec::new() });
                continue;
            }
            "storyboard_duration" => {
                let in_point = node["attrs"]["in"].as_str().unwrap_or("");
                let out_point = node["attrs"]["out"].as_str().unwrap_or("");
                if let Some(text) = crate::store::duration_text(in_point, out_point) {
                    blocks.push(Block {
                        kind: BlockKind::Duration,
                        runs: vec![Run { text, bold: false, italic: false }],
                    });
                }
                continue;
            }
            _ => BlockKind::Paragraph,
        };
        let mut runs = Vec::new();
        for run in node["content"].as_array().into_iter().flatten() {
            let text = run["text"].as_str().unwrap_or("").to_owned();
            if text.is_empty() {
                continue;
            }
            let mut bold = false;
            let mut italic = false;
            for mark in run["marks"].as_array().into_iter().flatten() {
                match mark["type"].as_str() {
                    Some("bold") => bold = true,
                    Some("italic") => italic = true,
                    _ => {}
                }
            }
            runs.push(Run { text, bold, italic });
        }
        if runs.is_empty() {
            continue;
        }
        blocks.push(Block { kind, runs });
    }
    blocks
}

// 写一段正文的 <w:p>
// typo = None → 标准版式，沿用原有硬编码（首行缩进 2 字符 + 段后 120），保证逐字节不变
// typo = Some → 沿用正文排版：字号 / 行距 / 缩进 / 段后 / 字体 / 字色都跟正文设置走
fn write_paragraph(out: &mut String, block: &Block, typo: Option<&Typography>) {
    match typo {
        None => {
            out.push_str("<w:p><w:pPr><w:ind w:firstLineChars=\"200\"/><w:spacing w:after=\"120\"/></w:pPr>");
            for run in &block.runs {
                write_run(out, run, false);
            }
            out.push_str("</w:p>");
        }
        Some(t) => {
            out.push_str("<w:p>");
            out.push_str(&t.body_ppr());
            for run in &block.runs {
                write_body_run(out, run, t);
            }
            out.push_str("</w:p>");
        }
    }
}

// 写正文 run（沿用正文排版：字体 / 字号 / 字色由 Typography 决定）
fn write_body_run(out: &mut String, run: &Run, typo: &Typography) {
    out.push_str("<w:r>");
    out.push_str(&typo.body_rpr(run.bold, run.italic));
    write_text(out, &run.text);
    out.push_str("</w:r>");
}

// 写一段标题的 <w:p>
fn write_heading(out: &mut String, level: usize, text: &str) {
    let style = match level {
        1 => "Heading1",
        2 => "Heading2",
        _ => "Heading3",
    };
    out.push_str(&format!("<w:p><w:pPr><w:pStyle w:val=\"{style}\"/></w:pPr><w:r>"));
    write_text(out, text);
    out.push_str("</w:r></w:p>");
}

fn write_run(out: &mut String, run: &Run, heading: bool) {
    out.push_str("<w:r>");
    if !heading {
        out.push_str("<w:rPr>");
        if run.bold {
            out.push_str("<w:b/>");
        }
        if run.italic {
            out.push_str("<w:i/>");
        }
        out.push_str("</w:rPr>");
    }
    write_text(out, &run.text);
    out.push_str("</w:r>");
}

fn page_break(out: &mut String) {
    out.push_str("<w:p><w:r><w:br w:type=\"page\"/></w:r></w:p>");
}

// 封面页：书名 + 作者（作者为空则省略作者行）
fn write_cover(out: &mut String, title: &str, author: Option<&str>) {
    out.push_str("<w:p><w:pPr><w:spacing w:before=\"2400\"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val=\"72\"/></w:rPr>");
    write_text(out, title);
    out.push_str("</w:r></w:p>");
    if let Some(a) = author.filter(|a| !a.trim().is_empty()) {
        out.push_str("<w:p><w:pPr><w:spacing w:before=\"240\"/></w:pPr><w:r><w:rPr><w:sz w:val=\"28\"/></w:rPr>");
        write_text(out, a.trim());
        out.push_str("</w:r></w:p>");
    }
}

// 目录页：TOC 域（Word 打开后右键「更新域」生成）
fn write_toc(out: &mut String) {
    out.push_str("<w:p><w:pPr><w:pStyle w:val=\"Heading1\"/></w:pPr><w:r><w:t>目录</w:t></w:r></w:p>");
    out.push_str("<w:p><w:r><w:fldChar w:fldCharType=\"begin\" w:dirty=\"true\"/></w:r>");
    out.push_str("<w:r><w:instrText xml:space=\"preserve\"> TOC \\o \"1-3\" \\h \\z \\u </w:instrText></w:r>");
    out.push_str("<w:r><w:fldChar w:fldCharType=\"separate\"/></w:r>");
    out.push_str("<w:r><w:t>（在 Word 中右键此处，选择「更新域」生成目录）</w:t></w:r>");
    out.push_str("<w:r><w:fldChar w:fldCharType=\"end\"/></w:r></w:p>");
}

// ===== 分镜图嵌入（1.3.0 T04）=====
//
// docx 原生支持 png/jpeg/gif/bmp 直接嵌原始字节；webp 旧 Word 不认，
// 用 image crate 转码 PNG 再嵌。尺寸按 96dpi 换算，宽超栏宽等比缩到栏宽，
// 再限高 640pt，只缩不放。图缺失 / 损坏时退化为「［分镜图］」占位段，导出不失败。

/// docx 页可用宽（twips）：11906 − 1800 × 2 = 8306
const USABLE_WIDTH_TWIPS: i64 = 8306;
/// 单图限高（pt）：防一张竖图撑爆一页
const MAX_IMAGE_HEIGHT_PT: f32 = 640.0;
/// twips → EMU（1 twip = 1/20 pt，1 pt = 12700 EMU）
const TWIPS_TO_EMU: i64 = 635;
/// px → EMU（96dpi：1 px = 1/96 inch，1 inch = 914400 EMU）
const PX_TO_EMU: i64 = 9525;

/// 收集到的一个媒体文件（zip 内路径 + 字节 + 展示尺寸 EMU）
struct MediaEntry {
    /// zip 内文件名，如 image1.png
    file: String,
    bytes: Vec<u8>,
    width_emu: i64,
    height_emu: i64,
}

/// 读图并算展示尺寸；失败返回 None（调用方退化占位）
fn load_media(assets: &Path, name: &str, index: usize) -> Option<MediaEntry> {
    if !crate::store::valid_asset_name(name) {
        return None;
    }
    let raw = std::fs::read(assets.join(name)).ok()?;
    let ext = name.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    // 尺寸：所有格式统一用 image crate 解码头部取宽高（损坏文件在这里被拦下）
    let (px_w, px_h) = image::ImageReader::new(std::io::Cursor::new(&raw))
        .with_guessed_format()
        .ok()?
        .into_dimensions()
        .ok()?;
    if px_w == 0 || px_h == 0 {
        return None;
    }
    let (bytes, ext) = if ext == "webp" {
        // webp → PNG 转码（旧 Word 不认 webp）
        let img = image::load_from_memory(&raw).ok()?;
        let mut png = Vec::new();
        img.write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png).ok()?;
        (png, "png".to_owned())
    } else {
        (raw, ext)
    };
    // 96dpi 原生尺寸 → 栏宽等比缩 → 限高，只缩不放
    let mut w_emu = i64::from(px_w) * PX_TO_EMU;
    let mut h_emu = i64::from(px_h) * PX_TO_EMU;
    let max_w = USABLE_WIDTH_TWIPS * TWIPS_TO_EMU;
    if w_emu > max_w {
        h_emu = h_emu * max_w / w_emu;
        w_emu = max_w;
    }
    let max_h = (MAX_IMAGE_HEIGHT_PT * 12700.0) as i64;
    if h_emu > max_h {
        w_emu = w_emu * max_h / h_emu;
        h_emu = max_h;
    }
    Some(MediaEntry { file: format!("image{index}.{ext}"), bytes, width_emu: w_emu, height_emu: h_emu })
}

/// 写一个内嵌图片段落（wp:inline，关系 id 由调用方分配）
fn write_image_paragraph(out: &mut String, rel_id: &str, media: &MediaEntry, doc_pr_id: usize) {
    let (w, h) = (media.width_emu, media.height_emu);
    let name = xml_escape(&media.file);
    out.push_str(&format!(
        "<w:p><w:r><w:drawing><wp:inline distT=\"0\" distB=\"0\" distL=\"0\" distR=\"0\">\
         <wp:extent cx=\"{w}\" cy=\"{h}\"/><wp:effectExtent l=\"0\" t=\"0\" r=\"0\" b=\"0\"/>\
         <wp:docPr id=\"{doc_pr_id}\" name=\"{name}\"/>\
         <wp:cNvGraphicFramePr><a:graphicFrameLocks xmlns:a=\"http://schemas.openxmlformats.org/drawingml/2006/main\" noChangeAspect=\"1\"/></wp:cNvGraphicFramePr>\
         <a:graphic xmlns:a=\"http://schemas.openxmlformats.org/drawingml/2006/main\">\
         <a:graphicData uri=\"http://schemas.openxmlformats.org/drawingml/2006/picture\">\
         <pic:pic xmlns:pic=\"http://schemas.openxmlformats.org/drawingml/2006/picture\">\
         <pic:nvPicPr><pic:cNvPr id=\"{doc_pr_id}\" name=\"{name}\"/><pic:cNvPicPr/></pic:nvPicPr>\
         <pic:blipFill><a:blip r:embed=\"{rel_id}\"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>\
         <pic:spPr><a:xfrm><a:off x=\"0\" y=\"0\"/><a:ext cx=\"{w}\" cy=\"{h}\"/></a:xfrm>\
         <a:prstGeom prst=\"rect\"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic>\
         </wp:inline></w:drawing></w:r></w:p>"
    ));
}

/// 无媒体薄封装：仅供单测使用（生产路径走 build_document_xml_with_media）
#[cfg(test)]
fn build_document_xml(
    sections: &[Section],
    title: &str,
    author: Option<&str>,
    cover: bool,
    toc: bool,
    typo: Option<&Typography>,
) -> String {
    build_document_xml_with_media(sections, title, author, cover, toc, typo, None).0
}

/// 带媒体收集的内部实现：assets 为 None（或没有分镜图）时输出与旧版逐字节一致
fn build_document_xml_with_media(
    sections: &[Section],
    title: &str,
    author: Option<&str>,
    cover: bool,
    toc: bool,
    typo: Option<&Typography>,
    assets: Option<&Path>,
) -> (String, Vec<MediaEntry>) {
    let mut body = String::new();
    if cover {
        write_cover(&mut body, title, author);
        page_break(&mut body);
    }
    if toc {
        write_toc(&mut body);
        page_break(&mut body);
    }

    let mut media: Vec<MediaEntry> = Vec::new();
    let mut last_group: Option<&str> = None;
    for sec in sections {
        // 卷名作为一级标题（变化时才输出）
        if let Some(group) = &sec.group {
            if last_group != Some(group.as_str()) {
                write_heading(&mut body, 1, group);
                last_group = Some(group.as_str());
            }
            write_heading(&mut body, 2, &sec.title);
        } else {
            write_heading(&mut body, 1, &sec.title);
            last_group = None;
        }
        for block in parse_blocks(&sec.document) {
            match block.kind {
                BlockKind::Heading(level) => {
                    let text = block.runs.iter().map(|r| r.text.as_str()).collect::<String>();
                    write_heading(&mut body, level, &text);
                }
                BlockKind::ListItem | BlockKind::Paragraph | BlockKind::Duration => {
                    write_paragraph(&mut body, &block, typo)
                }
                BlockKind::Image(asset) => {
                    let loaded = assets.and_then(|dir| load_media(dir, &asset, media.len() + 1));
                    match loaded {
                        Some(entry) => {
                            // 关系 id 从 rId100 起，避开 styles 的 rId1
                            let rel_id = format!("rId{}", 100 + media.len());
                            write_image_paragraph(&mut body, &rel_id, &entry, media.len() + 1);
                            media.push(entry);
                        }
                        None => {
                            // 图缺失 / 损坏 / 未设置：占位段，导出不失败
                            let placeholder = Block {
                                kind: BlockKind::Paragraph,
                                runs: vec![Run { text: "［分镜图］".to_owned(), bold: false, italic: false }],
                            };
                            write_paragraph(&mut body, &placeholder, typo);
                        }
                    }
                }
            }
        }
    }

    // 有媒体才声明 drawing 命名空间；无媒体输出与旧版逐字节一致（护栏）
    let namespaces = if media.is_empty() {
        "xmlns:w=\"http://schemas.openxmlformats.org/wordprocessingml/2006/main\"".to_owned()
    } else {
        "xmlns:w=\"http://schemas.openxmlformats.org/wordprocessingml/2006/main\" \
         xmlns:wp=\"http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing\" \
         xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\"".to_owned()
    };
    let xml = format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n\
         <w:document {namespaces}>\
         <w:body>{body}<w:sectPr><w:pgSz w:w=\"11906\" w:h=\"16838\"/><w:pgMar w:top=\"1440\" w:right=\"1800\" w:bottom=\"1440\" w:left=\"1800\"/></w:sectPr></w:body></w:document>"
    );
    (xml, media)
}

const STYLES_XML: &str = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Times New Roman" w:eastAsia="宋体" w:hAnsi="Times New Roman"/><w:sz w:val="24"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="360" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:before="360" w:after="240"/></w:pPr><w:rPr><w:b/><w:rFonts w:eastAsia="黑体"/><w:sz w:val="44"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:before="240" w:after="120"/></w:pPr><w:rPr><w:b/><w:rFonts w:eastAsia="黑体"/><w:sz w:val="36"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:before="120" w:after="120"/></w:pPr><w:rPr><w:b/><w:rFonts w:eastAsia="黑体"/><w:sz w:val="30"/></w:rPr></w:style>
</w:styles>"#;

const CONTENT_TYPES: &str = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>"#;

const RELS: &str = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>"#;

const DOC_RELS: &str = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>"#;

// 最小 zip 写入（stored 模式，无压缩）
fn zip_store(entries: &[(&str, Vec<u8>)]) -> Result<Vec<u8>> {
    let mut out: Vec<u8> = Vec::new();
    let mut central: Vec<u8> = Vec::new();
    let mut offset: u32 = 0;

    for (name, data) in entries {
        let crc = crc32fast::hash(data);
        let name_bytes = name.as_bytes();
        let size = data.len() as u32;

        // local file header
        out.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
        out.extend_from_slice(&20u16.to_le_bytes()); // version needed
        out.extend_from_slice(&0x0800u16.to_le_bytes()); // UTF-8 flag
        out.extend_from_slice(&0u16.to_le_bytes()); // method = stored
        out.extend_from_slice(&0u16.to_le_bytes()); // mod time
        out.extend_from_slice(&0x0021u16.to_le_bytes()); // mod date 1980-01-01
        out.extend_from_slice(&crc.to_le_bytes());
        out.extend_from_slice(&size.to_le_bytes());
        out.extend_from_slice(&size.to_le_bytes());
        out.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes()); // extra len
        out.extend_from_slice(name_bytes);
        out.extend_from_slice(data);

        // central directory entry
        central.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
        central.extend_from_slice(&20u16.to_le_bytes()); // version made by
        central.extend_from_slice(&20u16.to_le_bytes()); // version needed
        central.extend_from_slice(&0x0800u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0x0021u16.to_le_bytes());
        central.extend_from_slice(&crc.to_le_bytes());
        central.extend_from_slice(&size.to_le_bytes());
        central.extend_from_slice(&size.to_le_bytes());
        central.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes()); // extra len
        central.extend_from_slice(&0u16.to_le_bytes()); // comment len
        central.extend_from_slice(&0u16.to_le_bytes()); // disk start
        central.extend_from_slice(&0u16.to_le_bytes()); // internal attrs
        central.extend_from_slice(&0u32.to_le_bytes()); // external attrs
        central.extend_from_slice(&offset.to_le_bytes()); // local header offset
        central.extend_from_slice(name_bytes);

        offset += 30 + name_bytes.len() as u32 + size;
    }

    let cd_size = central.len() as u32;
    let cd_offset = offset;
    out.extend_from_slice(&central);
    out.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    out.extend_from_slice(&cd_size.to_le_bytes());
    out.extend_from_slice(&cd_offset.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    Ok(out)
}

/// 生成 docx（小说 / 动漫等非剧本作品）
/// typo = None 时输出与「标准版式」完全一致；
/// assets = 作品 assets 目录（分镜图嵌入用，无分镜图时产物与旧版逐字节一致）
pub fn build(
    sections: &[Section],
    title: &str,
    author: Option<&str>,
    cover: bool,
    toc: bool,
    typo: Option<&Typography>,
    assets: &Path,
) -> Result<Vec<u8>> {
    let (document_xml, media) =
        build_document_xml_with_media(sections, title, author, cover, toc, typo, Some(assets));

    // 无媒体：五件套与改动前逐字节一致；有媒体：扩 Content_Types Default 与 doc rels
    let mut content_types = CONTENT_TYPES.to_owned();
    let mut doc_rels = DOC_RELS.to_owned();
    if !media.is_empty() {
        let mut extra_defaults = String::new();
        let mut seen_ext: Vec<&str> = Vec::new();
        let mut extra_rels = String::new();
        for (i, entry) in media.iter().enumerate() {
            let ext = entry.file.rsplit('.').next().unwrap_or("png");
            if !seen_ext.contains(&ext) {
                seen_ext.push(ext);
                let mime = match ext {
                    "png" => "image/png",
                    "jpg" | "jpeg" => "image/jpeg",
                    "gif" => "image/gif",
                    "bmp" => "image/bmp",
                    _ => "application/octet-stream",
                };
                extra_defaults.push_str(&format!("\n<Default Extension=\"{ext}\" ContentType=\"{mime}\"/>"));
            }
            extra_rels.push_str(&format!(
                "\n<Relationship Id=\"rId{}\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/image\" Target=\"media/{}\"/>",
                100 + i, entry.file
            ));
        }
        content_types = content_types.replace("</Types>", &format!("{extra_defaults}\n</Types>"));
        doc_rels = doc_rels.replace("</Relationships>", &format!("{extra_rels}\n</Relationships>"));
    }

    let mut entries: Vec<(String, Vec<u8>)> = vec![
        ("[Content_Types].xml".to_owned(), content_types.into_bytes()),
        ("_rels/.rels".to_owned(), RELS.as_bytes().to_vec()),
        ("word/document.xml".to_owned(), document_xml.into_bytes()),
        ("word/styles.xml".to_owned(), STYLES_XML.as_bytes().to_vec()),
        ("word/_rels/document.xml.rels".to_owned(), doc_rels.into_bytes()),
    ];
    for entry in &media {
        entries.push((format!("word/media/{}", entry.file), entry.bytes.clone()));
    }
    let refs: Vec<(&str, Vec<u8>)> = entries.iter().map(|(n, b)| (n.as_str(), b.clone())).collect();
    let bytes = zip_store(&refs)?;
    if bytes.is_empty() {
        return Err(Error::Invalid("生成 docx 失败"));
    }
    Ok(bytes)
}

// ===== 剧本版式（影视 / 舞台 / 短剧）=====
// 人物名居中加粗、台词左缩进、动作首行缩进、转场右对齐、提示斜体。

type ScriptSection = (Option<String>, String, Vec<crate::script::Line>);

// 剧本行：对齐与缩进规则固定（人物名居中 / 台词左右缩进 / 动作首行缩进 / 转场右对齐），
// 沿用正文排版时只跟随字号 / 行距 / 字体，不改对齐与缩进。
fn write_script_line(out: &mut String, line: &crate::script::Line, typo: Option<&Typography>) {
    use crate::script::Role;
    let text = xml_escape(&line.text);

    // 行内属性：None 时与改动前完全一致（无粗斜体就整段不写 <w:rPr>）
    let run_props = |bold: bool, italic: bool| -> String {
        match typo {
            None => {
                let mut inner = String::new();
                if bold {
                    inner.push_str("<w:b/>");
                }
                if italic {
                    inner.push_str("<w:i/>");
                }
                if inner.is_empty() { String::new() } else { format!("<w:rPr>{inner}</w:rPr>") }
            }
            Some(t) => t.body_rpr(bold, italic),
        }
    };

    // 段间距：None 时与原硬编码逐字节一致；Some 时追加正文行距
    let spacing = |before: Option<i64>, after: i64| -> String {
        match typo {
            None => match before {
                Some(b) => format!("<w:spacing w:before=\"{b}\" w:after=\"{after}\"/>"),
                None => format!("<w:spacing w:after=\"{after}\"/>"),
            },
            Some(t) => {
                let units = t.line_units();
                match before {
                    Some(b) => format!(
                        "<w:spacing w:before=\"{b}\" w:after=\"{after}\" w:line=\"{units}\" w:lineRule=\"auto\"/>"
                    ),
                    None => format!(
                        "<w:spacing w:after=\"{after}\" w:line=\"{units}\" w:lineRule=\"auto\"/>"
                    ),
                }
            }
        }
    };

    match line.role {
        Role::Heading => {
            // 场景标题走 Heading2 样式，不跟正文字号（否则标题会缩成正文字号）
            out.push_str(&format!(
                "<w:p><w:pPr><w:pStyle w:val=\"Heading2\"/>{}</w:pPr><w:r><w:t xml:space=\"preserve\">{text}</w:t></w:r></w:p>",
                spacing(Some(240), 120)
            ));
        }
        Role::Meta => {
            out.push_str(&format!(
                "<w:p><w:pPr><w:ind w:leftChars=\"200\"/>{}</w:pPr><w:r>{}<w:t xml:space=\"preserve\">{text}</w:t></w:r></w:p>",
                spacing(None, 60),
                run_props(true, false)
            ));
        }
        Role::Action => {
            out.push_str(&format!(
                "<w:p><w:pPr><w:ind w:firstLineChars=\"200\"/>{}</w:pPr><w:r>{}<w:t xml:space=\"preserve\">{text}</w:t></w:r></w:p>",
                spacing(None, 120),
                run_props(false, false)
            ));
        }
        Role::Character => {
            out.push_str(&format!(
                "<w:p><w:pPr><w:jc w:val=\"center\"/>{}</w:pPr><w:r>{}<w:t xml:space=\"preserve\">{text}</w:t></w:r></w:p>",
                spacing(Some(120), 0),
                run_props(true, false)
            ));
        }
        Role::Dialogue => {
            out.push_str(&format!(
                "<w:p><w:pPr><w:ind w:leftChars=\"400\" w:rightChars=\"400\"/>{}</w:pPr><w:r>{}<w:t xml:space=\"preserve\">{text}</w:t></w:r></w:p>",
                spacing(None, 120),
                run_props(false, false)
            ));
        }
        Role::Transition => {
            out.push_str(&format!(
                "<w:p><w:pPr><w:jc w:val=\"right\"/>{}</w:pPr><w:r>{}<w:t xml:space=\"preserve\">{text}</w:t></w:r></w:p>",
                spacing(Some(120), 120),
                run_props(false, false)
            ));
        }
        Role::Note => {
            out.push_str(&format!(
                "<w:p><w:pPr><w:ind w:leftChars=\"200\"/>{}</w:pPr><w:r>{}<w:t xml:space=\"preserve\">（{text}）</w:t></w:r></w:p>",
                spacing(None, 120),
                run_props(false, true)
            ));
        }
    }
}

fn build_script_xml(
    sections: &[ScriptSection],
    title: &str,
    author: Option<&str>,
    cover: bool,
    toc: bool,
    typo: Option<&Typography>,
) -> String {
    let mut body = String::new();
    if cover {
        write_cover(&mut body, title, author);
        page_break(&mut body);
    }
    if toc {
        write_toc(&mut body);
        page_break(&mut body);
    }
    let mut last_group: Option<&str> = None;
    for (group, _title, lines) in sections {
        if let Some(g) = group {
            if last_group != Some(g.as_str()) {
                write_heading(&mut body, 1, g);
                last_group = Some(g.as_str());
            }
        } else {
            last_group = None;
        }
        for line in lines {
            write_script_line(&mut body, line, typo);
        }
    }
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n\
         <w:document xmlns:w=\"http://schemas.openxmlformats.org/wordprocessingml/2006/main\">\
         <w:body>{body}<w:sectPr><w:pgSz w:w=\"11906\" w:h=\"16838\"/><w:pgMar w:top=\"1440\" w:right=\"1800\" w:bottom=\"1440\" w:left=\"1800\"/></w:sectPr></w:body></w:document>"
    )
}

/// 生成剧本版式 docx（影视 / 舞台 / 短剧）
/// typo = None 时输出与「标准版式」完全一致
pub fn build_script(
    sections: &[ScriptSection],
    title: &str,
    author: Option<&str>,
    cover: bool,
    toc: bool,
    typo: Option<&Typography>,
) -> Result<Vec<u8>> {
    let document_xml = build_script_xml(sections, title, author, cover, toc, typo);
    let entries: Vec<(&str, Vec<u8>)> = vec![
        ("[Content_Types].xml", CONTENT_TYPES.as_bytes().to_vec()),
        ("_rels/.rels", RELS.as_bytes().to_vec()),
        ("word/document.xml", document_xml.into_bytes()),
        ("word/styles.xml", STYLES_XML.as_bytes().to_vec()),
        ("word/_rels/document.xml.rels", DOC_RELS.as_bytes().to_vec()),
    ];
    let bytes = zip_store(&entries)?;
    if bytes.is_empty() {
        return Err(Error::Invalid("生成 docx 失败"));
    }
    Ok(bytes)
}

// 回归护栏：标准版式（typo = None）的 XML 必须与支持「沿用正文排版」之前逐字节一致，
// 沿用正文排版（typo = Some）则必须带上字号 / 行距 / 缩进 / 段后 / 字体 / 字色。
#[cfg(test)]
mod typography_export {
    use super::*;

    fn secs() -> Vec<Section> {
        vec![Section {
            group: None,
            title: "第一章".into(),
            document: serde_json::json!({"nodes":[
                {"type":"paragraph","content":[{"text":"正文甲"}]},
                {"type":"paragraph","content":[{"text":"粗体乙","marks":[{"type":"bold"}]}]}
            ]}),
        }]
    }

    #[test]
    fn standard_path_is_unchanged() {
        let xml = build_document_xml(&secs(), "书", Some("作者"), true, true, None);
        // 改动前正文段落的原样输出
        assert!(xml.contains(
            r#"<w:p><w:pPr><w:ind w:firstLineChars="200"/><w:spacing w:after="120"/></w:pPr><w:r><w:rPr></w:rPr><w:t xml:space="preserve">正文甲</w:t></w:r></w:p>"#
        ), "{xml}");
        assert!(xml.contains(
            r#"<w:p><w:pPr><w:ind w:firstLineChars="200"/><w:spacing w:after="120"/></w:pPr><w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">粗体乙</w:t></w:r></w:p>"#
        ), "{xml}");
        // 标准版式不该出现任何沿用排版的东西
        assert!(!xml.contains("w:line="));
        assert!(!xml.contains("w:color"));
        assert!(!xml.contains("w:rFonts"));
    }

    #[test]
    fn follow_path_writes_typography() {
        let typo = Typography {
            font: "宋体".into(),
            font_size_px: 16.0,
            line_height: 1.9,
            text_indent: false,
            empty_line: false,
            font_color: "#A1b2C3".into(),
        };
        let xml = build_document_xml(&secs(), "书", None, false, false, Some(&typo));
        assert!(xml.contains(
            r#"<w:p><w:pPr><w:spacing w:after="0" w:line="456" w:lineRule="auto"/><w:ind w:firstLineChars="0"/></w:pPr><w:r><w:rPr><w:rFonts w:ascii="宋体" w:eastAsia="宋体" w:hAnsi="宋体"/><w:color w:val="A1B2C3"/><w:sz w:val="24"/></w:rPr><w:t xml:space="preserve">正文甲</w:t></w:r></w:p>"#
        ), "{xml}");
        // 段间空行 / 首行缩进打开时：段后 = 一整行高 = 16 × 1.9 × 15 = 456 twips
        let typo2 = Typography { text_indent: true, empty_line: true, font_color: String::new(), ..typo };
        let xml2 = build_document_xml(&secs(), "书", None, false, false, Some(&typo2));
        assert!(xml2.contains(
            r#"<w:pPr><w:spacing w:after="456" w:line="456" w:lineRule="auto"/><w:ind w:firstLineChars="200"/></w:pPr>"#
        ), "{xml2}");
        assert!(!xml2.contains("w:color"));
    }

    #[test]
    fn empty_line_gap_tracks_font_size_and_line_height() {
        // 18px / 1.6 倍 / 开段间空行 / 开首行缩进
        // 段后 = round(18 × 1.6 × 15) = 432 twips；行距 = round(1.6 × 240) = 384
        let typo = Typography {
            font: "宋体".into(),
            font_size_px: 18.0,
            line_height: 1.6,
            text_indent: true,
            empty_line: true,
            font_color: String::new(),
        };
        assert_eq!(typo.empty_line_twips(), 432);
        let xml = build_document_xml(&secs(), "书", None, false, false, Some(&typo));
        assert!(xml.contains(
            r#"<w:pPr><w:spacing w:after="432" w:line="384" w:lineRule="auto"/><w:ind w:firstLineChars="200"/></w:pPr>"#
        ), "{xml}");
        // 关掉段间空行 → 段后归零，行距不受影响
        let off = Typography { empty_line: false, ..typo };
        let xml_off = build_document_xml(&secs(), "书", None, false, false, Some(&off));
        assert!(xml_off.contains(r#"<w:spacing w:after="0" w:line="384" w:lineRule="auto"/>"#), "{xml_off}");
        // 默认正文（16px = 12pt = 240 twips 单倍行）时，段后与 w:line 数值相等 —— 正好一整行
        let dflt = Typography::default();
        assert_eq!(dflt.empty_line_twips(), dflt.line_units());
        assert_eq!(dflt.empty_line_twips(), 456);
    }

    #[test]
    fn non_default_multipliers_are_converted() {
        // 20px / 2.2 倍 / 无缩进 / 无段间空行 / #1A2B3C
        // 期望：line = 2.2*240 = 528、sz = 20*1.5 = 30、首行缩进 0、段后 0、字色 1A2B3C
        let typo = Typography {
            font: "宋体".into(),
            font_size_px: 20.0,
            line_height: 2.2,
            text_indent: false,
            empty_line: false,
            font_color: "#1A2B3C".into(),
        };
        let xml = build_document_xml(&secs(), "书", None, false, false, Some(&typo));
        assert!(xml.contains(r#"w:line="528""#), "{xml}");
        assert!(xml.contains(r#"<w:sz w:val="30"/>"#), "{xml}");
        assert!(xml.contains(r#"<w:color w:val="1A2B3C"/>"#), "{xml}");
        assert!(xml.contains(r#"<w:ind w:firstLineChars="0"/>"#), "{xml}");
        assert!(xml.contains(r#"w:spacing w:after="0""#), "{xml}");
        assert!(!xml.contains(r#"w:firstLineChars="200""#), "{xml}");
        assert_eq!(typo.rgb(), Some((0x1A, 0x2B, 0x3C)));
    }

    #[test]
    fn invalid_color_is_dropped() {
        let typo = Typography { font_color: "深棕".into(), ..Typography::default() };
        assert_eq!(typo.rgb(), None);
        let xml = build_document_xml(&secs(), "书", None, false, false, Some(&typo));
        assert!(!xml.contains("w:color"), "{xml}");
    }

    #[test]
    fn missing_fields_fall_back_to_defaults() {
        let typo: Typography = serde_json::from_value(serde_json::json!({"fontSizePx": 20.0})).unwrap();
        assert_eq!(typo.font, "宋体");
        assert_eq!(typo.line_height, 1.9);
        assert!(typo.text_indent && typo.empty_line);
        assert!(typo.font_color.is_empty());
        assert_eq!(typo.half_points(), 30);
    }

    #[test]
    fn script_standard_path_is_unchanged() {
        use crate::script::{Line, Role};
        let lines = vec![
            Line { role: Role::Heading, text: "第1场".into() },
            Line { role: Role::Meta, text: "布景：客厅".into() },
            Line { role: Role::Action, text: "他推门".into() },
            Line { role: Role::Character, text: "甲".into() },
            Line { role: Role::Dialogue, text: "你好".into() },
            Line { role: Role::Transition, text: "切黑".into() },
            Line { role: Role::Note, text: "停顿".into() },
        ];
        let sections = vec![(None, "第1场".to_string(), lines)];
        let xml = build_script_xml(&sections, "剧本", None, false, false, None);
        assert!(xml.contains(r#"<w:pPr><w:pStyle w:val="Heading2"/><w:spacing w:before="240" w:after="120"/></w:pPr>"#), "{xml}");
        assert!(xml.contains(r#"<w:pPr><w:ind w:leftChars="200"/><w:spacing w:after="60"/></w:pPr><w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">布景：客厅</w:t></w:r></w:p>"#), "{xml}");
        assert!(xml.contains(r#"<w:pPr><w:ind w:firstLineChars="200"/><w:spacing w:after="120"/></w:pPr><w:r><w:t xml:space="preserve">他推门</w:t></w:r></w:p>"#), "{xml}");
        assert!(xml.contains(r#"<w:pPr><w:jc w:val="center"/><w:spacing w:before="120" w:after="0"/></w:pPr><w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">甲</w:t></w:r></w:p>"#), "{xml}");
        assert!(xml.contains(r#"<w:pPr><w:ind w:leftChars="400" w:rightChars="400"/><w:spacing w:after="120"/></w:pPr><w:r><w:t xml:space="preserve">你好</w:t></w:r></w:p>"#), "{xml}");
        assert!(xml.contains(r#"<w:pPr><w:jc w:val="right"/><w:spacing w:before="120" w:after="120"/></w:pPr><w:r><w:t xml:space="preserve">切黑</w:t></w:r></w:p>"#), "{xml}");
        assert!(xml.contains(r#"<w:pPr><w:ind w:leftChars="200"/><w:spacing w:after="120"/></w:pPr><w:r><w:rPr><w:i/></w:rPr><w:t xml:space="preserve">（停顿）</w:t></w:r></w:p>"#), "{xml}");
        assert!(!xml.contains("w:line="));
    }
}

// 回归护栏：粘自 Word / PDF 的正文常带控制字符（U+000B 软换行、U+000C 分页、
// U+0001–U+0008 旧编码残留），它们不是合法 XML 字符，混进 document.xml 会让
// 整份 docx 变成「无法打开的文件」——不是丢一段字，是文件直接报废。
#[cfg(test)]
mod xml_safety {
    use super::*;

    fn has_illegal(s: &str) -> Option<char> {
        s.chars().find(|c| is_xml_illegal(*c))
    }

    /// 真拿 XML 解析器过一遍：标签闭合 / 嵌套顺序错了会 Err。
    /// （注意它不校验字符范围，控制字符由 has_illegal 单独兜。）
    fn is_well_formed(xml: &str) -> bool {
        use quick_xml::events::Event;
        use quick_xml::Reader;
        let mut reader = Reader::from_str(xml);
        let mut buf = Vec::new();
        loop {
            match reader.read_event_into(&mut buf) {
                Ok(Event::Eof) => return true,
                Ok(_) => {}
                Err(_) => return false,
            }
            buf.clear();
        }
    }

    #[test]
    fn escape_strips_illegal_chars_only() {
        // 不合法：U+0001、U+000C；U+000B 交给 write_text 当换行，这里只做剔除
        assert_eq!(xml_escape("甲\u{1}乙\u{c}丙\u{b}丁"), "甲乙丙丁");
        // 合法控制字符不能误伤：制表符与换行必须原样留着
        assert_eq!(xml_escape("a\tb\nc"), "a\tb\nc");
        // 转义本身照旧
        assert_eq!(xml_escape("<&>\"'"), "&lt;&amp;&gt;&quot;&apos;");
    }

    #[test]
    fn write_text_turns_line_breaks_into_br() {
        let mut out = String::new();
        write_text(&mut out, "甲\n乙\r\n丙\u{b}丁");
        assert!(!out.contains('\n'), "裸换行会被 Word 吞掉：{out}");
        assert_eq!(out.matches("<w:br/>").count(), 3, "{out}");
        for word in ["甲", "乙", "丙", "丁"] {
            assert!(out.contains(word), "缺 {word}：{out}");
        }
        // 空行（连续两个换行）不能塌掉
        let mut blank = String::new();
        write_text(&mut blank, "上\n\n下");
        assert_eq!(blank.matches("<w:br/>").count(), 2, "{blank}");
    }

    #[test]
    fn document_xml_survives_pasted_control_chars() {
        let secs = vec![Section {
            group: None,
            title: "第一章".into(),
            document: serde_json::json!({"nodes":[
                {"type":"paragraph","content":[{"text":"第一行\u{1}带残留"}]},
                {"type":"paragraph","content":[{"text":"上一段\u{b}下一行\u{c}"}]}
            ]}),
        }];
        let xml = build_document_xml(&secs, "书", Some("作\u{2}者"), true, false, None);
        assert_eq!(has_illegal(&xml), None, "document.xml 含非法 XML 字符");
        assert!(is_well_formed(&xml), "document.xml 不是 well-formed XML");
        // 软换行成了真换行
        assert!(xml.contains("上一段"), "{xml}");
        assert!(xml.contains("<w:br/>"), "U+000B 应转成换行：{xml}");
        // 封面标题/作者同样不能带非法字符
        assert!(!xml.contains("作\u{2}者"));
        assert!(xml.contains("作者"));
    }

    #[test]
    fn script_xml_survives_pasted_control_chars() {
        use crate::script::{Line, Role};
        let lines = vec![
            Line { role: Role::Meta, text: "布景\u{c}：客厅".into() },
            Line { role: Role::Action, text: "他推门\u{1}".into() },
        ];
        let sections = vec![(None, "第1场".to_string(), lines)];
        let xml = build_script_xml(&sections, "剧本\u{2}", None, false, false, None);
        assert_eq!(has_illegal(&xml), None, "剧本 document.xml 含非法 XML 字符");
        assert!(is_well_formed(&xml), "剧本 document.xml 不是 well-formed XML");
        assert!(xml.contains("布景：客厅"), "{xml}");
    }
}

