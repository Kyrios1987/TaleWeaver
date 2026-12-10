// pdf 导出：printpdf + 系统中文字体嵌入。
// 固定版式 A4 竖版，页边距上下 25.4mm / 左右 31.8mm（文档 05）。
// 标记一律剔除，标题用大字号，正文首行缩进 + 段间距。第一版单字体（正文/标题同字体、字号区分）。
use std::fs::File;
use std::io::BufWriter;

use printpdf::{Color, IndirectFontRef, Mm, PdfDocument, Rgb};
use serde_json::Value;

use crate::store::{Error, Result};

use crate::docx::{Section, Typography};

// 中文字体候选（按优先级，找第一个存在的 TTF）
const FONT_CANDIDATES: &[&str] = &[
    "C:\\Windows\\Fonts\\LXGWWenKai-Regular.ttf", // 霞鹜文楷
    "C:\\Windows\\Fonts\\simkai.ttf",             // 楷体
    "C:\\Windows\\Fonts\\simhei.ttf",             // 黑体
    "C:\\Windows\\Fonts\\simfang.ttf",            // 仿宋
    "C:\\Windows\\Fonts\\Deng.ttf",               // 等线
];

const PAGE_W: f32 = 210.0;
const PAGE_H: f32 = 297.0;
const MARGIN_TOP: f32 = 25.4;
const MARGIN_BOTTOM: f32 = 25.4;
const MARGIN_LEFT: f32 = 31.8;
const MARGIN_RIGHT: f32 = 31.8;
const PT_TO_MM: f32 = 0.3528;

const BODY_SIZE: f32 = 12.0;
const H1_SIZE: f32 = 22.0;
const H2_SIZE: f32 = 18.0;

fn char_units(c: char) -> f32 {
    if c.is_ascii() { 0.5 } else { 1.0 }
}

// 每行可容纳的全角单位数
fn max_units(size: f32) -> f32 {
    let usable = PAGE_W - MARGIN_LEFT - MARGIN_RIGHT;
    usable / (size * PT_TO_MM)
}

/// 单个字符在排版里的去路：正文折行（wrap_paragraph）与剧本折行（wrap_units）共用同一套口径，
/// 免得两条导出路径对同一个字符给出不同结果。
enum Step {
    /// 直接丢弃（无字形的控制字符、BOM）
    Skip,
    /// 硬换行：起新的一行，续行不再带首行缩进
    Break,
    /// 正常字形（制表符已换成半角空格）
    Keep(char),
}

fn step(ch: char) -> Step {
    match ch {
        // docx 导入把 `<w:br/>` 拼成 \n；Word 的软换行是 U+000B。两者都必须是真换行。
        '\n' | '\u{b}' => Step::Break,
        '\t' => Step::Keep(' '),
        // U+000C（分页符）等其余控制字符没有字形，画出来只有方块/丢字
        c if c.is_control() || c == '\u{feff}' => Step::Skip,
        c => Step::Keep(c),
    }
}

// 正文段落 → 渲染行（含首行缩进 2 字符）
fn wrap_paragraph(text: &str, size: f32, indent: bool) -> Vec<String> {
    let maxu = max_units(size);
    let indent_units: f32 = if indent { 2.0 } else { 0.0 };
    let mut lines = Vec::new();
    let mut current = String::new();
    let mut current_units = indent_units;
    if indent {
        current.push_str("\u{3000}\u{3000}"); // 两个全角空格占位缩进
    }
    for raw in text.chars() {
        let ch = match step(raw) {
            Step::Skip => continue,
            Step::Break => {
                if !current.trim().is_empty() {
                    lines.push(std::mem::take(&mut current));
                } else {
                    current.clear();
                }
                current_units = 0.0;
                continue;
            }
            Step::Keep(c) => c,
        };
        let u = char_units(ch);
        if current_units + u > maxu && !current.trim().is_empty() {
            lines.push(current.clone());
            current = String::new();
            current_units = 0.0;
        }
        current.push(ch);
        current_units += u;
    }
    if !current.trim().is_empty() {
        lines.push(current);
    }
    lines
}

/// 正文结构块（1.3.0 T04：文本之外增加分镜图 / 时长两类）
enum ContentBlock {
    /// (段落文本, 标题层级 0=正文)
    Text(String, usize),
    /// 分镜图（attrs.asset 文件名，可能为空串）
    Image(String),
    /// 分镜时长（已拼好的「时长：入点 X · 出点 Y」文案）
    Duration(String),
}

fn extract_blocks(value: &Value) -> Vec<ContentBlock> {
    let mut out = Vec::new();
    let Some(nodes) = value["nodes"].as_array() else { return out };
    for node in nodes {
        let ty = node["type"].as_str().unwrap_or("paragraph");
        // 分镜图 / 时长节点 content 恒为空，1.3.0 之前被空文本跳过 → 丢图丢时长
        match ty {
            "storyboard_picture" => {
                out.push(ContentBlock::Image(node["attrs"]["asset"].as_str().unwrap_or("").to_owned()));
                continue;
            }
            "storyboard_duration" => {
                let in_point = node["attrs"]["in"].as_str().unwrap_or("");
                let out_point = node["attrs"]["out"].as_str().unwrap_or("");
                if let Some(text) = crate::store::duration_text(in_point, out_point) {
                    out.push(ContentBlock::Duration(text));
                }
                continue;
            }
            _ => {}
        }
        let level = if ty == "heading" {
            node["attrs"]["level"].as_i64().unwrap_or(1).clamp(1, 3) as usize
        } else {
            0
        };
        let text: String = node["content"].as_array().into_iter().flatten()
            .filter_map(|run| run["text"].as_str())
            .collect();
        if text.trim().is_empty() {
            continue;
        }
        out.push(ContentBlock::Text(text, level));
    }
    out
}

/// 已解码、按页宽缩放好的分镜图（1.3.0 T04）
struct RenderImage {
    xobject: printpdf::ImageXObject,
    /// 展示宽 / 高（mm）：96dpi 原生尺寸 → 栏宽等比缩 → 限高 200mm，只缩不放
    width_mm: f32,
    height_mm: f32,
}

/// pdf 页可用宽（mm）与单图限高（mm）
const USABLE_W_MM: f32 = PAGE_W - MARGIN_LEFT - MARGIN_RIGHT;
const MAX_IMAGE_H_MM: f32 = 200.0;
/// 图片原生尺寸换算 dpi（与 docx 口径一致）
const IMAGE_DPI: f32 = 96.0;

/// 读图 → RGB8 ImageXObject + 展示尺寸；缺失 / 损坏返回 None（调用方退化占位）
fn load_render_image(assets: &std::path::Path, name: &str) -> Option<RenderImage> {
    if !crate::store::valid_asset_name(name) {
        return None;
    }
    let raw = std::fs::read(assets.join(name)).ok()?;
    let img = image::load_from_memory(&raw).ok()?.to_rgb8();
    let (px_w, px_h) = img.dimensions();
    if px_w == 0 || px_h == 0 {
        return None;
    }
    let mut width_mm = px_w as f32 * 25.4 / IMAGE_DPI;
    let mut height_mm = px_h as f32 * 25.4 / IMAGE_DPI;
    if width_mm > USABLE_W_MM {
        height_mm *= USABLE_W_MM / width_mm;
        width_mm = USABLE_W_MM;
    }
    if height_mm > MAX_IMAGE_H_MM {
        width_mm *= MAX_IMAGE_H_MM / height_mm;
        height_mm = MAX_IMAGE_H_MM;
    }
    Some(RenderImage {
        xobject: printpdf::ImageXObject {
            width: printpdf::Px(px_w as usize),
            height: printpdf::Px(px_h as usize),
            color_space: printpdf::ColorSpace::Rgb,
            bits_per_component: printpdf::ColorBits::Bit8,
            interpolate: true,
            image_data: img.into_raw(),
            image_filter: None,
            smask: None,
            clipping_bbox: None,
        },
        width_mm,
        height_mm,
    })
}

// 渲染行（带字号与类型）；image = Some 时是图片块，text 不参与绘制
struct RenderLine {
    text: String,
    size: f32,
    /// 正文行：沿用正文排版时跟作品字色；标题 / 封面 / 目录始终保持默认黑
    body_text: bool,
    para_end: bool,
    /// 绘制时的垂直步进倍数（标准版式 = 1.8）
    draw_lead: f32,
    /// 分页（占位）时的垂直步进倍数（标准版式 = 标题 1.8 / 正文 1.6）
    page_lead: f32,
    /// 分镜图块（1.3.0 T04）：定高块参与分页，绘制时走 Image::add_to_layer
    image: Option<RenderImage>,
}

impl RenderLine {
    /// 文本行的便捷构造（image 恒 None，既有调用点语义不变）
    fn text(text: String, size: f32, body_text: bool, para_end: bool, draw_lead: f32, page_lead: f32) -> Self {
        Self { text, size, body_text, para_end, draw_lead, page_lead, image: None }
    }
}

/// 沿用正文排版时：px → pt（1px = 0.75pt）
fn body_pt(typo: Option<&Typography>) -> f32 {
    typo.map_or(BODY_SIZE, |t| (t.font_size_px * 0.75).max(1.0))
}

/// 段间空一行的毫米值（pdf 的 para_gap）。
/// 标准版式（typo = None）沿用原来的固定 4.0mm，逐字节不变。
/// 沿用正文排版且开了「段间空行」时，段间距 = 整整一行高 = 字号(pt) × 行距 × PT_TO_MM；
/// 关掉段间空行时是 0。
fn para_gap_mm(typo: Option<&Typography>, body_size: f32) -> f32 {
    match typo {
        None => 4.0,
        Some(t) => {
            if t.empty_line {
                body_size * t.line_height * PT_TO_MM
            } else {
                0.0
            }
        }
    }
}

pub fn build(
    sections: &[Section],
    title: &str,
    author: Option<&str>,
    cover: bool,
    typo: Option<&Typography>,
    assets: &std::path::Path,
) -> Result<Vec<u8>> {
    let font_path = FONT_CANDIDATES.iter().find(|p| std::path::Path::new(p).exists())
        .ok_or(Error::Invalid("未找到系统中文字体，无法导出 pdf"))?;

    let (doc, page1, layer1) = PdfDocument::new(title, Mm(PAGE_W), Mm(PAGE_H), "Layer 1");
    let font: IndirectFontRef = doc
        .add_external_font(File::open(font_path).map_err(|_| Error::Invalid("无法读取系统字体"))?)
        .map_err(|_| Error::Invalid("无法嵌入系统字体（可能是可变字体），请换用其他字体"))?;

    // 正文参数：标准版式 12pt / 行距 1.6~1.8 / 首行缩进 / 段后 4mm
    // 沿用正文排版时段后间距跟随整整一行高（见 para_gap_mm）
    let body_size = body_pt(typo);
    let body_draw_lead = typo.map_or(1.8, |t| t.line_height);
    let body_page_lead = typo.map_or(1.6, |t| t.line_height);
    let body_indent = typo.map_or(true, |t| t.text_indent);
    let para_gap: f32 = para_gap_mm(typo, body_size);
    let head_lead: f32 = 1.8;
    // 封面作者行：标准版式沿用原来的分页步进 1.6（保持与改动前逐字节一致）
    let cover_author_page_lead: f32 = if typo.is_none() { 1.6 } else { head_lead };
    // 正文色：只有沿用正文排版且字色能解析成 RRGGBB 才上色；标准版式一个字都不改（纯黑）
    let body_color: Option<Color> = typo.and_then(Typography::rgb).map(|(r, g, b)| {
        Color::Rgb(Rgb {
            r: r as f32 / 255.0,
            g: g as f32 / 255.0,
            b: b as f32 / 255.0,
            icc_profile: None,
        })
    });
    let black: Color = Color::Rgb(Rgb { r: 0.0, g: 0.0, b: 0.0, icc_profile: None });

    // 拼渲染行
    let mut lines: Vec<RenderLine> = Vec::new();
    if cover {
        // 封面：书名 + 作者
        lines.push(RenderLine::text(title.to_owned(), 30.0, false, false, head_lead, head_lead));
        if let Some(a) = author.filter(|a| !a.trim().is_empty()) {
            lines.push(RenderLine::text(a.trim().to_owned(), 16.0, false, false, head_lead, cover_author_page_lead));
        }
        // 封面后换页标记
        lines.push(RenderLine::text("\u{0}".to_owned(), 1.0, false, false, head_lead, head_lead));
    }

    let mut last_group: Option<&str> = None;
    for sec in sections {
        if let Some(group) = &sec.group {
            if last_group != Some(group.as_str()) {
                lines.push(RenderLine::text(group.clone(), H1_SIZE, false, false, head_lead, head_lead));
                last_group = Some(group.as_str());
            }
            lines.push(RenderLine::text(sec.title.clone(), H2_SIZE, false, false, head_lead, head_lead));
        } else {
            lines.push(RenderLine::text(sec.title.clone(), H1_SIZE, false, false, head_lead, head_lead));
            last_group = None;
        }
        for block in extract_blocks(&sec.document) {
            match block {
                ContentBlock::Text(text, level) => {
                    if level > 0 {
                        let size = match level { 1 => H1_SIZE, 2 => H2_SIZE, _ => 15.0 };
                        lines.push(RenderLine::text(text, size, false, false, head_lead, head_lead));
                    } else {
                        let wrapped = wrap_paragraph(&text, body_size, body_indent);
                        let n = wrapped.len();
                        for (i, line) in wrapped.into_iter().enumerate() {
                            lines.push(RenderLine::text(line, body_size, true, i == n - 1, body_draw_lead, body_page_lead));
                        }
                    }
                }
                ContentBlock::Image(asset) => {
                    match load_render_image(assets, &asset) {
                        Some(img) => lines.push(RenderLine {
                            text: String::new(), size: 0.0, body_text: false, para_end: true,
                            draw_lead: 0.0, page_lead: 0.0, image: Some(img),
                        }),
                        None => {
                            // 图缺失 / 损坏 / 未设置：占位文字行，导出不失败
                            let wrapped = wrap_paragraph("［分镜图］", body_size, body_indent);
                            let n = wrapped.len();
                            for (i, line) in wrapped.into_iter().enumerate() {
                                lines.push(RenderLine::text(line, body_size, true, i == n - 1, body_draw_lead, body_page_lead));
                            }
                        }
                    }
                }
                ContentBlock::Duration(text) => {
                    let wrapped = wrap_paragraph(&text, body_size, body_indent);
                    let n = wrapped.len();
                    for (i, line) in wrapped.into_iter().enumerate() {
                        lines.push(RenderLine::text(line, body_size, true, i == n - 1, body_draw_lead, body_page_lead));
                    }
                }
            }
        }
    }

    // 按页排版（图片块高度 = 展示高 + 段后间距，与文本行同一套占位逻辑）
    let usable_h = PAGE_H - MARGIN_TOP - MARGIN_BOTTOM;
    let mut pages: Vec<Vec<&RenderLine>> = vec![Vec::new()];
    let mut y: f32 = MARGIN_TOP;
    for line in &lines {
        if line.image.is_none() && line.text == "\u{0}" {
            pages.push(Vec::new());
            y = MARGIN_TOP;
            continue;
        }
        let line_h = match &line.image {
            Some(img) => img.height_mm,
            None => line.size * line.page_lead * PT_TO_MM,
        };
        let extra = if line.para_end { para_gap } else { 0.0 };
        let needed = line_h + extra;
        if y + needed > usable_h && !pages.last().map_or(true, |p| p.is_empty()) {
            pages.push(Vec::new());
            y = MARGIN_TOP;
        }
        pages.last_mut().unwrap().push(line);
        y += needed;
    }

    // 逐页写
    let mut cur_page = page1;
    let mut cur_layer = layer1;
    for (pi, page_lines) in pages.iter().enumerate() {
        if pi > 0 {
            let (p, l) = doc.add_page(Mm(PAGE_W), Mm(PAGE_H), format!("Page {}", pi + 1));
            cur_page = p;
            cur_layer = l;
        }
        let layer = doc.get_page(cur_page).get_layer(cur_layer);
        layer.begin_text_section();
        let mut yy: f32 = PAGE_H - MARGIN_TOP;
        // 颜色是绘制状态：每页颜色从默认黑开始，只在正文行切换，标题 / 封面写完立刻复位成黑
        let mut tinted = false;
        for line in page_lines {
            if let Some(img) = &line.image {
                // 图片块：结束当前文本段 → 画图（q/Q 自带状态隔离）→ 重开文本段。
                // 无图文档一个字节都不会走到这里（护栏：标准版式逐字节不变）。
                layer.end_text_section();
                if tinted {
                    layer.set_fill_color(black.clone());
                    tinted = false;
                }
                yy -= img.height_mm;
                // dpi=72 时 1px=1pt，scale = 展示 pt / 像素数，直接得到目标尺寸
                printpdf::Image::from(img.xobject.clone()).add_to_layer(layer.clone(), printpdf::ImageTransform {
                    translate_x: Some(Mm(MARGIN_LEFT)),
                    translate_y: Some(Mm(yy)),
                    scale_x: Some(img.width_mm / PT_TO_MM / img.xobject.width.0 as f32),
                    scale_y: Some(img.height_mm / PT_TO_MM / img.xobject.height.0 as f32),
                    dpi: Some(72.0),
                    ..Default::default()
                });
                layer.begin_text_section();
                if line.para_end {
                    yy -= para_gap;
                }
                continue;
            }
            yy -= line.size * line.draw_lead * PT_TO_MM;
            match (&body_color, line.body_text) {
                (Some(color), true) => {
                    if !tinted {
                        layer.set_fill_color(color.clone());
                        tinted = true;
                    }
                }
                (Some(_), false) => {
                    if tinted {
                        layer.set_fill_color(black.clone());
                        tinted = false;
                    }
                }
                (None, _) => {}
            }
            layer.set_font(&font, line.size);
            layer.set_text_cursor(Mm(MARGIN_LEFT), Mm(yy));
            layer.write_text(line.text.clone(), &font);
            if line.para_end {
                yy -= para_gap;
            }
        }
        layer.end_text_section();
    }

    let mut buf = Vec::new();
    doc.save(&mut BufWriter::new(&mut buf)).map_err(|_| Error::Invalid("生成 pdf 失败"))?;
    Ok(buf)
}

// ===== 剧本版式（影视 / 舞台 / 短剧）=====
// 人物名居中、台词左右缩进、动作首行缩进、转场右对齐、提示斜体（pdf 用缩进与字号区分）。

type ScriptSection = (Option<String>, String, Vec<crate::script::Line>);

#[derive(Clone, Copy, PartialEq)]
enum Align {
    Left,
    Center,
    Right,
}

struct ScriptLine {
    text: String,
    size: f32,
    align: Align,
    /// 左缩进（全角单位）
    indent: f32,
    para_end: bool,
    /// 正文行（台词 / 动作 / 提示等）：沿用正文排版时跟作品字色；场次标题与封面保持默认黑
    body_text: bool,
}

fn wrap_units(text: &str, size: f32, indent: f32, right_indent: f32) -> Vec<String> {
    let maxu = (max_units(size) - indent - right_indent).max(8.0);
    let mut lines = Vec::new();
    let mut current = String::new();
    let mut units = 0.0f32;
    for raw in text.chars() {
        let ch = match step(raw) {
            Step::Skip => continue,
            Step::Break => {
                if !current.trim().is_empty() {
                    lines.push(std::mem::take(&mut current));
                } else {
                    current.clear();
                }
                units = 0.0;
                continue;
            }
            Step::Keep(c) => c,
        };
        let u = char_units(ch);
        if units + u > maxu && !current.trim().is_empty() {
            lines.push(current.clone());
            current = String::new();
            units = 0.0;
        }
        current.push(ch);
        units += u;
    }
    if !current.trim().is_empty() {
        lines.push(current);
    }
    lines
}

pub fn build_script(
    sections: &[ScriptSection],
    title: &str,
    author: Option<&str>,
    cover: bool,
    typo: Option<&Typography>,
) -> Result<Vec<u8>> {
    use crate::script::Role;

    let font_path = FONT_CANDIDATES.iter().find(|p| std::path::Path::new(p).exists())
        .ok_or(Error::Invalid("未找到系统中文字体，无法导出 pdf"))?;
    let (doc, page1, layer1) = PdfDocument::new(title, Mm(PAGE_W), Mm(PAGE_H), "Layer 1");
    let font: IndirectFontRef = doc
        .add_external_font(File::open(font_path).map_err(|_| Error::Invalid("无法读取系统字体"))?)
        .map_err(|_| Error::Invalid("无法嵌入系统字体（可能是可变字体），请换用其他字体"))?;

    // 沿用正文排版时只跟字号 / 行距；对齐与缩进规则不变
    let body_size = body_pt(typo);
    let lead: f32 = typo.map_or(1.8, |t| t.line_height);
    let para_gap: f32 = 3.0;
    // 正文色：口径与小说版一致，标准版式不上色（纯黑）
    let body_color: Option<Color> = typo.and_then(Typography::rgb).map(|(r, g, b)| {
        Color::Rgb(Rgb {
            r: r as f32 / 255.0,
            g: g as f32 / 255.0,
            b: b as f32 / 255.0,
            icc_profile: None,
        })
    });
    let black: Color = Color::Rgb(Rgb { r: 0.0, g: 0.0, b: 0.0, icc_profile: None });

    let mut lines: Vec<ScriptLine> = Vec::new();
    if cover {
        lines.push(ScriptLine { text: title.to_owned(), size: 30.0, align: Align::Center, indent: 0.0, para_end: false, body_text: false });
        if let Some(a) = author.filter(|a| !a.trim().is_empty()) {
            lines.push(ScriptLine { text: a.trim().to_owned(), size: 16.0, align: Align::Center, indent: 0.0, para_end: false, body_text: false });
        }
        lines.push(ScriptLine { text: "\u{0}".to_owned(), size: 1.0, align: Align::Left, indent: 0.0, para_end: false, body_text: false });
    }

    let mut last_group: Option<&str> = None;
    for (group, _title, script_lines) in sections {
        if let Some(g) = group {
            if last_group != Some(g.as_str()) {
                lines.push(ScriptLine { text: g.clone(), size: H1_SIZE, align: Align::Left, indent: 0.0, para_end: false, body_text: false });
                last_group = Some(g.as_str());
            }
        } else {
            last_group = None;
        }
        for line in script_lines {
            let (size, align, indent, right_indent) = match line.role {
                Role::Heading => (H2_SIZE, Align::Left, 0.0, 0.0),
                Role::Meta => (body_size, Align::Left, 2.0, 0.0),
                Role::Action => (body_size, Align::Left, 2.0, 0.0),
                Role::Character => (body_size, Align::Center, 0.0, 0.0),
                Role::Dialogue => (body_size, Align::Left, 4.0, 4.0),
                Role::Transition => (body_size, Align::Right, 0.0, 0.0),
                Role::Note => ((body_size - 1.0).max(1.0), Align::Left, 2.0, 0.0),
            };
            let text = match line.role {
                Role::Note => format!("（{}）", line.text),
                _ => line.text.clone(),
            };
            let wrapped = wrap_units(&text, size, indent, right_indent);
            let n = wrapped.len();
            for (i, piece) in wrapped.into_iter().enumerate() {
                lines.push(ScriptLine {
                    text: piece,
                    size,
                    align,
                    indent,
                    para_end: i == n - 1 && line.role != Role::Character,
                    body_text: line.role != Role::Heading,
                });
            }
        }
    }

    // 按页排版
    let usable_h = PAGE_H - MARGIN_TOP - MARGIN_BOTTOM;
    let mut pages: Vec<Vec<&ScriptLine>> = vec![Vec::new()];
    let mut y: f32 = MARGIN_TOP;
    for line in &lines {
        if line.text == "\u{0}" {
            pages.push(Vec::new());
            y = MARGIN_TOP;
            continue;
        }
        let needed = line.size * lead * PT_TO_MM + if line.para_end { para_gap } else { 0.0 };
        if y + needed > usable_h && !pages.last().map_or(true, |p| p.is_empty()) {
            pages.push(Vec::new());
            y = MARGIN_TOP;
        }
        pages.last_mut().unwrap().push(line);
        y += needed;
    }

    let usable_w = PAGE_W - MARGIN_LEFT - MARGIN_RIGHT;
    let mut cur_page = page1;
    let mut cur_layer = layer1;
    for (pi, page_lines) in pages.iter().enumerate() {
        if pi > 0 {
            let (p, l) = doc.add_page(Mm(PAGE_W), Mm(PAGE_H), format!("Page {}", pi + 1));
            cur_page = p;
            cur_layer = l;
        }
        let layer = doc.get_page(cur_page).get_layer(cur_layer);
        layer.begin_text_section();
        let mut yy: f32 = PAGE_H - MARGIN_TOP;
        let mut tinted = false;
        for line in page_lines {
            yy -= line.size * lead * PT_TO_MM;
            match (&body_color, line.body_text) {
                (Some(color), true) => {
                    if !tinted {
                        layer.set_fill_color(color.clone());
                        tinted = true;
                    }
                }
                (Some(_), false) => {
                    if tinted {
                        layer.set_fill_color(black.clone());
                        tinted = false;
                    }
                }
                (None, _) => {}
            }
            layer.set_font(&font, line.size);
            let units: f32 = line.text.chars().map(char_units).sum();
            let width = units * line.size * PT_TO_MM;
            let left = MARGIN_LEFT + line.indent * line.size * PT_TO_MM;
            let x = match line.align {
                Align::Left => left,
                Align::Center => MARGIN_LEFT + (usable_w - width).max(0.0) / 2.0,
                Align::Right => MARGIN_LEFT + (usable_w - width).max(0.0),
            };
            layer.set_text_cursor(Mm(x), Mm(yy));
            layer.write_text(line.text.clone(), &font);
            if line.para_end {
                yy -= para_gap;
            }
        }
        layer.end_text_section();
    }

    let mut buf = Vec::new();
    doc.save(&mut BufWriter::new(&mut buf)).map_err(|_| Error::Invalid("生成 pdf 失败"))?;
    Ok(buf)
}


// 回归护栏：段间空一行必须等于整整一行高（跟随字号 × 行距），标准版式仍是原来的 4mm。
#[cfg(test)]
mod typography_gap {
    use super::*;

    fn approx(a: f32, b: f32) {
        assert!((a - b).abs() < 1e-4, "{a} != {b}");
    }

    #[test]
    fn standard_layout_gap_stays_4mm() {
        let size = body_pt(None);
        approx(size, BODY_SIZE);
        approx(para_gap_mm(None, size), 4.0);
    }

    #[test]
    fn follow_gap_is_one_full_line() {
        // 默认 16px / 1.9 → 12pt × 1.9 × 0.3528 = 8.04384mm（= 456 twips 的整行高）
        let typo = Typography::default();
        let size = body_pt(Some(&typo));
        approx(size, 12.0);
        approx(para_gap_mm(Some(&typo), size), 12.0 * 1.9 * PT_TO_MM);
        approx(para_gap_mm(Some(&typo), size), 8.04384); // = 456 twips 的一整行高
        // 18px / 1.6 → 13.5pt × 1.6 × 0.3528 = 7.62mm
        let big = Typography { font_size_px: 18.0, line_height: 1.6, ..Typography::default() };
        let big_size = body_pt(Some(&big));
        approx(big_size, 13.5);
        approx(para_gap_mm(Some(&big), big_size), 13.5 * 1.6 * PT_TO_MM);
        approx(para_gap_mm(Some(&big), big_size), 7.62048);
    }

    #[test]
    fn empty_line_off_means_no_gap() {
        let typo = Typography { empty_line: false, ..Typography::default() };
        approx(para_gap_mm(Some(&typo), body_pt(Some(&typo))), 0.0);
    }
}

// 回归护栏：正文里的硬换行必须折成新的一行，控制字符不许当字形画进 PDF。
// （docx 导入把 `<w:br/>` 拼成 \n；Word 的软换行是 U+000B —— 两者以前都会被塞进同一行。）
#[cfg(test)]
mod wrap_lines {
    use super::*;

    #[test]
    fn hard_breaks_start_a_new_line() {
        assert_eq!(wrap_paragraph("上一段\n下一行", BODY_SIZE, false), vec!["上一段", "下一行"]);
        assert_eq!(wrap_paragraph("甲\u{b}乙", BODY_SIZE, false), vec!["甲", "乙"]);
        assert_eq!(wrap_paragraph("甲\r\n乙", BODY_SIZE, false), vec!["甲", "乙"]);
        assert_eq!(wrap_paragraph("甲\r乙", BODY_SIZE, false), vec!["甲乙"]);
    }

    #[test]
    fn continuation_lines_are_not_indented() {
        assert_eq!(wrap_paragraph("甲\n乙", BODY_SIZE, true), vec!["\u{3000}\u{3000}甲", "乙"]);
    }

    #[test]
    fn control_chars_are_dropped() {
        assert_eq!(wrap_paragraph("甲\u{1}乙\u{c}丙", BODY_SIZE, false), vec!["甲乙丙"]);
        assert_eq!(wrap_paragraph("\u{feff}甲", BODY_SIZE, false), vec!["甲"]);
        // 制表符变成一个半角空格，不把英文词粘起来
        assert_eq!(wrap_paragraph("a\tb", BODY_SIZE, false), vec!["a b"]);
    }

    #[test]
    fn long_paragraph_still_wraps_without_losing_chars() {
        let source = "甲".repeat(200);
        let lines = wrap_paragraph(&source, BODY_SIZE, false);
        assert!(lines.len() > 1, "{}", lines.len());
        assert_eq!(lines.concat(), source);
        // 每行都不该超过可容纳宽度（末行除外）
        let maxu = max_units(BODY_SIZE);
        for line in &lines {
            let units: f32 = line.chars().map(char_units).sum();
            assert!(units <= maxu + 0.001, "{units} > {maxu}");
        }
    }

    /// 剧本折行（wrap_units）与正文折行共用同一条口径：换行同样成行、控制字符同样剔除
    #[test]
    fn script_wrap_follows_the_same_rule() {
        assert_eq!(wrap_units("张三\n推门进来", BODY_SIZE, 2.0, 0.0), vec!["张三", "推门进来"]);
        assert_eq!(wrap_units("甲\u{b}乙", BODY_SIZE, 0.0, 0.0), vec!["甲", "乙"]);
        assert_eq!(wrap_units("甲\u{1}乙", BODY_SIZE, 0.0, 0.0), vec!["甲乙"]);
    }

    /// 只有空白 / 全是控制字符的段落不产出空行（避免 PDF 里多出一行空白步进）
    #[test]
    fn blank_paragraph_produces_no_line() {
        assert!(wrap_paragraph("", BODY_SIZE, false).is_empty());
        assert!(wrap_paragraph("\n\n", BODY_SIZE, false).is_empty());
        assert!(wrap_paragraph("\u{1}\u{2}", BODY_SIZE, false).is_empty());
    }
}

// 回归护栏：正文色只在「沿用正文排版 + 字色可解析」时上色，写完正文的标题立刻复位成黑；
// 标准版式（typo = None）不得发出任何取色指令（输出与改动前一致）。
#[cfg(test)]
mod typography_color {
    use super::*;

    /// 缺字体时直接失败，不假绿：没有系统字体就无法验证 pdf 取色，
    /// 静默 return 会让本用例「绿着但什么都没验」。
    fn require_font() {
        assert!(
            FONT_CANDIDATES.iter().any(|p| std::path::Path::new(p).exists()),
            "缺少系统中文字体（FONT_CANDIDATES 一个都不存在），本用例无法验证 pdf 取色，按失败处理"
        );
    }

    /// 只取页面内容流：用 lopdf 逐页读取并自动解压（release 下 printpdf 的
    /// optimize() 会把内容流压成 FlateDecode，明文切流会漏检导致假红）。
    /// 仍保留 BT / ET（正文块）过滤：嵌入字体流与图片 XObject 不参与判断，
    /// 避免在字体 / 图片二进制里误命中 " rg"。
    fn content_streams(pdf: &[u8]) -> Vec<String> {
        let doc = lopdf::Document::load_mem(pdf).expect("测试助手：pdf 应能被 lopdf 解析");
        let mut out = Vec::new();
        for page_id in doc.page_iter() {
            let bytes = doc
                .get_page_content(page_id)
                .expect("测试助手：页面内容流应能读取并解压");
            let chunk = String::from_utf8_lossy(&bytes).into_owned();
            if chunk.contains("BT") && chunk.contains("ET") {
                out.push(chunk);
            }
        }
        out
    }

    /// 页面内容流拼起来的文本（供断言取色指令）
    fn page_content(pdf: &[u8]) -> String {
        let streams = content_streams(pdf);
        assert!(!streams.is_empty(), "没能从 pdf 里切出页面内容流，断言会变成假绿");
        streams.join("\n")
    }

    fn section() -> Vec<Section> {
        vec![Section {
            group: None,
            title: "第一章".into(),
            document: serde_json::json!({"nodes":[
                {"type":"paragraph","content":[{"text":"深棕色正文。"}]},
                {"type":"heading","attrs":{"level":2},"content":[{"text":"小节标题"}]}
            ]}),
        }]
    }

    #[test]
    fn body_text_uses_project_color_and_resets_to_black() {
        require_font();
        let typo = Typography { font_color: "#1A2B3C".into(), ..Typography::default() };
        let pdf = build(&section(), "书", None, false, Some(&typo), std::path::Path::new(".")).unwrap();
        let content = page_content(&pdf);
        // 26/255 / 43/255 / 60/255 = 正文色；随后标题前必须复位成 0 0 0
        assert!(content.contains("0.101960786 0.16862746 0.23529412 rg"), "正文应上色：{content}");
        assert!(content.contains("0 0 0 rg"), "正文后的标题前应复位成黑色：{content}");
    }

    #[test]
    fn standard_layout_never_emits_color() {
        require_font();
        let pdf = build(&section(), "书", None, false, None, std::path::Path::new(".")).unwrap();
        let content = page_content(&pdf);
        // 只断言填充色（rg）：描边色我们从不下发，且 printpdf 自身的内容流里
        // 可能带大写 RG 相关字节，断言它会误报，不给它加锁。
        assert!(!content.contains(" rg"), "标准版式不应出现任何取色指令：{content}");
    }

    #[test]
    fn script_body_uses_project_color() {
        require_font();
        use crate::script::{Line, Role};
        // 两场戏：场次标题 → 动作 → 场次标题 → 动作
        // 期望：动作行上色两次，中间的场次标题前复位一次黑（pdf 里是字形索引，不能靠搜文本）
        let sections: Vec<ScriptSection> = vec![(
            None,
            "第1场".to_string(),
            vec![
                Line { role: Role::Heading, text: "第1场\u{3000}内景\u{3000}客厅\u{3000}夜".into() },
                Line { role: Role::Action, text: "他推门进来。".into() },
                Line { role: Role::Heading, text: "第2场\u{3000}内景\u{3000}客厅\u{3000}日".into() },
                Line { role: Role::Action, text: "窗外下雨。".into() },
            ],
        )];
        let typo = Typography { font_color: "#1A2B3C".into(), ..Typography::default() };
        let pdf = build_script(&sections, "剧本", None, false, Some(&typo)).unwrap();
        let content = page_content(&pdf);
        assert_eq!(
            content.matches("0.101960786 0.16862746 0.23529412 rg").count(),
            2,
            "两句动作都应上色：{content}"
        );
        assert!(content.contains("0 0 0 rg"), "中间的场次标题前应复位成黑色：{content}");
    }

    #[test]
    fn empty_or_invalid_color_stays_black() {
        // 不可解析的字色一律当没设（解析层用 docx::Typography::rgb 兜住，不必每个都真跑一遍 pdf）
        for color in ["深棕", "#12", "#12345", "rgb(1,2,3)"] {
            let typo = Typography { font_color: color.into(), ..Typography::default() };
            assert_eq!(typo.rgb(), None, "字色 {color:?} 应解析失败");
        }
        require_font();
        let typo = Typography { font_color: String::new(), ..Typography::default() };
        let pdf = build(&section(), "书", None, false, Some(&typo), std::path::Path::new(".")).unwrap();
        let content = page_content(&pdf);
        assert!(!content.contains(" rg"), "空字色不应上色：{content}");
    }
}
